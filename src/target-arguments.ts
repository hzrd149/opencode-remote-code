import os from "node:os"
import { isIP } from "node:net"

export interface Arguments {
  host: string
  user: string
  port: number
  workdir: string
  key?: string
  agentSocket?: string
  sessionID?: string
}

/** `/remote connect` arguments: only what was typed, so plugin options keep supplying defaults. */
export interface CommandArguments {
  host: string
  user?: string
  port?: number
  workdir?: string
  key?: string
  agentSocket?: string
  platform?: "auto" | "posix" | "windows"
  shell?: string
}

/**
 * Tokenize only: no environment expansion, command substitution or shell execution.
 *
 * Quoting: single quotes keep everything literal; double quotes keep everything
 * literal except `\"`. Outside quotes a backslash escapes only a following
 * whitespace or quote character (`\ `, `\'`, `\"`); every other backslash is
 * literal, so unquoted Windows paths such as `C:\Users\me\.ssh\id_ed25519` and
 * `\\.\pipe\openssh-ssh-agent` survive unchanged. Quote a path that ends in a
 * backslash followed by more arguments (`'C:\'`).
 */
export function splitArguments(text: string): string[] {
  const args: string[] = []
  let word = "", quote = "", started = false
  for (let i = 0; i < text.length; i++) {
    const char = text[i]
    if (char === "\0") throw new Error("Arguments cannot contain NUL")
    const next = text[i + 1]
    if (char === "\\" && next !== undefined && quote !== "'" &&
        (quote === '"' ? next === '"' : next === "'" || next === '"' || /\s/.test(next))) {
      i++
      // An escaped newline continues the line.
      if (next !== "\n") word += next
      started = true
    } else if (quote) {
      if (char === quote) quote = ""
      else word += char
    } else if (char === "'" || char === '"') {
      quote = char
      started = true
    } else if (/\s/.test(char)) {
      if (started) args.push(word)
      word = ""
      started = false
    } else {
      word += char
      started = true
    }
  }
  if (quote) throw new Error("Unterminated quote in arguments")
  if (started) args.push(word)
  return args
}

/** `os.userInfo()` throws for UIDs without a passwd entry (common in containers). */
export function localUser(env: NodeJS.ProcessEnv = process.env): string {
  try {
    const name = os.userInfo().username
    if (name) return name
  } catch {
    // Fall back to the environment below.
  }
  const name = env.USER ?? env.USERNAME ?? env.LOGNAME
  if (name?.trim()) return name.trim()
  throw new Error("Cannot determine the local user name; pass --user or user@host")
}

interface Parsed {
  host: string
  values: Map<string, string>
}

function parse(args: string[], flags: string[]): Parsed | undefined {
  if (args.length === 1 && ["--help", "-h"].includes(args[0])) return
  let host: string | undefined
  const values = new Map<string, string>()
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg.startsWith("-")) {
      const eq = arg.startsWith("--") ? arg.indexOf("=") : -1
      const flag = eq === -1 ? arg : arg.slice(0, eq)
      if (["--help", "-h"].includes(flag)) throw new Error("--help cannot be combined with other arguments")
      if (!flags.includes(flag)) throw new Error(`Unknown option: ${flag}`)
      const value = eq === -1 ? args[++i] : arg.slice(eq + 1)
      if (!value || (eq === -1 && value.startsWith("--")) || value.includes("\0")) throw new Error(`Missing or invalid value for ${flag}`)
      if (values.has(flag)) throw new Error(`Repeated option: ${flag}`)
      values.set(flag, value)
    } else {
      if (host) throw new Error("Expected one SSH host")
      host = arg
    }
  }
  if (!host) throw new Error("An SSH host is required; use --help for usage")
  return { host, values }
}

function target(parsed: Parsed) {
  const { host, values } = parsed
  // The last @ separates the host, so UPN users such as alice@corp.example work.
  const at = host.lastIndexOf("@")
  const userPart = at === -1 ? undefined : host.slice(0, at)
  const hostPart = at === -1 ? host : host.slice(at + 1)
  if (userPart !== undefined && (!userPart || /\s|\0/.test(userPart))) throw new Error("Invalid SSH user")
  const match = /^(\[[^\]]+\]|[a-zA-Z0-9_.:-]+)$/.exec(hostPart)
  if (!match || match[1].startsWith("-")) throw new Error("Use [user@]hostname or an IP address, not an SSH command or URL")
  const hostname = match[1].replace(/^\[|\]$/g, "")
  if ((match[1].startsWith("[") || hostname.includes(":")) && isIP(hostname) !== 6) {
    throw new Error("Invalid IPv6 address; specify ports with --port, not host:port")
  }
  if (userPart && values.has("--user") && userPart !== values.get("--user")) throw new Error("Conflicting SSH users")
  const portText = values.get("--port")
  let port: number | undefined
  if (portText !== undefined) {
    port = Number(portText)
    if (!/^\d+$/.test(portText) || port < 1 || port > 65535) throw new Error("Port must be an integer from 1 to 65535")
  }
  const user = values.get("--user") ?? userPart
  if (user !== undefined && (!user || /\s|\0/.test(user))) throw new Error("Invalid SSH user")
  if (values.has("--key") && values.has("--agent-socket")) throw new Error("Use either --key or --agent-socket")
  return { host: hostname, user, port, workdir: values.get("--workdir"),
    key: values.get("--key"), agentSocket: values.get("--agent-socket") }
}

const TARGET_FLAGS = ["--workdir", "--user", "--port", "--key", "--agent-socket"]

/** Launcher arguments with launcher defaults (local user, port 22, login home). */
export function parseArguments(args: string[], allowSession = true): Arguments | undefined {
  const parsed = parse(args, [...TARGET_FLAGS, ...(allowSession ? ["--session"] : [])])
  if (!parsed) return
  const value = target(parsed)
  const sessionID = parsed.values.get("--session")
  if (sessionID && !/^ses[\w-]+$/.test(sessionID)) throw new Error("Invalid session ID")
  return { host: value.host, user: value.user ?? localUser(), port: value.port ?? 22, workdir: value.workdir ?? "~",
    key: value.key, agentSocket: value.agentSocket, sessionID }
}

/** `/remote connect` arguments: no defaults are invented, so plugin options still apply. */
export function parseCommandArguments(args: string[]): CommandArguments | undefined {
  const parsed = parse(args, [...TARGET_FLAGS, "--platform", "--shell"])
  if (!parsed) return
  const value = target(parsed)
  const platform = parsed.values.get("--platform")
  if (platform !== undefined && !["auto", "posix", "windows"].includes(platform)) {
    throw new Error("--platform must be auto, posix or windows")
  }
  const result: CommandArguments = { host: value.host }
  for (const [key, item] of Object.entries({ ...value, platform, shell: parsed.values.get("--shell") })) {
    if (item !== undefined) (result as unknown as Record<string, unknown>)[key] = item
  }
  return result
}
