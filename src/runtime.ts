import path from "node:path"
import fs from "node:fs/promises"
import { setTimeout as delay } from "node:timers/promises"
import { createHash, randomUUID } from "node:crypto"
import { createRemoteBackend } from "./backend.js"
import { loadConfig, isWithinActivateIn, redactSecrets, type RemoteConfig } from "./config.js"
import { RuntimeRouter } from "./runtime-router.js"
import { RemoteRuntime, RuntimeTargetSchema, type RuntimeConnectInput, type RuntimeSessionInput, type RuntimeStatus } from "./rpc.js"
import { resolveSSHAuth } from "./ssh-auth.js"
import { applyBlockedContext } from "./system-prompt.js"
import type { PluginContext } from "./v2-bridge.js"
import { parseCommandArguments, splitArguments } from "./target-arguments.js"

const REMOTE_HELP = [
  "Usage: /remote connect [user@]host [--workdir PATH] [--user USER] [--port PORT] [--agent-socket PATH | --key PATH]",
  "         [--platform auto|posix|windows] [--shell SHELL] | status | disconnect",
  "Unset values come from the plugin options; otherwise the user is the local OS user, the port 22 and the workdir the",
  "remote login home. Flags accept --flag VALUE or --flag=VALUE. Relative --key/--agent-socket paths resolve against",
  "the session directory. Quote paths containing spaces. Ports require --port; IPv6 may be bare or bracketed.",
  "No shell expansion is performed. Passwords are only accepted through the runtime RPC.",
].join("\n")

type Backend = Awaited<ReturnType<typeof createRemoteBackend>>
type Json = Parameters<PluginContext["storage"]["set"]>[1]
const NAMES = ["shell", "glob", "grep", "read", "write", "edit", "patch"]
/** Fail-closed marker; its value is non-secret target metadata (never passwords or key paths). */
const MARKER = "runtime/session/"
/** The user explicitly chose local tools for a session that inherited a remote lineage. */
const LOCAL = "runtime/local/"
const LEGACY_KEYS = ["ssh", "sshCommand", "ssh-command", "host"]
/** Auth selectors: a target that chooses one must not inherit another from plugin options. */
const AUTH_KEYS = ["key", "identityFile", "identity", "keyFile", "key-file", "identity-file",
  "password", "agentSocket", "agent-socket"]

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

/** Directory identity: case-insensitive on Windows. */
export function samePath(a: string, b: string, platform = process.platform): boolean {
  const fold = (value: string) => {
    const resolved = path.resolve(value)
    return platform === "win32" ? resolved.toLowerCase() : resolved
  }
  return fold(a) === fold(b)
}

/**
 * Plugin options supply defaults for a runtime target. When the target picks an
 * authentication method, inherited credentials of any kind are dropped so a
 * global key/password can never override (or silently accompany) it.
 */
export function mergeTarget(options: Record<string, unknown>, target: Record<string, unknown>, directory?: string) {
  const base: Record<string, unknown> = { ...options }
  delete base.runtime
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

export async function setupRuntime(ctx: PluginContext) {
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
  const router = new RuntimeRouter<Backend>(async (sessionID, remote, meta) => {
    if (remote) {
      const parsed = parseMeta(meta)
      if (parsed) metas.set(sessionID, parsed)
      await ctx.storage.set(MARKER + sessionID, (parsed ?? metas.get(sessionID) ?? true) as Json)
    } else await ctx.storage.remove(MARKER + sessionID)
  })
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

  /**
   * Fail closed for sessions that inherit a remote lineage: forks and child
   * sessions of a remote session, and sessions whose marker another instance
   * wrote (moved sessions). Checked once per session, before tools or prompts.
   */
  const lineage = new Map<string, Promise<void>>()
  async function inherit(id: string, origin: string, meta?: TargetMeta) {
    if (!router.block(id, blockedReason(origin, meta))) return
    if (meta) metas.set(id, meta)
    await ctx.storage.set(MARKER + id, (meta ?? true) as Json)
  }
  async function inspect(id: string, seen: Set<string>) {
    if (await ctx.storage.get(LOCAL + id) !== undefined) return
    const stored = await ctx.storage.get(MARKER + id)
    if (stored !== undefined && stored !== null) {
      const meta = parseMeta(stored)
      if (meta) metas.set(id, meta)
      router.block(id, blockedReason("remote session resumed here", meta))
      return
    }
    const value = await ctx.session.get({ sessionID: id as never }) as { parentID?: string; fork?: { sessionID?: string } }
    const forked = value.fork?.sessionID
    for (const source of [forked, value.parentID]) {
      if (!source || seen.has(source)) continue
      await guard(source, new Set([...seen, id])).catch(() => {})
      if (router.status(source) === "local") continue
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
          // The shared router returns native results locally, but remote tools
          // supply rendered content/metadata, not the builtin's structured output.
          // Retaining its output codec makes Core reject successful remote calls
          // after they have already executed (including writes).
          // Shell supplies the native structured result for Core's shell hooks.
          if (name !== "shell") delete tool.output
          tool.execute = async (input, call) => {
            // Forks/children of remote sessions must never start out local.
            await guard(call.sessionID)
            return router.route(snapshot, call.sessionID,
              async () => {
                const result = await original.execute(input, call)
                if (name === "shell") return result
                // Core also rejects an output value when there is no output codec.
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
      } else blockedContext(event.sessionID, event)
      // A child session has its own target; do not let delegation silently run locally.
      delete event.tools.subagent
    }))
    registrations.push(await ctx.tool.hook("execute.before", event => {
      if (event.tool === "subagent" && router.status(event.sessionID) !== "local") {
        throw new Error("Subagents require a separate explicit remote connection; delegation from remote sessions is disabled")
      }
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
      } : {}) }
    }
    /** Everything that can fail on input or environment, before any session state changes. */
    async function prepare(id: string, target: Record<string, unknown>): Promise<RemoteConfig> {
      if (configError) throw new Error(configError)
      if (router.busy(id) || ["connecting", "connected"].includes(router.status(id))) {
        throw new Error("Disconnect before selecting another target")
      }
      // Refresh before checking: builtin registration can complete after setup.
      await ctx.tool.reload()
      await ctx.tool.list()
      if (NAMES.some(name => !native.has(name))) throw new Error("Host does not expose all seven native executors; runtime routing is unavailable")
      const config = loadConfig(mergeTarget(options, target, ctx.location.directory))
      if (!config) throw new Error("A runtime ssh or host target is required")
      if (config.activateIn.length > 0 && !isWithinActivateIn(config.activateIn, ctx.location.directory)) throw new Error("Location is outside activateIn")
      // Auth preflight: a missing key or agent socket must not lock the session.
      resolveSSHAuth(config)
      config.logTag = `session=${id}`
      config.mirrorRoot = path.join(config.mirrorRoot, "runtime", createHash("sha256").update(id).digest("hex"), randomUUID())
      return config
    }
    const api = {
      status: async (input: RuntimeSessionInput) => status(await session(input)),
      connect: async (input: RuntimeConnectInput) => {
        const id = await session(input)
        const target = input.target as Record<string, unknown>
        let config: RemoteConfig
        try { config = await prepare(id, target) }
        catch (error) { throw new Error(redactSecrets((error as Error).message, mergeTarget(options, target, ctx.location.directory))) }
        const meta: TargetMeta = { host: config.host, port: config.port, user: config.user,
          ...(config.workdir ? { workdir: config.workdir } : {}),
          ...(config.platform !== "auto" ? { platform: config.platform } : {}), ...(config.shell ? { shell: config.shell } : {}) }
        try {
          await router.connect(id, async () => {
            const removeMirror = () => fs.rm(config.mirrorRoot, { recursive: true, force: true }).catch(() => {})
            try {
              const backend = await createRemoteBackend(ctx, config)
              return { ...backend, close: async () => {
                try { await backend.close() } finally { await removeMirror() }
              } }
            } catch (error) {
              await removeMirror()
              throw error
            }
          }, meta)
        } catch (error) {
          const message = redactSecrets((error as Error).message, config)
          if (router.status(id) === "failed") {
            await notify(id, `Remote Code: connecting to ${describeTarget(meta)} failed: ${message}\n` +
              "Shell and file tools are blocked for this session until it reconnects or runs /remote disconnect.")
          }
          throw new Error(message)
        } finally { await ctx.tool.reload() }
        lineage.set(id, Promise.resolve())
        const result = status(id)
        await notify(id, `Remote Code: connected to ${describeTarget({ ...meta, ...(result.user ? { user: result.user } : {}) })}` +
          `${result.workdir ? ` (workdir ${result.workdir}, ${result.platform})` : ""}. From here on shell, glob, grep, read, write, ` +
          "edit and patch run on that remote host. `!` shell commands, @file attachments, skills, worktree and VCS views stay local.")
        return result
      },
      disconnect: async (input: RuntimeSessionInput) => {
        const id = await session(input)
        const meta = metas.get(id)
        const wasRemote = router.status(id) !== "local"
        let changed = true
        try { changed = await router.disconnect(id) }
        finally { if (changed) await ctx.tool.reload() }
        // An explicit disconnect also overrides an inherited remote lineage.
        lineage.set(id, Promise.resolve())
        await ctx.storage.set(LOCAL + id, true).catch(() => {})
        metas.delete(id)
        if (wasRemote) {
          await notify(id, `Remote Code: disconnected${meta ? ` from ${describeTarget(meta)}` : ""}. From here on shell and file tools ` +
            `run LOCALLY in ${ctx.location.directory}; earlier remote paths and results do not describe this machine.`)
        }
        return status(id)
      },
    }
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
    }))
    registrations.push(await ctx.command.transform(editor => {
      editor.add({
        name: "remote", description: "Remote target: connect [user@]host [--workdir PATH] [--port PORT] [--agent-socket PATH | --key PATH] | status | disconnect",
        async execute({ sessionID, prompt }) {
          const text = prompt.text.trim()
          const action = text.split(/\s+/, 1)[0]
          const rest = text.slice(action.length).trim()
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
            // Passwords should use RPC, not persisted command text.
            if ("password" in target) throw new Error("Pass passwords through the runtime RPC, not slash-command text")
            // connect/disconnect post their own transition markers.
            await api.connect({ sessionID, target })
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
        await ctx.storage.remove(LOCAL + id).catch(() => {})
        if (await router.forget(id)) await ctx.tool.reload()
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
        if (await router.release(id, blockedReason(`session moved to ${location.directory}`, meta))) await ctx.tool.reload()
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
