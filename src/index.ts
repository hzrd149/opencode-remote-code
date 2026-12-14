import { Plugin } from "@opencode/plugin"
import { loadConfig, isWithinActivateIn, redactSecrets } from "./config.js"
import { createRemoteBackend } from "./backend.js"
import { setupRuntime } from "./runtime.js"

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
    try {
      backend = await createRemoteBackend(ctx, config)
      const connected = backend
      registrations.push(await ctx.tool.transform(editor => {
        for (const tool of connected.tools) editor.add(tool)
      }))
      for (const name of ["context", "generate", "compaction"] as const) {
        registrations.push(await ctx.session.hook(name, event => connected.context(event, name === "context")))
      }
    } catch (error) {
      for (const registration of registrations.reverse()) await registration.dispose().catch(() => {})
      await backend?.close().catch(() => {})
      console.error(`[remote-code] setup failed: ${redactSecrets((error as Error).message, config)}`)
      return
    }
    return async () => {
      for (const registration of registrations.reverse()) await registration.dispose().catch(() => {})
      await backend?.close()
    }
  },
})
