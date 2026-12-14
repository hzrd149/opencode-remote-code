/**
 * The dependency bundle handed to every remote tool factory.
 *
 * Tools are framework-free objects (`{ name, description, input, execute }`), so
 * everything they need is passed in here instead of being imported at module
 * scope. Keeping the bundle explicit is what lets the same tool code run against
 * a Windows or a POSIX remote: `ops` carries the path semantics and `dialect`
 * carries the shell semantics.
 */
import { resolveRemoteInput, type RemotePathOps } from "../platform/path.js"
import type { RemoteDialect } from "../platform/dialect.js"
import type { RemoteFileFs } from "../remote/fs.js"
import type { SSHPool } from "../ssh-pool.js"
import type { ToolLimits } from "../limits.js"
import type { PermissionGateway } from "../v2-bridge.js"
import type { PathLocks } from "./locks.js"

export interface RemoteToolContext {
  /** SSH command pool — only `shell` uses it (all other tools go through `fs`). */
  pool: SSHPool
  /** Path semantics for the remote platform. */
  ops: RemotePathOps
  /** Canonical remote workdir (the workspace root). */
  remoteRoot: string
  /** Canonical login home, for `~` / `~/...` expansion. */
  home?: string
  /** Shell semantics — only `shell` uses it. */
  dialect: RemoteDialect
  /** SFTP-backed remote filesystem (direct, in memory: there is no local mirror). */
  fs: RemoteFileFs
  /** Per-canonical-path read-modify-write locks shared by write/edit/patch. */
  locks: PathLocks
  permission: PermissionGateway
  limits: ToolLimits
  ignore: string[]
  /** Debug logger (never throws). */
  log: (msg: string) => void
}

/**
 * Turn a model-supplied path into a canonical absolute remote path.
 *
 * `~` and `~/...` expand to the login home; relative input is resolved against
 * `base` (default: the workspace root — models routinely pass `src/main.ts`).
 * Windows drive-relative (`C:foo`, bare `C:`), drive-less rooted (`/Users/x`)
 * and share-less UNC paths are rejected loudly instead of being silently
 * joined somewhere unexpected (`resolveRemoteInput`).
 */
export function resolveRemotePath(
  ctx: Pick<RemoteToolContext, "ops" | "remoteRoot"> & { home?: string },
  input: string,
  base?: string
): string {
  try {
    return resolveRemoteInput(ctx.ops, input, {
      base: base ?? ctx.remoteRoot,
      ...(ctx.home !== undefined ? { home: ctx.home } : {}),
    })
  } catch (err) {
    throw new Error(`Remote Code: ${err instanceof Error ? err.message : String(err)}`)
  }
}

/**
 * Human-readable note appended to a truncated tool result.
 *
 * Every reason string maps to one actionable sentence: the model cannot see
 * *why* a listing/search stopped unless we say so, and "no results" must never
 * be reported when the traverse was cut short.
 *
 * `tool` matters because the two callers share one budget vocabulary but not the
 * wording: `glob` lists paths (nothing is "searched"), `grep` reads files.
 */
export function truncationNote(
  reason: string | undefined,
  detail?: string,
  tool: "glob" | "grep" = "grep"
): string {
  const suffix = detail ? ` (${detail})` : ""
  const listing = tool === "glob"
  switch (reason) {
    case "cap":
      return `(Listing truncated: showing the first ${detail ?? "N"} entries. Pass a more specific pattern or a smaller "path".)`
    case "matches":
      return `(Results truncated: showing the first ${detail ?? "N"} matches. Use a more specific pattern or a smaller path.)`
    case "bytes":
      return `(Search stopped after reading the byte budget${suffix}. Restrict "include" or the search path.)`
    case "time":
      return listing
        ? `(Listing stopped on the time budget${suffix}. Pass a smaller "path" that is closer to the files you want.)`
        : `(Search stopped on the time budget${suffix}. Narrow the search path or pattern.)`
    case "walk":
      // The traversal, not the read loop, was the limiting factor: report what
      // was actually achieved so "no matches" is not misread as "not present".
      return listing
        ? `(Listing was truncated while walking${suffix}. Pass a smaller "path" to narrow the tree.)`
        : `(Search ended after the traversal was truncated${suffix} — matches may be missing. Narrow "path" or "include".)`
    case "entries":
      return listing
        ? `(Directory listing was truncated${suffix}. Pass a smaller "path" or a more specific pattern.)`
        : `(Search stopped: the traversal hit the entry budget${suffix}. Narrow "path" or "include".)`
    case "depth":
      return listing
        ? `(Maximum traversal depth reached${suffix}. Look in a deeper subdirectory directly.)`
        : `(Maximum traversal depth reached${suffix}. Search a deeper subdirectory directly.)`
    default:
      return `(Results truncated${suffix}.)`
  }
}
