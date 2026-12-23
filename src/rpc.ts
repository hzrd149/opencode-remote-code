import { Rpc } from "@opencode/schema/rpc"

export { RemoteStatus, type StatusSnapshot, type StatusTarget } from "./status-rpc.js"

const session = { type: "string", minLength: 1 } as const
const sessionInput = { type: "object", properties: { sessionID: session }, required: ["sessionID"], additionalProperties: false } as const

/**
 * Target values are ephemeral; plugin options supply defaults for unset fields.
 * Paths (`key`, `agentSocket`, `sshConfig`, `knownHostsFile`) are local to the
 * OpenCode server. `password` and `passphrase` are never persisted or logged.
 * `ProxyCommand` is deliberately absent: it runs a local shell command, so it is
 * only accepted from plugin options, an `ssh` string or `~/.ssh/config`.
 */
export interface RuntimeTarget {
  ssh?: string
  host?: string
  port?: number
  user?: string
  key?: string
  password?: string
  /** Passphrase for an encrypted private key. */
  passphrase?: string
  agentSocket?: string
  /** Jump hosts: `[user@]host[:port]`, comma-separated, or "none". */
  proxyJump?: string
  /** OpenSSH client config to read; `false` (or "none") disables `~/.ssh/config`. */
  sshConfig?: string | false
  strictHostKeyChecking?: "yes" | "accept-new" | "no"
  /** Replaces the user known_hosts files. */
  knownHostsFile?: string | string[]
  workdir?: string
  platform?: "auto" | "posix" | "windows"
  shell?: string
}
export interface RuntimeConnectInput { sessionID: string; target: RuntimeTarget }
export interface RuntimeSessionInput { sessionID: string }
/** Reconnect to the session's persisted non-secret target; `target` overrides parts of it (e.g. auth). */
export interface RuntimeReconnectInput { sessionID: string; target?: RuntimeTarget }
export interface RuntimeStatus {
  sessionID: string
  phase: "local" | "connecting" | "connected" | "failed"
  workdir?: string
  platform?: string
  host?: string
  /** The ssh-config Host alias the target was given as, when it differs from host. */
  alias?: string
  port?: number
  user?: string
}
export const RuntimeTargetSchema = {
  type: "object",
  properties: {
    ssh: { type: "string" }, host: { type: "string" }, port: { type: "integer", minimum: 1, maximum: 65535 },
    user: { type: "string" }, key: { type: "string" }, password: { type: "string" }, passphrase: { type: "string" },
    agentSocket: { type: "string", minLength: 1 }, workdir: { type: "string" },
    proxyJump: { type: "string", minLength: 1 },
    sshConfig: { anyOf: [{ type: "string", minLength: 1 }, { const: false }] },
    strictHostKeyChecking: { enum: ["yes", "accept-new", "no"] },
    knownHostsFile: { anyOf: [{ type: "string", minLength: 1 }, { type: "array", items: { type: "string", minLength: 1 }, minItems: 1 }] },
    platform: { enum: ["auto", "posix", "windows"] }, shell: { type: "string" },
  },
  additionalProperties: false,
} as const
const output = {
  type: "object", properties: {
    sessionID: session, phase: { enum: ["local", "connecting", "connected", "failed"] },
    workdir: { type: "string" }, platform: { type: "string" },
    host: { type: "string" }, alias: { type: "string" }, port: { type: "integer" }, user: { type: "string" },
  }, required: ["sessionID", "phase"], additionalProperties: false,
} as const
const errors = { operation_failed: { type: "object", additionalProperties: false } } as const

export const RemoteRuntime = Rpc.define({
  id: "remote-code.runtime",
  events: {},
  methods: {
    connect: { input: { type: "object", properties: { sessionID: session, target: RuntimeTargetSchema }, required: ["sessionID", "target"], additionalProperties: false }, output, errors },
    status: { input: sessionInput, output, errors },
    disconnect: { input: sessionInput, output, errors },
    reconnect: { input: { type: "object", properties: { sessionID: session, target: RuntimeTargetSchema }, required: ["sessionID"], additionalProperties: false }, output, errors },
  },
})
