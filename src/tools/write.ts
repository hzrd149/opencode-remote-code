/**
 * `write` — create or overwrite one remote file, directly over SFTP.
 *
 * The remote path is canonicalised by `RemotePathOps` (through
 * `resolveRemotePath`). Under the per-path lock the current content (if any)
 * is read into memory for the BOM, the line ending and the permission diff,
 * then the new content is written with `RemoteFs.writeFile` (temp file +
 * rename: a failed write leaves the original intact).
 *
 * Line endings: an existing file keeps its own ending (a CRLF file stays CRLF);
 * a new file is written with `"\n"` — never invent CRLF for a file we create.
 * An existing file that is not valid UTF-8 can still be replaced (its old text
 * only feeds the preview, decoded leniently).
 *
 * Result (native `write`): `output` and `content` are
 * `Created file successfully: <file>` / `Wrote file successfully: <file>`,
 * with `<file>` root-relative inside the workspace and absolute outside it.
 */
import { decodeWithBom, InvalidUtf8Error, splitBom } from "../bom.js"
import { trimDiff } from "../diff-utils.js"
import type { RemoteToolDefinition } from "../v2-bridge.js"
import { assertAction, authorizeExternal, locate } from "./authorize.js"
import { pathArgument, pathProperties } from "./args.js"
import { resolveRemotePath, type RemoteToolContext } from "./context.js"
import { editDiff } from "./edit.js"
import { MAX_EDIT_FILE_BYTES, readExistingText, writeText, type ExistingText } from "./file-io.js"
import { lockKey } from "./locks.js"
import { applyLineEnding, detectLineEnding } from "./text.js"

export function createWriteTool(ctx: RemoteToolContext): RemoteToolDefinition {
  return {
    name: "write",
    description: `Write content to a file on the remote machine.`,
    input: {
      type: "object",
      properties: {
        ...pathProperties("The path to the file to write (absolute, or relative to the workspace root)"),
        content: { type: "string", description: "The content to write to the file" },
      },
      required: ["content"],
      additionalProperties: false,
    },
    // Native `write` output codec: the one-line summary string.
    output: { type: "string" },
    options: { codemode: false, permission: "edit" },
    async execute(args, identity) {
      const input = pathArgument(args)
      if (typeof args.content !== "string") throw new Error('Remote Code: "content" must be a string')
      const remotePath = resolveRemotePath(ctx, input)
      // Outside the canonical workspace root: one `external_directory` prompt
      // before the file is even read. The `edit` prompt (with the diff) follows.
      const target = await locate(ctx, remotePath, "file")
      await authorizeExternal(ctx, identity, [target])

      return ctx.locks.run([lockKey(ctx.ops, target.canonical)], async () => {
        const current = await readReplaceable(ctx, remotePath)
        const existed = current !== null
        const oldContent = current?.text ?? ""

        // Preserve BOM: source.bom || next.bom (OpenCode semantics)
        const incoming = splitBom(args.content)
        const bom = (current?.bom ?? false) || incoming.bom

        // Keep the file's own line ending; a new file defaults to LF.
        const ending = existed ? detectLineEnding(oldContent) : "\n"
        const newContent = applyLineEnding(incoming.text, ending)

        const diff = editDiff(target.resource, oldContent, newContent, existed ? "modified" : "added")
        await assertAction(ctx, identity, [target], {
          action: "edit",
          metadata: { filepath: remotePath, diff: trimDiff(diff.patch), files: [diff] },
        })

        await writeText(ctx, remotePath, newContent, bom, !existed)

        const summary = `${existed ? "Wrote" : "Created"} file successfully: ${target.resource}`
        return { output: summary, content: summary, metadata: { files: [diff] } }
      })
    },
  }
}

/**
 * Current text of a file that is about to be replaced. Unlike `edit`, a file
 * that is not valid UTF-8 is not an error here: nothing of it is written back.
 */
async function readReplaceable(ctx: RemoteToolContext, p: string): Promise<ExistingText | null> {
  try {
    return await readExistingText(ctx, p)
  } catch (err) {
    if (!(err instanceof InvalidUtf8Error)) throw err
    // `readExistingText` already refused directories, special files and
    // oversized files before decoding.
    return decodeWithBom(await ctx.fs.readFile(p, { maxBytes: MAX_EDIT_FILE_BYTES }), { fatal: false })
  }
}
