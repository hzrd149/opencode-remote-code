import { Plugin } from "@opencode/plugin"
import { loadConfig, isWithinActivateIn, redactSecrets } from "./config.js"
import { createRemoteBackend } from "./backend.js"
import { setupRuntime } from "./runtime.js"
import { RemoteStatus, type StatusSnapshot } from "./status-rpc.js"

export default Plugin.define({
  id: "remote-code",
  async setup(ctx) {
    const options = ctx.options as Record<string, unknown>
    if (options.runtime !== undefined && typeof options.runtime !== "boolean") {
      console.warn(`[remote-code] options.runtime must be the boolean true to enable runtime mode; ` +
        `ignoring ${JSON.stringify(options.runtime)}`)
    }
    // Explicit opt-in keeps the legacy no-target path entirely dormant.
    if (options.runtime === true) {
      // Invalid configuration or host API failures must not crash OpenCode.
      try {
        return await setupRuntime(ctx)
      } catch (error) {
        console.error(`[remote-code] runtime setup failed: ${redactSecrets((error as Error).message, options)}`)
        return
      }
    }
    let config
    try {
      config = loadConfig(options)
    } catch (error) {
      console.error(`[remote-code] ${redactSecrets((error as Error).message, options)}`)
      return
    }
    if (!config || (config.activateIn.length > 0 && !isWithinActivateIn(config.activateIn, ctx.location?.directory))) return
    let backend: Awaited<ReturnType<typeof createRemoteBackend>> | undefined
    const registrations: { dispose(): Promise<void> }[] = []
    const target = { host: config.host, port: config.port, user: config.user,
      ...(config.hostAlias !== undefined ? { alias: config.hostAlias } : {}), ...(config.workdir ? { workdir: config.workdir } : {}) }
    // Until the remote tools are registered the native local ones are in effect.
    let status = (): StatusSnapshot => ({ mode: "fixed", phase: "connecting", tools: "local", target })
    let statusRegistration: { dispose(): Promise<void> } | undefined
    // Registered first, and kept after a failure, so the TUI can show both. Display only: never stops the tools.
    try {
      statusRegistration = await ctx.rpc.register(RemoteStatus, { snapshot: async () => status() })
    } catch (error) { console.error(`[remote-code] status display unavailable: ${(error as Error).message}`) }
    try {
      backend = await createRemoteBackend(ctx, config)
      const connected = backend
      registrations.push(await ctx.tool.transform(editor => {
        for (const tool of connected.tools) editor.add(tool)
      }))
      for (const name of ["context", "generate", "compaction"] as const) {
        registrations.push(await ctx.session.hook(name, event => connected.context(event, name === "context")))
      }
      status = () => ({ mode: "fixed", phase: "connected", tools: "remote", link: connected.link(),
        target: { ...target, workdir: connected.workdir, platform: connected.platform } })
    } catch (error) {
      for (const registration of registrations.reverse()) await registration.dispose().catch(() => {})
      await backend?.close().catch(() => {})
      const reason = redactSecrets((error as Error).message, config)
      console.error(`[remote-code] setup failed: ${reason}`)
      status = () => ({ mode: "fixed", phase: "failed", tools: "local", target, reason })
      return async () => { await statusRegistration?.dispose().catch(() => {}) }
    }
    return async () => {
      await statusRegistration?.dispose().catch(() => {})
      for (const registration of registrations.reverse()) await registration.dispose().catch(() => {})
      await backend?.close()
    }
  },
})
