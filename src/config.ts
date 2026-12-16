/**
 * Plugin option parsing.
 *
 * Two ways to describe a target, and **only** these two:
 *
 *   1. the ssh string (primary, documented):
 *        { "ssh": "ssh -p 48713 -i ~/.ssh/id_rsa zhouxiaokang@frp-use.com" }
 *   2. the structured form (fallback):
 *        { "host": "frp-use.com", "port": 48713, "user": "zhouxiaokang", "key": "…" }
 *
 * V2 also read `REMOTE_*` environment variables and legacy `--remote*` argv.
 * That is gone (§9.2): V2/V3 plugins run inside a shared background service that
 * is started independently of the user's shell, so those values are invisible
 * there — keeping the fallback only ever produced "why is my env ignored?"
 * confusion. `sudoPassword` is gone too: it is POSIX-only and the plugin never
 * escalates privileges.
 *
 * Contract that the rest of the plugin relies on:
 *
 *   - `loadConfig()` returns `null` and has **no side effects** (no warnings, no
 *     files, no sockets, never throws) when neither `ssh` nor `host` is set.
 *     That is what keeps the dormant path inert.
 *   - Shape validation of the remote workdir is deliberately NOT done here: the
 *     remote platform is unknown at this point. `platform/detect.ts` owns that
 *     (drive-absolute for Windows, `/x` otherwise).
 *   - SSH features the plugin cannot emulate (port forwards, pty allocation)
 *     are **hard errors** with an actionable message, not silently ignored
 *     options (V2 ignored them, then failed mysteriously). Agent forwarding
 *     (`-A`, `ForwardAgent`) is refused with a warning: the zero-credential
 *     guarantee means no credential ever reaches the remote.
 *   - `~/.ssh/config` is honoured (see `ssh-config.ts`): host aliases,
 *     `HostName`, `User`, `Port`, `IdentityFile`, `IdentitiesOnly`,
 *     `IdentityAgent`, `ProxyJump`, `ProxyCommand` and the host-key and
 *     keepalive options. Explicit plugin options, `-o` options and ssh flags
 *     always win over it. `sshConfig: false` disables it; `sshConfig: "<file>"`
 *     (or `-F <file>`) reads another file.
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { resolveIgnore, resolveLimits, type ToolLimits } from "./limits.js"
import { parseSshOptions } from "./ssh-options.js"
import {
  defaultSshConfigFile,
  expandSshTokens,
  expandTilde,
  parseProxyJump,
  resolveSshConfig,
  sshTokens,
  type SshConfigResult,
} from "./ssh-config.js"

/** One `ProxyJump` hop, fully resolved (ssh config applied), outermost first. */
export interface SSHHop {
  host: string
  port: number
  user: string
  /** Further identity files tried for this hop (its ssh config, then the plugin key). */
  identityFiles: string[]
  identitiesOnly?: boolean
  agentSocket?: string
  agentDisabled?: boolean
  /** Host-key / keepalive options for this hop, `["-o","Key=Value",…]`. */
  extraOptions: string[]
}

export interface RemoteConfig {
  /** The raw `ssh …` string as typed by the user (for logs only). */
  sshCommand?: string
  host: string
  port: number
  user: string
  /** Identity file path (local, expanded with `~`). */
  identity?: string
  /** Identity files from ssh config, tried (with the agent) when no key/password is set. */
  identityFiles?: string[]
  /** `IdentitiesOnly yes`: only offer agent keys matching the identity files. */
  identitiesOnly?: boolean
  password?: string
  /** Private-key passphrase (plugin options / RPC only; never logged). */
  passphrase?: string
  /** Local SSH-agent endpoint; resolved by the transport, never forwarded. */
  agentSocket?: string
  /** `IdentityAgent none`: never use an SSH agent. */
  agentDisabled?: boolean
  /** The host as typed, when ssh config `HostName` replaced it. */
  hostAlias?: string
  /** Jump hosts, outermost first (`ProxyJump` / `-J`). */
  proxyJump?: SSHHop[]
  /** Local proxy command (`ProxyCommand`), tokens expanded. Run through the local shell. */
  proxyCommand?: string
  /** OpenSSH options we could map onto ssh2, as `["-o","Key=Value", …]`. */
  extraOptions: string[]
  /** Remote workdir. Optional: when absent the plugin uses the login home. */
  workdir?: string
  /** "auto" probes the remote over SFTP (DESIGN §6.4). */
  platform: "auto" | "posix" | "windows"
  /** Explicit shell preference, e.g. "pwsh.exe" / "powershell.exe" / "bash". */
  shell?: string
  /**
   * @deprecated The local mirror was removed; the `mirror` option is ignored
   * (with a warning). Kept so older callers that derive per-session paths from
   * it still type-check; nothing is ever written there.
   */
  mirrorRoot: string
  debug: boolean
  ignore: string[]
  /** Fully resolved limits (see src/limits.ts). */
  limits: ToolLimits
  /** Default `shell` tool timeout in ms. */
  timeout: number
  /** SSH connection pool sizing (replaces REMOTE_POOL_* env vars). */
  pool: { command: number; file: number; stagger: number }
  /**
   * Local directories where the plugin is allowed to activate at all.
   *
   * Empty = always active (the historical behaviour). Non-empty = the plugin
   * only registers its tools when the session's local directory is inside one of
   * these prefixes, so a single global config can mean "remote tools inside
   * `~/.opencode/remote-sessions/*`, native local tools everywhere else".
   * The seven tools are name-overrides, so without this there is no way to reach
   * local files in the same session.
   */
  activateIn: string[]
  /**
   * Load `<workdir>/AGENTS.md` from the remote into the prompt (framed as
   * untrusted remote content). Default true; `remoteAgentsMd: false` disables it.
   */
  remoteAgentsMd: boolean
  /** Prefix for debug-log lines (runtime sessions set their session ID). */
  logTag?: string
}

/** Default SSH connection pool sizing (V2's REMOTE_POOL_* defaults). */
export const DEFAULT_POOL: Readonly<RemoteConfig["pool"]> = Object.freeze({
  command: 3,
  // 4, not 2: `walk()` issues up to 8 concurrent readdirs, and over a tunnelled
  // link (0.3–0.8 s per round trip) a 2-connection file pool serialised almost
  // all of that work.
  file: 4,
  stagger: 0,
})

/**
 * Option key aliases accepted from `ctx.options` (opencode.jsonc plugin options).
 * camelCase is canonical, kebab-case is accepted for JSONC friendliness.
 */
const OPTION_KEYS = {
  ssh: ["ssh", "sshCommand", "ssh-command"],
  host: ["host"],
  port: ["port"],
  user: ["user"],
  identity: ["key", "identityFile", "identity", "keyFile", "key-file", "identity-file"],
  password: ["password"],
  passphrase: ["passphrase", "keyPassphrase", "key-passphrase"],
  agentSocket: ["agentSocket", "agent-socket"],
  identitiesOnly: ["identitiesOnly", "identities-only"],
  sshConfig: ["sshConfig", "ssh-config", "sshConfigFile", "ssh-config-file"],
  proxyJump: ["proxyJump", "proxy-jump", "jump", "jumpHost", "jump-host"],
  proxyCommand: ["proxyCommand", "proxy-command"],
  strictHostKeyChecking: ["strictHostKeyChecking", "strict-host-key-checking"],
  knownHostsFile: ["knownHostsFile", "known-hosts-file", "userKnownHostsFile"],
  workdir: ["workdir", "remoteWorkdir", "remote-workdir", "remote_workdir"],
  platform: ["platform"],
  shell: ["shell"],
  mirrorRoot: ["mirror", "mirrorRoot", "mirror-root"],
  debug: ["debug"],
  ignore: ["ignore"],
  limits: ["limits"],
  timeout: ["timeout"],
  pool: ["pool"],
  activateIn: ["activateIn", "activate-in"],
  remoteAgentsMd: ["remoteAgentsMd", "remote-agents-md"],
} as const

/**
 * `-o` options we can actually map onto ssh2. OpenSSH keywords are
 * case-insensitive, so we canonicalise through this table (lowercase → spelling)
 * and re-emit the canonical spelling in `extraOptions`.
 */
const CANONICAL_SSH_OPTIONS = new Map<string, string>(
  [
    "StrictHostKeyChecking",
    "UserKnownHostsFile",
    "ConnectTimeout",
    "ServerAliveInterval",
    "ServerAliveCountMax",
    "HostKeyAlgorithms",
    "IdentitiesOnly",
    "IdentityFile",
    "IdentityAgent",
    "ProxyJump",
    "ProxyCommand",
    "ForwardAgent",
  ].map((name) => [name.toLowerCase(), name] as const)
)

/** `-o` options that ssh2 fundamentally cannot do → hard error, not a warning. */
const HARD_ERROR_SSH_OPTIONS: Record<string, () => Error> = {
  localforward: () => unsupportedForward(`the -o option "LocalForward"`, "-L"),
  remoteforward: () => unsupportedForward(`the -o option "RemoteForward"`, "-R"),
  dynamicforward: () => unsupportedForward(`the -o option "DynamicForward"`, "-D"),
  requesttty: () => unsupportedTty(`the -o option "RequestTTY"`),
}

/** ssh short flags that consume the next token but mean nothing to us. */
const IGNORED_ARG_FLAGS = new Set(["-b", "-c", "-E", "-e", "-I", "-m", "-O", "-Q", "-S", "-W", "-w"])

/**
 * ssh flags that take no argument and that are harmless for a non-interactive,
 * single-host, non-forwarding client: `-T` for instance is exactly what we do.
 */
const IGNORED_BARE_FLAGS = new Set([
  "-4",
  "-6",
  "-a",
  "-C",
  "-f",
  "-K",
  "-k",
  "-N",
  "-n",
  "-q",
  "-s",
  "-T",
  "-V",
  "-v",
  "-X",
  "-x",
  "-Y",
  "-y",
])

/** One warning per distinct key, so a 3-line config cannot flood the console. */
const warned = new Set<string>()

function warnOnce(key: string, message: string): void {
  if (warned.has(key)) return
  warned.add(key)
  console.warn(`[remote-code] ${message}`)
}

/** Agent forwarding is refused loudly, never silently dropped. */
function warnAgentForwarding(source: string): void {
  warnOnce(
    "agent-forwarding",
    `${source}: SSH agent forwarding is intentionally not supported and stays disabled — the plugin's ` +
      `zero-credential guarantee means no credential (not even agent access) ever reaches the remote host. ` +
      `Remove it; for git on the remote, use a deploy key or an HTTPS token stored on the remote instead.`
  )
}

function isYes(value: string): boolean {
  return /^(yes|true|on|1)$/i.test(value.trim())
}

// ---------------------------------------------------------------------------
// Option readers
// ---------------------------------------------------------------------------

function readRaw(
  options: Record<string, unknown>,
  keys: readonly string[]
): { key: string; value: unknown } | undefined {
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(options, key)) continue
    const value = options[key]
    if (value === undefined || value === null) continue
    return { key, value }
  }
  return undefined
}

function readString(options: Record<string, unknown>, keys: readonly string[]): string | undefined {
  const hit = readRaw(options, keys)
  if (!hit || typeof hit.value !== "string") return undefined
  const trimmed = hit.value.trim()
  return trimmed === "" ? undefined : trimmed
}

/** Secrets are used verbatim: leading/trailing spaces can be part of a password. */
function readSecret(options: Record<string, unknown>, keys: readonly string[]): string | undefined {
  const hit = readRaw(options, keys)
  if (!hit || typeof hit.value !== "string" || hit.value === "") return undefined
  return hit.value
}

/** Numbers may arrive as numbers or numeric strings ("121000" in JSONC). */
function readNumber(options: Record<string, unknown>, keys: readonly string[]): number | undefined {
  const hit = readRaw(options, keys)
  if (!hit) return undefined
  const value = typeof hit.value === "string" ? Number(hit.value.trim()) : hit.value
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined
  return value
}

function readBoolean(
  options: Record<string, unknown>,
  keys: readonly string[]
): boolean | undefined {
  const hit = readRaw(options, keys)
  if (!hit) return undefined
  const value = hit.value
  if (typeof value === "boolean") return value
  if (typeof value === "number") return value !== 0
  if (typeof value === "string") {
    const lower = value.trim().toLowerCase()
    if (["1", "true", "yes", "on"].includes(lower)) return true
    if (["0", "false", "no", "off", ""].includes(lower)) return false
  }
  return undefined
}

/** Local paths only: `~`, `~/x` and `~\x` are expanded, nothing else changes. */
function expandHome(input: string): string {
  const trimmed = input.trim()
  if (trimmed === "~") return os.homedir()
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(os.homedir(), trimmed.slice(2))
  }
  return trimmed
}

/**
 * OpenSSH's own default when no `user@` is given: the local user name. We cannot
 * know the *remote* login name, and inventing "root" (V2's behaviour) silently
 * targets the wrong account on most non-root servers.
 */
function defaultUser(): string {
  try {
    const name = os.userInfo().username
    if (name) return name
  } catch {
    // os.userInfo() throws on some stripped-down environments.
  }
  return "root"
}

// ---------------------------------------------------------------------------
// Secret redaction
// ---------------------------------------------------------------------------

/** `scheme://user:secret@host` -> `scheme://user:***@host`, before text reaches any error or log. */
export function redactUrlUserinfo(text: string): string {
  return text.replace(/([a-z][a-z0-9+.-]*:\/\/)([^/@\s:]*):[^/@\s]*@/gi, "$1$2:***@")
}

/**
 * Remove credentials from text that may reach logs, errors or RPC responses:
 * the password, the private-key path (as configured and as expanded) and URL
 * userinfo. Never throws.
 */
export function redactSecrets(text: string, config?: object | null): string {
  let out = redactUrlUserinfo(String(text))
  const values = new Map<string, string>()
  if (config) {
    const record = config as Record<string, unknown>
    for (const key of OPTION_KEYS.identity) {
      const value = record[key]
      if (typeof value !== "string" || value.trim().length < 2) continue
      for (const form of [value, value.trim(), expandHome(value), path.resolve(expandHome(value))]) {
        values.set(form, "<key file>")
      }
    }
    const identityFiles = record["identityFiles"]
    if (Array.isArray(identityFiles)) {
      for (const value of identityFiles) {
        if (typeof value === "string" && value.length >= 2) values.set(value, "<key file>")
      }
    }
    const password = record["password"]
    if (typeof password === "string" && password !== "") values.set(password, "<password>")
    for (const key of OPTION_KEYS.passphrase) {
      const passphrase = record[key]
      if (typeof passphrase === "string" && passphrase !== "") values.set(passphrase, "<passphrase>")
    }
  }
  // Longest first, so a path is not partially replaced by one of its prefixes.
  for (const [value, label] of [...values].sort((a, b) => b[0].length - a[0].length)) {
    if (label !== "<key file>") { out = out.split(value).join(label); continue }
    // Windows messages may spell a path with either separator, even mixed
    // (`C:\Users\me/.ssh/id`): each separator matches both.
    const pattern = value.split(/[\\/]/).map(part => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[\\\\/]")
    out = out.replace(new RegExp(pattern, "g"), label)
  }
  return out
}

// ---------------------------------------------------------------------------
// Hard errors (actionable: each one names what to do instead)
// ---------------------------------------------------------------------------

function unsupportedForward(source: string, flag: string): Error {
  return new Error(
    `Remote Code: ${source} is not supported — the plugin only opens SFTP and one-shot exec channels, ` +
      `never forwarded ports. Alternative: start the forward yourself in a separate terminal ` +
      `("ssh ${flag} …") and use the forwarded endpoint directly; the plugin needs no port forwarding.`
  )
}

function unsupportedTty(source: string): Error {
  return new Error(
    `Remote Code: ${source} is not supported — every remote command runs without a pty, so an ` +
      `interactive shell would just hang. Alternative: drop the flag (the "shell" tool is for one-shot, ` +
      `non-interactive commands); for interactive work run "ssh …" in a normal terminal.`
  )
}

// ---------------------------------------------------------------------------
// ssh string parsing (DESIGN §9.3)
// ---------------------------------------------------------------------------

/** Minimal tokeniser that honours '…' and "…". */
function tokenize(command: string): string[] {
  const tokens: string[] = []
  let current = ""
  let started = false
  let i = 0

  while (i < command.length) {
    const ch = command[i] as string

    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      if (started) {
        tokens.push(current)
        current = ""
        started = false
      }
      i++
      continue
    }

    if (ch === "'") {
      started = true
      i++
      let closed = false
      while (i < command.length) {
        if (command[i] === "'") {
          closed = true
          i++
          break
        }
        current += command[i]
        i++
      }
      if (!closed) {
        throw new Error(
          `Remote Code: unterminated single quote in the ssh command: ${redactUrlUserinfo(command)}. ` +
            `Close the quote, or drop the quoting if the path has no spaces.`
        )
      }
      continue
    }

    if (ch === '"') {
      started = true
      i++
      let closed = false
      while (i < command.length) {
        const inner = command[i] as string
        if (inner === '"') {
          closed = true
          i++
          break
        }
        // Inside double quotes only \" and \\ are escapes; everything else (in
        // particular Windows paths like "C:\Users\a b\id_rsa") stays literal.
        if (inner === "\\" && (command[i + 1] === '"' || command[i + 1] === "\\")) {
          current += command[i + 1] as string
          i += 2
          continue
        }
        current += inner
        i++
      }
      if (!closed) {
        throw new Error(
          `Remote Code: unterminated double quote in the ssh command: ${redactUrlUserinfo(command)}. ` +
            `Close the quote, or drop the quoting if the path has no spaces.`
        )
      }
      continue
    }

    // Outside quotes a backslash is literal on purpose: `C:\Users\x` is a valid
    // Windows identity path as typed in opencode.jsonc.
    current += ch
    started = true
    i++
  }

  if (started) tokens.push(current)
  return tokens
}

function requireValue(tokens: string[], index: number, flag: string): string {
  const value = tokens[index + 1]
  if (value === undefined || value === "") {
    throw new Error(
      `Remote Code: "${flag}" in the ssh command requires a value ` +
        `(e.g. "ssh ${flag} <value> user@host").`
    )
  }
  return value
}

function parsePort(raw: string | number, where: string): number {
  const value = typeof raw === "number" ? raw : Number(raw.trim())
  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    throw new Error(
      `Remote Code: invalid port ${JSON.stringify(raw)} in ${where}. Expected an integer between 1 and 65535.`
    )
  }
  return value
}

function splitUserHost(token: string): { host: string; user: string } {
  const at = token.lastIndexOf("@")
  const user = at === -1 ? "" : token.slice(0, at)
  let host = at === -1 ? token : token.slice(at + 1)
  // `ssh user@[::1]` — brackets are address syntax, not part of the host.
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1)
  return { host, user }
}

/** Apply one `-o` payload (`Key=Value`); whitelist, warn, or throw. */
function applySshOption(spec: string, target: ParsedSshTarget): void {
  const extraOptions = target.extraOptions
  // OpenSSH accepts both "Key=Value" and "Key Value".
  const split = /^\s*([A-Za-z]+)\s*(?:=|\s)\s*([\s\S]*)$/.exec(spec)
  const rawKey = (split ? (split[1] as string) : spec).trim()
  const rawValue = split ? (split[2] as string).trim() : ""
  if (rawKey === "") return

  const lower = rawKey.toLowerCase()

  const hardError = HARD_ERROR_SSH_OPTIONS[lower]
  if (hardError !== undefined) throw hardError()

  const canonical = CANONICAL_SSH_OPTIONS.get(lower)
  if (canonical === undefined) {
    warnOnce(
      `option:${lower}`,
      `options.ssh: ignoring the SSH option "${rawKey}" — it cannot be mapped onto ssh2. ` +
        `Supported -o options: ${[...CANONICAL_SSH_OPTIONS.values()].join(", ")}.`
    )
    return
  }

  if (rawValue === "") {
    warnOnce(
      `option-value:${lower}`,
      `options.ssh: ignoring "${rawKey}" because it has no value ` +
        `(write "-o${canonical}=<value>", e.g. "${canonical}=no").`
    )
    return
  }

  const invalid = invalidSshOptionValue(canonical, rawValue)
  if (invalid !== undefined) {
    // Ignoring an invalid StrictHostKeyChecking value leaves the strict default.
    warnOnce(`option-invalid:${lower}`, `options.ssh: ignoring "${rawKey}=${rawValue}": ${invalid}.`)
    return
  }
  // Options that shape the connection itself rather than ssh2 settings.
  switch (canonical) {
    case "ForwardAgent":
      if (isYes(rawValue)) warnAgentForwarding(`options.ssh "-o ForwardAgent=${rawValue}"`)
      return
    case "ProxyJump":
      target.proxyJump ??= rawValue
      return
    case "ProxyCommand":
      target.proxyCommand ??= rawValue
      return
    case "IdentityFile":
      target.identity ??= expandHome(rawValue)
      return
    case "IdentityAgent":
      target.identityAgent ??= rawValue
      return
  }

  // ssh-pool.ts consumes this shape: ["-o", "Key=Value", "-o", "Key=Value", …]
  extraOptions.push("-o", `${canonical}=${rawValue}`)
}

/** Value check for the whitelisted `-o` options (see ssh-options.ts for their meaning). */
function invalidSshOptionValue(canonical: string, value: string): string | undefined {
  switch (canonical) {
    case "StrictHostKeyChecking":
      return /^(yes|no|ask|accept-new|off|true|false)$/i.test(value)
        ? undefined
        : `expected yes, accept-new or no`
    case "ConnectTimeout":
    case "ServerAliveInterval":
    case "ServerAliveCountMax":
      return /^\d+$/.test(value) ? undefined : `expected a whole number of ${canonical === "ServerAliveCountMax" ? "probes" : "seconds"}`
    case "IdentitiesOnly":
    case "ForwardAgent":
      return /^(yes|no|true|false)$/i.test(value) ? undefined : `expected yes or no`
    default:
      return undefined
  }
}

function parseSshUrl(raw: string): ParsedSshTarget {
  // Reject (and never echo) URL passwords before anything can fail on them.
  if (/^[a-z][a-z0-9+.-]*:\/\/[^/@\s]*:[^/@\s]*@/i.test(raw)) {
    throw new Error(
      `Remote Code: passwords in the ssh URL are not supported (they end up in logs). ` +
        `Put the password in the plugin option "password" instead.`
    )
  }
  const url = redactUrlUserinfo(raw)
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    throw new Error(
      `Remote Code: could not parse the ssh URL "${url}". Expected something like ` +
        `"ssh://user@host" or "ssh://user@host:2222".`
    )
  }

  if (parsed.protocol.toLowerCase() !== "ssh:") {
    throw new Error(
      `Remote Code: unsupported URL scheme "${parsed.protocol}" — only "ssh://" is understood.`
    )
  }
  if (parsed.password !== "") {
    throw new Error(
      `Remote Code: passwords in the ssh URL are not supported (they end up in logs). ` +
        `Put the password in the plugin option "password" instead.`
    )
  }

  // WHATWG keeps IPv6 brackets in `hostname`; they are address syntax, not the host.
  const host = parsed.hostname.replace(/^\[(.*)\]$/, "$1")
  if (host === "") {
    throw new Error(
      `Remote Code: the ssh URL "${url}" has no host. Expected "ssh://user@host:port".`
    )
  }

  if (parsed.pathname !== "" && parsed.pathname !== "/") {
    warnOnce(
      "url-path",
      `options.ssh: ignoring the path "${parsed.pathname}" in the ssh URL — the remote working ` +
        `directory is the separate plugin option "workdir" (omit it to use the login home).`
    )
  }

  return {
    host,
    port: parsed.port === "" ? undefined : parsePort(parsed.port, `the ssh URL "${url}"`),
    user: parsed.username === "" ? "" : decodeURIComponent(parsed.username),
    extraOptions: [],
  }
}

/** What the ssh string literally said; `user: ""` / `port: undefined` mean "not given". */
interface ParsedSshTarget {
  host: string
  port?: number
  user: string
  identity?: string
  extraOptions: string[]
  /** `-J` / `-o ProxyJump=` (raw). */
  proxyJump?: string
  /** `-o ProxyCommand=` (raw, tokens not yet expanded). */
  proxyCommand?: string
  /** `-o IdentityAgent=` (raw). */
  identityAgent?: string
  /** `-F <file>`; `null` for `-F none`. */
  configFile?: string | null
}

/**
 * Parse an `ssh …` command string (DESIGN §9.3).
 *
 * Handles `-p/--port`, `-i`, `-o Key=Value` (space-separated or attached),
 * `user@host`, a bare `host`, `ssh://[user@]host[:port]`, and quoted paths
 * containing spaces. Anything ssh2 cannot emulate throws; everything else that
 * is unknown is warned about once and skipped.
 */
export function parseSshCommand(
  command: string
): Pick<RemoteConfig, "host" | "port" | "user" | "identity" | "extraOptions"> {
  const parsed = parseSshTarget(command)
  return {
    host: parsed.host,
    port: parsed.port ?? 22,
    // ssh's own default: the local user name. Nothing else is knowable here.
    user: parsed.user === "" ? defaultUser() : parsed.user,
    identity: parsed.identity,
    extraOptions: parsed.extraOptions,
  }
}

/** Internal: like `parseSshCommand`, but `undefined`/`""` = "not specified". */
function parseSshTarget(command: string): ParsedSshTarget {
  const raw = command.trim()
  if (raw === "") {
    throw new Error(
      `Remote Code: the "ssh" option is empty. Provide a full command such as ` +
        `"ssh -p 2222 user@host", or use the structured form (host / port / user / key).`
    )
  }

  if (/^ssh:\/\//i.test(raw)) return parseSshUrl(raw)

  const tokens = tokenize(raw)

  // Drop the program name (`ssh`, `ssh.exe`, `/usr/bin/ssh`, `C:\…\ssh.exe`).
  const first = tokens[0]
  if (first !== undefined && /^(?:.*[\\/])?ssh(?:\.exe)?$/i.test(first)) tokens.shift()

  let user = ""
  let port: number | undefined
  const parsed: ParsedSshTarget = { host: "", user: "", extraOptions: [] }
  const positionals: string[] = []

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i] as string

    if (token === "--") {
      for (let j = i + 1; j < tokens.length; j++) positionals.push(tokens[j] as string)
      break
    }

    // ---- port ----------------------------------------------------------
    if (token === "-p" || token === "--port") {
      port = parsePort(requireValue(tokens, i, token), `"${token}"`)
      i++
      continue
    }
    if (token.startsWith("--port=")) {
      port = parsePort(token.slice("--port=".length), `"${token}"`)
      continue
    }
    const attachedPort = /^-p(\d+)$/.exec(token)
    if (attachedPort !== null) {
      port = parsePort(attachedPort[1] as string, `"${token}"`)
      continue
    }

    // ---- identity ------------------------------------------------------
    if (token === "-i" || token === "--identity") {
      parsed.identity = expandHome(requireValue(tokens, i, token))
      i++
      continue
    }
    const attachedIdentity = /^-i(.+)$/.exec(token)
    if (attachedIdentity !== null) {
      parsed.identity = expandHome(attachedIdentity[1] as string)
      continue
    }

    // ---- -o options ----------------------------------------------------
    if (token === "-o") {
      applySshOption(requireValue(tokens, i, token), parsed)
      i++
      continue
    }
    const attachedOption = /^-o(.+)$/.exec(token)
    if (attachedOption !== null) {
      applySshOption(attachedOption[1] as string, parsed)
      continue
    }

    // ---- jump hosts ----------------------------------------------------
    if (token === "-J") {
      parsed.proxyJump = requireValue(tokens, i, token)
      i++
      continue
    }
    if (token.startsWith("-J")) {
      parsed.proxyJump = token.slice(2)
      continue
    }

    // ---- agent forwarding: refused, loudly -----------------------------
    if (token === "-A") {
      warnAgentForwarding(`options.ssh "-A"`)
      continue
    }

    // ---- features ssh2 cannot emulate: hard errors, never silent skips --
    if (token === "-L" || /^-L./.test(token)) throw unsupportedForward(`The ssh option "-L"`, "-L")
    if (token === "-R" || /^-R./.test(token)) throw unsupportedForward(`The ssh option "-R"`, "-R")
    if (token === "-D" || /^-D./.test(token)) throw unsupportedForward(`The ssh option "-D"`, "-D")
    if (token === "-t" || token === "-tt") throw unsupportedTty(`The ssh option "-t"`)

    // ---- -l user -------------------------------------------------------
    if (token === "-l") {
      user = requireValue(tokens, i, token)
      i++
      continue
    }
    const attachedUser = /^-l(.+)$/.exec(token)
    if (attachedUser !== null) {
      user = attachedUser[1] as string
      continue
    }

    // ---- -F config file ----------------------------------------------
    if (token === "-F" || /^-F.+/.test(token)) {
      const file = token === "-F" ? requireValue(tokens, i, token) : token.slice(2)
      if (token === "-F") i++
      parsed.configFile = file.toLowerCase() === "none" ? null : expandHome(file)
      continue
    }

    // ---- other flags that take an argument: warned about and skipped ----
    if (IGNORED_ARG_FLAGS.has(token)) {
      const value = tokens[i + 1]
      if (value !== undefined && !value.startsWith("-")) i++
      warnOnce(
        `flag:${token}`,
        `options.ssh: ignoring the ssh flag "${token}" — it has no ssh2 equivalent.`
      )
      continue
    }

    // ---- harmless flags -------------------------------------------------
    if (IGNORED_BARE_FLAGS.has(token)) continue

    // ---- anything else that looks like a flag ---------------------------
    if (token.startsWith("-") && token !== "-") {
      warnOnce(
        `flag:${token}`,
        `options.ssh: ignoring the unknown ssh flag "${token}". If it stands for something ` +
          `the plugin should honour, express it as a whitelisted -o option.`
      )
      continue
    }

    // ---- positional (user@host, host) ----------------------------------
    positionals.push(token)
  }

  const target = positionals[0]
  if (target === undefined) {
    throw new Error(
      `Remote Code: no host found in the ssh command "${redactUrlUserinfo(raw)}". Expected something like ` +
        `"ssh -p 2222 user@host", or use the structured form (host / port / user / key).`
    )
  }

  if (positionals.length > 1) {
    warnOnce(
      "trailing-positional",
      `options.ssh: ignoring the trailing arguments after the host ` +
        `(${positionals.slice(1).join(" ")}) — the plugin runs its own commands.`
    )
  }

  const split = splitUserHost(target)
  const host = split.host
  if (split.user !== "") user = split.user

  if (host === "") {
    throw new Error(
      `Remote Code: could not parse the host out of "${redactUrlUserinfo(target)}" in the ssh command "${redactUrlUserinfo(raw)}". ` +
        `Expected "user@host" or "host".`
    )
  }

  return {
    ...parsed,
    host,
    ...(port === undefined ? {} : { port }),
    user,
  }
}

// ---------------------------------------------------------------------------
// loadConfig
// ---------------------------------------------------------------------------

/**
 * Load the remote config from plugin options.
 *
 * Returns `null` when remote mode is not configured — the plugin then stays
 * dormant: no SSH connection, no tool registration, no file written, not even a
 * log line. Misconfiguration (bad ssh string, conflicting forms, unsupported
 * SSH features) **throws**; `src/index.ts` catches it, logs it loudly and stays
 * dormant rather than crashing the host.
 */
export function loadConfig(options?: Record<string, unknown>): RemoteConfig | null {
  const opts: Record<string, unknown> = options ?? {}

  const sshString = readString(opts, OPTION_KEYS.ssh)
  const structuredHost = readString(opts, OPTION_KEYS.host)

  // Dormant: no target configured at all. Nothing below runs.
  if (sshString === undefined && structuredHost === undefined) return null

  // Removed in V3 (§9.2) — warn instead of silently accepting a useless option.
  for (const key of ["sudoPassword", "sudo-password", "sudo_password"]) {
    if (Object.prototype.hasOwnProperty.call(opts, key)) {
      warnOnce(
        `removed:${key}`,
        `plugin option "${key}" was removed in Remote Code V3 (it only ever made sense on POSIX ` +
          `remotes and the plugin never escalates privileges). Delete it.`
      )
    }
  }

  // The local mirror is gone: file tools work directly over SFTP.
  const mirrorHit = readRaw(opts, OPTION_KEYS.mirrorRoot)
  if (mirrorHit !== undefined) {
    warnOnce(
      "removed:mirror",
      `plugin option "${mirrorHit.key}" is ignored: the local mirror was removed (file tools read and write ` +
        `the remote directly over SFTP and nothing is cached locally). Delete it.`
    )
  }
  if (readBoolean(opts, ["forwardAgent", "forward-agent"]) === true) warnAgentForwarding(`plugin option "forwardAgent"`)

  const structuredPort = readNumber(opts, OPTION_KEYS.port)
  const structuredUser = readString(opts, OPTION_KEYS.user)
  const structuredIdentity = readString(opts, OPTION_KEYS.identity)
  const structuredPassword = readSecret(opts, OPTION_KEYS.password)
  const agentHit = readRaw(opts, OPTION_KEYS.agentSocket)
  if (agentHit && (typeof agentHit.value !== "string" || !agentHit.value.trim() || agentHit.value.includes("\0"))) {
    throw new Error('Remote Code: "agentSocket" must be a non-empty local SSH-agent socket path.')
  }
  const agentSocket = readString(opts, OPTION_KEYS.agentSocket)

  const fromSsh = sshString === undefined ? undefined : parseSshTarget(sshString)

  // ---- merge the two forms --------------------------------------------
  // The structured fields win where they are set, but they must AGREE with the
  // ssh string: silently letting `ssh -p 22 …` override (or be overridden by)
  // `port: 2222` is exactly the kind of merge that produces "it connects to the
  // wrong box" bugs. Only fields the ssh string actually *named* can conflict —
  // its own defaults (port 22, local user) are not a statement of intent.
  const conflicts: string[] = []
  if (fromSsh !== undefined && structuredHost !== undefined && fromSsh.host !== structuredHost) {
    conflicts.push(`host ("${fromSsh.host}" vs "${structuredHost}")`)
  }
  if (
    fromSsh?.port !== undefined &&
    structuredPort !== undefined &&
    fromSsh.port !== Math.floor(structuredPort)
  ) {
    conflicts.push(`port ("${fromSsh.port}" vs "${structuredPort}")`)
  }
  if (fromSsh !== undefined && fromSsh.user !== "" && structuredUser !== undefined && fromSsh.user !== structuredUser) {
    conflicts.push(`user ("${fromSsh.user}" vs "${structuredUser}")`)
  }
  if (
    fromSsh?.identity !== undefined &&
    structuredIdentity !== undefined &&
    fromSsh.identity !== expandHome(structuredIdentity)
  ) {
    // Never echo private-key paths.
    conflicts.push("identity file (the -i path and the key option differ)")
  }
  if (conflicts.length > 0) {
    throw new Error(
      `Remote Code: the "ssh" string and the structured options describe different targets ` +
        `(${conflicts.join("; ")}). Use exactly one form — either the whole "ssh" command or the ` +
        `structured host / port / user / key fields — not a merge of both.`
    )
  }

  const alias = structuredHost ?? fromSsh?.host
  if (alias === undefined) {
    throw new Error(
      `Remote Code: remote mode is configured but no host could be determined. Set the "ssh" ` +
        `plugin option ("ssh -p 2222 user@host") or the structured "host" option.`
    )
  }

  // ---- ~/.ssh/config: fills in only what was not given explicitly -------
  const sshConfigFile = resolveSshConfigFile(opts, fromSsh?.configFile)
  const explicitUser = structuredUser ?? (fromSsh !== undefined && fromSsh.user !== "" ? fromSsh.user : undefined)
  const cfg = lookupSshConfig(sshConfigFile, alias, explicitUser)
  const hostName = cfg?.get("hostname")
  const host = hostName === undefined ? alias : expandSshTokens(hostName, { h: alias })

  const port =
    structuredPort !== undefined
      ? parsePort(structuredPort, `the "port" option`)
      : (fromSsh?.port ?? configPort(cfg) ?? 22)

  const user = explicitUser ?? cfg?.get("user") ?? defaultUser()
  const identity = structuredIdentity === undefined ? fromSsh?.identity : expandHome(structuredIdentity)
  const tokens = sshTokens({ host, port, user, originalHost: alias })
  const identityFiles = configIdentityFiles(cfg, tokens)
  const passphrase = readSecret(opts, OPTION_KEYS.passphrase)

  // Structured host-key options are explicit settings: they apply to the
  // target and to every jump host, and win over -o options and ssh config.
  const globalSshOptions = structuredSshOptions(opts)
  const extraOptions = [...globalSshOptions, ...(fromSsh?.extraOptions ?? []), ...configSshOptions(cfg, tokens, "")]

  const identitiesOnlyHit = readRaw(opts, OPTION_KEYS.identitiesOnly)
  const identitiesOnlyOption = readBoolean(opts, OPTION_KEYS.identitiesOnly)
  if (identitiesOnlyHit !== undefined && identitiesOnlyOption === undefined) {
    throw new Error(`Remote Code: plugin option "${identitiesOnlyHit.key}" must be true or false.`)
  }
  const identitiesOnlyRaw = parseSshOptions(extraOptions).get("identitiesonly")
  const identitiesOnly = identitiesOnlyOption ?? (identitiesOnlyRaw === undefined ? undefined : isYes(identitiesOnlyRaw))

  // Agent: explicit agentSocket > -o IdentityAgent > ssh config IdentityAgent > SSH_AUTH_SOCK.
  const agentChoice =
    agentSocket !== undefined
      ? { agentSocket: expandHome(agentSocket) }
      : interpretIdentityAgent(fromSsh?.identityAgent ?? cfg?.get("identityagent"), tokens)

  // ---- proxies ---------------------------------------------------------
  const explicitJump = readString(opts, OPTION_KEYS.proxyJump) ?? fromSsh?.proxyJump
  const explicitCommand = readString(opts, OPTION_KEYS.proxyCommand) ?? fromSsh?.proxyCommand
  if (explicitJump !== undefined && explicitCommand !== undefined && !isNone(explicitJump) && !isNone(explicitCommand)) {
    throw new Error(
      `Remote Code: both a ProxyJump and a ProxyCommand were given. They are alternatives — keep exactly one.`
    )
  }
  const explicitProxy = explicitJump !== undefined || explicitCommand !== undefined
  const jumpRaw = explicitProxy ? explicitJump : cfg?.get("proxyjump")
  const commandRaw = explicitProxy ? explicitCommand : cfg?.get("proxycommand")
  if (commandRaw !== undefined && !isNone(commandRaw)) assertProxyCommandTokensSafe(tokens)
  const proxyCommand =
    commandRaw === undefined || isNone(commandRaw) ? undefined : expandSshTokens(commandRaw, tokens)
  const proxyJump =
    proxyCommand !== undefined || jumpRaw === undefined
      ? []
      : resolveHops(parseProxyJump(jumpRaw), {
          file: sshConfigFile,
          globalOptions: globalSshOptions,
          ...(identity !== undefined ? { identity } : {}),
          ...(agentChoice.agentSocket !== undefined ? { agentSocket: agentChoice.agentSocket } : {}),
          seen: new Set([alias.toLowerCase()]),
          depth: 0,
        })

  // ---- platform / shell ------------------------------------------------
  const platform = parsePlatform(readString(opts, OPTION_KEYS.platform))
  const rawShell = readString(opts, OPTION_KEYS.shell)
  const shell = rawShell === undefined || rawShell.toLowerCase() === "auto" ? undefined : rawShell

  // ---- limits / ignore / timeout --------------------------------------
  const limits = resolveLimits(
    typeof opts["limits"] === "object" && opts["limits"] !== null
      ? (opts["limits"] as Record<string, unknown>)
      : undefined
  )
  const ignore = resolveIgnore(opts["ignore"])

  let timeout = limits.shellTimeout
  const timeoutHit = readRaw(opts, OPTION_KEYS.timeout)
  if (timeoutHit !== undefined) {
    const value = typeof timeoutHit.value === "string" ? Number(timeoutHit.value.trim()) : timeoutHit.value
    if (typeof value === "number" && Number.isFinite(value) && value > 0) {
      timeout = Math.floor(value)
    } else {
      warnOnce(
        `timeout`,
        `plugin option "${timeoutHit.key}" must be a positive number of milliseconds; ` +
          `using the default ${limits.shellTimeout} instead.`
      )
    }
  }

  // ---- debug -----------------------------------------------------------
  // Deprecated and unused (see RemoteConfig.mirrorRoot); never user-controlled.
  const mirrorRoot = path.join(os.homedir(), ".opencode", "mirrors")

  // `options.debug` is the supported switch (§9.2). REMOTE_CODE_DEBUG=1 is kept
  // as a BEST-EFFORT dev convenience only: in a shared background service the
  // environment is not the user's shell, so it is frequently invisible. Never
  // rely on it in documentation or support.
  const explicitDebug = readBoolean(opts, OPTION_KEYS.debug)
  const debug = explicitDebug ?? process.env["REMOTE_CODE_DEBUG"] === "1"

  const pool = resolvePool(opts["pool"])

  const activateIn = resolveActivateIn(readRaw(opts, OPTION_KEYS.activateIn)?.value)
  const remoteAgentsHit = readRaw(opts, OPTION_KEYS.remoteAgentsMd)
  const remoteAgentsMd = readBoolean(opts, OPTION_KEYS.remoteAgentsMd)
  if (remoteAgentsHit !== undefined && remoteAgentsMd === undefined) {
    throw new Error(`Remote Code: plugin option "${remoteAgentsHit.key}" must be true or false.`)
  }

  // Not validated here on purpose: the remote platform is unknown until
  // `detect.ts` has probed it (drive-absolute for Windows, "/x" for POSIX).
  const workdir = readString(opts, OPTION_KEYS.workdir)

  return {
    ...(sshString === undefined ? {} : { sshCommand: sshString }),
    host,
    port,
    user,
    ...(host !== alias ? { hostAlias: alias } : {}),
    ...(identity === undefined ? {} : { identity }),
    ...(identityFiles.length === 0 ? {} : { identityFiles }),
    ...(identitiesOnly === undefined ? {} : { identitiesOnly }),
    ...(structuredPassword === undefined ? {} : { password: structuredPassword }),
    ...(passphrase === undefined ? {} : { passphrase }),
    ...agentChoice,
    ...(proxyJump.length === 0 ? {} : { proxyJump }),
    ...(proxyCommand === undefined ? {} : { proxyCommand }),
    extraOptions,
    ...(workdir === undefined ? {} : { workdir }),
    platform,
    ...(shell === undefined ? {} : { shell }),
    mirrorRoot,
    debug,
    ignore,
    limits,
    timeout,
    pool,
    activateIn,
    remoteAgentsMd: remoteAgentsMd ?? true,
  }
}

// ---------------------------------------------------------------------------
// ssh config helpers
// ---------------------------------------------------------------------------

function isNone(value: string): boolean {
  return value.trim().toLowerCase() === "none"
}

/** `sshConfig` option > `-F` > `~/.ssh/config`; `null` = do not read any. */
function resolveSshConfigFile(opts: Record<string, unknown>, fromFlag: string | null | undefined): string | null {
  const hit = readRaw(opts, OPTION_KEYS.sshConfig)
  if (hit !== undefined) {
    const value = hit.value
    if (value === false || (typeof value === "string" && (isNone(value) || value.trim() === ""))) return null
    if (value === true) return defaultSshConfigFile()
    if (typeof value === "string") return path.resolve(expandHome(value))
    throw new Error(`Remote Code: plugin option "${hit.key}" must be false, "none" or the path of an ssh config file.`)
  }
  if (fromFlag !== undefined) return fromFlag
  return defaultSshConfigFile()
}

function lookupSshConfig(file: string | null, host: string, user: string | undefined): SshConfigResult | undefined {
  if (file === null) return undefined
  return resolveSshConfig({
    host,
    ...(user !== undefined ? { user } : {}),
    file,
    warn: (key, message) => warnOnce(`ssh-config:${key}`, message),
  })
}

function configPort(cfg: SshConfigResult | undefined): number | undefined {
  const raw = cfg?.get("port")
  if (raw === undefined) return undefined
  const value = Number(raw)
  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    warnOnce(`ssh-config:port:${raw}`, `ssh config: ignoring invalid "Port ${raw}".`)
    return undefined
  }
  return value
}

function configIdentityFiles(cfg: SshConfigResult | undefined, tokens: Record<string, string>): string[] {
  if (cfg === undefined) return []
  const out: string[] = []
  for (const raw of cfg.all("identityfile")) {
    if (isNone(raw)) continue
    const file = expandTilde(expandSshTokens(raw, tokens))
    if (!out.includes(file)) out.push(file)
  }
  return out
}

/** ssh config `IdentityAgent` / `-o IdentityAgent`: `none`, `SSH_AUTH_SOCK`, `$VAR` or a path. */
function interpretIdentityAgent(
  value: string | undefined,
  tokens: Record<string, string>
): { agentSocket?: string; agentDisabled?: boolean } {
  if (value === undefined) return {}
  const trimmed = value.trim()
  if (isNone(trimmed)) return { agentDisabled: true }
  if (trimmed === "SSH_AUTH_SOCK") return {}
  const variable = /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/.exec(trimmed)
  if (variable) {
    const resolved = process.env[variable[1] as string]
    return resolved ? { agentSocket: resolved } : {}
  }
  return { agentSocket: expandTilde(expandSshTokens(trimmed, tokens)) }
}

/** ssh config keywords mapped onto `-o` options (see ssh-options.ts). */
const CONFIG_SSH_OPTIONS = [
  "StrictHostKeyChecking",
  "UserKnownHostsFile",
  "ConnectTimeout",
  "ServerAliveInterval",
  "ServerAliveCountMax",
  "HostKeyAlgorithms",
  "IdentitiesOnly",
]

/** ssh config keywords that only make sense for interactive OpenSSH: ignored with a note. */
const CONFIG_IGNORED_INTERACTIVE = ["localforward", "remoteforward", "dynamicforward", "requesttty", "remotecommand", "localcommand"]

function configSshOptions(cfg: SshConfigResult | undefined, tokens: Record<string, string>, where: string): string[] {
  if (cfg === undefined) return []
  const out: string[] = []
  for (const name of CONFIG_SSH_OPTIONS) {
    let value = cfg.get(name.toLowerCase())
    if (value === undefined) continue
    if (name === "UserKnownHostsFile") value = expandSshTokens(value, tokens)
    const invalid = invalidSshOptionValue(name, value)
    if (invalid !== undefined) {
      warnOnce(`ssh-config-invalid:${name}:${value}`, `ssh config${where}: ignoring "${name} ${value}": ${invalid}.`)
      continue
    }
    out.push("-o", `${name}=${value}`)
  }
  const forward = cfg.get("forwardagent")
  if (forward !== undefined && isYes(forward)) warnAgentForwarding(`ssh config${where} "ForwardAgent ${forward}"`)
  for (const keyword of CONFIG_IGNORED_INTERACTIVE) {
    if (cfg.get(keyword) !== undefined) {
      warnOnce(
        `ssh-config-ignored:${keyword}`,
        `ssh config${where}: ignoring "${keyword}" — the plugin only opens SFTP and one-shot exec channels.`
      )
    }
  }
  return out
}

/** Structured `strictHostKeyChecking` / `knownHostsFile` plugin options as `-o` options. */
function structuredSshOptions(opts: Record<string, unknown>): string[] {
  const out: string[] = []
  const strictHit = readRaw(opts, OPTION_KEYS.strictHostKeyChecking)
  if (strictHit !== undefined) {
    const raw = strictHit.value
    const value = raw === true ? "yes" : raw === false ? "no" : typeof raw === "string" ? raw.trim() : ""
    if (value === "" || invalidSshOptionValue("StrictHostKeyChecking", value) !== undefined) {
      throw new Error(
        `Remote Code: plugin option "${strictHit.key}" must be "yes", "accept-new" or "no" (got ${JSON.stringify(raw)}).`
      )
    }
    out.push("-o", `StrictHostKeyChecking=${value}`)
  }
  const filesHit = readRaw(opts, OPTION_KEYS.knownHostsFile)
  if (filesHit !== undefined) {
    const raw = filesHit.value
    const list = Array.isArray(raw) ? raw : [raw]
    if (list.length === 0 || list.some((f) => typeof f !== "string" || f.trim() === "" || f.includes("\0") || f.includes('"'))) {
      throw new Error(`Remote Code: plugin option "${filesHit.key}" must be a known_hosts file path or an array of paths.`)
    }
    const value = (list as string[]).map((f) => `"${expandHome(f)}"`).join(" ")
    out.push("-o", `UserKnownHostsFile=${value}`)
  }
  return out
}

interface HopContext {
  file: string | null
  globalOptions: string[]
  identity?: string
  agentSocket?: string
  seen: Set<string>
  depth: number
}

const MAX_JUMP_DEPTH = 8

/**
 * A ProxyCommand runs through the local shell after %h/%n/%r/%u expansion, and
 * the host and user can come from model-supplied tool input (remote_connect,
 * remote_subagent). Like OpenSSH 9.6+, refuse values that carry shell
 * metacharacters (or start with "-") instead of letting them reach the shell.
 */
const UNSAFE_TOKEN_CHARS = /[\s'"`$;&<>|(){}\[\]*?!~#\\]/
export function assertProxyCommandTokensSafe(tokens: Record<string, string>): void {
  for (const key of ["h", "n", "r"]) {
    const value = tokens[key]
    if (value === undefined) continue
    if (value.startsWith("-") || UNSAFE_TOKEN_CHARS.test(value)) {
      throw new Error(
        `Remote Code: refusing to run a ProxyCommand: the ${key === "r" ? "user" : "host"} name ` +
          `contains characters that are unsafe in a local shell command.`
      )
    }
  }
}


/** Resolve `ProxyJump` hops through ssh config (a hop's own ProxyJump chains in front). */
function resolveHops(specs: ReturnType<typeof parseProxyJump>, ctx: HopContext): SSHHop[] {
  const hops: SSHHop[] = []
  for (const spec of specs) {
    const key = spec.host.toLowerCase()
    if (ctx.seen.has(key) || ctx.depth >= MAX_JUMP_DEPTH) {
      throw new Error(`Remote Code: ProxyJump loop or chain too deep at "${spec.host}". Check the ProxyJump settings in ssh config.`)
    }
    const cfg = lookupSshConfig(ctx.file, spec.host, spec.user)
    const hostName = cfg?.get("hostname")
    const host = hostName === undefined ? spec.host : expandSshTokens(hostName, { h: spec.host })
    const port = spec.port ?? configPort(cfg) ?? 22
    const user = spec.user ?? cfg?.get("user") ?? defaultUser()
    const tokens = sshTokens({ host, port, user, originalHost: spec.host })

    const nestedJump = cfg?.get("proxyjump")
    const nestedCommand = cfg?.get("proxycommand")
    if (nestedJump !== undefined && !isNone(nestedJump)) {
      const seen = new Set(ctx.seen)
      seen.add(key)
      hops.push(...resolveHops(parseProxyJump(nestedJump), { ...ctx, seen, depth: ctx.depth + 1 }))
    } else if (nestedCommand !== undefined && !isNone(nestedCommand)) {
      throw new Error(
        `Remote Code: the jump host "${spec.host}" has a ProxyCommand in ssh config; a ProxyCommand is only ` +
          `supported for the final target. Use ProxyJump for the whole chain instead.`
      )
    }

    const agent = interpretIdentityAgent(cfg?.get("identityagent"), tokens)
    const identityFiles = configIdentityFiles(cfg, tokens)
    if (ctx.identity !== undefined && !identityFiles.includes(ctx.identity)) identityFiles.push(ctx.identity)
    const extraOptions = [...ctx.globalOptions, ...configSshOptions(cfg, tokens, ` (jump host ${spec.host})`)]
    const only = parseSshOptions(extraOptions).get("identitiesonly")
    hops.push({
      host,
      port,
      user,
      identityFiles,
      ...(only !== undefined ? { identitiesOnly: isYes(only) } : {}),
      ...(agent.agentDisabled ? { agentDisabled: true } : {}),
      ...(agent.agentSocket !== undefined
        ? { agentSocket: agent.agentSocket }
        : ctx.agentSocket !== undefined && !agent.agentDisabled
          ? { agentSocket: ctx.agentSocket }
          : {}),
      extraOptions,
    })
  }
  return hops
}

/**
 * Normalise the local directories the plugin may activate in.
 *
 * Accepts a single string or an array, expands `~`, resolves relative entries
 * against the current working directory and drops a trailing separator so
 * prefix matching stays boundary-safe (`C:/a/b/` -> `C:/a/b`).
 */
export function resolveActivateIn(raw: unknown): string[] {
  // Malformed input must never widen to [] ("activate everywhere").
  if (raw !== undefined && raw !== null && typeof raw !== "string" && !Array.isArray(raw)) {
    throw new Error(`Remote Code: "activateIn" must be a directory path or an array of directory paths.`)
  }
  const items = Array.isArray(raw) ? raw : raw === undefined || raw === null ? [] : [raw]
  const out: string[] = []
  for (const item of items) {
    if (typeof item !== "string" || item.trim() === "" || item.includes("\0")) {
      throw new Error(
        `Remote Code: "activateIn" entries must be non-empty directory paths (got ${JSON.stringify(item) ?? String(item)}).`
      )
    }
    out.push(trimTrailingSeparators(path.resolve(expandHome(item.trim()))))
  }
  return out
}

/** Drop trailing separators but keep roots intact: `/`, `C:\\`, `C:/`. */
function trimTrailingSeparators(value: string): string {
  if (/^[\\/]+$/.test(value)) return value.slice(0, 1)
  if (/^[a-zA-Z]:[\\/]+$/.test(value)) return value.slice(0, 3)
  return value.replace(/[\\/]+$/, "")
}

/** Resolve symlinks (`/tmp` vs `/private/tmp`); a missing path keeps its resolved spelling. */
function realpathOrSelf(value: string): string {
  try {
    return fs.realpathSync.native(value)
  } catch {
    return value
  }
}

/**
 * Is `directory` inside (or equal to) one of the `activateIn` roots?
 *
 * Boundary-safe and case-insensitive on Windows (the session directory arrives
 * with whatever casing the shell used: `c:/users/…` vs `C:/Users/…`), and the
 * extended-length `\\?\` prefix is stripped first. A missing directory is
 * "outside": guessing would silently strip the session's local tools.
 */
export function isWithinActivateIn(roots: string[], directory: string | undefined): boolean {
  if (typeof directory !== "string" || directory.trim() === "") return false

  const fold = (value: string): string => {
    const stripped = trimTrailingSeparators(value.replace(/^\\\\\?\\/, ""))
    const resolved = realpathOrSelf(path.resolve(stripped === "" ? value : stripped))
    return process.platform === "win32" ? resolved.toLowerCase() : resolved
  }

  const target = fold(directory)
  for (const root of roots) {
    const base = fold(root)
    if (target === base) return true
    const relative = path.relative(base, target)
    // `..foo` is a child named "..foo", not a parent reference.
    const outside = relative === ".." || relative.startsWith(`..${path.sep}`)
    if (relative !== "" && !outside && !path.isAbsolute(relative)) return true
  }
  return false
}

function parsePlatform(value: string | undefined): RemoteConfig["platform"] {
  if (value === undefined) return "auto"
  const lower = value.toLowerCase()
  if (lower === "auto" || lower === "posix" || lower === "windows") return lower
  throw new Error(
    `Remote Code: invalid "platform" option ${JSON.stringify(value)}. ` +
      `Use "auto" (probe over SFTP, the default), "posix" or "windows".`
  )
}

function resolvePool(raw: unknown): RemoteConfig["pool"] {
  const pool = { ...DEFAULT_POOL }
  if (raw === undefined || raw === null) return pool
  if (typeof raw !== "object" || Array.isArray(raw)) {
    warnOnce(
      "pool",
      `plugin option "pool" must be an object like { "command": 3, "file": 2, "stagger": 0 }; ` +
        `using the defaults.`
    )
    return pool
  }

  const record = raw as Record<string, unknown>
  const read = (key: keyof RemoteConfig["pool"], min: number): void => {
    const value = record[key]
    if (value === undefined || value === null) return
    const num = typeof value === "string" ? Number(value.trim()) : value
    if (typeof num === "number" && Number.isFinite(num) && num >= min) {
      pool[key] = Math.floor(num)
      return
    }
    warnOnce(
      `pool:${key}`,
      `plugin option "pool.${key}" must be a number >= ${min}; using the default ${pool[key]} instead.`
    )
  }

  read("command", 1)
  read("file", 1)
  read("stagger", 0)
  return pool
}

// ---------------------------------------------------------------------------
// describeConfig
// ---------------------------------------------------------------------------

/**
 * One-line summary for the debug log — **never** the password (or the identity
 * file path): `auth=password|key|agent` is all the diagnostics need.
 *
 * Accepts the same `ctx.options` as `loadConfig()`, and never throws: a broken
 * config renders as `remote=error(…)`, an unconfigured one as `remote=off`.
 */
export function describeConfig(options?: Record<string, unknown>): string {
  let config: RemoteConfig | null
  try {
    config = loadConfig(options)
  } catch (error) {
    return `remote=error(${(error as Error).message})`
  }
  if (config === null) return "remote=off"
  return describeRemoteConfig(config)
}

/** Same one-liner, for callers that already hold a resolved config. */
export function describeRemoteConfig(config: RemoteConfig): string {
  const auth = config.identity !== undefined ? "key" : config.password !== undefined ? "password" : "agent"
  const parts = [
    `host=${config.host}:${config.port}`,
    ...(config.hostAlias !== undefined ? [`alias=${config.hostAlias}`] : []),
    `user=${config.user}`,
    `auth=${auth}`,
    `workdir=${config.workdir ?? "(detect)"}`,
    `platform=${config.platform}`,
  ]
  if (config.shell !== undefined) parts.push(`shell=${config.shell}`)
  if (config.proxyJump !== undefined && config.proxyJump.length > 0) {
    parts.push(`jump=${config.proxyJump.map((h) => `${h.user}@${h.host}:${h.port}`).join(">")}`)
  }
  // The command itself may embed tokens or credentials of the proxy tool: never logged.
  if (config.proxyCommand !== undefined) parts.push("proxy=command")
  parts.push(
    `timeout=${config.timeout}ms`,
    `pool=${config.pool.command}/${config.pool.file}/${config.pool.stagger}`,
    `scope=${config.activateIn.length === 0 ? "always" : config.activateIn.join(",")}`,
    `debug=${config.debug ? "on" : "off"}`
  )
  if (config.extraOptions.length > 0) {
    parts.push(`sshOptions=${config.extraOptions.filter((token) => token !== "-o").join(",")}`)
  }
  return parts.join(" ")
}
