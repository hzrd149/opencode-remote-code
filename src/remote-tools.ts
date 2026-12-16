/**
 * LLM-callable runtime tools: `remote_subagent`, `remote_connect`,
 * `remote_disconnect` and `remote_status`. Definitions and input checks only;
 * the session lifecycle lives in `runtime.ts`, which supplies `RemoteToolApi`.
 *
 * Permission actions (OpenCode rules match them like any other action):
 *   remote_subagent    resources ["user@host:port:workdir"], save ["user@host:port:*"]
 *   remote_connect     resources ["user@host:port:workdir"], save ["user@host:port:*"]
 *   remote_disconnect  resources ["user@host:port:workdir"] of the current target
 * `remote_status` only reports and asks for nothing. No tool accepts a password:
 * SSH agents, key files and plugin options are the only authentication sources.
 */

/** Permission action names; equal to the tool names so rules read naturally. */
export const REMOTE_SUBAGENT = "remote_subagent"
export const REMOTE_CONNECT = "remote_connect"
export const REMOTE_DISCONNECT = "remote_disconnect"
export const REMOTE_STATUS = "remote_status"

type Rule = { action: string; resource: string; effect: "allow" | "deny" | "ask" }

/**
 * Session rules for read-only debug sessions. OpenCode evaluates rules
 * last-match-wins, so these are appended after any inherited rules. File tools
 * (`write`, `edit`, `patch`) all assert the `edit` action.
 */
export const READ_ONLY_RULES: readonly Rule[] = [
  { action: "edit", resource: "*", effect: "deny" },
  { action: "shell", resource: "*", effect: "ask" },
  { action: REMOTE_CONNECT, resource: "*", effect: "deny" },
  { action: REMOTE_DISCONNECT, resource: "*", effect: "deny" },
]

/** Fields describing an SSH target in tool input. Never a password. */
export interface ToolTarget {
  host?: string
  user?: string
  port?: number
  workdir?: string
  key?: string
  agentSocket?: string
  platform?: "auto" | "posix" | "windows"
  shell?: string
}
export interface SubagentInput extends ToolTarget {
  agent?: string
  description: string
  prompt: string
  readOnly?: boolean
}

const TARGET_PROPERTIES = {
  host: { type: "string", minLength: 1, description: "SSH host name or IP address (no user@, no :port)." },
  user: { type: "string", minLength: 1, description: "SSH user. Defaults to the plugin option or the local OS user." },
  port: { type: "integer", minimum: 1, maximum: 65535, description: "SSH port. Defaults to the plugin option or 22." },
  workdir: { type: "string", description: "Remote working directory. Defaults to the remote login home." },
  key: { type: "string", minLength: 1, description: "Path to a private key file on the OpenCode server (not on the remote)." },
  agentSocket: { type: "string", minLength: 1, description: "Path to an SSH-agent socket on the OpenCode server." },
  platform: { enum: ["auto", "posix", "windows"], description: "Remote platform; auto-detected when omitted." },
  shell: { type: "string", minLength: 1, description: "Remote shell override (for example bash or pwsh)." },
} as const
const TARGET_KEYS = Object.keys(TARGET_PROPERTIES) as (keyof ToolTarget)[]

/** Reject secrets and unknown or mistyped fields before anything else happens. */
function check(input: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) throw new Error("Expected an object input")
  const value = input as Record<string, unknown>
  for (const key of Object.keys(value)) {
    if (/pass(word|phrase)?$/i.test(key)) {
      throw new Error("Passwords are never accepted in tool input; use an SSH agent, a key file or the plugin options")
    }
    if (!allowed.includes(key)) throw new Error(`Unknown field: ${key}`)
    const field = value[key]
    if (field === undefined) continue
    if (key === "port") {
      if (typeof field !== "number" || !Number.isInteger(field) || field < 1 || field > 65535) throw new Error("port must be an integer from 1 to 65535")
    } else if (key === "readOnly") {
      if (typeof field !== "boolean") throw new Error("readOnly must be a boolean")
    } else if (typeof field !== "string") throw new Error(`${key} must be a string`)
    else if (field.includes("\0")) throw new Error(`${key} cannot contain NUL`)
  }
  if (value.platform !== undefined && !["auto", "posix", "windows"].includes(value.platform as string)) {
    throw new Error("platform must be auto, posix or windows")
  }
  if (value.key !== undefined && value.agentSocket !== undefined) throw new Error("Use either key or agentSocket, not both")
  if (typeof value.host === "string" && (/[@\s/]/.test(value.host) || value.host.startsWith("-"))) {
    throw new Error("host must be a bare host name or IP address; pass user and port as separate fields")
  }
  return value
}

export function parseTarget(input: unknown): ToolTarget {
  return check(input, TARGET_KEYS) as ToolTarget
}

export function parseSubagentInput(input: unknown): SubagentInput {
  const value = check(input, [...TARGET_KEYS, "agent", "description", "prompt", "readOnly"])
  for (const key of ["description", "prompt"]) {
    if (typeof value[key] !== "string" || !(value[key] as string).trim()) throw new Error(`${key} is required`)
  }
  return value as unknown as SubagentInput
}

/** Only the target fields that were given. */
export function targetOf(input: ToolTarget): Record<string, unknown> {
  const target: Record<string, unknown> = {}
  for (const key of TARGET_KEYS) if (input[key] !== undefined) target[key] = input[key]
  return target
}

interface Message { type?: string; content?: unknown; error?: unknown }

/** Text of the last assistant message that has any, from `session.context`. */
export function finalAssistantText(messages: readonly unknown[]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i] as Message
    if (message?.type !== "assistant" || !Array.isArray(message.content)) continue
    const text = message.content
      .filter((part): part is { type: "text"; text: string } => part?.type === "text" && typeof part.text === "string")
      .map(part => part.text).join("").trim()
    if (text) return text
  }
}

export interface ToolCall {
  readonly sessionID: string
  readonly agent?: string
  readonly messageID: string
  readonly id: string
  readonly signal?: AbortSignal
}
type Result = { content: string; metadata?: Record<string, unknown> }

/** What `runtime.ts` provides to the tools. */
export interface RemoteToolApi {
  subagent(input: SubagentInput, call: ToolCall): Promise<Result>
  connect(input: ToolTarget, call: ToolCall): Promise<Result>
  disconnect(call: ToolCall): Promise<Result>
  status(call: ToolCall): Promise<Result>
}

const TARGET_HELP = "Authentication uses the OpenCode server's SSH agent, a key file path on that server or the plugin " +
  "options; passwords are never accepted. Host keys are verified against known_hosts."

/** Direct tools, not only reachable through the Code Mode catalog (as OpenCode's own builtins do). */
const DIRECT = { codemode: false } as const

export function createRemoteTools(api: RemoteToolApi) {
  return [
    {
      name: REMOTE_SUBAGENT,
      options: DIRECT,
      description: [
        "Run a debugging subagent on a remote machine over SSH and return its final report.",
        "The subagent gets its own child session whose shell, glob, grep, read, write, edit and patch tools run on the",
        "remote host; nothing is installed on that host. It is read-only by default (file edits denied, shell commands",
        "ask for approval); pass readOnly: false only when the task requires changes. Omit host to reuse the calling",
        "session's own remote target. Give a complete, self-contained prompt: the subagent does not see this conversation.",
        "The result includes the child sessionID. " + TARGET_HELP,
      ].join(" "),
      input: {
        type: "object",
        properties: {
          ...TARGET_PROPERTIES,
          agent: { type: "string", minLength: 1, description: "Agent for the subagent session. Defaults to the session default." },
          description: { type: "string", minLength: 1, description: "Short (3-8 word) description of the task." },
          prompt: { type: "string", minLength: 1, description: "Complete instructions for the remote subagent." },
          readOnly: { type: "boolean", description: "Deny file edits and ask before shell commands. Defaults to true." },
        },
        required: ["description", "prompt"],
        additionalProperties: false,
      },
      execute: async (input: unknown, call: ToolCall) => api.subagent(parseSubagentInput(input), call),
    },
    {
      name: REMOTE_CONNECT,
      options: DIRECT,
      description: [
        "Move THIS session onto a remote machine over SSH: from the next step on, shell, glob, grep, read, write, edit and",
        "patch run on that host. Use only when the user asks to work on a remote server. If the connection fails the",
        "session's file and shell tools stay blocked (never local) until a reconnect or remote_disconnect. " + TARGET_HELP,
      ].join(" "),
      input: { type: "object", properties: { ...TARGET_PROPERTIES }, required: ["host"], additionalProperties: false },
      execute: async (input: unknown, call: ToolCall) => {
        const target = parseTarget(input)
        if (!target.host) throw new Error("host is required")
        return api.connect(target, call)
      },
    },
    {
      name: REMOTE_DISCONNECT,
      options: DIRECT,
      description: "Disconnect THIS session from its remote target: from the next step on, shell and file tools run on the " +
        "local machine again. Use only when the user asks to leave the remote server.",
      input: { type: "object", properties: {}, additionalProperties: false },
      execute: async (input: unknown, call: ToolCall) => { check(input ?? {}, []); return api.disconnect(call) },
    },
    {
      name: REMOTE_STATUS,
      options: DIRECT,
      description: "Report whether this session's shell and file tools run locally or on a remote target, and which one.",
      input: { type: "object", properties: {}, additionalProperties: false },
      execute: async (input: unknown, call: ToolCall) => { check(input ?? {}, []); return api.status(call) },
    },
  ]
}
