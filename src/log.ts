/**
 * Diagnostic logging (`options.debug` drives this).
 *
 * The log lives at `~/.opencode/remote-code-debug.log` and is append-only. Two
 * hard rules, both learned the hard way in V2 (`src/index.ts` used to inline
 * this):
 *
 * 1. Never throw. The plugin must not break the host because a log directory is
 *    read-only or a disk is full — every fs error is swallowed.
 * 2. When disabled, `log()` is a no-op returning an already-resolved promise, so
 *    the dormant path (no `ssh` configured) writes nothing at all.
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const LOG_DIR = path.join(os.homedir(), ".opencode")
const LOG_FILE = path.join(LOG_DIR, "remote-code-debug.log")

export interface Logger {
  /** Absolute path of the log file (useful in error messages / docs). */
  readonly file: string
  log(msg: string): Promise<void>
  /** Toggled on once remote mode is confirmed active. */
  enabled: boolean
}

/**
 * `tag` (e.g. a runtime session ID) prefixes every line: the log is shared by
 * every session and every plugin instance.
 */
export function createLogger(enabled: boolean, tag?: string): Logger {
  /** `~/.opencode` does not necessarily exist yet (custom mirror, first run). */
  let fileReady = false

  const logger: Logger = {
    file: LOG_FILE,
    enabled,

    async log(msg: string): Promise<void> {
      // Read the live flag: callers toggle `enabled` after creation.
      if (!logger.enabled) return
      if (!fileReady) {
        // Without this the append fails with ENOENT and the log silently stays
        // empty — the worst possible failure mode for a debugging aid. Remote
        // paths and output may be sensitive: keep both private to the user.
        await fs.promises.mkdir(LOG_DIR, { recursive: true, mode: 0o700 }).catch(() => {})
        await fs.promises.appendFile(LOG_FILE, "", { mode: 0o600 }).catch(() => {})
        await fs.promises.chmod(LOG_FILE, 0o600).catch(() => {})
        fileReady = true
      }
      const line = `[${new Date().toISOString()}]${tag ? ` [${tag}]` : ""} ${msg}\n`
      await fs.promises.appendFile(LOG_FILE, line, { mode: 0o600 }).catch(() => {})
    },
  }
  return logger
}
