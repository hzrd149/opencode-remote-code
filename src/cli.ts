import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { mkdir } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { OpenCode } from "@opencode/client"
import { Service, type Endpoint } from "@opencode/client/service"
import { RemoteRuntime, type RuntimeStatus, type RuntimeTarget } from "./rpc.js"
import { parseArguments, type Arguments } from "./target-arguments.js"
export { parseArguments, type Arguments } from "./target-arguments.js"

/** Win32-OpenSSH's ssh-agent service listens here; ssh.exe uses it when SSH_AUTH_SOCK is unset. */
export const WINDOWS_AGENT_PIPE = "\\\\.\\pipe\\openssh-ssh-agent"

export const HELP = `Usage: remote-opencode [user@]host [options]

  --workdir PATH    Remote directory (default: login home)
  --user USER       SSH user (default: local OS user)
  --port PORT       SSH port (default: 22)
  --key PATH        Local private key instead of the calling terminal's SSH agent
  --agent-socket PATH  Explicit local SSH agent socket (default: SSH_AUTH_SOCK;
                    on Windows, the OpenSSH agent pipe when SSH_AUTH_SOCK is unset)
  --session ID      Reattach to (or reconnect) an existing session for this target
  --help           Show this help

Requires OpenCode V2 on PATH (or OPENCODE_BIN) and the plugin registered with
options.runtime=true.
~/.ssh/config Host entries apply (HostName, ProxyJump, IdentityFile, ...), but the
user and port always come from these arguments and their defaults.
The engine and credentials stay local. No remote OpenCode server is required.
`

/** Hash-only normalization: trailing separators do not name a different directory. */
function normalizeWorkdir(workdir: string): string {
  const trimmed = workdir.replace(/[\\/]+$/, "")
  if (!trimmed) return workdir ? "/" : workdir
  return /^[A-Za-z]:$/.test(trimmed) ? `${trimmed}/` : trimmed
}

export function sessionDirectory(options: Arguments, home = os.homedir()): string {
  // Hostnames are case-insensitive; keep one directory (and session list) per target.
  const host = options.host.toLowerCase()
  const hash = createHash("sha256").update(JSON.stringify([host, options.port, options.user, normalizeWorkdir(options.workdir)])).digest("hex").slice(0, 20)
  const slug = host.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 48)
  return path.join(home, ".opencode", "remote-sessions", `${slug}-${hash}`)
}

/** Agent sockets are local paths, never send them to an arbitrary HTTP server. */
export function assertLocalEndpoint(endpoint: Endpoint): void {
  const url = new URL(endpoint.url)
  if (url.protocol !== "http:" || !["127.0.0.1", "[::1]", "localhost"].includes(url.hostname) || url.username || url.password) {
    throw new Error("Remote CLI requires the local OpenCode background service on loopback")
  }
  if (endpoint.auth && endpoint.auth.username !== "opencode") throw new Error("Unsupported local service authentication username")
}

function expandHome(value: string, home: string): string {
  if (value === "~") return home
  return value.startsWith("~/") || value.startsWith("~\\") ? path.join(home, value.slice(2)) : value
}

/** Windows environment names are case-insensitive, but copied env objects are not. */
function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const key = Object.keys(env).find(candidate => candidate.toUpperCase() === name)
  return key === undefined ? undefined : env[key]
}

/** PATH/PATHEXT lookup: Node's own spawn lookup only finds .exe/.com, never npm's .cmd shims. */
function resolveWindowsCommand(command: string, env: NodeJS.ProcessEnv, exists: (file: string) => boolean): string | undefined {
  const extensions = (envValue(env, "PATHEXT") || ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean)
  const withExtension = (base: string) => [
    ...(extensions.some(ext => base.toLowerCase().endsWith(ext.toLowerCase())) ? [base] : []),
    ...extensions.map(ext => base + ext),
  ]
  if (/[\\/]/.test(command)) return withExtension(command).find(exists)
  for (const dir of (envValue(env, "PATH") ?? "").split(";")) {
    if (!dir.trim()) continue
    const found = withExtension(path.win32.join(dir.replace(/^"|"$/g, ""), command)).find(exists)
    if (found) return found
  }
  return undefined
}

export interface SpawnSpec { command: string; args: string[]; verbatim: boolean }

/**
 * How to start the OpenCode CLI without a shell parsing our arguments.
 * Windows .cmd/.bat shims cannot be spawned directly; they run through
 * `cmd.exe /d /s /c` with every argument double-quoted. Arguments containing
 * characters cmd.exe expands even inside quotes are refused instead of escaped.
 */
export function opencodeCommand(args: string[], env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform,
  exists: (file: string) => boolean = existsSync): SpawnSpec {
  const bin = env.OPENCODE_BIN?.trim() || "opencode"
  if (platform !== "win32") return { command: bin, args, verbatim: false }
  const resolved = resolveWindowsCommand(bin, env, exists) ?? bin
  if (!/\.(cmd|bat)$/i.test(resolved)) return { command: resolved, args, verbatim: false }
  const words = [resolved, ...args]
  const unsafe = words.find(word => /["%!^\r\n]/.test(word))
  if (unsafe !== undefined) {
    throw new Error(`Cannot pass ${JSON.stringify(unsafe)} safely through ${path.win32.basename(resolved)}; set OPENCODE_BIN to an opencode executable`)
  }
  // Double trailing backslashes so they do not escape the closing quote.
  const line = words.map(word => `"${word.replace(/(\\+)$/, "$1$1")}"`).join(" ")
  return { command: envValue(env, "COMSPEC") || "cmd.exe", args: ["/d", "/s", "/c", `"${line}"`], verbatim: true }
}

export async function attach(endpoint: Endpoint, directory: string, sessionID: string, env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform): Promise<number> {
  // --server pins the same service used for RPC, even if CLI service settings differ.
  // V2's explicit-server authentication reads OPENCODE_PASSWORD (username opencode).
  const childEnv = { ...env }
  delete childEnv.OPENCODE_PASSWORD
  if (endpoint.auth) childEnv.OPENCODE_PASSWORD = endpoint.auth.password
  const spec = opencodeCommand([directory, "--server", endpoint.url, "--session", sessionID], childEnv, platform)
  return new Promise((resolve, reject) => {
    // The TUI owns the terminal while it runs: Ctrl+C belongs to it, and this
    // launcher must outlive it rather than exit and leave the TTY in raw mode.
    const ignore = () => {}
    let child: ReturnType<typeof spawn> | undefined
    const forward = (signal: NodeJS.Signals) => { child?.kill(signal) }
    const listeners: [NodeJS.Signals, (signal: NodeJS.Signals) => void][] = [["SIGINT", ignore], ["SIGTERM", forward], ["SIGHUP", forward]]
    const release = () => { for (const [signal, listener] of listeners) process.removeListener(signal, listener) }
    for (const [signal, listener] of listeners) process.on(signal, listener)
    try {
      child = spawn(spec.command, spec.args, {
        cwd: directory, env: childEnv, stdio: "inherit", shell: false, windowsVerbatimArguments: spec.verbatim,
      })
    } catch (error) { release(); reject(error); return }
    child.once("error", error => { release(); reject(error) })
    child.once("exit", (code, signal) => {
      release()
      resolve(code ?? (signal ? 128 + (os.constants.signals[signal] ?? 0) : 1))
    })
  })
}

/** Message plus its `cause` chain, for terminal output. */
export function describeError(error: unknown): string {
  const messages: string[] = []
  let current = error
  for (let depth = 0; current !== undefined && current !== null && depth < 4; depth++) {
    const message = typeof current === "object" && "message" in current && typeof current.message === "string"
      ? current.message : typeof current === "string" ? current : undefined
    if (message && !messages.includes(message)) messages.push(message)
    current = typeof current === "object" && "cause" in current ? current.cause : undefined
  }
  return messages.length ? messages.join("\n  caused by: ") : "Launch failed"
}

function isAbsoluteRemote(workdir: string): boolean {
  return workdir.startsWith("/") || /^[A-Za-z]:[\\/]/.test(workdir)
}

/** True when a connected runtime already points at the target this launcher would connect. */
function sameTarget(status: RuntimeStatus, options: Arguments): boolean {
  // A target given as an ssh-config alias reports its resolved HostName as host.
  const wanted = options.host.toLowerCase()
  if (status.host?.toLowerCase() !== wanted && status.alias?.toLowerCase() !== wanted) return false
  if (status.port !== options.port || status.user !== options.user) return false
  // `~`-relative workdirs resolve remotely; the session directory already pins them.
  if (!isAbsoluteRemote(options.workdir)) return true
  const normalize = (value: string) => normalizeWorkdir(value.replace(/\\/g, "/"))
  return status.workdir !== undefined && normalize(status.workdir) === normalize(options.workdir)
}

interface Dependencies {
  ensure: () => Promise<Endpoint>
  attach: typeof attach
  env: NodeJS.ProcessEnv
  home: string
  platform: NodeJS.Platform
  directory: typeof sessionDirectory
  report: (text: string) => void
}

export async function runCLI(args: string[], overrides: Partial<Dependencies> = {}): Promise<number> {
  const options = parseArguments(args)
  const deps: Dependencies = { ensure: () => Service.ensure(), attach, env: process.env, platform: process.platform,
    home: os.homedir(), directory: sessionDirectory, report: text => console.error(text), ...overrides }
  if (!options) { deps.report(HELP); return 0 }
  const target: RuntimeTarget = { host: options.host, user: options.user, port: options.port, workdir: options.workdir }
  if (options.key) target.key = path.resolve(expandHome(options.key, deps.home))
  else {
    const inherited = deps.env.SSH_AUTH_SOCK?.trim() ? deps.env.SSH_AUTH_SOCK : undefined
    const socket = options.agentSocket !== undefined ? expandHome(options.agentSocket, deps.home)
      : inherited ?? (deps.platform === "win32" ? WINDOWS_AGENT_PIPE : undefined)
    if (!socket?.trim() || socket.includes("\0")) throw new Error("No SSH_AUTH_SOCK in this terminal; start/unlock an SSH agent or use --key")
    target.agentSocket = socket
  }
  const endpoint = await deps.ensure()
  assertLocalEndpoint(endpoint)
  const client = OpenCode.make({ baseUrl: endpoint.url, headers: Service.headers(endpoint) })
  const directory = deps.directory(options, deps.home)
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const location = { directory }
  const created = !options.sessionID
  const session = options.sessionID
    ? await client.session.get({ sessionID: options.sessionID })
    : await client.session.create({ location })
  try {
    if (path.resolve(session.location.directory) !== directory) throw new Error("Session belongs to another local target directory")
    const remote = client.rpc(RemoteRuntime)
    let status: RuntimeStatus
    try {
      // V2 initializes session plugins lazily, and bare RPC/list requests do not
      // load them; a session command does. `/remote status` would queue a
      // "Remote Code: {...}" synthetic message into the transcript, so wake the
      // plugin with an action it rejects before writing anything. Its outcome is
      // irrelevant: the status RPC below decides whether the runtime is present.
      await client.session.command({ sessionID: session.id, name: "remote", text: "wake" }).catch(() => {})
      status = await remote.status({ sessionID: session.id }, { location }) as RuntimeStatus
    } catch (cause) {
      throw new Error("Remote runtime unavailable. Register opencode-remote-code with options: { runtime: true } for the launcher directory (see README). No TUI was opened.", { cause })
    }
    if (status.phase === "connecting") {
      throw new Error("Session is still connecting. Wait for it, or use /remote disconnect in that session before reconnecting with --session.")
    }
    if (status.phase === "connected") {
      if (!sameTarget(status, options)) {
        throw new Error(`Session is connected to ${status.user}@${status.host}:${status.port} ${status.workdir ?? ""}. Use /remote disconnect in that session before reconnecting with --session.`)
      }
      deps.report(`Remote already connected. Session: ${session.id}`)
    } else {
      // Never disconnect on failure or TUI exit: disconnect explicitly enables local tools.
      // The runtime persists a fail-closed marker, so service restarts require reconnect.
      const result = await remote.connect({ sessionID: session.id, target }, { location }) as { phase?: string }
      if (result.phase !== "connected") throw new Error("Remote connection was not confirmed; no TUI was opened")
      deps.report(`Remote connected. Session: ${session.id}`)
    }
  } catch (error) {
    // A session this launcher just created is empty: do not leave it behind as a
    // failed, fail-closed session in the target directory.
    if (created) await client.session.remove({ sessionID: session.id }).catch(() => {})
    throw error
  }
  return deps.attach(endpoint, directory, session.id, deps.env)
}
