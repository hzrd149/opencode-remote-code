/**
 * Proxy transports for the target SSH connection: `ProxyJump` (chained ssh2
 * clients with `forwardOut()`) and `ProxyCommand` (a local helper process whose
 * stdio becomes the socket). Both yield a duplex stream that ssh2 receives as
 * `sock`; everything stays local and the remote needs nothing beyond sshd.
 *
 * Every hop verifies its own host key against known_hosts using the hop's
 * host and port, exactly like the target. Agent forwarding is never enabled.
 */
import { spawn, type ChildProcess } from "node:child_process"
import { Duplex } from "node:stream"
import { Client } from "ssh2"

import type { RemoteConfig, SSHHop } from "./config.js"
import { createHostVerifier } from "./known-hosts.js"
import { createLogger } from "./log.js"
import { agentAuthenticationError, resolveSSHAuth } from "./ssh-auth.js"
import { resolveConnectSettings } from "./ssh-options.js"
import { buildAlgorithms } from "./ssh-pool.js"

export interface ProxyHandle {
  /** The stream to hand to ssh2 as `sock` (rejects if the proxy cannot be set up). */
  sock: Promise<Duplex>
  /** Tear everything down (idempotent): hop clients, the helper process. */
  close(): void
}

/** Does this target need a proxy transport at all? */
export function usesProxy(config: RemoteConfig): boolean {
  return (config.proxyJump?.length ?? 0) > 0 || config.proxyCommand !== undefined
}

/** Start the proxy for one target connection, or `undefined` for a direct TCP connection. */
export function openProxy(config: RemoteConfig): ProxyHandle | undefined {
  if (config.proxyCommand !== undefined) return openProxyCommand(config)
  if (config.proxyJump !== undefined && config.proxyJump.length > 0) return openJumpChain(config, config.proxyJump)
  return undefined
}

/* -------------------------------------------------------------------------- */
/* ProxyJump                                                                  */
/* -------------------------------------------------------------------------- */

function hopName(hop: { host: string; port: number }): string {
  return hop.port === 22 ? hop.host : `${hop.host}:${hop.port}`
}

function openJumpChain(config: RemoteConfig, hops: SSHHop[]): ProxyHandle {
  const clients: Client[] = []
  let closed = false
  const close = () => {
    if (closed) return
    closed = true
    for (const client of clients.reverse()) {
      try {
        client.end()
      } catch {
        /* ignore */
      }
      const timer = setTimeout(() => {
        try {
          client.destroy()
        } catch {
          /* ignore */
        }
      }, 1_000)
      timer.unref?.()
    }
  }

  const sock = (async () => {
    let previous: Duplex | undefined
    for (let i = 0; i < hops.length; i++) {
      if (closed) throw new Error("Connection pool closed")
      const hop = hops[i] as SSHHop
      const client = await connectHop(hop, previous, clients)
      if (closed) {
        client.destroy()
        throw new Error("Connection pool closed")
      }
      const next = i + 1 < hops.length ? (hops[i + 1] as SSHHop) : { host: config.host, port: config.port }
      previous = await new Promise<Duplex>((resolve, reject) => {
        client.forwardOut("127.0.0.1", 0, next.host, next.port, (err, stream) => {
          if (err) {
            reject(new Error(
              `Remote Code: jump host ${hopName(hop)} could not open a connection to ${hopName(next)}: ${err.message}. ` +
                `Check that the jump host allows TCP forwarding (AllowTcpForwarding) and can reach the next host.`,
              { cause: err }
            ))
          } else resolve(stream as unknown as Duplex)
        })
      })
    }
    return previous as Duplex
  })()
  sock.catch(() => close())
  return { sock, close }
}

function connectHop(hop: SSHHop, sock: Duplex | undefined, clients: Client[]): Promise<Client> {
  const settings = resolveConnectSettings(hop.extraOptions)
  const auth = resolveSSHAuth({
    identityFiles: hop.identityFiles,
    ...(hop.identitiesOnly !== undefined ? { identitiesOnly: hop.identitiesOnly } : {}),
    ...(hop.agentSocket !== undefined ? { agentSocket: hop.agentSocket } : {}),
    ...(hop.agentDisabled ? { agentDisabled: true } : {}),
    user: hop.user,
  })
  const verifier = createHostVerifier(settings.hostKeyPolicy, hop.host, hop.port)
  return new Promise((resolve, reject) => {
    const client = new Client()
    clients.push(client)
    let settled = false
    const fail = (err: Error) => {
      if (settled) return
      settled = true
      try {
        client.destroy()
      } catch {
        /* ignore */
      }
      reject(err)
    }
    client
      .on("ready", () => {
        if (settled) return
        settled = true
        resolve(client)
      })
      .on("error", (err: Error) => {
        const level = (err as Error & { level?: string }).level
        const base =
          verifier.failure() ??
          (auth.agent && (level === "client-authentication" || level === "agent") ? agentAuthenticationError(err) : err)
        fail(new Error(`Remote Code: jump host ${hopName(hop)}: ${base.message}`, { cause: base }))
      })
      .on("close", () => fail(new Error(`Remote Code: jump host ${hopName(hop)} closed the connection during the handshake`)))
    try {
      client.connect({
        ...auth,
        ...(sock ? { sock } : { host: hop.host, port: hop.port }),
        username: hop.user,
        readyTimeout: settings.readyTimeout,
        keepaliveInterval: settings.keepaliveInterval,
        keepaliveCountMax: settings.keepaliveCountMax,
        algorithms: buildAlgorithms(hop.extraOptions),
        hostVerifier: verifier.verify,
      } as Parameters<Client["connect"]>[0])
    } catch (err) {
      fail(err as Error)
    }
  })
}

/* -------------------------------------------------------------------------- */
/* ProxyCommand                                                               */
/* -------------------------------------------------------------------------- */

const STDERR_TAIL_BYTES = 4096

/** A child process's stdin/stdout as one duplex stream; destroying it kills the child. */
class ProcessStream extends Duplex {
  constructor(private readonly child: ChildProcess) {
    super()
    const stdout = child.stdout!
    stdout.on("data", (chunk: Buffer) => {
      if (!this.push(chunk)) stdout.pause()
    })
    stdout.on("end", () => this.push(null))
    child.stdin!.on("error", (err) => this.destroy(err))
  }

  override _read(): void {
    this.child.stdout?.resume()
  }

  override _write(chunk: Buffer, _encoding: BufferEncoding, cb: (err?: Error | null) => void): void {
    const stdin = this.child.stdin
    if (!stdin || stdin.destroyed) return cb(new Error("ProxyCommand stdin closed"))
    stdin.write(chunk, (err) => cb(err ?? null))
  }

  override _final(cb: (err?: Error | null) => void): void {
    this.child.stdin?.end()
    cb()
  }

  override _destroy(err: Error | null, cb: (err?: Error | null) => void): void {
    killChild(this.child)
    cb(err)
  }
}

function killChild(child: ChildProcess): void {
  if (child.exitCode !== null || child.signalCode !== null) return
  try {
    child.kill("SIGTERM")
  } catch {
    /* ignore */
  }
  const timer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill("SIGKILL")
      } catch {
        /* ignore */
      }
    }
  }, 2_000)
  timer.unref?.()
}

function openProxyCommand(config: RemoteConfig): ProxyHandle {
  const logger = createLogger(config.debug, config.logTag)
  const command = config.proxyCommand as string
  let child: ChildProcess | undefined
  let stream: ProcessStream | undefined
  let closed = false

  const close = () => {
    if (closed) return
    closed = true
    if (stream) stream.destroy()
    else if (child) killChild(child)
  }

  const sock = new Promise<Duplex>((resolve, reject) => {
    try {
      // The local shell runs the command, as OpenSSH does (`exec` avoids an
      // extra process on POSIX). It is the user's own configuration.
      child = spawn(process.platform === "win32" ? command : `exec ${command}`, {
        shell: true,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      })
    } catch (err) {
      reject(new Error(`Remote Code: could not start the ProxyCommand: ${(err as Error).message}`))
      return
    }
    const proc = child
    let stderrTail = ""
    proc.stderr?.on("data", (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString("utf8")).slice(-STDERR_TAIL_BYTES)
      // Diagnostics only, and only in the debug log; the proxy's own output.
      void logger.log(`ProxyCommand stderr: ${chunk.toString("utf8").trimEnd()}`)
    })
    let started = false
    proc.once("spawn", () => {
      started = true
      void logger.log("ProxyCommand started")
      stream = new ProcessStream(proc)
      if (closed) stream.destroy()
      resolve(stream)
    })
    proc.once("error", (err) => {
      if (!started) reject(new Error(`Remote Code: could not start the ProxyCommand: ${err.message}`))
      else stream?.destroy(err)
    })
    proc.once("exit", (code, signal) => {
      void logger.log(`ProxyCommand exited (code=${code ?? "null"} signal=${signal ?? "none"})`)
      if (!closed && stream && !stream.destroyed) {
        stream.destroy(new Error(
          `Remote Code: the ProxyCommand exited (${signal ? `signal ${signal}` : `code ${code}`})` +
            `${stderrTail.trim() ? "; enable the debug option to see its stderr in the debug log" : ""}.`
        ))
      }
    })
  })
  sock.catch(() => close())
  return { sock, close }
}
