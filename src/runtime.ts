import path from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { createRemoteBackend } from "./backend.js"
import { loadConfig, isWithinActivateIn, redactSecrets, type RemoteConfig } from "./config.js"
import { RuntimeRouter } from "./runtime-router.js"
import { RemoteRuntime, RuntimeTargetSchema, type RuntimeConnectInput, type RuntimeReconnectInput, type RuntimeSessionInput,
  type RuntimeStatus } from "./rpc.js"
import { RemoteStatus, type StatusSnapshot } from "./status-rpc.js"
import { resolveSSHAuth } from "./ssh-auth.js"
import { applyBlockedContext, remoteDelegation } from "./system-prompt.js"
import { createRemoteTools, finalAssistantText, READ_ONLY_RULES, REMOTE_CONNECT, REMOTE_DISCONNECT, REMOTE_SUBAGENT,
  targetOf, type SubagentInput, type ToolCall, type ToolTarget } from "./remote-tools.js"
import type { PluginContext } from "./v2-bridge.js"
import { parseCommandArguments, splitArguments } from "./target-arguments.js"

const REMOTE_HELP = [
  "Usage: /remote connect [user@]host [--workdir PATH] [--user USER] [--port PORT] [--agent-socket PATH | --key PATH]",
  "         [--platform auto|posix|windows] [--shell SHELL] | reconnect [FLAGS] | status | disconnect",
  "reconnect reuses this session's last target (kept across restarts, forks and moves); flags override parts of it.",
  "Unset values come from the plugin options; otherwise the user is the local OS user, the port 22 and the workdir the",
  "remote login home. Flags accept --flag VALUE or --flag=VALUE. Relative --key/--agent-socket paths resolve against",
  "the session directory. Quote paths containing spaces. A backslash is literal (C:\\Users\\me works unquoted) except",
  "before a space or quote. Ports require --port; IPv6 may be bare or bracketed. ~/.ssh/config Host aliases work.",
  "No shell expansion is performed. Passwords and key passphrases are only accepted through the runtime RPC.",
].join("\n")

type Backend = Awaited<ReturnType<typeof createRemoteBackend>>
/** Who chose a target: the user (RPC, /remote) or the model (remote_connect, remote_subagent). */
type Origin = "user" | "model"

/**
 * One SSH backend shared by a session and the subagent children that inherit
 * its target. Each session holds its own handle; the backend closes when the
 * last handle is closed, so a parent disconnect never closes a connection a
 * child still holds (and vice versa).
 */
interface Shared { backend: Backend; refs: number }
type Handle = Backend & { readonly shared: Shared }
function handle(shared: Shared): Handle {
  shared.refs++
  let closed = false
  return { ...shared.backend, shared, close: async () => {
    if (closed) return
    closed = true
    if (--shared.refs === 0) await shared.backend.close()
  } }
}
/** First handle of a newly opened backend. */
function share(backend: Backend): Handle { return handle({ backend, refs: 0 }) }
/** Another handle on a live backend; refuses one that was already closed. */
function acquire(shared: Shared): Handle {
  if (shared.refs <= 0) throw new Error("The remote connection was already closed")
  return handle(shared)
}
type Json = Parameters<PluginContext["storage"]["set"]>[1]
const NAMES = ["shell", "glob", "grep", "read", "write", "edit", "patch"]
/** Fail-closed marker; its value is non-secret target metadata (never passwords or key paths). */
const MARKER = "runtime/session/"
/** The user explicitly chose local tools for a session that inherited a remote lineage. */
const LOCAL = "runtime/local/"
/** Read-only debug session (remote_subagent readOnly, or a child of one): file edits are refused. */
const READONLY = "runtime/readonly/"
const EDITORS = ["write", "edit", "patch"]
const LEGACY_KEYS = ["ssh", "sshCommand", "ssh-command", "host"]
/** Auth selectors: a target that chooses one must not inherit another from plugin options. */
const AUTH_KEYS = ["key", "identityFile", "identity", "keyFile", "key-file", "identity-file",
  "password", "agentSocket", "agent-socket", "passphrase", "keyPassphrase", "key-passphrase"]

/** Non-secret target description persisted with the marker for one-step reconnect. */
export interface TargetMeta {
  host: string
  port: number
  user: string
  workdir?: string
  platform?: string
  shell?: string
}

function parseMeta(value: unknown): TargetMeta | undefined {
  if (typeof value !== "object" || value === null) return
  const meta = value as Record<string, unknown>
  if (typeof meta.host !== "string" || typeof meta.user !== "string" || typeof meta.port !== "number") return
  const out: TargetMeta = { host: meta.host, port: meta.port, user: meta.user }
  for (const key of ["workdir", "platform", "shell"] as const) if (typeof meta[key] === "string") out[key] = meta[key]
  return out
}

function bracket(host: string) { return host.includes(":") ? `[${host}]` : host }
export function describeTarget(meta: TargetMeta): string { return `${meta.user}@${bracket(meta.host)}:${meta.port}` }
function quote(value: string) { return /^[\w@%+=:,./~[\]-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'` }
export function reconnectHint(meta?: TargetMeta): string {
  if (!meta) return "/remote connect [user@]host"
  return ["/remote connect", quote(`${meta.user}@${bracket(meta.host)}`), ...(meta.port !== 22 ? ["--port", String(meta.port)] : []),
    ...(meta.workdir ? ["--workdir", quote(meta.workdir)] : []),
    ...(meta.platform ? ["--platform", meta.platform] : []), ...(meta.shell ? ["--shell", quote(meta.shell)] : [])].join(" ")
}
function blockedReason(origin: string, meta?: TargetMeta) {
  return `${origin}${meta ? `; last target ${describeTarget(meta)}` : ""}. Reconnect with \`${reconnectHint(meta)}\` ` +
    "(add --key/--agent-socket as needed) or run `/remote disconnect` to use local tools"
}

/** The cause alone, without the target and reconnect advice `blockedReason` appends. */
function cause(reason: string) { return reason.split(/; last target |\. Reconnect with `/, 1)[0] }

/** Directory identity: case-insensitive on Windows. */
export function samePath(a: string, b: string, platform = process.platform): boolean {
  const fold = (value: string) => {
    const resolved = path.resolve(value)
    return platform === "win32" ? resolved.toLowerCase() : resolved
  }
  return fold(a) === fold(b)
}

/** Reusable secrets: never sent to (or used for) a host the model picked. */
const SECRET_KEYS = ["password", "passphrase", "keyPassphrase", "key-passphrase"]

/**
 * Plugin options supply defaults for a runtime target. When the target picks an
 * authentication method, inherited credentials of any kind are dropped so a
 * global key/password can never override (or silently accompany) it.
 * `inheritSecrets: false` (model-chosen targets) also drops the inherited
 * password and passphrase; keys and agents stay (public-key authentication
 * hands the server no reusable secret).
 */
export function mergeTarget(options: Record<string, unknown>, target: Record<string, unknown>, directory?: string,
  inheritSecrets = true) {
  const base: Record<string, unknown> = { ...options }
  delete base.runtime
  if (!inheritSecrets) for (const key of SECRET_KEYS) delete base[key]
  const sshIdentity = typeof target.ssh === "string" && /(^|\s)-i/.test(target.ssh)
  if (sshIdentity || ["key", "password", "agentSocket"].some(key => target[key] !== undefined)) {
    for (const key of AUTH_KEYS) delete base[key]
  }
  // An ssh string describes the whole target; option defaults would only conflict.
  if (target.ssh !== undefined) for (const key of ["user", "port"]) delete base[key]
  const merged: Record<string, unknown> = { ...base, ...target }
  if (directory) {
    for (const key of ["key", "agentSocket"]) {
      const value = merged[key]
      // Relative local paths are relative to the session, not the service's CWD.
      if (typeof value === "string" && value && !path.isAbsolute(value) && !/^~([\\/]|$)/.test(value) &&
          !/^\\\\[.?]\\/.test(value)) {
        merged[key] = path.resolve(directory, value)
      }
    }
  }
  return merged
}

/** Test seams; production always opens a real SSH backend. */
export interface RuntimeDependencies {
  openBackend?: (ctx: PluginContext, config: RemoteConfig) => Promise<Backend>
}

export async function setupRuntime(ctx: PluginContext, dependencies: RuntimeDependencies = {}) {
  const openBackend = dependencies.openBackend ?? createRemoteBackend
  const options = ctx.options as Record<string, unknown>
  // Configuration problems must not stop routing: restored remote sessions still
  // need to be blocked. Connect reports the problem instead.
  let configError: string | undefined
  if (LEGACY_KEYS.some(key => options[key])) {
    configError = "Use runtime mode without a configured ssh/host, or omit runtime for legacy mode"
  } else {
    try { loadConfig({ ...options, host: "runtime.invalid" }) }
    catch (error) { console.error(`[remote-code] invalid runtime options: ${redactSecrets((error as Error).message, options)}`) }
  }
  if (configError) console.error(`[remote-code] ${configError}`)

  const metas = new Map<string, TargetMeta>()
  const router = new RuntimeRouter<Handle>(async (sessionID, remote, meta) => {
    if (remote) {
      const parsed = parseMeta(meta)
      if (parsed) metas.set(sessionID, parsed)
      await ctx.storage.set(MARKER + sessionID, (parsed ?? metas.get(sessionID) ?? true) as Json)
      // A new target supersedes an earlier explicit disconnect (the marker wins anyway).
      await ctx.storage.remove(LOCAL + sessionID).catch(() => {})
    } else await ctx.storage.remove(MARKER + sessionID)
  })
  /**
   * Subagent inheritance: children attached to a parent's shared backend.
   * A parent disconnect is refused while one of them has tool calls (or a
   * remote_subagent run) in flight; otherwise they are released with the
   * parent: blocked, marker kept, never local.
   */
  const children = new Map<string, Set<string>>()
  const parents = new Map<string, string>()
  /** Children whose remote_subagent call is still running. */
  const spawned = new Set<string>()
  const readOnly = new Set<string>()
  let after: string | undefined
  do {
    const page = await ctx.storage.scan({ prefix: MARKER, ...(after ? { after } : {}) })
    for (const entry of page.entries) {
      const id = entry.key.slice(MARKER.length)
      const meta = parseMeta(entry.value)
      if (meta) metas.set(id, meta)
      router.restore(id, blockedReason("restored after a restart", meta))
    }
    after = page.next
  } while (after)
  after = undefined
  do {
    const page = await ctx.storage.scan({ prefix: READONLY, ...(after ? { after } : {}) })
    for (const entry of page.entries) readOnly.add(entry.key.slice(READONLY.length))
    after = page.next
  } while (after)

  const reload = () => ctx.tool.reload().catch(() => {})
  function adopt(parentID: string, childID: string) {
    parents.set(childID, parentID)
    let set = children.get(parentID)
    if (!set) children.set(parentID, set = new Set())
    set.add(childID)
  }
  function orphan(childID: string) {
    const parentID = parents.get(childID)
    if (!parentID) return
    parents.delete(childID)
    children.get(parentID)?.delete(childID)
    if (!children.get(parentID)?.size) children.delete(parentID)
  }
  async function markReadOnly(id: string, updatePermissions: boolean) {
    readOnly.add(id)
    await ctx.storage.set(READONLY + id, true).catch(() => {})
    if (!updatePermissions) return
    // Host-side rules too, so shell asks; appended because rules are last-match-wins.
    const value = await ctx.session.get({ sessionID: id as never }).catch(() => undefined) as
      { permissions?: { action: string; resource: string; effect: "allow" | "deny" | "ask" }[] } | undefined
    await ctx.session.update({ sessionID: id as never, permissions: [...(value?.permissions ?? []), ...READ_ONLY_RULES] })
      .catch(error => console.error(`[remote-code] could not apply read-only rules to ${id}: ${(error as Error).message}`))
  }
  async function clearReadOnly(id: string) {
    if (!readOnly.delete(id)) return
    await ctx.storage.remove(READONLY + id).catch(() => {})
  }
  /** Release inherited children of a session that lost its target. Returns true when anything changed. */
  async function releaseChildren(parentID: string, origin: string): Promise<boolean> {
    let changed = false
    for (const child of [...(children.get(parentID) ?? [])]) {
      orphan(child)
      if (!await router.release(child, blockedReason(origin, metas.get(child)))) continue
      changed = true
      await notify(child, `Remote Code: ${origin}; this subagent session's shell and file tools are blocked (never local) ` +
        "until it reconnects with /remote reconnect or runs /remote disconnect.")
    }
    return changed
  }
  function busyChildren(parentID: string) {
    return [...(children.get(parentID) ?? [])].filter(child => router.running(child) || spawned.has(child))
  }

  /**
   * Fail closed for sessions that inherit a remote lineage: forks and child
   * sessions of a remote session, and sessions whose marker another instance
   * wrote (moved sessions). Checked once per session, before tools or prompts.
   * Children of a CONNECTED parent (native subagents) share its backend instead.
   */
  const lineage = new Map<string, Promise<void>>()
  async function inherit(id: string, origin: string, meta?: TargetMeta) {
    if (!router.block(id, blockedReason(origin, meta))) return
    if (meta) metas.set(id, meta)
    await ctx.storage.set(MARKER + id, (meta ?? true) as Json)
  }
  /** Route a child session to its connected parent's existing backend. */
  async function attach(id: string, parentID: string): Promise<boolean> {
    const parent = router.connection(parentID)
    if (!parent || router.status(parentID) !== "connected") return false
    const meta = metas.get(parentID) ?? { host: parent.host, port: parent.port, user: parent.user, workdir: parent.workdir }
    // Adopt first: a parent disconnect while this child connects releases it too.
    adopt(parentID, id)
    try {
      await router.connect(id, async () => acquire(parent.shared), meta)
      // The parent lost its target between acquire and now: do not outlive it.
      if (router.connection(parentID)?.shared !== parent.shared) throw new Error("The parent's remote connection was closed")
    } catch (error) {
      orphan(id)
      // The parent closed concurrently: stay blocked (never local).
      const reason = blockedReason(`child of remote session ${parentID}: ${(error as Error).message}`, meta)
      if (router.connection(id)) await router.release(id, reason)
      else if (router.status(id) !== "local") router.restore(id, reason)
      else await inherit(id, `child of remote session ${parentID}`, meta)
      return false
    }
    lineage.set(id, Promise.resolve())
    if (readOnly.has(parentID)) await markReadOnly(id, true)
    void reload()
    return true
  }
  async function inspect(id: string, seen: Set<string>) {
    // The marker wins over a (possibly stale) local choice: a session that was
    // reconnected after a disconnect, here or in another instance, is remote.
    const stored = await ctx.storage.get(MARKER + id)
    if (stored !== undefined && stored !== null) {
      const meta = parseMeta(stored)
      if (meta) metas.set(id, meta)
      router.block(id, blockedReason("remote session resumed here", meta))
      return
    }
    if (await ctx.storage.get(LOCAL + id) !== undefined) return
    let value: { parentID?: string; fork?: { sessionID?: string } }
    try {
      value = await ctx.session.get({ sessionID: id as never }) as typeof value
    } catch (error) {
      // A deleted session (its marker, checked above, is gone too) has no
      // lineage to pass on; any other failure fails closed (and is retried).
      if ((error as { _tag?: unknown } | undefined)?._tag === "SessionNotFoundError") return
      throw error
    }
    const forked = value.fork?.sessionID
    for (const source of [forked, value.parentID]) {
      if (!source || seen.has(source)) continue
      // A failing lineage check (storage, session lookup) fails closed: it
      // rejects this inspection too, which is not cached, so it is retried.
      await guard(source, new Set([...seen, id]))
      if (router.status(source) === "local") continue
      // Forks copy a transcript and stay blocked; subagent children share the live target.
      if (source !== forked && await attach(id, source)) return
      if (router.status(id) !== "local") return
      await inherit(id, `${source === forked ? "forked from" : "child of"} remote session ${source}`, metas.get(source))
      return
    }
  }
  function guard(id: string, seen = new Set<string>()): Promise<void> {
    if (!id || router.status(id) !== "local" || router.busy(id)) return Promise.resolve()
    let task = lineage.get(id)
    if (!task) {
      task = inspect(id, seen)
      lineage.set(id, task)
      task.catch(() => { if (lineage.get(id) === task) lineage.delete(id) })
    }
    return task
  }

  const notify = (sessionID: string, text: string) =>
    ctx.session.synthetic({ sessionID: sessionID as never, text, resume: false }).catch(() => {})

  const registrations: { dispose(): Promise<void> }[] = []
  const events = new AbortController()
  let eventTask: Promise<void> | undefined
  const native = new Set<string>()
  try {
    registrations.push(await ctx.tool.transform(editor => {
      native.clear()
      const snapshot = router.snapshot()
      for (const name of NAMES) {
        const original = editor.get(name)
        if (!original) continue // Builtins may arrive after setup; transforms replay.
        native.add(name)
        editor.update(name, tool => {
          // Remote tools return the native structured output (validated by the
          // builtin's codec), so local and remote results share one shape. grep
          // cannot: native's output needs byte offsets/submatches the remote
          // search does not produce, so its codec is dropped and it stays
          // content-only in both modes.
          if (name === "grep") delete tool.output
          tool.execute = async (input, call) => {
            // Forks/children of remote sessions must never start out local.
            const before = snapshot.get(call.sessionID)
            await guard(call.sessionID)
            if (readOnly.has(call.sessionID) && EDITORS.includes(name)) {
              throw new Error(`This is a read-only remote debug session; ${name} is not allowed. Report the change instead.`)
            }
            // A child attached to its parent's target during this very call never
            // ran locally: route it with the current state instead of failing stale.
            const current = before === undefined && parents.has(call.sessionID) ? router.snapshot() : snapshot
            return router.route(current, call.sessionID,
              async () => {
                const result = await original.execute(input, call)
                if (name !== "grep") return result
                // Core rejects an output value when there is no output codec.
                // Native rendered content and metadata still pass through intact.
                const { output: _output, ...rendered } = result
                return rendered
              },
              async backend => {
                const remote = backend.tools.find(candidate => candidate.name === name)!
                const args = { ...(input as Record<string, unknown>) }
                if (["read", "write", "edit"].includes(name)) args.filePath = args.path ?? args.filePath
                if (name === "shell") {
                  if (args.background) throw new Error("Remote background shell execution is not supported")
                  args.description ??= "Remote command"
                }
                if (name === "grep") {
                  if (args.literal) args.pattern = String(args.pattern).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
                  if (args.caseSensitive === false) args.pattern = "(?i)" + args.pattern
                }
                return remote.execute(args, call)
              })
          }
        })
      }
    }))
    /** Scrub local context while blocked; returns false for local sessions. */
    const blockedContext = (sessionID: string, event: { system: { type: "text"; text: string; metadata?: Record<string, unknown> }[] }) => {
      const phase = router.status(sessionID)
      if (phase === "local" || router.connection(sessionID)) return false
      if (!applyBlockedContext(event.system, { phase, reason: router.reason(sessionID) })) {
        event.system.push({ type: "text", text: `Remote target is ${phase}. File and shell tools are blocked until reconnect or explicit disconnect.` })
      }
      return true
    }
    registrations.push(await ctx.session.hook("context", async event => {
      await guard(event.sessionID).catch(() => {})
      if (router.status(event.sessionID) === "local") return
      const backend = router.connection(event.sessionID)
      if (backend) {
        await backend.context(event)
        for (const tool of backend.tools) {
          // Keep native input contracts/decoding; only execution and descriptions change.
          if (event.tools[tool.name]) event.tools[tool.name].description = tool.description
        }
        event.system.push({ type: "text", text: remoteDelegation(describeTarget({ host: backend.host, port: backend.port, user: backend.user })) })
      } else {
        blockedContext(event.sessionID, event)
        // Children of a blocked session would have no target to inherit.
        delete event.tools.subagent
      }
    }))
    registrations.push(await ctx.tool.hook("execute.before", event => {
      if (event.tool !== "subagent") return
      const phase = router.status(event.sessionID)
      // Connected sessions delegate: children inherit (share) the same target.
      if (phase === "local" || (phase === "connected" && router.connection(event.sessionID))) return
      throw new Error(`Subagents are unavailable while the remote target is ${phase}; reconnect first (children would have no target)`)
    }))
    for (const name of ["generate", "compaction"] as const) {
      registrations.push(await ctx.session.hook(name, async event => {
        await guard(event.sessionID).catch(() => {})
        const backend = router.connection(event.sessionID)
        if (backend) await backend.context(event, false)
        else blockedContext(event.sessionID, event)
      }))
    }
    // Forks copy a remote transcript; the fork must not continue locally.
    registrations.push(await ctx.session.hook("fork", async event => {
      await guard(event.sessionID).catch(() => {})
    }))

    async function session(input: RuntimeSessionInput) {
      const value = await ctx.session.get({ sessionID: input.sessionID as never })
      if (!samePath(value.location.directory, ctx.location.directory)) {
        throw new Error("Session belongs to another location; call the RPC at that location")
      }
      return value.id as string
    }
    function status(sessionID: string): RuntimeStatus {
      const backend = router.connection(sessionID)
      return { sessionID, phase: router.status(sessionID), ...(backend ? {
        workdir: backend.workdir, platform: backend.platform, host: backend.host, port: backend.port, user: backend.user,
        ...(backend.alias !== undefined ? { alias: backend.alias } : {}),
      } : {}) }
    }
    /** What the TUI shows: never "local" for a session whose next tool call would be blocked. */
    async function snapshot(id: string): Promise<StatusSnapshot> {
      try {
        // A remote_subagent child is about to be connected by its own call; do not race it.
        if (!spawned.has(id)) await guard(id)
      } catch (error) {
        return { mode: "runtime", phase: "failed", tools: "blocked",
          reason: `could not check whether this session is remote: ${redactSecrets((error as Error).message, options)}` }
      }
      const phase = router.status(id)
      if (phase === "local") return { mode: "runtime", phase, tools: "local" }
      const backend = router.connection(id)
      const meta = metas.get(id)
      const reason = router.reason(id)
      const parent = parents.get(id)
      const target = backend ? { host: backend.host, port: backend.port, user: backend.user, workdir: backend.workdir,
        platform: backend.platform, ...(backend.alias !== undefined ? { alias: backend.alias } : {}) }
        : meta && { host: meta.host, port: meta.port, user: meta.user, ...(meta.workdir ? { workdir: meta.workdir } : {}) }
      return { mode: "runtime", phase, tools: backend ? "remote" : "blocked",
        ...(target ? { target } : {}), ...(backend ? { link: backend.link() } : {}),
        ...(reason ? { reason: cause(reason) } : {}),
        ...(readOnly.has(id) ? { readOnly: true } : {}), ...(parent ? { sharedWith: parent } : {}) }
    }
    /**
     * Targets the user connected to themselves (RPC, /remote): the only hosts a
     * model-chosen target may send the plugin-option password/passphrase to.
     */
    const trusted = new Set<string>()
    /** The merged target options, without inherited secrets for a model-chosen host. */
    function merged(target: Record<string, unknown>, origin: Origin) {
      return mergeTarget(options, target, ctx.location.directory, origin === "user")
    }
    /**
     * Input and environment checks that do not depend on a session. Reads no
     * key file or agent socket: model-originated callers assert permission on
     * the result first, then run `preflight`.
     */
    async function prepare(target: Record<string, unknown>, origin: Origin): Promise<RemoteConfig> {
      if (configError) throw new Error(configError)
      // Refresh before checking: builtin registration can complete after setup.
      await ctx.tool.reload()
      await ctx.tool.list()
      if (NAMES.some(name => !native.has(name))) throw new Error("Host does not expose all seven native executors; runtime routing is unavailable")
      let config = loadConfig(merged(target, origin))
      if (!config) throw new Error("A runtime ssh or host target is required")
      // A model-chosen target equal to one the user connected to keeps the plugin-option secrets.
      if (origin === "model" && trusted.has(describeTarget(metaOf(config)))) config = loadConfig(merged(target, "user")) ?? config
      if (config.activateIn.length > 0 && !isWithinActivateIn(config.activateIn, ctx.location.directory)) throw new Error("Location is outside activateIn")
      return config
    }
    /** Auth preflight: a missing key or agent socket must not lock the session. */
    function preflight(config: RemoteConfig) {
      resolveSSHAuth(config)
    }
    async function resolve(target: Record<string, unknown>, origin: Origin): Promise<RemoteConfig> {
      const config = await prepare(target, origin)
      preflight(config)
      return config
    }
    function assertSelectable(id: string) {
      if (router.busy(id) || ["connecting", "connected"].includes(router.status(id))) {
        throw new Error("Disconnect before selecting another target")
      }
    }
    /** Session-specific configuration: log tag. */
    function forSession(id: string, config: RemoteConfig): RemoteConfig {
      return { ...config, logTag: `session=${id}` }
    }
    function metaOf(config: RemoteConfig): TargetMeta {
      // Persist the ssh-config alias so /remote reconnect keeps its ProxyJump and settings.
      return { host: config.hostAlias ?? config.host, port: config.port, user: config.user,
        ...(config.workdir ? { workdir: config.workdir } : {}),
        ...(config.platform !== "auto" ? { platform: config.platform } : {}), ...(config.shell ? { shell: config.shell } : {}) }
    }
    /** Open a new backend for a session. */
    function opener(config: RemoteConfig) {
      return async () => share(await openBackend(ctx, config))
    }
    function connectedText(meta: TargetMeta, result: RuntimeStatus) {
      return `Remote Code: connected to ${describeTarget({ ...meta, ...(result.user ? { user: result.user } : {}) })}` +
        `${result.workdir ? ` (workdir ${result.workdir}, ${result.platform})` : ""}. From here on shell, glob, grep, read, write, ` +
        "edit and patch run on that remote host. `!` shell commands, @file attachments, skills, worktree and VCS views stay local."
    }
    async function connectTarget(id: string, target: Record<string, unknown>, origin: Origin) {
      let config: RemoteConfig
      try {
        assertSelectable(id)
        config = forSession(id, await resolve(target, origin))
      } catch (error) { throw new Error(redactSecrets((error as Error).message, mergeTarget(options, target, ctx.location.directory))) }
      const meta = metaOf(config)
      try {
        await router.connect(id, opener(config), meta)
      } catch (error) {
        const message = redactSecrets((error as Error).message, config)
        if (router.status(id) === "failed") {
          router.explain(id, message)
          await notify(id, `Remote Code: connecting to ${describeTarget(meta)} failed: ${message}\n` +
            "Shell and file tools are blocked for this session until it reconnects or runs /remote disconnect.")
        }
        throw new Error(message)
      } finally { await ctx.tool.reload() }
      if (origin === "user") trusted.add(describeTarget(meta))
      lineage.set(id, Promise.resolve())
      const result = status(id)
      await notify(id, connectedText(meta, result))
      return result
    }
    async function disconnectSession(id: string) {
      const meta = metas.get(id)
      const wasRemote = router.status(id) !== "local"
      const busy = busyChildren(id)
      if (busy.length) {
        throw new Error(`Subagent session${busy.length > 1 ? "s" : ""} ${busy.join(", ")} still use${busy.length > 1 ? "" : "s"} this remote ` +
          "target; wait for or stop them before disconnecting")
      }
      let changed = true
      try { changed = await router.disconnect(id) }
      finally { if (changed) await ctx.tool.reload() }
      orphan(id)
      if (await releaseChildren(id, `parent session ${id} disconnected`)) await ctx.tool.reload()
      // An explicit disconnect also overrides an inherited remote lineage.
      lineage.set(id, Promise.resolve())
      await ctx.storage.set(LOCAL + id, true).catch(() => {})
      await clearReadOnly(id)
      metas.delete(id)
      if (wasRemote) {
        await notify(id, `Remote Code: disconnected${meta ? ` from ${describeTarget(meta)}` : ""}. From here on shell and file tools ` +
          `run LOCALLY in ${ctx.location.directory}; earlier remote paths and results do not describe this machine.`)
      }
      return status(id)
    }
    /** Reconnect to the persisted non-secret target; `overrides` may add auth or change fields. */
    async function reconnect(id: string, overrides: Record<string, unknown> = {}) {
      await guard(id).catch(() => {}) // loads a marker another instance wrote
      const meta = metas.get(id)
      if (!meta) throw new Error("No stored target for this session; use /remote connect [user@]host")
      if (router.status(id) === "connected") throw new Error(`Already connected to ${describeTarget(meta)}`)
      return connectTarget(id, { ...meta, ...overrides }, "user")
    }
    const api = {
      status: async (input: RuntimeSessionInput) => status(await session(input)),
      connect: async (input: RuntimeConnectInput) => connectTarget(await session(input), input.target as Record<string, unknown>, "user"),
      disconnect: async (input: RuntimeSessionInput) => disconnectSession(await session(input)),
      reconnect: async (input: RuntimeReconnectInput) =>
        reconnect(await session(input), (input.target ?? {}) as Record<string, unknown>),
    }

    // ---- LLM-callable tools ------------------------------------------------
    const resourceOf = (meta: TargetMeta) => `${describeTarget(meta)}:${meta.workdir ?? "~"}`
    async function assertPermission(call: ToolCall, action: string, meta: TargetMeta, metadata: Record<string, unknown>, save = true) {
      await ctx.permission.assert({
        sessionID: call.sessionID as never, ...(call.agent ? { agent: call.agent as never } : {}), action,
        // "Always" covers every workdir on that target; resources carry the workdir.
        resources: [resourceOf(meta)], ...(save ? { save: [`${describeTarget(meta)}:*`] } : {}),
        metadata: { target: resourceOf(meta), ...metadata },
        source: { type: "tool", messageID: call.messageID, id: call.id },
      })
    }
    function statusText(id: string) {
      const result = status(id)
      const reason = router.reason(id)
      const target = result.host ? `${describeTarget({ host: result.host, port: result.port!, user: result.user! })}` : undefined
      if (result.phase === "local") return "This session's shell and file tools run LOCALLY."
      if (result.phase === "connected") {
        return `This session's shell and file tools run on ${target} (workdir ${result.workdir}, ${result.platform})` +
          `${parents.has(id) ? `, shared with parent session ${parents.get(id)}` : ""}${readOnly.has(id) ? "; read-only debug session" : ""}.`
      }
      return `Remote target is ${result.phase}${reason ? ` (${reason})` : ""}. Shell and file tools are blocked.`
    }
    async function runSubagent(input: SubagentInput, call: ToolCall) {
      if (call.signal?.aborted) throw new Error("remote_subagent was cancelled before it started")
      const parentReadOnly = readOnly.has(call.sessionID)
      const wantReadOnly = input.readOnly !== false || parentReadOnly
      const overrides = targetOf(input as ToolTarget)
      // Without a host (or any other target field) the child shares the caller's own connection.
      const parent = router.status(call.sessionID) === "connected" ? router.connection(call.sessionID) : undefined
      let pending: RemoteConfig | undefined
      let meta: TargetMeta
      if (input.host === undefined && !parent) {
        throw new Error("remote_subagent needs a host unless the calling session is connected to a remote target")
      }
      if (input.host === undefined && Object.keys(overrides).length === 0) {
        meta = { ...(metas.get(call.sessionID) ?? { host: parent!.host, port: parent!.port, user: parent!.user }), workdir: parent!.workdir }
      } else {
        // Same host with other fields (e.g. another workdir) still needs its own connection.
        const target = input.host === undefined
          ? { ...(metas.get(call.sessionID) ?? { host: parent!.host, port: parent!.port, user: parent!.user }), ...overrides }
          : overrides
        pending = await prepare(target, "model")
          .catch(error => { throw new Error(redactSecrets((error as Error).message, mergeTarget(options, target, ctx.location.directory))) })
        meta = metaOf(pending)
      }
      // Permission first: nothing model-chosen (key file, agent socket) is touched before approval.
      await assertPermission(call, REMOTE_SUBAGENT, meta, {
        description: input.description, prompt: input.prompt, readOnly: wantReadOnly, ...(input.agent ? { agent: input.agent } : {}),
      })
      if (pending) {
        try { preflight(pending) }
        catch (error) { throw new Error(redactSecrets((error as Error).message, pending)) }
      }
      const child = await ctx.session.create({
        parentID: call.sessionID,
        title: `${input.description} (${describeTarget(meta)})`,
        ...(input.agent ? { agent: input.agent } : {}),
        ...(wantReadOnly ? { permissions: [...READ_ONLY_RULES] } : {}),
        metadata: { remoteCode: { target: { ...meta }, readOnly: wantReadOnly } } as never,
      })
      const id = child.id as string
      spawned.add(id)
      if (wantReadOnly) await markReadOnly(id, false)
      const open = pending ? opener(forSession(id, pending)) : async () => acquire(parent!.shared)
      let connected = false
      const interrupt = () => { void ctx.session.interrupt({ sessionID: id as never }).catch(() => {}) }
      try {
        try {
          // Adopt first: a parent disconnect while this child connects releases it too.
          if (!pending) adopt(call.sessionID, id)
          await router.connect(id, open, meta)
          connected = true
          if (!pending && router.connection(call.sessionID)?.shared !== parent!.shared) {
            throw new Error("the parent's remote connection was closed")
          }
        } catch (error) {
          throw new Error(`remote_subagent could not connect to ${describeTarget(meta)}; the subagent was not started: ` +
            redactSecrets((error as Error).message, pending ?? overrides))
        } finally { await reload() }
        lineage.set(id, Promise.resolve())
        if (call.signal?.aborted) throw new Error("remote_subagent was cancelled before the subagent started")
        call.signal?.addEventListener("abort", interrupt, { once: true })
        await ctx.session.prompt({ sessionID: id as never, text: input.prompt })
        await ctx.session.wait({ sessionID: id as never })
        const report = finalAssistantText(await ctx.session.context({ sessionID: id as never }).catch(() => []))
        if (call.signal?.aborted) {
          throw new Error(`remote_subagent was interrupted (session ${id})${report ? `; last report:\n${report}` : ""}`)
        }
        const result = status(id)
        const where = `${describeTarget(meta)}${result.workdir ? `:${result.workdir}` : ""}`
        return {
          content: `Remote subagent session ${id} on ${where}${wantReadOnly ? " (read-only)" : ""} finished.\n\n` +
            (report ?? "(The subagent produced no final text report.)"),
          metadata: { sessionID: id, target: where, readOnly: wantReadOnly },
        }
      } finally {
        call.signal?.removeEventListener("abort", interrupt)
        spawned.delete(id)
        orphan(id)
        if (connected) {
          // Native subagents of the child share its backend: release them with it.
          const released = await releaseChildren(id, "remote_subagent run finished")
          // Keep the marker: the finished child can be reopened with /remote reconnect, never locally.
          if (await router.release(id, blockedReason(`remote_subagent run finished`, meta)) || released) await reload()
        } else {
          await router.forget(id).catch(() => {})
          await clearReadOnly(id)
          await ctx.session.remove({ sessionID: id as never }).catch(() => {})
          await reload()
        }
      }
    }
    const tools = createRemoteTools({
      subagent: runSubagent,
      connect: async (input, call) => {
        if (readOnly.has(call.sessionID)) throw new Error("A read-only remote debug session cannot change its target")
        const id = await session({ sessionID: call.sessionID })
        assertSelectable(id)
        const target = targetOf(input)
        // No key file or agent socket is read before the user approves the target.
        const config = await prepare(target, "model")
          .catch(error => { throw new Error(redactSecrets((error as Error).message, mergeTarget(options, target, ctx.location.directory))) })
        await assertPermission(call, REMOTE_CONNECT, metaOf(config), {})
        await connectTarget(id, target, "model")
        return { content: statusText(id) + " The change applies from your next step; do not retry calls from this step.",
          metadata: { ...status(id) } }
      },
      disconnect: async call => {
        if (readOnly.has(call.sessionID)) throw new Error("A read-only remote debug session cannot change its target")
        const id = await session({ sessionID: call.sessionID })
        if (router.status(id) === "local") return { content: statusText(id) }
        const meta = metas.get(id) ?? { host: "unknown", port: 22, user: "unknown" }
        await assertPermission(call, REMOTE_DISCONNECT, meta, {}, false)
        await disconnectSession(id)
        return { content: statusText(id) + " The change applies from your next step.", metadata: { ...status(id) } }
      },
      status: async call => ({ content: statusText(call.sessionID), metadata: { ...status(call.sessionID) } }),
    })
    registrations.push(await ctx.tool.transform(editor => {
      for (const tool of tools) editor.add(tool as never)
    }))

    const failure = (error: unknown, input: unknown) => redactSecrets((error as Error).message,
      (input as { target?: Record<string, unknown> })?.target ?? null)
    registrations.push(await ctx.rpc.register(RemoteRuntime, {
      connect: async (input, context) => {
        try { return await api.connect(input as RuntimeConnectInput) }
        catch (error) { return context.error("operation_failed", failure(error, input), {}) }
      },
      status: async (input, context) => {
        try { return await api.status(input as RuntimeSessionInput) }
        catch (error) { return context.error("operation_failed", failure(error, input), {}) }
      },
      disconnect: async (input, context) => {
        try { return await api.disconnect(input as RuntimeSessionInput) }
        catch (error) { return context.error("operation_failed", failure(error, input), {}) }
      },
      reconnect: async (input, context) => {
        try { return await api.reconnect(input as RuntimeReconnectInput) }
        catch (error) { return context.error("operation_failed", failure(error, input), {}) }
      },
    }))
    // Display only: the runtime must keep working on a host that refuses it.
    try {
      registrations.push(await ctx.rpc.register(RemoteStatus, {
        snapshot: async (input, context) => {
          try { return await snapshot(await session(input as RuntimeSessionInput)) }
          catch (error) { return context.error("operation_failed", failure(error, input), {}) }
        },
      }))
    } catch (error) { console.error(`[remote-code] status display unavailable: ${(error as Error).message}`) }
    registrations.push(await ctx.command.transform(editor => {
      editor.add({
        name: "remote", description: "Remote target: connect [user@]host [--workdir PATH] [--port PORT] [--agent-socket PATH | --key PATH] | reconnect | status | disconnect",
        async execute({ sessionID, prompt }) {
          const text = prompt.text.trim()
          const action = text.split(/\s+/, 1)[0]
          const rest = text.slice(action.length).trim()
          // Sent by remote-opencode to load the plugin; writes nothing to the transcript.
          if (action === "wake") return
          if (["--help", "-h", "help"].includes(action) || ["--help", "-h"].includes(rest)) {
            await ctx.session.synthetic({ sessionID, text: REMOTE_HELP, resume: false })
            return
          }
          if (action === "connect") {
            const options = rest.startsWith("{") ? undefined : parseCommandArguments(splitArguments(rest))
            const target = options ?? JSON.parse(rest)
            if (!target || typeof target !== "object" || Array.isArray(target)) throw new Error("Expected a JSON target object")
            for (const [key, value] of Object.entries(target)) {
              if (!Object.hasOwn(RuntimeTargetSchema.properties, key)) throw new Error(`Unknown target field: ${key}`)
              if (key === "port" ? typeof value !== "number" : typeof value !== "string") throw new Error(`Invalid target field: ${key}`)
            }
            // Secrets should use RPC, not persisted command text.
            if ("password" in target || "passphrase" in target) {
              throw new Error("Pass passwords and key passphrases through the runtime RPC, not slash-command text")
            }
            // connect/disconnect post their own transition markers.
            await api.connect({ sessionID, target })
            return
          }
          if (action === "reconnect") {
            await guard(sessionID).catch(() => {})
            const meta = metas.get(sessionID)
            if (!meta) throw new Error("No stored target for this session; use /remote connect [user@]host")
            // Flags only: the host comes from the stored target.
            const parsed = rest ? parseCommandArguments([bracket(meta.host), ...splitArguments(rest)]) : undefined
            const overrides = Object.fromEntries(Object.entries(parsed ?? {}).filter(([key, value]) => key !== "host" && value !== undefined))
            await api.reconnect({ sessionID, target: overrides })
            return
          }
          if (action !== "status" && action !== "disconnect") throw new Error(REMOTE_HELP)
          if (rest) throw new Error(`/remote ${action} takes no arguments.\n${REMOTE_HELP}`)
          if (action === "disconnect") {
            await api.disconnect({ sessionID })
            return
          }
          const result = await api.status({ sessionID })
          const reason = router.reason(sessionID)
          await ctx.session.synthetic({ sessionID, resume: false,
            text: `Remote Code: ${JSON.stringify(result)}${result.phase === "failed" && reason ? `\n${reason}` : ""}` })
        },
      })
    }))

    async function handle(event: { type: string; data: Record<string, unknown> }) {
      const id = String(event.data.sessionID ?? "")
      if (!id) return
      if (event.type === "session.deleted") {
        lineage.delete(id)
        metas.delete(id)
        orphan(id)
        spawned.delete(id)
        await ctx.storage.remove(LOCAL + id).catch(() => {})
        await clearReadOnly(id)
        const released = await releaseChildren(id, `parent session ${id} was deleted`)
        if (await router.forget(id) || released) await ctx.tool.reload()
      } else if (event.type === "session.forked") {
        const parentID = String(event.data.parentID ?? "")
        lineage.delete(id)
        if (parentID && router.status(parentID) !== "local") {
          await inherit(id, `forked from remote session ${parentID}`, metas.get(parentID))
        }
      } else if (event.type === "session.moved") {
        const location = event.data.location as { directory?: string } | undefined
        lineage.delete(id)
        if (typeof location?.directory !== "string" || samePath(location.directory, ctx.location.directory)) return
        // Close here but keep the marker: the destination must reconnect, never run locally.
        const meta = metas.get(id)
        orphan(id)
        const released = await releaseChildren(id, `parent session ${id} moved to ${location.directory}`)
        if (await router.release(id, blockedReason(`session moved to ${location.directory}`, meta)) || released) await ctx.tool.reload()
      }
    }
    eventTask = (async () => {
      // One bad event or a dropped stream must not end cleanup for the plugin's lifetime.
      while (!events.signal.aborted) {
        try {
          for await (const event of ctx.event.subscribe({
            types: ["session.deleted", "session.forked", "session.moved"], signal: events.signal,
          })) {
            try { await handle(event as unknown as { type: string; data: Record<string, unknown> }) }
            catch (error) { console.error(`[remote-code] runtime session event failed: ${(error as Error).message}`) }
          }
        } catch (error) {
          if (events.signal.aborted) break
          console.error(`[remote-code] runtime event stream failed: ${(error as Error).message}`)
        }
        await delay(1000, undefined, { signal: events.signal }).catch(() => {})
      }
    })()
    return async () => {
      // Closing first makes every previously captured wrapper fail closed.
      events.abort()
      await eventTask
      await router.close()
      for (const registration of registrations.reverse()) await registration.dispose().catch(() => {})
    }
  } catch (error) {
    events.abort()
    await eventTask
    await router.close()
    for (const registration of registrations.reverse()) await registration.dispose().catch(() => {})
    throw error
  }
}
