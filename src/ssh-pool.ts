import os from "node:os"
import { Client, type ClientChannel, type SFTPWrapper } from "ssh2"
import type { RemoteConfig } from "./config.js"
import { createHostVerifier } from "./known-hosts.js"
import { resolveSSHAuth, agentAuthenticationError } from "./ssh-auth.js"
import { resolveConnectSettings, type ConnectSettings } from "./ssh-options.js"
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
  /** Abort the command (or the wait for a free connection). Rejects with an `AbortError`. */
  signal?: AbortSignal
  /** Per-stream byte cap (stdout and stderr separately). Default 10 MiB. */
  maxOutputBytes?: number
  /** Delay between TERM and KILL on timeout/abort. Default 2 s. */
  killGraceMs?: number
  /** Bytes for the command's stdin; stdin is closed (EOF) right after exec either way. */
  stdin?: string | Buffer
  /** Max wait for a free pooled connection. Default 120 s. */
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
  /** Whole-call timeout in ms (default 5 min); on expiry the connection is evicted. */
  timeout?: number
  signal?: AbortSignal
  /** Retry once on a fresh connection after a transport failure (only for read-only `fn`). */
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
   * Run `fn` with an SFTP session on a pooled connection. Channel errors and
   * unexpected closes reject (never crash the process) and evict the
   * connection; the call is bounded by `options.timeout`.
   */
  withSftp<T>(fn: (sftp: SFTPWrapper) => Promise<T>, options?: SftpOptions): Promise<T>
  close(): Promise<void>
}

export const DEFAULT_EXEC_TIMEOUT_MS = 120_000
export const DEFAULT_MAX_OUTPUT_BYTES = 10 * 1024 * 1024
export const DEFAULT_KILL_GRACE_MS = 2_000
export const DEFAULT_ACQUIRE_TIMEOUT_MS = 120_000
export const DEFAULT_SFTP_TIMEOUT_MS = 300_000
const SFTP_OPEN_TIMEOUT_MS = 30_000

/**
 * The periodic tick only refills the pool. Dead connections are detected by
 * SSH protocol keepalives (`ServerAliveInterval`/`ServerAliveCountMax`) and by
 * failing operations, never by exec probes that race with real work and trip
 * over login-shell noise.
 */
const HEALTH_CHECK_INTERVAL_MS = 30_000
const RETRY_DELAY_MS = 500
/** Base delay for replacement-connection retries: 5s, 10s, 20s, ... */
const CONNECTION_RETRY_DELAY_MS = 5_000
/** Hard cap on attempts per replenish() call. Never loop forever. */
const REPLENISH_MAX_ATTEMPTS = 3
const REPLENISH_MAX_DELAY_MS = 60_000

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

type PoolStatus = "connecting" | "ready" | "failed" | "closed"

interface QueueEntry {
  resolve: (client: Client) => void
  reject: (err: Error) => void
}

interface PendingConnect {
  cancel: () => void
}

function destroyClient(client: Client): void {
  try {
    client.destroy()
  } catch {
    /* ignore */
  }
}

export class ConnectionPool {
  private clients: Client[] = []
  private busy = new Set<Client>()
  private queue: QueueEntry[] = []
  private healthTimer?: NodeJS.Timeout
  private healthRunning = false
  private status: PoolStatus = "connecting"
  private replenishing = false
  private pendingConnects = new Set<PendingConnect>()
  private retrySleepTimer?: NodeJS.Timeout
  private cancelRetrySleep?: () => void
  private readonly settings: ConnectSettings
  ready: Promise<void>

  constructor(
    private config: RemoteConfig,
    private size: number,
    private staggerMs: number = 0
  ) {
    this.size = Math.max(1, Math.floor(size))
    this.settings = resolveConnectSettings(config.extraOptions ?? [])
    this.ready = this.init()
    // Avoid an unhandled-rejection warning while still letting callers await
    // the original (rejecting) promise.
    this.ready.catch(() => {})
  }

  private isClosed(): boolean {
    return this.status === "closed"
  }

  private async init(): Promise<void> {
    try {
      // Sequential creation with optional stagger to avoid overwhelming legacy SSH servers
      for (let i = 0; i < this.size; i++) {
        if (this.isClosed()) throw new Error("Connection pool closed")
        await this.createClient()
        if (this.staggerMs > 0 && i < this.size - 1) {
          await this.sleep(this.staggerMs)
          if (this.isClosed()) throw new Error("Connection pool closed")
        }
      }
    } catch (err) {
      // Do not leave half-open sockets behind when startup fails part-way.
      this.discardClients()
      if (!this.isClosed()) this.status = "failed"
      this.stopHealthCheck()
      throw err
    }

    if (this.isClosed()) {
      this.discardClients()
      throw new Error("Connection pool closed")
    }
    this.status = "ready"
    this.startHealthCheck()
  }

  private async createClient(): Promise<void> {
    if (this.isClosed()) {
      return Promise.reject(new Error("Connection pool closed"))
    }
    const settings = this.settings
    const createTimeoutMs = settings.readyTimeout + 10_000
    // Resolve before allocating timers/sockets so unavailable credentials cannot
    // leak a pending connection. Both exec and SFTP use this same auth path.
    const auth = resolveSSHAuth(this.config)
    const verifier = createHostVerifier(settings.hostKeyPolicy, this.config.host, this.config.port)
    return new Promise((resolve, reject) => {
      const client = new Client()
      let resolved = false
      const fail = (err: Error) => {
        if (resolved) return
        resolved = true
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
          this.clients.push(client)
          resolve()
          // Hand the new connection to anyone already waiting for one.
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
          } else {
            this.removeClient(client)
            destroyClient(client)
          }
        })
        .on("close", () => {
          fail(new SSHTransportError("SSH connection closed during handshake"))
          this.removeClient(client)
          if (!this.isClosed() && this.queue.length > 0) this.replenish().catch(() => {})
          this.processQueue()
        })

      try {
        client.connect(connConfig as Parameters<Client["connect"]>[0])
      } catch (err) {
        fail(err as Error)
      }
    })
  }

  private removeClient(client: Client): void {
    this.clients = this.clients.filter((c) => c !== client)
    this.busy.delete(client)
  }

  private processQueue(): void {
    while (this.queue.length > 0) {
      if (this.isClosed()) {
        this.rejectQueue(new Error("Connection pool closed"))
        return
      }
      const free = this.clients.find((c) => !this.busy.has(c))
      if (!free) break
      const next = this.queue.shift()
      if (next) {
        this.busy.add(free)
        next.resolve(free)
      }
    }
  }

  private rejectQueue(err: Error): void {
    const queued = this.queue
    this.queue = []
    for (const entry of queued) {
      entry.reject(err)
    }
  }

  private startHealthCheck(): void {
    if (this.status !== "ready" || this.healthTimer) return
    this.healthTimer = setInterval(() => {
      if (this.isClosed() || this.status === "failed" || this.healthRunning) return
      this.healthRunning = true
      this.replenish()
        .catch(() => {})
        .finally(() => {
          this.healthRunning = false
        })
    }, HEALTH_CHECK_INTERVAL_MS)
    this.healthTimer.unref?.()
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

  /** Live plus in-flight connections: what counts against `size`. */
  private allocated(): number {
    return this.clients.length + this.pendingConnects.size
  }

  /**
   * Try to fill the pool up to `size`.
   *
   * Bounded on purpose: at most REPLENISH_MAX_ATTEMPTS connection attempts per
   * call, with exponential backoff, and a single summary log when giving up.
   * If it gives up with no live connection, every queued waiter is rejected:
   * nothing else would ever wake them.
   */
  private async replenish(): Promise<void> {
    if (this.isClosed() || this.status === "failed") return
    if (this.replenishing) return
    if (this.allocated() >= this.size) return

    this.replenishing = true
    let failures = 0
    let lastError: Error | undefined
    try {
      while (this.allocated() < this.size && !this.isClosed()) {
        if (failures >= REPLENISH_MAX_ATTEMPTS) break

        try {
          await this.createClient()
          lastError = undefined
          continue
        } catch (err) {
          lastError = err as Error
          failures++
          if (this.isClosed()) break
          // Log only the first failure of this round; the rest is summarised.
          if (failures === 1) {
            console.error(
              `[SSHPool] Failed to create replacement connection: ${lastError.message}`
            )
          }
          if (failures >= REPLENISH_MAX_ATTEMPTS) break

          const delay = Math.min(
            CONNECTION_RETRY_DELAY_MS * 2 ** (failures - 1),
            REPLENISH_MAX_DELAY_MS
          )
          await this.sleep(delay)
        }
      }
    } finally {
      this.replenishing = false
    }

    if (lastError && failures >= REPLENISH_MAX_ATTEMPTS && !this.isClosed()) {
      console.error(
        `[SSHPool] giving up replenishing after ${failures} attempts: ${lastError.message}`
      )
      if (this.clients.length === 0) {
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

  private async replenishOne(): Promise<void> {
    if (this.isClosed() || this.status === "failed") return
    if (this.allocated() >= this.size) return
    try {
      await this.createClient()
    } catch (err) {
      if (this.isClosed()) return
      console.error(
        `[SSHPool] Failed to replace connection: ${(err as Error).message}`
      )
      // If that was the last chance for queued waiters, fall back to the
      // bounded replenish loop, which rejects them if it gives up.
      if (this.clients.length === 0 && this.queue.length > 0) this.replenish().catch(() => {})
    }
  }

  async acquire(options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<Client> {
    const { signal } = options
    if (this.isClosed()) throw new Error("Connection pool destroyed")
    if (signal?.aborted) throw abortError(signal)

    await this.ready
    if (this.isClosed()) throw new Error("Connection pool destroyed")
    if (signal?.aborted) throw abortError(signal)

    // Opportunistically replenish if pool is undersized
    if (this.allocated() < this.size) {
      this.replenish().catch(() => {})
    }

    const free = this.clients.find((c) => !this.busy.has(c))
    if (free) {
      this.busy.add(free)
      return free
    }

    const timeoutMs =
      options.timeoutMs !== undefined && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
        ? options.timeoutMs
        : DEFAULT_ACQUIRE_TIMEOUT_MS

    return new Promise<Client>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer)
        signal?.removeEventListener("abort", onAbort)
      }
      const entry: QueueEntry = {
        resolve: (client) => {
          cleanup()
          resolve(client)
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
        entry.reject(
          new Error(
            `Remote Code: timed out after ${timeoutMs}ms waiting for a free SSH session ` +
              `(${this.busy.size}/${this.clients.length} busy, ${this.size} max)`
          )
        )
      }, timeoutMs)
      const onAbort = () => {
        dequeue()
        entry.reject(abortError(signal))
      }
      signal?.addEventListener("abort", onAbort, { once: true })
      this.queue.push(entry)
    })
  }

  release(client: Client): void {
    this.busy.delete(client)
    this.processQueue()
  }

  /** Evict a problematic connection and trigger replacement. */
  evictAndReplace(client: Client): void {
    const wasLive = this.clients.includes(client)
    this.removeClient(client)
    destroyClient(client)
    if (wasLive || this.allocated() < this.size) this.replenishOne().catch(() => {})
  }

  private discardClients(): void {
    for (const client of this.clients) {
      try {
        client.end()
      } catch {
        /* ignore */
      }
      // end() waits for the server; do not let an unresponsive one keep the socket.
      const t = setTimeout(() => destroyClient(client), 1_000)
      t.unref?.()
    }
    this.clients = []
    this.busy.clear()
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
    this.discardClients()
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

export async function createSSHPool(config: RemoteConfig): Promise<SSHPool> {
  // Pool sizing is a plugin option now; the REMOTE_POOL_* env
  // vars survive only as a fallback for the legacy test harnesses.
  const commandPoolSize = poolNumber(config.pool?.command, "REMOTE_POOL_COMMAND_SIZE", 3, 1)
  const filePoolSize = poolNumber(config.pool?.file, "REMOTE_POOL_FILE_SIZE", 2, 1)
  const staggerMs = poolNumber(config.pool?.stagger, "REMOTE_POOL_STAGGER_MS", 0, 0)
  const commandPool = new ConnectionPool(config, commandPoolSize, staggerMs)
  const filePool = new ConnectionPool(config, filePoolSize, staggerMs)

  try {
    await Promise.all([commandPool.ready, filePool.ready])
  } catch (err) {
    // Startup failed: never leak the pools that did come up (sockets + timers).
    await commandPool.close().catch(() => {})
    await filePool.close().catch(() => {})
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
      return execOnPool(commandPool, shellCommand, options)
    },

    async withSftp<T>(fn: (sftp: SFTPWrapper) => Promise<T>, options: SftpOptions = {}): Promise<T> {
      const attempts = options.idempotent ? 2 : 1
      let lastError: Error | undefined
      for (let attempt = 0; attempt < attempts; attempt++) {
        const client = await filePool.acquire({
          ...(options.signal ? { signal: options.signal } : {}),
          ...(options.acquireTimeout !== undefined ? { timeoutMs: options.acquireTimeout } : {}),
        })
        try {
          return await sftpOnClient(client, fn, options)
        } catch (err) {
          lastError = err as Error
          if (isConnectionError(lastError)) {
            filePool.evictAndReplace(client)
            if (attempt + 1 < attempts && !options.signal?.aborted) {
              await new Promise((r) => setTimeout(r, RETRY_DELAY_MS))
              continue
            }
          }
          throw lastError
        } finally {
          filePool.release(client)
        }
      }
      throw lastError!
    },

    async close() {
      if (closed) return
      closed = true
      await Promise.all([commandPool.close(), filePool.close()])
    },
  }
}

/**
 * One SFTP session for one `fn` call. ssh2 removes its own channel `error`
 * listener once the session is ready, so without ours a fatal SFTP error would
 * be an uncaught `'error'` event and take the whole OpenCode process down.
 */
export function sftpOnClient<T>(
  client: Client,
  fn: (sftp: SFTPWrapper) => Promise<T>,
  options: SftpOptions = {}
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
    let settled = false
    let sftp: SFTPWrapper | undefined
    const settle = (action: () => void) => {
      if (settled) return
      settled = true
      clearTimeout(openTimer)
      clearTimeout(opTimer)
      signal?.removeEventListener("abort", onAbort)
      try {
        sftp?.end()
      } catch {
        /* ignore */
      }
      action()
    }
    const openTimer = setTimeout(() => {
      settle(() => reject(new SSHTransportError(`SFTP session did not open within ${SFTP_OPEN_TIMEOUT_MS}ms`)))
    }, SFTP_OPEN_TIMEOUT_MS)
    const opTimer = setTimeout(() => {
      settle(() => reject(new SSHTransportError(`SFTP operation timed out after ${timeoutMs}ms`)))
    }, timeoutMs)
    const onAbort = () => settle(() => reject(abortError(signal, "file operation")))
    signal?.addEventListener("abort", onAbort, { once: true })

    const onSftp = (err: Error | undefined, session: SFTPWrapper) => {
      if (settled) {
        // Late session after timeout/abort: do not leak the channel.
        try {
          session?.end()
        } catch {
          /* ignore */
        }
        return
      }
      if (err) {
        settle(() => reject(err))
        return
      }
      clearTimeout(openTimer)
      sftp = session
      // Kept attached after settling, so a late error is still swallowed.
      session.on("error", (e: Error) => {
        settle(() => reject(new SSHTransportError(`SFTP channel error: ${e.message}`, { cause: e })))
      })
      session.on("close", () => {
        settle(() => reject(new SSHTransportError("SFTP channel closed unexpectedly (connection lost?)")))
      })
      Promise.resolve()
        .then(() => fn(session))
        .then(
          (value) => settle(() => resolve(value)),
          (e) => settle(() => reject(e))
        )
    }
    try {
      client.sftp(onSftp)
    } catch (err) {
      settle(() => reject(err as Error))
    }
  })
}

async function execOnPool(
  pool: ConnectionPool,
  command: string,
  options: PoolExecOptions
): Promise<PoolExecResult> {
  let lastError: Error | undefined

  for (let attempt = 0; attempt < 2; attempt++) {
    if (options.signal?.aborted) throw abortError(options.signal, "command")
    const client = await pool.acquire({
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.acquireTimeout !== undefined ? { timeoutMs: options.acquireTimeout } : {}),
    })
    let channelOpened = false
    try {
      return await execOnClient(client, command, {
        ...options,
        onChannelOpen: () => {
          channelOpened = true
        },
      })
    } catch (err) {
      lastError = err as Error
      if (isConnectionError(lastError)) {
        console.log(
          `[SSHPool] Connection error on attempt ${attempt + 1}: ${lastError.message}`
        )
        pool.evictAndReplace(client)
        // Only retry when the command provably never started: re-running a
        // non-idempotent command after a mid-command drop is not safe.
        if (attempt === 0 && !channelOpened && !options.signal?.aborted) {
          await new Promise((r) => setTimeout(r, RETRY_DELAY_MS))
          continue
        }
      }

      throw lastError
    } finally {
      pool.release(client)
    }
  }

  throw lastError!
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

/**
 * Build ssh2 algorithms config from OpenSSH -o options.
 * CentOS 6 and other legacy systems need ssh-rsa (SHA-1) enabled.
 */
function buildAlgorithms(extraOptions: string[]): any {
  const serverHostKey = [
    "ssh-ed25519",
    "ecdsa-sha2-nistp256",
    "ecdsa-sha2-nistp384",
    "ecdsa-sha2-nistp521",
    "rsa-sha2-512",
    "rsa-sha2-256",
    "ssh-rsa",
  ]

  // Parse HostKeyAlgorithms from extraOptions
  // Format: extraOptions = ["-o", "HostKeyAlgorithms=+ssh-rsa", ...]
  for (let i = 0; i < extraOptions.length; i++) {
    const opt = extraOptions[i]
    if (opt.startsWith("HostKeyAlgorithms=")) {
      const value = opt.slice("HostKeyAlgorithms=".length)
      if (value.startsWith("+")) {
        const algo = value.slice(1)
        if (!serverHostKey.includes(algo)) {
          serverHostKey.push(algo)
        }
      } else {
        // Replace entire list
        return { serverHostKey: value.split(",") }
      }
    }
  }

  return { serverHostKey }
}
