import { createHash } from "node:crypto"
import type { SFTPWrapper } from "ssh2"

import { describeRemoteConfig, redactSecrets, type RemoteConfig } from "./config.js"
import { createLogger } from "./log.js"
import { createDialect } from "./platform/dialect.js"
import { detectRemote } from "./platform/detect.js"
import { createRemoteFs } from "./remote/fs.js"
import { acquireSharedPool, createSSHPool, sharedPoolKey, type LinkState, type SSHPool } from "./ssh-pool.js"
import { createEditTool } from "./tools/edit.js"
import { createGlobTool } from "./tools/glob.js"
import { createGrepTool } from "./tools/grep.js"
import { createPatchTool } from "./tools/patch.js"
import { createReadTool } from "./tools/read.js"
import { createShellTool } from "./tools/shell.js"
import { createWriteTool } from "./tools/write.js"
import type { RemoteToolContext } from "./tools/context.js"
import { PathLocks } from "./tools/locks.js"
import { applyRemoteContext } from "./system-prompt.js"
import {
  createPermissionGateway,
  type PluginContext,
  type RemoteToolDefinition,
} from "./v2-bridge.js"

/** Cap on the remote AGENTS.md we are willing to pull into the system prompt. */
const MAX_AGENTS_MD_BYTES = 256 * 1024

export async function createRemoteBackend(ctx: PluginContext, config: RemoteConfig) {
    const logger = createLogger(config.debug, config.logTag)
    await logger.log("Plugin loaded")
    await logger.log(describeRemoteConfig(config))

    // ---------------------------------------------------------------------
    // 2. Transport + platform detection (DESIGN-V3 §6.4).
    //    Detection runs over SFTP only: one `realpath(".")` answers both
    //    "is this Windows?" and "what is the login home?".
    // ---------------------------------------------------------------------
    let sshPool: SSHPool | undefined
    try {
      // Sessions (and debug subagents) to the same target share one SSH
      // connection — and with it one ProxyJump chain / ProxyCommand process.
      sshPool = await acquireSharedPool(transportKey(config), () => createSSHPool(config))

      const detected = await detectRemote(
        {
          realpath: (p) => sftpRealpath(sshPool!, p),
          exec: (command, opts) => sshPool!.exec(command, { timeout: opts?.timeout }),
        },
        {
          platform: config.platform,
          workdir: config.workdir,
          shell: config.shell,
          timeout: config.timeout,
        }
      )

      await logger.log(
        `detected platform=${detected.kind} shell=${detected.shell} workdir=${detected.workdir} home=${detected.home}`
      )

      const remoteFs = createRemoteFs(sshPool, detected.pathOps)

      // File tools read and write directly over SFTP, in memory: there is no
      // local mirror (and so nothing on the local disk to wipe, leak or go
      // stale).

      // The only place the shell dialect is needed: staged scripts for oversized
      // PowerShell payloads go through SFTP, so `deps` is wired here.
      const dialect = createDialect(detected.kind, {
        pathOps: detected.pathOps,
        pwsh: detected.pwshAvailable,
        shell: detected.shell,
        ...(detected.loginShell === undefined ? {} : { loginShell: detected.loginShell }),
        tempDir: detected.tempDir,
        tempDirFallbacks: detected.tempDirFallbacks,
        codePages: detected.codePages,
        deps: {
          upload: async (remotePath, content) => {
            // Uniquely named new file: nothing to protect, skip temp+rename.
            await remoteFs.writeFile(remotePath, Buffer.from(content, "utf8"), { atomic: false })
          },
          unlink: (remotePath) => remoteFs.unlink(remotePath),
        },
      })

      const permission = createPermissionGateway(ctx.permission)

      const toolContext: RemoteToolContext = {
        pool: sshPool,
        ops: detected.pathOps,
        remoteRoot: detected.workdir,
        home: detected.home,
        dialect,
        fs: remoteFs,
        locks: new PathLocks(),
        permission,
        limits: { ...config.limits, shellTimeout: config.timeout },
        ignore: config.ignore,
        log: (m) => void logger.log(m),
      }

      // ---------------------------------------------------------------------
      // 3. Tools: V2 builtin names, registered via the tool editor.
      // ---------------------------------------------------------------------
      const tools: RemoteToolDefinition[] = [
        createShellTool(toolContext),
        createGlobTool(toolContext),
        createGrepTool(toolContext),
        createReadTool(toolContext),
        createWriteTool(toolContext),
        createEditTool(toolContext),
        createPatchTool(toolContext),
      ]

      // ---------------------------------------------------------------------
      // 4. System prompt replacement (V2 "context" hook). Every remote read
      //    happens once, here, and is cached for the session.
      // ---------------------------------------------------------------------
      const agentsPath = detected.pathOps.join(detected.workdir, "AGENTS.md")
      const isGitRepo =
        (await remoteFs.stat(detected.pathOps.join(detected.workdir, ".git")).catch(
          () => null
        )) !== null

      let agentsMd: string | undefined
      if (config.remoteAgentsMd) try {
        const stat = await remoteFs.stat(agentsPath)
        if (stat && stat.file && stat.size <= MAX_AGENTS_MD_BYTES) {
          const buf = await remoteFs.readFile(agentsPath)
          if (!buf.includes(0)) agentsMd = dialect.decode(buf, "stdout").trim() || undefined
        }
      } catch (error) {
        await logger.log(`AGENTS.md not loaded: ${redactSecrets((error as Error).message, config)}`)
      }

      await logger.log(
        `prompt context: git=${isGitRepo} agentsMd=${agentsMd ? "yes" : "no"} shell=${dialect.shellName}`
      )

      const context = async (event: { system: { type: "text"; text: string; metadata?: Record<string, unknown> }[] }, required = true) => {
        const applied = applyRemoteContext(event.system, {
            remoteRoot: detected.workdir,
            platform: detected.kind,
            shellName: dialect.shellName,
            shellHint: dialect.promptHint(),
            isGitRepo,
            target: `${config.user}@${config.host.includes(":") ? `[${config.host}]` : config.host}:${config.port}`,
            agentsMd,
            agentsMdEnabled: config.remoteAgentsMd,
          })
        if (required && !applied) {
          throw new Error("Remote Code requires OpenCode 2.2.7+ instruction-source metadata (core/environment)")
        }

        await logger.log(`context hook done. system parts=${event.system.length}`)
      }

      // ---------------------------------------------------------------------
      // 5. Cleanup (replaces V1's `session.deleted` handler).
      // ---------------------------------------------------------------------
      const close = async () => {
        await logger.log("Plugin cleanup: closing SSH pool")
        await sshPool?.close().catch(() => {})
      }
      const pool = sshPool
      const link = (): LinkState => {
        const state = pool.link()
        return state.error === undefined ? state : { ...state, error: redactSecrets(state.error, config) }
      }
      return { tools, context, close, link, workdir: detected.workdir, platform: detected.kind,
        host: config.host, port: config.port, user: config.user,
        ...(config.hostAlias !== undefined ? { alias: config.hostAlias } : {}) }
    } catch (error) {
      // A failed backend owns no registrations. Close transport and let the
      // caller decide whether this is a legacy setup failure or a blocked session.
      await logger.log(`setup failed: ${redactSecrets((error as Error).message, config)}`)
      await sshPool?.close().catch(() => {})
      throw error
    }
}

/**
 * Shared-pool identity: `sharedPoolKey` (endpoint, credentials, `-o` options,
 * pool limits) plus everything ssh config and proxies contribute to how the
 * connection is made. Secrets only enter as part of a SHA-256 digest.
 */
export function transportKey(config: RemoteConfig, env: NodeJS.ProcessEnv = process.env): string {
  const extra = {
    identityFiles: config.identityFiles ?? [],
    identitiesOnly: config.identitiesOnly ?? null,
    passphrase: config.passphrase ?? null,
    agentDisabled: config.agentDisabled ?? false,
    proxyJump: config.proxyJump ?? [],
    proxyCommand: config.proxyCommand ?? null,
    // The agent socket matters whenever ssh-config identities may use it.
    agentSocket: config.agentSocket ?? env["SSH_AUTH_SOCK"] ?? null,
  }
  const digest = createHash("sha256").update(JSON.stringify(extra)).digest("hex").slice(0, 16)
  return `${sharedPoolKey(config, env)}~${digest}`
}

/** `realpath` over a pooled SFTP session — the probe detection needs first. */
function sftpRealpath(pool: SSHPool, remotePath: string): Promise<string> {
  return pool.withSftp(
    (sftp: SFTPWrapper) =>
      new Promise<string>((resolve, reject) => {
        sftp.realpath(remotePath, (err: Error | undefined | null, resolved: string) => {
          if (err) reject(err)
          else resolve(resolved)
        })
      })
  )
}
