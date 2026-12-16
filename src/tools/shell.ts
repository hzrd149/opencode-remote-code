/**
 * `shell` — the ONE tool allowed to touch the remote shell.
 *
 * Everything platform-specific about running a command lives in
 * `ctx.dialect.buildCommand()`: POSIX turns the script into `cd <cwd> && <script>`,
 * PowerShell embeds it in its `-EncodedCommand` template (and may stage an
 * over-long script to a remote `.ps1` file, handing back a `cleanup` callback).
 * This file therefore contains no quoting, no `cd … && …` and no `if (windows)`.
 *
 * Two things this file *does* own:
 *
 * 1. **Cleanup always runs.** A staged PowerShell script is deleted in a
 *    `finally`, so a timeout or a transport error cannot leave a temp file
 *    behind (§3.5 "远端不留痕").
 * 2. **Bytes are decoded per stream.** The pool hands back latin1 text (a
 *    lossless byte carrier), and each stream is re-decoded here with
 *    `dialect.decode(buf, "stdout" | "stderr")`, because the Windows dialect
 *    only scrubs PowerShell CLIXML on stderr.
 * 3. **The exit code is trusted.** V2 carried a stderr-heuristic workaround for
 *    OpenSSH 5.3, which did not reliably propagate exit codes (§12 deletion
 *    list). V3 requires OpenSSH >= 8.0, so the channel is authoritative and the
 *    heuristics are gone: `"command not found"` on stderr no longer fabricates a
 *    failure, and a non-zero exit is reported verbatim.
 */
import type { DecodeStream } from "../platform/dialect.js"
import type { PoolExecResult } from "../ssh-pool.js"
import type { RemoteToolDefinition } from "../v2-bridge.js"
import { authorize, locate } from "./authorize.js"
import { resolveRemotePath, type RemoteToolContext } from "./context.js"

/**
 * Banner noise an SSH server/agent can still print on the command stream. None
 * of it is produced by the user's command, and showing it to the model only
 * invites it to "fix" a non-problem.
 */
const SSH_NOISE_PATTERNS = [
  /^Warning: Permanently added .* to the list of known hosts\.\s*$/,
  /^\*\* WARNING: connection is not using a post-quantum key exchange algorithm\.\s*$/,
  /^\*\* This session may be vulnerable to "store now, decrypt later" attacks\.\s*$/,
  /^\*\* The server may need to be upgraded\. See https:\/\/openssh\.com\/pq\.html\s*$/,
  /^Connection to .* closed\.\s*$/,
]

function filterSshNoise(stderr: string): string {
  return stderr
    .split("\n")
    .filter((line) => !SSH_NOISE_PATTERNS.some((p) => p.test(line)))
    .join("\n")
}

export function createShellTool(ctx: RemoteToolContext): RemoteToolDefinition {
  // The real shell, in the model's own language ("bash", "PowerShell 5.1",
  // "PowerShell 7 (pwsh)"). DESIGN §10: the description must name it, otherwise
  // the model writes `ls -la` against a PowerShell remote.
  const shellName = ctx.dialect.shellName

  return {
    name: "shell",
    description: `Execute commands in ${shellName} on the remote machine.`,
    options: { codemode: false },
    // Also declare the structured result when registered directly in legacy mode.
    output: {
      type: "object",
      properties: {
        exitCode: { type: "number" },
        wallTimeSeconds: { type: "number" },
        exit: { type: "number" },
        output: { type: "string" },
        truncated: { type: "boolean" },
        status: { type: "string", enum: ["completed"] },
      },
      required: ["exitCode", "wallTimeSeconds", "exit", "output", "truncated", "status"],
      additionalProperties: false,
    },

    input: {
      type: "object",
      properties: {
        command: {
          type: "string",
          description: `The ${shellName} command or script to execute`,
        },
        description: {
          type: "string",
          description: "A short description of what the command does",
        },
        timeout: {
          type: "number",
          description: "Timeout in milliseconds (optional)",
        },
        workdir: {
          type: "string",
          description:
            "The absolute path on the remote machine to run the command in. Defaults to the workspace root.",
        },
      },
      required: ["command", "description"],
      additionalProperties: false,
    },

    async execute(args, call) {
      const command = typeof args.command === "string" ? args.command : ""
      if (command.trim() === "") {
        throw new Error('Remote Code: shell requires a non-empty "command" string')
      }

      // 1. Timeout: default from config, rejects negative / non-finite values
      //    instead of letting `setTimeout` silently fire after 1 ms.
      const rawTimeout = args.timeout ?? ctx.limits.shellTimeout
      if (typeof rawTimeout !== "number" || !Number.isFinite(rawTimeout)) {
        throw new Error(
          `Remote Code: "timeout" must be a finite number of milliseconds, got ${JSON.stringify(args.timeout)}`
        )
      }
      if (rawTimeout < 0) {
        throw new Error("Timeout must be a non-negative number")
      }
      // 0 means "no explicit timeout": use the configured default rather than
      // letting the pool substitute its own (and report "timed out after 0ms").
      const timeout = rawTimeout === 0 ? ctx.limits.shellTimeout : rawTimeout

      // 2. Working directory. A model-supplied relative path resolves against
      //    the workspace root; the canonical remote form is what the dialect
      //    interpolates (and what the model sees back in errors).
      const cwd = args.workdir ? resolveRemotePath(ctx, args.workdir) : ctx.remoteRoot

      // 3. Permission, before anything touches the remote (the Windows dialect
      //    may stage a script over SFTP in `buildCommand`). A workdir outside
      //    the canonical workspace root also needs `external_directory`.
      const target = await locate(ctx, cwd, "directory")
      await authorize(ctx, call, [target], {
        action: "shell",
        resources: [command],
        save: [],
        metadata: {
          command,
          workdir: cwd,
          ...(args.description !== undefined ? { description: args.description } : {}),
        },
      })

      // 4. Script -> one SSH exec command string (quoting / encoding / staging).
      const staged = await ctx.dialect.buildCommand(command, { cwd, timeout })

      // 5. Run it. `cleanup` is in a `finally` on purpose: when exec throws
      //    (timeout, abort, dropped connection) the staged temp script must still go.
      let result: PoolExecResult
      const started = performance.now()
      try {
        result = await ctx.pool.exec(staged.command, {
          timeout,
          decode: passBytes,
          ...(call.signal ? { signal: call.signal } : {}),
          ...(staged.stdin !== undefined ? { stdin: staged.stdin } : {}),
        })
      } catch (err) {
        throw describeExecFailure(err, command, (raw, stream) => decodeAs(ctx, raw, stream))
      } finally {
        await staged.cleanup?.()
      }

      const stdout = decodeAs(ctx, result.stdout, "stdout")
      const stderr = filterSshNoise(decodeAs(ctx, result.stderr, "stderr"))
      const notes = resultNotes(result)

      // 6. A timeout is not an exit code: report it as its own failure.
      if (result.timedOut === true) {
        throw new Error(`Command timed out after ${timeout}ms${formatDetail(stdout, stderr, notes, "")}`)
      }

      // 7. Non-zero exit (or a signal death). Both streams are included (empty
      //    parts omitted) so the model can see *why* without a second round trip.
      if (result.exitCode !== 0) {
        const how = result.signal
          ? `was killed by signal ${result.signal} (exit code ${result.exitCode})`
          : `failed with exit code ${result.exitCode}`
        throw new Error(`Command ${how}:\n${command}${formatDetail(stdout, stderr, notes, "(no output)")}`)
      }

      // 8. Success: stdout, plus stderr only when the command wrote something
      //    there (warnings are information, not failure).
      let output = stdout
      if (stderr.trim() !== "") {
        output += `\n\nstderr:\n${stderr}`
      }
      if (output.trim() === "") {
        output = "(no output)"
      }
      if (notes.length > 0) output += `\n\n${notes.join("\n")}`
      const truncated = result.truncated === true

      return {
        // Core 2.3 uses exitCode/wallTimeSeconds; older native codecs use
        // exit/truncated/status. Both codecs select their declared fields.
        output: {
          exitCode: result.exitCode,
          wallTimeSeconds: (performance.now() - started) / 1000,
          exit: result.exitCode,
          output,
          truncated,
          status: "completed",
        },
        content: output,
        metadata: {
          status: "completed",
          title: args.description || "shell",
          exit: result.exitCode,
          ...(args.description !== undefined ? { description: args.description } : {}),
          ...(stderr.trim() !== "" ? { stderr } : {}),
          ...(truncated
            ? {
                truncated: true,
                stdoutTruncated: result.stdoutTruncated === true,
                stderrTruncated: result.stderrTruncated === true,
              }
            : {}),
        },
      }
    },
  }
}

/** Keep the raw bytes: latin1 maps every byte to one code unit and back. */
const passBytes = (buf: Buffer): string => buf.toString("latin1")

function decodeAs(ctx: Pick<RemoteToolContext, "dialect">, raw: string | undefined, stream: DecodeStream): string {
  if (raw === undefined || raw === "") return ""
  return ctx.dialect.decode(Buffer.from(raw, "latin1"), stream)
}

/** Human notes about how the result was cut short. */
function resultNotes(result: PoolExecResult): string[] {
  const notes: string[] = []
  if (result.truncated === true) {
    const which =
      result.stdoutTruncated && result.stderrTruncated
        ? "stdout and stderr"
        : result.stderrTruncated
          ? "stderr"
          : "stdout"
    notes.push(
      `(Output truncated: ${which} exceeded the capture limit; only the beginning is shown. ` +
        `Redirect to a file and read it in parts, or filter the output with head/grep.)`
    )
  }
  if (result.killed === true && result.timedOut !== true) {
    notes.push("(The command was terminated by Remote Code.)")
  }
  return notes
}

function formatDetail(stdout: string, stderr: string, notes: string[], empty: string): string {
  const parts: string[] = []
  if (stdout.trim() !== "") parts.push(stdout)
  if (stderr.trim() !== "") parts.push(`stderr:\n${stderr}`)
  parts.push(...notes)
  if (parts.length === 0) return empty === "" ? "" : `\n\n${empty}`
  return `\n\n${parts.join("\n\n")}`
}

/**
 * Exec rejections, mapped to messages the model can act on:
 *  - `AbortError` (the call was cancelled): partial output is on `err.stdout`/`err.stderr`;
 *  - `SSHTransportError` (`err.transport`): the connection dropped, and the
 *    command may or may not have run to completion on the remote.
 */
function describeExecFailure(
  err: unknown,
  command: string,
  decode: (raw: string | undefined, stream: DecodeStream) => string
): Error {
  const e = err as { name?: string; message?: string; transport?: boolean; stdout?: string; stderr?: string }
  if (e && e.name === "AbortError") {
    const stdout = decode(e.stdout, "stdout")
    const stderr = filterSshNoise(decode(e.stderr, "stderr"))
    const out = new Error(`Command aborted:\n${command}${formatDetail(stdout, stderr, [], "")}`)
    out.name = "AbortError"
    return out
  }
  if (e && e.transport === true) {
    return new Error(
      `Remote Code: the SSH connection failed while running the command (${e.message ?? "transport error"}). ` +
        `It may or may not have completed on the remote: check its effects before running it again.`,
      { cause: err }
    )
  }
  return err instanceof Error ? err : new Error(String(err))
}
