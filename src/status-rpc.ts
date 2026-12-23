import { Rpc } from "@opencode/schema/rpc"
import type { LinkState } from "./ssh-pool.js"

export interface StatusTarget {
  host: string
  /** The ssh-config Host alias the target was given as, when known separately from host. */
  alias?: string
  port: number
  user: string
  workdir?: string
  platform?: string
}

export interface StatusSnapshot {
  /** `runtime`: per-session /remote targets. `fixed`: one target from the plugin options. */
  mode: "runtime" | "fixed"
  phase: "local" | "connecting" | "connected" | "failed"
  /** Where the session's shell and file tools run right now. */
  tools: "local" | "remote" | "blocked"
  target?: StatusTarget
  /** Transport health while connected: a dropped connection reconnects without leaving `connected`. */
  link?: LinkState
  reason?: string
  readOnly?: boolean
  /** Parent session whose connection this session shares. */
  sharedWith?: string
}

const string = { type: "string" } as const

/** Read-only status for display, registered in both modes. Secrets are redacted by the server. */
export const RemoteStatus = Rpc.define({
  id: "remote-code.status",
  events: {},
  methods: {
    snapshot: {
      input: { type: "object", properties: { sessionID: { type: "string", minLength: 1 } }, required: ["sessionID"], additionalProperties: false },
      output: {
        type: "object",
        properties: {
          mode: { enum: ["runtime", "fixed"] },
          phase: { enum: ["local", "connecting", "connected", "failed"] },
          tools: { enum: ["local", "remote", "blocked"] },
          target: {
            type: "object",
            properties: { host: string, alias: string, port: { type: "integer" }, user: string, workdir: string, platform: string },
            required: ["host", "port", "user"], additionalProperties: false,
          },
          link: {
            type: "object",
            properties: { state: { enum: ["up", "reconnecting", "down"] }, attempt: { type: "integer" }, maxAttempts: { type: "integer" }, error: string },
            required: ["state"], additionalProperties: false,
          },
          reason: string, readOnly: { type: "boolean" }, sharedWith: string,
        },
        required: ["mode", "phase", "tools"], additionalProperties: false,
      },
      errors: { operation_failed: { type: "object", additionalProperties: false } },
    },
  },
})
