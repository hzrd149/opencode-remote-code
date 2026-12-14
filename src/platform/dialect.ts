/**
 * RemoteDialect — the only abstraction that knows how to turn a *script* into
 * an SSH exec command string.
 *
 * Only the `shell` tool ever touches a remote shell, so all quoting/encoding
 * differences between POSIX shells and PowerShell die here. Everything else in
 * the plugin talks to `RemoteFs` (SFTP) exclusively.
 */
import type { PlatformKind, RemotePathOps } from "./path.js"
import { createPosixDialect } from "./dialect-posix.js"
import { createWindowsDialect } from "./dialect-windows.js"

export interface ExecResult {
  stdout: string
  stderr: string
  exitCode: number
  timedOut?: boolean
}

export interface ExecOptions {
  cwd?: string
  timeout?: number
}

export interface StagedScript {
  /** The command string to hand to `ssh2.exec()`. */
  command: string
  /**
   * Bytes the command expects on its stdin; pass them as `exec(command, { stdin })`.
   * Windows sends scripts too long for the command line this way. Without it
   * such a command fails fast ("expected the script on stdin").
   */
  stdin?: string
  /** Must be awaited after the command ran, when present (temp script cleanup). */
  cleanup?: () => Promise<void>
  /** Bytes to pipe to the command's stdin (e.g. a script too long for the command line). */
  stdin?: string
}

/** No longer used by any dialect (oversized Windows scripts go over stdin); accepted for compatibility. */
export interface DialectDeps {
  /** Upload `content` (already UTF-8 with BOM) to the absolute remote path `remotePath`. */
  upload(remotePath: string, content: string): Promise<void>
  unlink(remotePath: string): Promise<void>
}

/** Which SSH channel stream a buffer came from. */
export type DecodeStream = "stdout" | "stderr"

export interface RemoteDialect {
  readonly id: "posix-sh" | "windows-powershell"
  /** Human name for tool descriptions / system prompt: "bash" | "zsh" | "sh" | "PowerShell 5.1" | "PowerShell 7 (pwsh)". */
  readonly shellName: string
  buildCommand(script: string, opts?: ExecOptions): Promise<StagedScript>
  /**
   * Remote byte stream -> text. Pass `stream` whenever it is known: Windows only
   * rewrites PowerShell's CLIXML serialisation on stderr. Without it the CLIXML
   * scrub still runs, but only on text that carries a `#< CLIXML` banner.
   */
  decode(buf: Buffer, stream?: DecodeStream): string
  /** Extra instructions for the system prompt (empty string for posix). */
  promptHint(): string
}

/** Options accepted by `createDialect()`. */
export interface DialectCreateOptions {
  pathOps?: RemotePathOps
  /** Unused; accepted for compatibility. */
  deps?: DialectDeps
  /** Use PowerShell 7 (`pwsh.exe`) instead of Windows PowerShell 5.1. */
  pwsh?: boolean
  /**
   * Shell name/executable. Windows: "pwsh.exe" / "powershell.exe". POSIX: when
   * it differs from `loginShell` the command is run as `exec <shell> -c '...'`,
   * so it must be POSIX-compatible (sh, bash, zsh, dash, ksh, ...).
   */
  shell?: string
  /** POSIX only: the remote login shell (`$SHELL`, e.g. "/usr/bin/zsh") that receives the exec command. */
  loginShell?: string
  /** Unused (oversized Windows scripts go over stdin, nothing is staged); accepted for compatibility. */
  tempDir?: string
  /** Unused; accepted for compatibility. */
  tempDirFallbacks?: string[]
  /** Windows only: code pages tried, in order, for output that is not valid UTF-8 (e.g. [437, 1252]). */
  codePages?: number[]
}

/**
 * Windows `exec` ultimately goes through `cmd.exe /c`, whose command line is
 * capped at ~8191 chars. Base64 of UTF-16LE inflates the script ~2.67x, so
 * anything above this budget is sent over the channel's stdin instead.
 * Declared in `dialect-windows.ts` and re-exported here (see that file's note).
 */
export { ENCODED_COMMAND_MAX_LENGTH } from "./dialect-windows.js"

export function createDialect(kind: PlatformKind, opts: DialectCreateOptions = {}): RemoteDialect {
  return kind === "windows" ? createWindowsDialect(opts) : createPosixDialect(opts)
}
