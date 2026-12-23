import { createHash } from "node:crypto"
import os from "node:os"
import { Client, type ClientChannel, type SFTPWrapper } from "ssh2"
import type { RemoteConfig } from "./config.js"
import { createHostVerifier } from "./known-hosts.js"
import { resolveSSHAuth, agentAuthenticationError } from "./ssh-auth.js"
import { parseSshOptions, resolveConnectSettings, type ConnectSettings } from "./ssh-options.js"
import { openProxy } from "./ssh-proxy.js"
import { quoteShell } from "./shell-quote.js"

export interface PoolExecOptions {
  /** Deprecated POSIX-only `cd … && …` prefix; dialects own cwd handling now. */
  cwd?: string
  /**
   * Milliseconds before the command is terminated (TERM, then KILL after
   * `killGraceMs`). Missing, non-finite or `<= 0` means
   * `DEFAULT_EXEC_TIMEOUT_MS`: a remote command is never unbounded.
   */
  timeout?: number
  decode?: (buf: Buffer) => string
  /** Abort the command (or the wait for a free channel). Rejects with an `AbortError`. */
  signal?: AbortSignal
  /** Per-stream byte cap (stdout and stderr separately). Default 10 MiB. */
  maxOutputBytes?: number
  /** Delay between TERM and KILL on timeout/abort. Default 2 s. */
  killGraceMs?: number
  /** Bytes for the command's stdin; stdin is closed (EOF) right after exec either way. */
  stdin?: string | Buffer
  /** Max wait for a free SSH channel. Default 120 s. */
  acquireTimeout?: number
}

export interface PoolExecResult {
  stdout: string
  stderr: string
  /** Exit status; `128 + n` when the remote process died from signal n. */
  exitCode: number
  timedOut?: boolean
  /** Remote terminating signal (`"SIGKILL"`, …) when the process died from one. */
  signal?: string
  /** True when this pool terminated the command (timeout). */
  killed?: boolean
  /** True when either stream hit `maxOutputBytes` (the head is kept). */
  truncated?: boolean
  stdoutTruncated?: boolean
  stderrTruncated?: boolean
}

export interface SftpOptions {
  /**
   * Whole-call timeout in ms (default 5 min). On expiry the call rejects and
   * the shared SFTP channel is retired: it closes once its other in-flight
   * calls finish, and the next call opens a fresh one.
   */
  timeout?: number
  signal?: AbortSignal
  /** Retry once (on a fresh channel/connection) after a transport failure; only for read-only `fn`. */
  idempotent?: boolean
  acquireTimeout?: number
}

export interface SSHPool {
  /**
   * Run one command through the remote default shell.
   *
   * `command` is the *complete* command string produced by a `RemoteDialect`
   * (`platform/dialect*.ts`) — this layer never prefixes `cd` or rewrites
   * quoting, and `decode` is supplied by the dialect so Windows remotes can
   * UTF-8/GB18030-negotiate the byte stream.
   *
   * Resolves for any exit status (including timeouts and signal deaths);
   * rejects on transport failures (`SSHTransportError`, e.g. the connection
   * dropped mid-command) and on abort (`name === "AbortError"`).
   */
  exec(command: string, options?: PoolExecOptions): Promise<PoolExecResult>
  /**
   * Run `fn` against the pool's persistent SFTP session. The session is shared
   * by concurrent calls (SFTP requests are tagged, so they pipeline over one
   * channel): `fn` must not `end()` it or leave listeners attached to it.
   * Channel errors and unexpected closes reject every in-flight call (never
   * crash the process) and the next call reopens the channel; each call is
   * bounded by `options.timeout`. `signal` aborts when the call times out, is
   * aborted or loses its channel: `fn` must check it before every mutating
   * request (and clean up), because the call only rejects once `fn` settles.
   */
  withSftp<T>(fn: (sftp: SFTPWrapper, signal: AbortSignal) => Promise<T>, options?: SftpOptions): Promise<T>
  /** Health of the transport right now; reads local state only, never probes the remote. */
  link(): LinkState
  close(): Promise<void>
}

/**
 * `up`: at least one live connection. `reconnecting`: none, and an attempt (or
 * its backoff) is in progress. `down`: none, and a round of attempts was
 * exhausted; the next health check or tool call starts another.
 */
export interface LinkState {
  state: "up" | "reconnecting" | "down"
  /** The attempt in progress or waiting for its backoff (reconnecting only). */
  attempt?: number
  maxAttempts?: number
  /** Why the connection was lost, or why the last attempt failed. May contain secrets: redact before showing. */
  error?: string
}

/** Transport tuning; defaults come from `config.pool` (see `createSSHPool`). */
export interface SSHPoolOptions {
  /**
   * Upper bound on SSH connections. Only the first is opened eagerly; more are
   * opened lazily when every connection is at its channel limit.
   */
  maxConnections?: number
  /**
   * Concurrent channels (exec commands plus the one SFTP channel) per
   * connection. Default 10, OpenSSH's `MaxSessions` default; when the server
   * refuses a channel below this, the pool learns the lower limit.
   */
  maxChannelsPerConnection?: number
}

export const DEFAULT_EXEC_TIMEOUT_MS = 120_000
export const DEFAULT_MAX_OUTPUT_BYTES = 10 * 1024 * 1024
export const DEFAULT_KILL_GRACE_MS = 2_000
export const DEFAULT_ACQUIRE_TIMEOUT_MS = 120_000
export const DEFAULT_SFTP_TIMEOUT_MS = 300_000
/** OpenSSH's default `MaxSessions`. */
export const DEFAULT_MAX_CHANNELS_PER_CONNECTION = 10
const SFTP_OPEN_TIMEOUT_MS = 30_000

/**
 * The periodic tick restores the primary connection and closes idle extra
 * ones. Dead connections are detected by SSH protocol keepalives
 * (`ServerAliveInterval`/`ServerAliveCountMax`) and by failing operations,
 * never by exec probes that race with real work and trip over login-shell noise.
 */
const HEALTH_CHECK_INTERVAL_MS = 30_000
const RETRY_DELAY_MS = 500
/** Base delay for replacement-connection retries: 5s, 10s, 20s, ... */
const CONNECTION_RETRY_DELAY_MS = 5_000
/** Hard cap on attempts per replenish() call. Never loop forever. */
const REPLENISH_MAX_ATTEMPTS = 3
const REPLENISH_MAX_DELAY_MS = 60_000
/** Channel refusals tolerated per call before giving up (each one lowers a limit). */
const MAX_CHANNEL_REFUSALS = 8

/** A failure of the SSH transport itself (as opposed to the remote command). */
export class SSHTransportError extends Error {
  readonly transport = true
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = "SSHTransportError"
  }
}

function abortError(signal: AbortSignal | undefined, what = "operation"): Error {
  const err = new Error(`Remote Code: remote ${what} aborted`, { cause: signal?.reason })
  err.name = "AbortError"
  return err
}

/**
 * The server refused to open a channel (`SSH_MSG_CHANNEL_OPEN_FAILURE`):
 * OpenSSH answers "administratively prohibited: open failed" once a connection
 * holds `MaxSessions` channels. ssh2 tags those errors with a numeric `reason`.
 * The command never started, so it is always safe to try again elsewhere.
 */
export function isChannelOpenRefusal(err: unknown): boolean {
  return (
    err instanceof Error &&
    typeof (err as { reason?: unknown }).reason === "number" &&
    err.message.includes("Channel open failure")
  )
}

type PoolStatus = "connecting" | "ready" | "failed" | "closed"

interface QueueEntry {
  resolve: (slot: Slot) => void
  reject: (err: Error) => void
}

interface PendingConnect {
  cancel: () => void
}

/** One authenticated SSH connection carrying many channels. */
interface Conn {
  readonly id: number
  readonly client: Client
  /**
   * Tickets of the channel slots held on this connection (exec channels plus
   * the SFTP channel, open or opening). Tickets grow in request order.
   */
  slots: Set<number>
  /** Concurrent-channel limit; lowered when the server refuses a channel. */
  limit: number
  sftp?: SftpSession
  sftpOpening?: Promise<SftpSession>
  dead: boolean
}

/** The right to open one channel on `conn`. */
export interface Slot {
  readonly conn: Conn
  readonly ticket: number
}

/** The persistent SFTP channel of one connection, shared by concurrent `withSftp` calls. */
interface SftpSession {
  readonly conn: Conn
  /** The slot the channel occupies for its whole life. */
  readonly slot: Slot
  readonly sftp: SFTPWrapper
  /** `withSftp` calls currently using it. */
  users: number
  dead: boolean
  /** No new users; closes when the last one leaves (after a per-call timeout). */
  retired: boolean
  /** Rejecters of the calls in flight on this channel. */
  readonly inflight: Set<(err: Error) => void>
}

function destroyClient(client: Client): void {
  try {
    client.destroy()
  } catch {
    /* ignore */
  }
}

function positiveInt(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 1 ? Math.floor(value) : fallback
}

/** Reject with an `AbortError` as soon as `signal` fires, without cancelling `promise`. */
function raceAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined, what: string): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(abortError(signal, what))
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError(signal, what))
    signal.addEventListener("abort", onAbort, { once: true })
    promise.then(
      (v) => {
        signal.removeEventListener("abort", onAbort)
        resolve(v)
      },
      (e) => {
        signal.removeEventListener("abort", onAbort)
        reject(e)
      }
    )
  })
}

/**
 * Multiplexed SSH transport: one connection by default, with every exec
 * command and one persistent SFTP session as channels on it. Further
 * connections (up to `maxConnections`) are opened lazily, only while every
 * live connection is at its channel limit — e.g. a server with a low
 * `MaxSessions`, which the pool learns from refused channel opens.
 */
export class ConnectionPool {
  private conns: Conn[] = []
  private queue: QueueEntry[] = []
  private healthTimer?: NodeJS.Timeout
  private healthRunning = false
  private status: PoolStatus = "connecting"
  private replenishing = false
  /** Failed attempts of the current replenish() round. */
  private failedAttempts = 0
  /** Why no connection is live; cleared when one is. */
  private linkError?: string
  private pendingConnects = new Set<PendingConnect>()
  private retrySleepTimer?: NodeJS.Timeout
  private cancelRetrySleep?: () => void
  private nextId = 1
  private nextTicket = 1
  private readonly settings: ConnectSettings
  private readonly maxConnections: number
  /** Per-connection channel limit; lowered to what the server accepts (same sshd, same `MaxSessions`). */
  private maxChannels: number
  ready: Promise<void>

  constructor(
    private config: RemoteConfig,
    options: SSHPoolOptions = {}
  ) {
    this.maxConnections = positiveInt(options.maxConnections, 1)
    this.maxChannels = positiveInt(options.maxChannelsPerConnection, DEFAULT_MAX_CHANNELS_PER_CONNECTION)
    this.settings = resolveConnectSettings(config.extraOptions ?? [])
    this.ready = this.init()
    // Avoid an unhandled-rejection warning while still letting callers await
    // the original (rejecting) promise.
    this.ready.catch(() => {})
  }

  private isClosed(): boolean {
    return this.status === "closed"
  }

  /** The primary connection is opened eagerly so setup errors surface at creation. */
  private async init(): Promise<void> {
    try {
      await this.createConn()
    } catch (err) {
      // Do not leave half-open sockets behind when startup fails.
      this.discardConns(err as Error)
      if (!this.isClosed()) this.status = "failed"
      this.stopHealthCheck()
      throw err
    }

    if (this.isClosed()) {
      this.discardConns(new Error("Connection pool closed"))
      throw new Error("Connection pool closed")
    }
    this.status = "ready"
    this.startHealthCheck()
  }

  private createConn(): Promise<Conn> {
    if (this.isClosed()) {
      return Promise.reject(new Error("Connection pool closed"))
    }
    const settings = this.settings
    const createTimeoutMs = settings.readyTimeout + 10_000
    // Resolve before allocating timers/sockets so unavailable credentials cannot
    // leak a pending connection.
    const auth = resolveSSHAuth(this.config)
    const verifier = createHostVerifier(settings.hostKeyPolicy, this.config.host, this.config.port)
    return new Promise((resolve, reject) => {
      const client = new Client()
      // ProxyJump / ProxyCommand transport (undefined: direct TCP); closed with the client.
      const proxy = openProxy(this.config)
      let conn: Conn | undefined
      let resolved = false
      const fail = (err: Error) => {
        if (resolved) return
        resolved = true
        proxy?.close()
        this.pendingConnects.delete(pending)
        clearTimeout(timer)
        // A connection that failed mid-handshake must not keep its socket.
        destroyClient(client)
        reject(err)
      }
      const timer = setTimeout(() => {
        fail(new SSHTransportError(`SSH connection timeout after ${createTimeoutMs}ms`))
      }, createTimeoutMs)

      const pending: PendingConnect = {
        cancel: () => fail(new Error("Connection pool closed")),
      }
      this.pendingConnects.add(pending)

      const connConfig: Record<string, unknown> = {
        ...auth,
        host: this.config.host,
        port: this.config.port,
        username: this.config.user,
        readyTimeout: settings.readyTimeout,
        keepaliveInterval: settings.keepaliveInterval,
        keepaliveCountMax: settings.keepaliveCountMax,
        algorithms: buildAlgorithms(this.config.extraOptions ?? []),
        hostVerifier: verifier.verify,
      }

      client
        .on("ready", () => {
          if (resolved) {
            destroyClient(client)
            return
          }
          resolved = true
          this.pendingConnects.delete(pending)
          clearTimeout(timer)
          if (this.isClosed()) {
            destroyClient(client)
            reject(new Error("Connection pool closed"))
            return
          }
          // Small request/response packets (SFTP calls, channel opens) must not
          // wait on Nagle + delayed ACK; OpenSSH sets TCP_NODELAY likewise.
          client.setNoDelay(true)
          conn = { id: this.nextId++, client, slots: new Set(), limit: this.maxChannels, dead: false }
          this.conns.push(conn)
          this.linkError = undefined
          resolve(conn)
          // Hand the new connection's channels to anyone already waiting.
          this.processQueue()
        })
        .on("error", (err: Error) => {
          if (!resolved) {
            const level = (err as Error & { level?: string }).level
            const hostKeyFailure = verifier.failure()
            fail(
              hostKeyFailure ??
                (auth.agent && (level === "client-authentication" || level === "agent")
                  ? agentAuthenticationError(err)
                  : err)
            )
          } else if (conn) {
            this.dropConn(conn, new SSHTransportError(`SSH connection error: ${err.message}`, { cause: err }))
          }
        })
        .on("close", () => {
          proxy?.close()
          fail(new SSHTransportError("SSH connection closed during handshake"))
          if (conn) this.dropConn(conn, new SSHTransportError("SSH connection closed (connection lost?)"))
        })

      const connect = (sock?: unknown) => {
        if (resolved) return
        try {
          client.connect({ ...connConfig, ...(sock ? { sock } : {}) } as Parameters<Client["connect"]>[0])
        } catch (err) {
          fail(err as Error)
        }
      }
      if (proxy) proxy.sock.then(connect, (err: Error) => fail(err))
      else connect()
    })
  }

  /** Forget a broken connection: its channels fail, waiters get a replacement. */
  private dropConn(conn: Conn, reason: Error): void {
    if (conn.dead) return
    conn.dead = true
    this.conns = this.conns.filter((c) => c !== conn)
    if (conn.sftp) this.closeSftpSession(conn.sftp, reason)
    destroyClient(conn.client)
    if (this.conns.length === 0) this.linkError = reason.message
    if (!this.isClosed() && (this.queue.length > 0 || this.conns.length === 0)) {
      this.replenish().catch(() => {})
    }
    this.processQueue()
  }

  link(): LinkState {
    if (this.conns.length > 0) return { state: "up" }
    const error = this.linkError === undefined ? {} : { error: this.linkError }
    if (this.isClosed() || !this.replenishing) return { state: "down", ...error }
    return {
      state: "reconnecting",
      attempt: Math.min(this.failedAttempts + 1, REPLENISH_MAX_ATTEMPTS),
      maxAttempts: REPLENISH_MAX_ATTEMPTS,
      ...error,
    }
  }

  /** The first live connection with a free channel (primary first, so extras can idle out). */
  private freeConn(): Conn | undefined {
    return this.conns.find((c) => !c.dead && c.slots.size < c.limit)
  }

  private takeSlot(conn: Conn): Slot {
    const ticket = this.nextTicket++
    conn.slots.add(ticket)
    return { conn, ticket }
  }

  private processQueue(): void {
    while (this.queue.length > 0) {
      if (this.isClosed()) {
        this.rejectQueue(new Error("Connection pool closed"))
        return
      }
      const conn = this.freeConn()
      if (!conn) break
      const next = this.queue.shift()
      if (next) next.resolve(this.takeSlot(conn))
    }
    if (this.queue.length > 0 && !this.isClosed()) {
      this.replenish().catch(() => {})
      this.reclaimIdleSftp()
    }
  }

  private rejectQueue(err: Error): void {
    const queued = this.queue
    this.queue = []
    for (const entry of queued) {
      entry.reject(err)
    }
  }

  /**
   * Last resort when waiters are starved and no further connection may be
   * opened: an idle SFTP channel gives its slot back (it reopens on demand).
   */
  private reclaimIdleSftp(): void {
    if (this.queue.length === 0 || this.freeConn() || this.allocated() < this.maxConnections) return
    for (const conn of this.conns) {
      if (conn.sftp && conn.sftp.users === 0) {
        this.closeSftpSession(conn.sftp, new SSHTransportError("SFTP channel closed to free a slot"))
        return
      }
    }
  }

  private startHealthCheck(): void {
    if (this.status !== "ready" || this.healthTimer) return
    this.healthTimer = setInterval(() => {
      if (this.isClosed() || this.status === "failed" || this.healthRunning) return
      this.reapIdleConns()
      this.healthRunning = true
      this.replenish()
        .catch(() => {})
        .finally(() => {
          this.healthRunning = false
        })
    }, HEALTH_CHECK_INTERVAL_MS)
    this.healthTimer.unref?.()
  }

  /** Close extra connections that carry no channel; the primary stays. */
  private reapIdleConns(): void {
    for (const conn of this.conns.slice(1)) {
      if (conn.slots.size === 0 && !conn.sftpOpening) {
        conn.dead = true
        this.conns = this.conns.filter((c) => c !== conn)
        this.endClient(conn.client)
      }
    }
  }

  private stopHealthCheck(): void {
    if (this.healthTimer) {
      clearInterval(this.healthTimer)
      this.healthTimer = undefined
    }
  }

  /** Cancel any in-flight backoff sleep so close() is not blocked by it. */
  private cancelSleep(): void {
    if (this.retrySleepTimer) {
      clearTimeout(this.retrySleepTimer)
      this.retrySleepTimer = undefined
    }
    if (this.cancelRetrySleep) {
      const cancel = this.cancelRetrySleep
      this.cancelRetrySleep = undefined
      cancel()
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const finish = () => {
        if (this.retrySleepTimer) clearTimeout(this.retrySleepTimer)
        this.retrySleepTimer = undefined
        this.cancelRetrySleep = undefined
        resolve()
      }
      this.retrySleepTimer = setTimeout(finish, ms)
      this.cancelRetrySleep = finish
    })
  }

  /** Live plus in-flight connections: what counts against `maxConnections`. */
  private allocated(): number {
    return this.conns.length + this.pendingConnects.size
  }

  /** A connection is wanted: none is live, or waiters are starved and the cap allows another. */
  private needsConnection(): boolean {
    if (this.isClosed() || this.status === "failed") return false
    if (this.allocated() >= this.maxConnections) return false
    return this.conns.length === 0 || (this.queue.length > 0 && !this.freeConn())
  }

  /**
   * Open connections while `needsConnection()`: after a drop, or when every
   * live connection is at its channel limit.
   *
   * Bounded on purpose: at most REPLENISH_MAX_ATTEMPTS connection attempts per
   * call, with exponential backoff, and a single summary log when giving up.
   * If it gives up with no live connection, every queued waiter is rejected:
   * nothing else would ever wake them.
   */
  private async replenish(): Promise<void> {
    if (this.replenishing || !this.needsConnection()) return

    this.replenishing = true
    this.failedAttempts = 0
    let failures = 0
    let lastError: Error | undefined
    try {
      while (this.needsConnection()) {
        if (failures >= REPLENISH_MAX_ATTEMPTS) break

        try {
          await this.createConn()
          lastError = undefined
          continue
        } catch (err) {
          lastError = err as Error
          failures++
          this.failedAttempts = failures
          if (this.conns.length === 0) this.linkError = lastError.message
          if (this.isClosed()) break
          // Log only the first failure of this round; the rest is summarised.
          if (failures === 1) {
            console.error(`[SSHPool] Failed to open SSH connection: ${lastError.message}`)
          }
          if (failures >= REPLENISH_MAX_ATTEMPTS) break

          const delay = Math.min(CONNECTION_RETRY_DELAY_MS * 2 ** (failures - 1), REPLENISH_MAX_DELAY_MS)
          await this.sleep(delay)
        }
      }
    } finally {
      this.replenishing = false
    }

    if (lastError && failures >= REPLENISH_MAX_ATTEMPTS && !this.isClosed()) {
      console.error(`[SSHPool] giving up replenishing after ${failures} attempts: ${lastError.message}`)
      if (this.conns.length === 0) {
        this.rejectQueue(
          new SSHTransportError(
            `Remote Code: lost every SSH connection to ${this.config.host}:${this.config.port} and could not ` +
              `reconnect after ${failures} attempts: ${lastError.message}`,
            { cause: lastError }
          )
        )
      }
    }
  }

  /**
   * Reserve one channel slot on some connection (opening another connection
   * when all are full and the cap allows). Pair with `releaseSlot()`.
   */
  async acquireSlot(options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<Slot> {
    const { signal } = options
    if (this.isClosed()) throw new Error("Connection pool destroyed")
    if (signal?.aborted) throw abortError(signal)

    await this.ready
    if (this.isClosed()) throw new Error("Connection pool destroyed")
    if (signal?.aborted) throw abortError(signal)

    if (this.queue.length === 0) {
      const free = this.freeConn()
      if (free) return this.takeSlot(free)
    }

    const timeoutMs =
      options.timeoutMs !== undefined && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
        ? options.timeoutMs
        : DEFAULT_ACQUIRE_TIMEOUT_MS

    return new Promise<Slot>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer)
        signal?.removeEventListener("abort", onAbort)
      }
      const entry: QueueEntry = {
        resolve: (slot) => {
          cleanup()
          resolve(slot)
        },
        reject: (err) => {
          cleanup()
          reject(err)
        },
      }
      const dequeue = () => {
        const i = this.queue.indexOf(entry)
        if (i !== -1) this.queue.splice(i, 1)
      }
      const timer = setTimeout(() => {
        dequeue()
        const busy = this.conns.reduce((n, c) => n + c.slots.size, 0)
        const capacity = this.conns.reduce((n, c) => n + c.limit, 0)
        entry.reject(
          new Error(
            `Remote Code: timed out after ${timeoutMs}ms waiting for a free SSH session ` +
              `(${busy}/${capacity} channels busy on ${this.conns.length} connection(s), ` +
              `${this.maxConnections} max)`
          )
        )
      }, timeoutMs)
      const onAbort = () => {
        dequeue()
        entry.reject(abortError(signal))
      }
      signal?.addEventListener("abort", onAbort, { once: true })
      this.queue.push(entry)
      // Queued first, so replenish() sees the demand.
      this.processQueue()
    })
  }

  /** Give a slot back (idempotent). */
  releaseSlot(slot: Slot): void {
    slot.conn.slots.delete(slot.ticket)
    this.processQueue()
  }

  /**
   * The server refused the channel of `slot`. The server answers channel
   * opens in order, so the channels it was holding are the slots requested
   * before this one: that count is its real limit (later requests, still
   * unanswered, are not). Returns false when nothing else was open, i.e. the
   * refusal is not a limit.
   */
  noteRefusal(slot: Slot, err: Error): boolean {
    const conn = slot.conn
    let others = 0
    for (const t of conn.slots) if (t < slot.ticket) others++
    if (others < 1) return false
    if (others < conn.limit) {
      console.error(
        `[SSHPool] server refused SSH channel ${others + 1} on one connection ` +
          `(${err.message}); limiting it to ${others} concurrent channels (sshd MaxSessions?)`
      )
      conn.limit = others
    }
    // New connections go to the same sshd: start them at the learned limit.
    this.maxChannels = Math.min(this.maxChannels, others)
    return true
  }

  /** A connection that failed before a channel even opened is presumed dead. */
  evict(conn: Conn, reason: Error): void {
    this.dropConn(conn, reason)
  }

  /* ------------------------------------------------------------------------ */
  /* persistent SFTP                                                          */
  /* ------------------------------------------------------------------------ */

  private liveSftp(): SftpSession | undefined {
    for (const conn of this.conns) {
      const s = conn.sftp
      if (s && !s.dead && !s.retired && !conn.dead) return s
    }
    return undefined
  }

  /** A user reference on the pool's SFTP session, opening it when needed. */
  async leaseSftp(options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<SftpSession> {
    const { signal } = options
    let refusals = 0
    let openFailures = 0
    for (;;) {
      if (this.isClosed()) throw new Error("Connection pool destroyed")
      if (signal?.aborted) throw abortError(signal, "file operation")
      await this.ready
      if (this.isClosed()) throw new Error("Connection pool destroyed")

      const live = this.liveSftp()
      if (live) {
        live.users++
        return live
      }

      const opening = this.conns.find((c) => c.sftpOpening)?.sftpOpening
      if (opening) {
        try {
          await raceAbort(opening, signal, "file operation")
        } catch (err) {
          if ((err as Error).name === "AbortError") throw err
          if (++openFailures >= 2) throw err
        }
        continue
      }

      const slot = await this.acquireSlot(options)
      if (this.liveSftp() || slot.conn.dead) {
        this.releaseSlot(slot)
        continue
      }
      try {
        const session = await raceAbort(this.openSftp(slot), signal, "file operation")
        session.users++
        return session
      } catch (err) {
        // openSftp() released the slot on failure; an abort leaves the opening
        // session to be adopted by the next caller.
        if ((err as Error).name === "AbortError") throw err
        if (isChannelOpenRefusal(err) && ++refusals < MAX_CHANNEL_REFUSALS) continue
        throw err
      }
    }
  }

  /** Open the SFTP subsystem in `slot`. */
  private openSftp(slot: Slot): Promise<SftpSession> {
    const conn = slot.conn
    const opening = new Promise<SftpSession>((resolve, reject) => {
      let done = false
      const fail = (err: Error) => {
        if (done) return
        done = true
        clearTimeout(timer)
        if (isChannelOpenRefusal(err) && !this.noteRefusal(slot, err)) {
          err = new SSHTransportError(`server refused the SFTP channel: ${err.message}`, { cause: err })
        }
        this.releaseSlot(slot)
        reject(err)
      }
      const timer = setTimeout(() => {
        fail(new SSHTransportError(`SFTP session did not open within ${SFTP_OPEN_TIMEOUT_MS}ms`))
      }, SFTP_OPEN_TIMEOUT_MS)
      try {
        conn.client.sftp((err: Error | undefined, sftp: SFTPWrapper) => {
          if (done) {
            // Late session after a timeout: do not leak the channel.
            try {
              sftp?.end()
            } catch {
              /* ignore */
            }
            return
          }
          if (err) {
            fail(err)
            return
          }
          done = true
          clearTimeout(timer)
          const session: SftpSession = { conn, slot, sftp, users: 0, dead: false, retired: false, inflight: new Set() }
          // Many calls share this channel; tools may attach per-call listeners.
          sftp.setMaxListeners(0)
          // ssh2 removes its own channel `error` listener once the session is
          // ready; without ours a fatal SFTP error would be an uncaught
          // 'error' event and take the whole OpenCode process down. Kept
          // attached for good, so late errors are swallowed too.
          sftp.on("error", (e: Error) => {
            this.closeSftpSession(session, new SSHTransportError(`SFTP channel error: ${e.message}`, { cause: e }))
          })
          sftp.on("close", () => {
            this.closeSftpSession(session, new SSHTransportError("SFTP channel closed unexpectedly (connection lost?)"))
          })
          if (conn.dead || this.isClosed()) {
            this.closeSftpSession(session, new SSHTransportError("SSH connection closed"))
            reject(new SSHTransportError("SSH connection closed while opening SFTP"))
            return
          }
          conn.sftp = session
          resolve(session)
        })
      } catch (err) {
        fail(err as Error)
      }
    })
    conn.sftpOpening = opening
    const clear = () => {
      if (conn.sftpOpening === opening) conn.sftpOpening = undefined
    }
    opening.then(clear, clear)
    return opening
  }

  /** Tear an SFTP channel down: reject its in-flight calls and free its slot. */
  closeSftpSession(session: SftpSession, reason: Error): void {
    if (session.dead) return
    session.dead = true
    const conn = session.conn
    if (conn.sftp === session) conn.sftp = undefined
    const inflight = Array.from(session.inflight)
    session.inflight.clear()
    for (const reject of inflight) reject(reason)
    try {
      session.sftp.end()
    } catch {
      /* ignore */
    }
    this.releaseSlot(session.slot)
  }

  /** Stop handing out `session`; it closes when its last user leaves. */
  retireSftp(session: SftpSession): void {
    session.retired = true
    if (session.users === 0) {
      this.closeSftpSession(session, new SSHTransportError("SFTP channel retired"))
    }
  }

  releaseSftp(session: SftpSession): void {
    session.users = Math.max(0, session.users - 1)
    if (session.retired && session.users === 0) {
      this.closeSftpSession(session, new SSHTransportError("SFTP channel retired"))
    }
  }

  /* ------------------------------------------------------------------------ */

  private endClient(client: Client): void {
    try {
      client.end()
    } catch {
      /* ignore */
    }
    // end() waits for the server; do not let an unresponsive one keep the socket.
    const t = setTimeout(() => destroyClient(client), 1_000)
    t.unref?.()
  }

  private discardConns(reason: Error): void {
    const conns = this.conns
    this.conns = []
    for (const conn of conns) {
      conn.dead = true
      if (conn.sftp) this.closeSftpSession(conn.sftp, reason)
      this.endClient(conn.client)
    }
  }

  /** Cancel connections still handshaking so close() does not hang. */
  private cancelPendingConnects(): void {
    const pending = Array.from(this.pendingConnects)
    this.pendingConnects.clear()
    for (const p of pending) {
      try {
        p.cancel()
      } catch {
        /* ignore */
      }
    }
  }

  async close(): Promise<void> {
    if (this.isClosed()) return
    this.status = "closed"

    this.stopHealthCheck()
    this.cancelSleep()
    this.cancelPendingConnects()
    this.discardConns(new Error("Connection pool closed"))
    this.rejectQueue(new Error("Connection pool closed"))
  }
}

/** Positive pool size from config or a legacy REMOTE_POOL_* env var; never NaN. */
function poolNumber(
  configured: number | undefined,
  envName: string,
  fallback: number,
  min: number
): number {
  const valid = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n >= min
  if (valid(configured)) return configured
  const raw = process.env[envName]
  if (raw !== undefined && raw.trim() !== "") {
    const n = Number(raw.trim())
    if (valid(n)) return n
    console.warn(`[SSHPool] ignoring ${envName}=${JSON.stringify(raw)}: expected an integer >= ${min}`)
  }
  return fallback
}

/**
 * Open the transport for one target: a single SSH connection (connected
 * before this resolves, so auth and host-key errors surface here) that
 * multiplexes exec channels and one persistent SFTP session.
 *
 * The legacy `config.pool.command`/`config.pool.file` sizes no longer open
 * connections up front; the larger of the two caps how many connections the
 * pool may open lazily when channels run out. `pool.stagger` is unused.
 */
export async function createSSHPool(config: RemoteConfig, options: SSHPoolOptions = {}): Promise<SSHPool> {
  const command = poolNumber(config.pool?.command, "REMOTE_POOL_COMMAND_SIZE", 3, 1)
  const file = poolNumber(config.pool?.file, "REMOTE_POOL_FILE_SIZE", 4, 1)
  const pool = new ConnectionPool(config, {
    maxConnections: options.maxConnections ?? Math.max(command, file),
    ...(options.maxChannelsPerConnection !== undefined
      ? { maxChannelsPerConnection: options.maxChannelsPerConnection }
      : {}),
  })

  try {
    await pool.ready
  } catch (err) {
    // Startup failed: never leak sockets or timers.
    await pool.close().catch(() => {})
    throw err
  }

  let closed = false
  return {
    async exec(command, options = {}) {
      let shellCommand = command
      if (options.cwd) {
        // Deprecated POSIX-only fallback: the dialects own cwd handling now.
        shellCommand = `cd ${quoteShell(options.cwd)} && ${command}`
      }
      return execOnPool(pool, shellCommand, options)
    },

    async withSftp<T>(fn: (sftp: SFTPWrapper, signal: AbortSignal) => Promise<T>, options: SftpOptions = {}): Promise<T> {
      const attempts = options.idempotent ? 2 : 1
      let lastError: Error | undefined
      for (let attempt = 0; attempt < attempts; attempt++) {
        const session = await pool.leaseSftp({
          ...(options.signal ? { signal: options.signal } : {}),
          ...(options.acquireTimeout !== undefined ? { timeoutMs: options.acquireTimeout } : {}),
        })
        try {
          return await runOnSftp(pool, session, fn, options)
        } catch (err) {
          lastError = err as Error
          if (isConnectionError(lastError) && attempt + 1 < attempts && !options.signal?.aborted) {
            await new Promise((r) => setTimeout(r, RETRY_DELAY_MS))
            continue
          }
          throw lastError
        } finally {
          pool.releaseSftp(session)
        }
      }
      throw lastError!
    },

    link: () => pool.link(),

    async close() {
      if (closed) return
      closed = true
      await pool.close()
    },
  }
}

/**
 * Upper bound on how long a timed-out, aborted or channel-lost `withSftp` call
 * waits for its `fn` to notice the cancellation before rejecting anyway (a
 * wedged channel may never answer the request `fn` is awaiting).
 */
export const SFTP_CANCEL_GRACE_MS = 2_000

/**
 * One `withSftp` call on the shared session, bounded by its own timeout/abort.
 *
 * On timeout, abort or channel loss the `signal` handed to `fn` is aborted and
 * the call rejects only once `fn` has settled (bounded by
 * `SFTP_CANCEL_GRACE_MS`), so a write cannot keep running behind its caller's
 * back (its path lock released, a late rename clobbering a newer write) and an
 * idempotent retry does not overlap the first attempt.
 */
function runOnSftp<T>(
  pool: ConnectionPool,
  session: SftpSession,
  fn: (sftp: SFTPWrapper, signal: AbortSignal) => Promise<T>,
  options: SftpOptions
): Promise<T> {
  const { signal } = options
  const timeoutMs =
    options.timeout !== undefined && Number.isFinite(options.timeout) && options.timeout > 0
      ? options.timeout
      : DEFAULT_SFTP_TIMEOUT_MS
  return new Promise<T>((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError(signal, "file operation"))
      return
    }
    if (session.dead) {
      reject(new SSHTransportError("SFTP channel closed unexpectedly (connection lost?)"))
      return
    }
    const cancel = new AbortController()
    let running: Promise<unknown> = Promise.resolve()
    let settled = false
    const settle = (action: () => void) => {
      if (settled) return
      settled = true
      clearTimeout(opTimer)
      signal?.removeEventListener("abort", onAbort)
      session.inflight.delete(onChannelLoss)
      action()
    }
    /** Cancel `fn`, then reject once it has stopped (or the grace period ran out). */
    const fail = (err: Error) => {
      if (settled) return
      settle(() => {
        cancel.abort(err)
        let grace: ReturnType<typeof setTimeout> | undefined
        const stopped = new Promise<void>((done) => {
          grace = setTimeout(done, SFTP_CANCEL_GRACE_MS)
          running.then(() => done(), () => done())
        })
        void stopped.then(() => {
          clearTimeout(grace)
          reject(err)
        })
      })
    }
    const onChannelLoss = (err: Error) => fail(err)
    session.inflight.add(onChannelLoss)
    const opTimer = setTimeout(() => {
      fail(new SSHTransportError(`SFTP operation timed out after ${timeoutMs}ms`))
      // The channel (or sftp-server) may be wedged: let its other calls finish,
      // but route new ones to a fresh channel.
      pool.retireSftp(session)
    }, timeoutMs)
    const onAbort = () => fail(abortError(signal, "file operation"))
    signal?.addEventListener("abort", onAbort, { once: true })

    running = Promise.resolve()
      .then(() => fn(session.sftp, cancel.signal))
      .then(
        (value) => settle(() => resolve(value)),
        (e) => settle(() => reject(e))
      )
  })
}

async function execOnPool(
  pool: ConnectionPool,
  command: string,
  options: PoolExecOptions
): Promise<PoolExecResult> {
  let transportRetries = 0
  let refusals = 0

  for (;;) {
    if (options.signal?.aborted) throw abortError(options.signal, "command")
    const slot = await pool.acquireSlot({
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.acquireTimeout !== undefined ? { timeoutMs: options.acquireTimeout } : {}),
    })
    let channelOpened = false
    try {
      return await execOnClient(slot.conn.client, command, {
        ...options,
        onChannelOpen: () => {
          channelOpened = true
        },
      })
    } catch (err) {
      const error = err as Error
      // A refused channel never ran the command: retry on another slot.
      if (!channelOpened && isChannelOpenRefusal(error)) {
        if (!pool.noteRefusal(slot, error)) {
          throw new SSHTransportError(`server refused to open an SSH channel: ${error.message}`, { cause: error })
        }
        if (++refusals < MAX_CHANNEL_REFUSALS) continue
        throw error
      }
      if (isConnectionError(error)) {
        console.log(`[SSHPool] Connection error on attempt ${transportRetries + 1}: ${error.message}`)
        // Failing before any channel opened means the connection itself is
        // gone (a mid-command drop is handled by the connection's close event,
        // without disturbing the other channels it carries).
        if (!channelOpened) pool.evict(slot.conn, error)
        // Only retry when the command provably never started: re-running a
        // non-idempotent command after a mid-command drop is not safe.
        if (transportRetries === 0 && !channelOpened && !options.signal?.aborted) {
          transportRetries++
          await new Promise((r) => setTimeout(r, RETRY_DELAY_MS))
          continue
        }
      }
      throw error
    } finally {
      pool.releaseSlot(slot)
    }
  }
}

/** Collects at most `max` bytes, keeping the head; later bytes are discarded. */
class CappedBuffer {
  private chunks: Buffer[] = []
  private bytes = 0
  truncated = false
  constructor(private readonly max: number) {}
  push(data: Buffer): void {
    if (this.bytes >= this.max) {
      if (data.length > 0) this.truncated = true
      return
    }
    const room = this.max - this.bytes
    if (data.length > room) {
      this.chunks.push(data.subarray(0, room))
      this.bytes = this.max
      this.truncated = true
      return
    }
    this.chunks.push(data)
    this.bytes += data.length
  }
  decode(decode: ((buf: Buffer) => string) | undefined): string {
    if (this.chunks.length === 0) return ""
    const joined = Buffer.concat(this.chunks)
    return decode ? decode(joined) : joined.toString("utf-8")
  }
}

/**
 * Send an SSH `signal` channel request. ssh2's `Channel.signal()` refuses once
 * our side has sent EOF (we close stdin right after exec), but the protocol
 * allows channel requests until the channel is closed, so fall back to the
 * protocol layer in that state.
 */
function sendSignal(stream: ClientChannel, name: "TERM" | "KILL"): void {
  try {
    const s = stream as unknown as {
      writable: boolean
      outgoing?: { id: number; state: string }
      _client?: { _protocol?: { signal(id: number, name: string): void } }
    }
    if (s.writable && s.outgoing?.state === "open") {
      stream.signal(name)
    } else if (s.outgoing && (s.outgoing.state === "open" || s.outgoing.state === "eof")) {
      s._client?._protocol?.signal(s.outgoing.id, name)
    }
  } catch {
    /* best effort */
  }
}

function signalExitCode(signal: string): number {
  const num = (os.constants.signals as Record<string, number | undefined>)[signal]
  return typeof num === "number" ? 128 + num : 255
}

function execOnClient(
  client: Client,
  command: string,
  options: PoolExecOptions & { onChannelOpen?: () => void }
): Promise<PoolExecResult> {
  const { decode, signal } = options
  const timeoutMs =
    options.timeout !== undefined && Number.isFinite(options.timeout) && options.timeout > 0
      ? options.timeout
      : DEFAULT_EXEC_TIMEOUT_MS
  const maxBytes =
    options.maxOutputBytes !== undefined && Number.isFinite(options.maxOutputBytes) && options.maxOutputBytes >= 0
      ? Math.floor(options.maxOutputBytes)
      : DEFAULT_MAX_OUTPUT_BYTES
  const graceMs =
    options.killGraceMs !== undefined && Number.isFinite(options.killGraceMs) && options.killGraceMs >= 0
      ? options.killGraceMs
      : DEFAULT_KILL_GRACE_MS

  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError(signal, "command"))
      return
    }
    // Byte streams are accumulated as Buffers and decoded once, at the end, by
    // the dialect: a Windows remote mixes UTF-8 (PowerShell) with CP936 (native
    // tools), and a per-chunk toString() would corrupt both.
    const out = new CappedBuffer(maxBytes)
    const err = new CappedBuffer(maxBytes)
    let settled = false
    let stream: ClientChannel | undefined
    let terminating: "timeout" | "abort" | undefined
    let killTimer: NodeJS.Timeout | undefined

    const settle = (action: () => void) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (killTimer) clearTimeout(killTimer)
      signal?.removeEventListener("abort", onAbort)
      action()
    }

    const partial = (): PoolExecResult => {
      const truncated = out.truncated || err.truncated
      return {
        stdout: out.decode(decode),
        stderr: err.decode(decode),
        exitCode: 0,
        ...(truncated
          ? { truncated: true, stdoutTruncated: out.truncated, stderrTruncated: err.truncated }
          : {}),
      }
    }

    const finishTerminated = () => {
      if (terminating === "abort") {
        const e = abortError(signal, "command") as Error & { stdout?: string; stderr?: string }
        const p = partial()
        e.stdout = p.stdout
        e.stderr = p.stderr
        settle(() => reject(e))
      } else {
        // A timeout is reported, not thrown: `shell` must tell it apart from a
        // transport failure.
        settle(() => resolve({ ...partial(), exitCode: 124, timedOut: true, killed: true }))
      }
    }

    // Timeout/abort: TERM, a grace period, then KILL and close the channel.
    // Closing alone does not stop a process blocked in `tail -f`/`sleep`.
    const terminate = (reason: "timeout" | "abort") => {
      if (settled || terminating) return
      terminating = reason
      if (!stream) {
        finishTerminated() // the late exec callback closes the channel
        return
      }
      const s = stream
      sendSignal(s, "TERM")
      killTimer = setTimeout(() => {
        sendSignal(s, "KILL")
        try {
          s.close()
        } catch {
          /* ignore */
        }
        finishTerminated()
      }, graceMs)
    }

    const timer = setTimeout(() => terminate("timeout"), timeoutMs)
    const onAbort = () => terminate("abort")
    signal?.addEventListener("abort", onAbort, { once: true })

    const onExec = (execErr: Error | undefined, channel: ClientChannel) => {
      if (execErr) {
        settle(() => reject(execErr))
        return
      }
      if (settled) {
        // Timed out / aborted before the channel opened: never leak it.
        sendSignal(channel, "TERM")
        try {
          channel.close()
        } catch {
          /* ignore */
        }
        return
      }
      stream = channel
      options.onChannelOpen?.()

      // NOTE: `stderr` must be handled on its own line. Chaining
      // `.stderr.on("data", …).on("close", …)` attaches the channel's `close`
      // handler to *stderr* instead of the channel, so `close` never fires and
      // every remote command reports exit code 0 — silently turning failures
      // into successes.
      channel.on("data", (data: Buffer) => out.push(data))
      channel.stderr.on("data", (data: Buffer) => err.push(data))

      channel.on("close", (code: number | null | undefined, exitSignal?: string) => {
        if (terminating) {
          finishTerminated()
          return
        }
        if (typeof code === "number") {
          settle(() => resolve({ ...partial(), exitCode: code }))
        } else if (typeof exitSignal === "string" && exitSignal !== "") {
          // Killed remotely (OOM killer, SIGSEGV, someone's kill -9): never 0.
          settle(() => resolve({ ...partial(), exitCode: signalExitCode(exitSignal), signal: exitSignal }))
        } else {
          settle(() =>
            reject(
              new SSHTransportError(
                "SSH channel closed without an exit status (connection lost mid-command?)"
              )
            )
          )
        }
      })

      channel.on("error", (e: Error) => {
        settle(() => reject(e))
      })

      // Close stdin so commands that read it (sudo prompts, `cat`) see EOF and
      // fail fast instead of hanging until the timeout.
      try {
        if (options.stdin !== undefined) channel.end(options.stdin)
        else channel.end()
      } catch {
        /* ignore */
      }
    }

    try {
      client.exec(command, onExec)
    } catch (e) {
      settle(() => reject(e as Error))
    }
  })
}

export function isConnectionError(err: unknown): boolean {
  if (!(err instanceof Error)) return false
  if (err.name === "AbortError") return false
  if ((err as { transport?: unknown }).transport === true) return true
  const msg = err.message.toLowerCase()
  return (
    msg.includes("connection") ||
    msg.includes("not connected") ||
    msg.includes("socket") ||
    msg.includes("econnrefused") ||
    msg.includes("etimedout") ||
    msg.includes("enotconn") ||
    msg.includes("broken pipe") ||
    msg.includes("no response from server") ||
    msg.includes("keepalive timeout") ||
    msg.includes("network") ||
    msg.includes("disconnected")
  )
}

/** ssh2's default host-key preference, plus `ssh-rsa` (SHA-1) for CentOS 6-era servers. */
const DEFAULT_HOST_KEY_ALGORITHMS = [
  "ssh-ed25519",
  "ecdsa-sha2-nistp256",
  "ecdsa-sha2-nistp384",
  "ecdsa-sha2-nistp521",
  "rsa-sha2-512",
  "rsa-sha2-256",
  "ssh-rsa",
]

/** OpenSSH pattern (`*`, `?`) → anchored RegExp. */
function algorithmPattern(pattern: string): RegExp {
  const source = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")
  return new RegExp(`^${source}$`)
}

/**
 * ssh2 `algorithms` config from OpenSSH `-o HostKeyAlgorithms=…`, with
 * OpenSSH's semantics: the first occurrence wins (keyword case-insensitive),
 * and the value is a comma-separated list that replaces the default, or with
 * a leading `+` is appended to it, `-` is removed from it (wildcards allowed)
 * or `^` is moved to its front.
 */
export function buildAlgorithms(extraOptions: readonly string[]): { serverHostKey: string[] } {
  const raw = parseSshOptions(extraOptions).get("hostkeyalgorithms")
  const defaults = DEFAULT_HOST_KEY_ALGORITHMS.slice()
  if (raw === undefined || raw.trim() === "") return { serverHostKey: defaults }

  const op = /^[+\-^]/.test(raw) ? raw[0] : ""
  const list = (op ? raw.slice(1) : raw)
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s !== "")
  let result: string[]
  switch (op) {
    case "+":
      result = [...defaults, ...list.filter((a) => !defaults.includes(a))]
      break
    case "-": {
      const patterns = list.map(algorithmPattern)
      result = defaults.filter((a) => !patterns.some((p) => p.test(a)))
      break
    }
    case "^":
      result = [...list, ...defaults.filter((a) => !list.includes(a))]
      break
    default:
      result = list
  }
  result = result.filter((a, i) => result.indexOf(a) === i)
  if (result.length === 0) {
    console.warn(`[SSHPool] HostKeyAlgorithms=${raw} leaves no algorithm; using the defaults`)
    return { serverHostKey: defaults }
  }
  return { serverHostKey: result }
}

/* -------------------------------------------------------------------------- */
/* shared, ref-counted pools                                                  */
/* -------------------------------------------------------------------------- */

interface SharedEntry {
  pool: Promise<SSHPool>
  refs: number
}

const sharedPools = new Map<string, SharedEntry>()

/**
 * Identity of a transport: two configs with the same key may share one pool.
 * Covers the endpoint, user, credentials (a SHA-256 digest, so no secret is
 * kept in the key), the agent socket in effect, every `-o` option (host-key
 * checking, known_hosts files, algorithms, keepalives) and the pool limits.
 */
export function sharedPoolKey(config: RemoteConfig, env: NodeJS.ProcessEnv = process.env): string {
  const identity = {
    host: config.host,
    port: config.port,
    user: config.user,
    identity: config.identity ?? null,
    password: config.password ?? null,
    agentSocket: config.identity || config.password ? null : (config.agentSocket ?? env["SSH_AUTH_SOCK"] ?? null),
    extraOptions: config.extraOptions ?? [],
    pool: config.pool ? { command: config.pool.command, file: config.pool.file } : null,
  }
  const digest = createHash("sha256").update(JSON.stringify(identity)).digest("hex")
  return `${config.user}@${config.host}:${config.port}#${digest.slice(0, 32)}`
}

/**
 * Share one pool between every user of the same `key` (see `sharedPoolKey`).
 * The first caller's `factory` creates it; each caller gets its own handle
 * whose `close()` drops that caller's reference (idempotently), and the pool
 * itself closes when the last handle is closed. A failed `factory` is not
 * cached: every caller waiting on it gets the error, the next one retries.
 */
export async function acquireSharedPool(key: string, factory: () => Promise<SSHPool>): Promise<SSHPool> {
  let entry = sharedPools.get(key)
  if (!entry) {
    const created: SharedEntry = { pool: factory(), refs: 0 }
    entry = created
    sharedPools.set(key, created)
    created.pool.catch(() => {
      if (sharedPools.get(key) === created) sharedPools.delete(key)
    })
  }
  const current = entry
  current.refs++
  let pool: SSHPool
  try {
    pool = await current.pool
  } catch (err) {
    current.refs--
    throw err
  }

  let released = false
  const release = async (): Promise<void> => {
    if (released) return
    released = true
    current.refs--
    if (current.refs <= 0) {
      if (sharedPools.get(key) === current) sharedPools.delete(key)
      await pool.close()
    }
  }
  return {
    exec(command, options) {
      if (released) return Promise.reject(new Error("Connection pool closed"))
      return pool.exec(command, options)
    },
    withSftp(fn, options) {
      if (released) return Promise.reject(new Error("Connection pool closed"))
      return pool.withSftp(fn, options)
    },
    link: () => pool.link(),
    close: release,
  }
}

/** Number of live references to the shared pool `key` (0 when none); for tests and status. */
export function sharedPoolRefs(key: string): number {
  return sharedPools.get(key)?.refs ?? 0
}
