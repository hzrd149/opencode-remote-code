/**
 * Thin glue between the OpenCode V2 plugin context and the remote tools.
 *
 * The tools are deliberately framework-free (`{ name, description, input, execute }`
 * with a plain JSON Schema), so they only need two things from the V2 context:
 *
 *  1. the typed identity of the current tool call (`sessionID` / `messageID` / `id`,
 *     plus `agent` for agent-scoped rules and `signal` for cancellation),
 *  2. a way to ask for permission (`ctx.permission.assert`).
 *
 * Everything below is type-only except `createPermissionGateway`, which is
 * created once per plugin `setup()` and injected into every tool factory.
 */

import type { Plugin } from "@opencode/plugin"

type DefineInput = Parameters<typeof Plugin.define>[0]

/** The `ctx` object handed to `Plugin.define({ setup })`. */
export type PluginContext = Parameters<DefineInput["setup"]>[0]

export type PermissionDomain = PluginContext["permission"]

export type AssertInput = Parameters<PermissionDomain["assert"]>[0]

/**
 * Identifies the tool call that is asking for permission.
 * Structurally compatible with the V2 `ToolContext` (extra fields ignored).
 */
export interface ToolCallIdentity {
  readonly sessionID: AssertInput["sessionID"]
  readonly messageID: string
  readonly id: string
  /** Agent running the call; forwarded so agent-scoped permission rules apply. */
  readonly agent?: AssertInput["agent"]
  /**
   * Aborts when the call is cancelled. Carried through for transports that can
   * honour it (e.g. remote exec); tools that ignore it still finish normally.
   */
  readonly signal?: AbortSignal
}

export interface PermissionRequest {
  /** V2 permission action (`read`, `edit`, `shell`, ...). V1 called this `permission`. */
  action: string
  /** V1 `patterns`. */
  resources: string[]
  /** V1 `always` — resources that should be remembered as "always allow". */
  save?: string[]
  metadata?: Record<string, unknown>
}

export type PermissionGateway = (
  identity: ToolCallIdentity,
  request: PermissionRequest
) => Promise<void>

/**
 * Build the `ctx.permission.assert` wrapper used by all tools.
 * This replaces V1's `ctx.ask({ permission, patterns, always, metadata })`.
 */
export function createPermissionGateway(permission: PermissionDomain): PermissionGateway {
  return async function assertPermission(identity, request) {
    if (!identity?.sessionID) {
      // Without a session we cannot evaluate permission rules; fail closed.
      throw new Error("Remote Code: permission check requires a session id")
    }
    // Optional keys are only added when present: V2 encodes `save`/`metadata`
    // as `optionalKey`, so an explicit `undefined` is not the same as omitting.
    await permission.assert({
      sessionID: identity.sessionID,
      ...(identity.agent ? { agent: identity.agent } : {}),
      action: request.action,
      resources: request.resources,
      ...(request.save ? { save: request.save } : {}),
      ...(request.metadata ? { metadata: request.metadata } : {}),
      source: {
        type: "tool",
        messageID: identity.messageID,
        id: identity.id,
      },
    } as AssertInput)
  }
}

/** `Tool.TextContent` | `Tool.FileContent` (`@opencode/schema/tool`). */
export type RemoteToolContent =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "file"; readonly uri: string; readonly mime: string; readonly name?: string }

/**
 * What each tool `execute` resolves to: the V2 `Tool.Result`.
 *
 * `output` is the structured value checked against the tool's `output` schema
 * (only returned by tools that declare one); `content` is what the model sees,
 * either plain text or text/file parts (a file part carries an image or PDF as
 * a `data:` URI).
 */
export interface RemoteToolResult {
  output?: unknown
  content: string | ReadonlyArray<RemoteToolContent>
  metadata?: Record<string, any>
}

/** `Tool.Options` subset: `permission` names the action that gates the tool for agents. */
export interface RemoteToolOptions {
  readonly namespace?: string
  readonly permission?: string
  readonly codemode?: boolean
}

/**
 * The V2 tool shape, framework-free.
 *
 * `input` (and `output`, when declared) are plain JSON Schema objects (no zod,
 * no effect Schema), which V2 accepts directly (`Tool.ValueSchema` includes
 * `JsonSchema.JsonSchema`).
 */
export interface RemoteToolDefinition {
  name: string
  description: string
  input: Record<string, unknown>
  output?: Record<string, unknown>
  options?: RemoteToolOptions
  execute(input: any, context: ToolCallIdentity): Promise<RemoteToolResult>
}
