/**
 * `glob` over SFTP.
 *
 * V2 shelled out to `rg --files --sortr=modified`, with a `find + stat + sort`
 * fallback; neither exists on a Windows remote and the fallback could not
 * express braces. V3 walks the tree with bounded SFTP `readdir` calls (`walk.ts`)
 * and matches with the ripgrep-flavoured matcher in `remote/glob.ts`, so the same
 * semantics apply to every remote. No remote shell is involved at all (§3.2).
 *
 * Two behaviours worth knowing when reading the output:
 *
 * - **Newest first.** Results are ordered by mtime descending (V2's
 *   `--sortr=modified`), ties broken by path ascending so the output is stable.
 *   A recursive listing is the tool's main use ("what changed recently"), and a
 *   plain alphabetical listing buries it.
 * - **"No files found" is only ever printed when the walk really finished.** If
 *   the depth/entry/time budget cut the traversal short, or the result cap hid
 *   files, the tool says so instead — a silent "nothing here" after a truncated
 *   walk is the worst possible answer for a model.
 */
import { matchGlob } from "../remote/glob.js"
import { walk, type WalkFile } from "../remote/walk.js"
import type { RemoteToolDefinition } from "../v2-bridge.js"
import { positiveInteger } from "./args.js"
import { authorize, locate } from "./authorize.js"
import { resolveRemotePath, truncationNote, type RemoteToolContext } from "./context.js"

export function createGlobTool(ctx: RemoteToolContext): RemoteToolDefinition {
  return {
    name: "glob",
    description: `Find files matching a glob pattern on the remote machine.`,
    input: {
      type: "object",
      properties: {
        pattern: {
          type: "string",
          description: "The glob pattern to match files against",
        },
        path: {
          type: "string",
          description:
            "The directory to search in (absolute path on the remote machine). Omit to search the workspace root.",
        },
        hidden: {
          type: "boolean",
          description: "Include hidden files and directories (default: false).",
        },
        limit: {
          type: "integer",
          exclusiveMinimum: 0,
          description: "Maximum number of matching files to return (default: 100)",
        },
      },
      required: ["pattern"],
      additionalProperties: false,
    },
    // Native tools are direct calls unless full Code Mode is configured.
    options: { codemode: false },
    // Native `glob` output codec: `FileSystem.Entry[]`.
    output: {
      type: "array",
      items: {
        type: "object",
        properties: { path: { type: "string" }, type: { type: "string", enum: ["file", "directory"] } },
        required: ["path", "type"],
      },
    },

    async execute(args, call) {
      // The pattern is *only* ever a pattern — it is never fed to the path
      // layer. So an absolute-looking pattern (`/src/*.ts`, `C:/x/*.ts`) is
      // matched against the walk-relative path and simply finds nothing, which
      // is exactly what V2's `rg --glob` did; the directory lives in `path`.
      const pattern = typeof args.pattern === "string" ? args.pattern : ""
      if (pattern.trim() === "") {
        throw new Error('Remote Code: glob requires a non-empty "pattern" string')
      }

      // Resolved exactly once: every reported path is `join(searchDir, rel)`.
      const searchDir = args.path ? resolveRemotePath(ctx, args.path) : ctx.remoteRoot

      // Native semantics: the pattern is the `glob` resource; a search
      // directory outside the canonical workspace root needs `external_directory`.
      const target = await locate(ctx, searchDir, "directory")
      await authorize(ctx, call, [target], {
        action: "glob",
        resources: [pattern],
        metadata: { pattern, root: target.resource, ...(args.path ? { path: args.path } : {}) },
      })
      const limit = positiveInteger(args.limit, "limit") ?? Math.max(1, ctx.limits.globResults)
      // Native default: dot-files and dot-directories are skipped unless asked for.
      const hidden = args.hidden === true

      const walkResult = await walk(ctx.fs, ctx.ops, searchDir, {
        ignore: ctx.ignore,
        maxDepth: ctx.limits.walkDepth,
        maxEntries: ctx.limits.walkEntries,
        maxMillis: ctx.limits.searchMillis,
        includeDirs: false,
      })

      // NTFS is case-insensitive, POSIX is not — `ops.kind` is the only place in
      // the plugin that fact is allowed to surface (§3.3).
      const caseInsensitive = ctx.ops.kind === "windows"
      const matched = walkResult.files.filter(
        (file: WalkFile) =>
          (hidden || !file.rel.split("/").some((segment) => segment.startsWith("."))) &&
          matchGlob(pattern, file.rel, { caseInsensitive })
      )

      // Newest first, path ascending on ties (mtime granularity is 1 s over
      // SFTP, so ties are common in a fresh checkout).
      matched.sort((a, b) => {
        if (b.dirent.mtime !== a.dirent.mtime) return b.dirent.mtime - a.dirent.mtime
        return a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0
      })

      const shown = matched.slice(0, limit)
      const capped = matched.length > limit
      const truncated = capped || walkResult.truncated

      const lines: string[] = shown.map((file) => ctx.ops.join(searchDir, file.rel))
      // Native entries are relative to the session directory: here the
      // workspace root (absolute when the search is outside it).
      const output = lines.map((absolute) => ({ path: rootRelative(ctx, absolute), type: "file" as const }))

      if (truncated) {
        // Only reached with an empty `lines` when the walk was cut short before
        // finding anything at all — then the note *is* the whole answer.
        if (lines.length > 0) lines.push("")
        const reason = capped ? "cap" : (walkResult.reason ?? "walk")
        const detail = capped
          ? `${shown.length} of ${matched.length} files`
          : `${walkResult.entries} entries visited`
        lines.push(truncationNote(reason, detail, "glob"))
        if (capped && walkResult.truncated) {
          // Both limits hit: the cap note alone would hide that the listing
          // itself is incomplete (matches may exist beyond the walk).
          lines.push(
            truncationNote(walkResult.reason ?? "walk", `${walkResult.entries} entries visited`, "glob")
          )
        }
      } else if (lines.length === 0) {
        lines.push("No files found")
      }

      return {
        output,
        content: lines.join("\n"),
        metadata: {
          title: searchDir,
          count: shown.length,
          truncated,
        },
      }
    },
  }
}

/** `p` relative to the workspace root, or `p` itself when it lies outside. */
export function rootRelative(ctx: Pick<RemoteToolContext, "ops" | "remoteRoot">, p: string): string {
  const root = ctx.ops.normalize(ctx.remoteRoot)
  if (!ctx.ops.contains(root, p)) return p
  const rel = ctx.ops.segments(p).slice(ctx.ops.segments(root).length).join("/")
  return rel === "" ? "." : rel
}
