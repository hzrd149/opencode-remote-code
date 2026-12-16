/**
 * Pure-JS OpenSSH client configuration (`~/.ssh/config`) resolution.
 *
 * Supported: `Host` patterns (`*`, `?`, `!negation`), a `Match` subset
 * (`all`, `host`, `originalhost`, `user`, `localuser`, `final`, `!` negation;
 * `exec` is never run — it is treated as "no match" with a warning),
 * `Include` (globs; relative paths are relative to `~/.ssh`), first-value-wins
 * semantics (`IdentityFile` accumulates), quoted arguments and `Key=Value`.
 *
 * Token (`%h %p %r %u %d %n %l %%`) and `~` expansion happen in the caller
 * (`config.ts`) once the final host, port and user are known: see
 * `expandSshTokens()` and `expandTilde()`.
 *
 * Reading is synchronous and never throws: an unreadable file is skipped
 * (`ENOENT` silently, other errors with a warning) — a broken ssh config must
 * not crash OpenCode. Nothing here spawns processes or opens sockets.
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

/** Keywords whose every occurrence counts (OpenSSH: identity files, forwards …). */
const MULTI_VALUE = new Set(["identityfile", "certificatefile", "localforward", "remoteforward", "dynamicforward", "sendenv", "setenv"])
/** Keywords whose value is the raw remainder of the line (it is a command). */
const RAW_VALUE = new Set(["proxycommand", "localcommand", "knownhostscommand", "remotecommand"])
const MAX_INCLUDE_DEPTH = 16

export interface SshConfigLookup {
  /** The host as typed (alias); `Host` patterns match against it. */
  host: string
  /** The remote user requested explicitly, if any (`Match user`). */
  user?: string
  /** Config file to read; default `~/.ssh/config`. */
  file?: string
  home?: string
  /** One-shot warning sink; `key` de-duplicates. */
  warn?: (key: string, message: string) => void
}

export interface SshConfigResult {
  /** First value of a (lowercase) keyword. */
  get(keyword: string): string | undefined
  /** Every value of a (lowercase) keyword, in file order. */
  all(keyword: string): string[]
  /** Lowercase keywords that were set. */
  keys(): string[]
}

export function defaultSshConfigFile(home = os.homedir()): string {
  return path.join(home, ".ssh", "config")
}

/** `~` and `~/x` (also `~\x`) → home; anything else unchanged. */
export function expandTilde(value: string, home = os.homedir()): string {
  if (value === "~") return home
  if (value.startsWith("~/") || value.startsWith("~\\")) return path.join(home, value.slice(2))
  return value
}

/**
 * OpenSSH percent tokens. Unknown tokens are left as-is (with a warning by the
 * caller if it cares); `%%` is a literal `%`.
 */
export function expandSshTokens(value: string, tokens: Record<string, string>): string {
  return value.replace(/%(.)/g, (whole, ch: string) => {
    if (ch === "%") return "%"
    const replacement = tokens[ch]
    return replacement === undefined ? whole : replacement
  })
}

/** Standard token table for a resolved target. */
export function sshTokens(input: {
  host: string
  port: number
  user: string
  originalHost: string
  home?: string
}): Record<string, string> {
  let localUser = "unknown"
  try {
    localUser = os.userInfo().username || localUser
  } catch {
    /* stripped-down environments */
  }
  let localHost = "localhost"
  try {
    localHost = os.hostname() || localHost
  } catch {
    /* ignore */
  }
  return {
    h: input.host,
    p: String(input.port),
    r: input.user,
    n: input.originalHost,
    u: localUser,
    d: input.home ?? os.homedir(),
    l: localHost.split(".")[0] ?? localHost,
    L: localHost.split(".")[0] ?? localHost,
  }
}

/** One parsed config line. */
export interface SshConfigLine {
  keyword: string
  args: string[]
  /** Unparsed remainder (for command-valued keywords). */
  raw: string
}

/**
 * Split one config line: `Keyword value…` or `Keyword=value…`. Arguments
 * honour "double" and 'single' quotes; an unquoted `#` starts a comment.
 */
export function parseSshConfigLine(line: string): SshConfigLine | undefined {
  const trimmed = line.trim()
  if (trimmed === "" || trimmed.startsWith("#")) return undefined
  const match = /^([A-Za-z][A-Za-z0-9]*)\s*(?:=\s*|\s+|$)([\s\S]*)$/.exec(trimmed)
  if (!match) return undefined
  const keyword = (match[1] as string).toLowerCase()
  const raw = (match[2] ?? "").trim()
  return { keyword, args: splitArgs(raw), raw }
}

function splitArgs(text: string): string[] {
  const out: string[] = []
  let i = 0
  while (i < text.length) {
    while (i < text.length && /\s/.test(text[i] as string)) i++
    if (i >= text.length) break
    if (text[i] === "#") break
    let current = ""
    while (i < text.length && !/\s/.test(text[i] as string)) {
      const ch = text[i] as string
      if (ch === '"' || ch === "'") {
        const end = text.indexOf(ch, i + 1)
        if (end === -1) {
          current += text.slice(i + 1)
          i = text.length
          break
        }
        current += text.slice(i + 1, end)
        i = end + 1
        continue
      }
      if (ch === "\\" && i + 1 < text.length && /["'\\\s]/.test(text[i + 1] as string)) {
        current += text[i + 1]
        i += 2
        continue
      }
      current += ch
      i++
    }
    out.push(current)
  }
  return out
}

/** OpenSSH `match_pattern`: `*` and `?`, case-insensitive. */
export function sshPatternMatch(value: string, pattern: string): boolean {
  const source = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")
  return new RegExp(`^${source}$`, "i").test(value)
}

/**
 * OpenSSH pattern-list semantics: any negated match vetoes, otherwise at least
 * one positive pattern must match. Patterns may be comma or space separated.
 */
export function sshPatternListMatch(value: string, patterns: readonly string[]): boolean {
  let matched = false
  for (const entry of patterns.flatMap((p) => p.split(","))) {
    if (entry === "") continue
    const negated = entry.startsWith("!")
    const pattern = negated ? entry.slice(1) : entry
    if (!sshPatternMatch(value, pattern)) continue
    if (negated) return false
    matched = true
  }
  return matched
}

/** Expand a (possibly globbed) Include path into existing files, sorted. */
function expandInclude(pattern: string, home: string): string[] {
  let expanded = expandTilde(pattern, home)
  if (!path.isAbsolute(expanded)) expanded = path.join(home, ".ssh", expanded)
  if (!/[*?[]/.test(expanded)) return [expanded]
  const root = path.parse(expanded).root
  const segments = expanded.slice(root.length).split(/[\\/]+/).filter((s) => s !== "")
  let candidates = [root]
  for (const segment of segments) {
    const next: string[] = []
    for (const base of candidates) {
      if (!/[*?[]/.test(segment)) {
        next.push(path.join(base, segment))
        continue
      }
      let names: string[]
      try {
        names = fs.readdirSync(base)
      } catch {
        continue
      }
      for (const name of names.sort()) {
        if (name.startsWith(".") && !segment.startsWith(".")) continue
        if (sshPatternMatch(name, segment)) next.push(path.join(base, name))
      }
    }
    candidates = next
  }
  return candidates
}

interface EvalState {
  lookup: Required<Pick<SshConfigLookup, "host" | "home">> & SshConfigLookup
  values: Map<string, string[]>
  depth: number
  warn: (key: string, message: string) => void
}

function localUserName(): string {
  try {
    return os.userInfo().username
  } catch {
    return ""
  }
}

/** Evaluate a `Match` line against what is known so far. */
function evaluateMatch(args: string[], state: EvalState, where: string): boolean {
  const currentHost = state.values.get("hostname")?.[0]?.replace(/%h/g, state.lookup.host) ?? state.lookup.host
  const currentUser = state.values.get("user")?.[0] ?? state.lookup.user ?? localUserName()
  let result = true
  for (let i = 0; i < args.length; i++) {
    let criterion = (args[i] as string).toLowerCase()
    const negated = criterion.startsWith("!")
    if (negated) criterion = criterion.slice(1)
    let ok: boolean
    switch (criterion) {
      case "all":
        ok = true
        break
      case "canonical":
        ok = false
        break
      case "final":
        // There is a single pass here; "final" blocks still apply.
        ok = true
        break
      case "host":
      case "originalhost":
      case "user":
      case "localuser": {
        const value = args[++i]
        if (value === undefined) {
          state.warn(`match-missing:${criterion}`, `ssh config ${where}: "Match ${criterion}" needs an argument; block ignored.`)
          return false
        }
        const subject =
          criterion === "host" ? currentHost
            : criterion === "originalhost" ? state.lookup.host
              : criterion === "user" ? currentUser
                : localUserName()
        ok = sshPatternListMatch(subject, [value])
        break
      }
      case "exec":
        i++
        state.warn(
          "match-exec",
          `ssh config ${where}: "Match exec" is not evaluated (the plugin never runs commands from ssh config ` +
            `to decide matching); such blocks are treated as not matching.`
        )
        return false
      default:
        // tagged, localnetwork, address, …: unknown → the block does not apply.
        if (["tagged", "localnetwork", "address", "localaddress", "localport", "rdomain", "version", "sessiontype", "command"].includes(criterion)) i++
        state.warn(`match-unknown:${criterion}`, `ssh config ${where}: "Match ${criterion}" is not supported; block ignored.`)
        return false
    }
    if (negated) ok = !ok
    if (!ok) result = false
  }
  return result
}

function evaluateFile(file: string, state: EvalState, inherited: boolean): void {
  let text: string
  try {
    text = fs.readFileSync(file, "utf8")
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code !== "ENOENT" && code !== "ENOTDIR") {
      state.warn(`read:${file}`, `cannot read ssh config ${file} (${code ?? (err as Error).message}); skipping it.`)
    }
    return
  }
  let active = inherited
  const lines = text.split(/\r?\n/)
  for (let n = 0; n < lines.length; n++) {
    const parsed = parseSshConfigLine(lines[n] ?? "")
    if (!parsed) continue
    const where = `${path.basename(file)}:${n + 1}`
    const { keyword, args } = parsed
    if (keyword === "host") {
      active = inherited && sshPatternListMatch(state.lookup.host, args)
      continue
    }
    if (keyword === "match") {
      active = inherited && evaluateMatch(args, state, where)
      continue
    }
    if (!active) continue
    if (keyword === "include") {
      if (state.depth >= MAX_INCLUDE_DEPTH) {
        state.warn("include-depth", `ssh config ${where}: Include nested too deeply; ignored.`)
        continue
      }
      for (const pattern of args) {
        for (const included of expandInclude(pattern, state.lookup.home)) {
          state.depth++
          evaluateFile(included, state, true)
          state.depth--
        }
      }
      continue
    }
    const value = RAW_VALUE.has(keyword) ? parsed.raw : args.join(" ")
    if (value === "") continue
    // ProxyJump and ProxyCommand compete: whichever comes first wins (OpenSSH).
    if (keyword === "proxyjump" && state.values.has("proxycommand")) continue
    if (keyword === "proxycommand" && state.values.has("proxyjump")) continue
    const existing = state.values.get(keyword)
    if (existing === undefined) state.values.set(keyword, [value])
    else if (MULTI_VALUE.has(keyword)) existing.push(value)
    // otherwise: first value wins
  }
}

/** Resolve the effective options for one host. Never throws. */
export function resolveSshConfig(lookup: SshConfigLookup): SshConfigResult {
  const home = lookup.home ?? os.homedir()
  const file = lookup.file ?? defaultSshConfigFile(home)
  const state: EvalState = {
    lookup: { ...lookup, home },
    values: new Map(),
    depth: 0,
    warn: lookup.warn ?? ((_key, message) => console.warn(`[remote-code] ${message}`)),
  }
  try {
    evaluateFile(file, state, true)
  } catch (err) {
    state.warn("ssh-config-error", `could not evaluate ssh config: ${(err as Error).message}`)
  }
  return {
    get: (keyword) => state.values.get(keyword.toLowerCase())?.[0],
    all: (keyword) => [...(state.values.get(keyword.toLowerCase()) ?? [])],
    keys: () => [...state.values.keys()],
  }
}

/** One `ProxyJump` hop as written: `[user@]host[:port]` or `ssh://[user@]host[:port]`. */
export interface JumpSpec {
  host: string
  user?: string
  port?: number
}

/** Split a `ProxyJump` / `-J` value into hops; `none` → []. Throws on garbage. */
export function parseProxyJump(value: string): JumpSpec[] {
  const trimmed = value.trim()
  if (trimmed === "" || trimmed.toLowerCase() === "none") return []
  return trimmed.split(",").map((raw) => {
    let spec = raw.trim()
    if (/^ssh:\/\//i.test(spec)) spec = spec.slice(6).replace(/\/$/, "")
    const at = spec.lastIndexOf("@")
    const user = at === -1 ? undefined : spec.slice(0, at)
    let rest = at === -1 ? spec : spec.slice(at + 1)
    let port: number | undefined
    const bracketed = /^\[([^\]]+)\](?::(\d+))?$/.exec(rest)
    if (bracketed) {
      rest = bracketed[1] as string
      if (bracketed[2] !== undefined) port = Number(bracketed[2])
    } else {
      const colon = /^([^:]+):(\d+)$/.exec(rest)
      if (colon) {
        rest = colon[1] as string
        port = Number(colon[2])
      }
    }
    if (rest === "" || /\s/.test(rest) || (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535))) {
      throw new Error(
        `Remote Code: invalid ProxyJump hop ${JSON.stringify(raw.trim())}. Expected "[user@]host[:port]", ` +
          `comma-separated for a chain.`
      )
    }
    return { host: rest, ...(user ? { user } : {}), ...(port !== undefined ? { port } : {}) }
  })
}
