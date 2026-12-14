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
 * The permission preview is built from LF-normalised text so it stays readable.
 */
import { createTwoFilesPatch } from "diff"

import { splitBom } from "../bom.js"
import { trimDiff } from "../diff-utils.js"
import type { RemoteToolDefinition } from "../v2-bridge.js"
import { assertAction, authorizeExternal, locate } from "./authorize.js"
import { resolveRemotePath, type RemoteToolContext } from "./context.js"
import { readExistingText, writeText } from "./file-io.js"
import { lockKey } from "./locks.js"
import { applyLineEnding, detectLineEnding, normalizeToLf } from "./text.js"

export function createWriteTool(ctx: RemoteToolContext): RemoteToolDefinition {
  return {
    name: "write",
    description: `Write content to a file on the remote machine.`,
    input: {
      type: "object",
      properties: {
        content: { type: "string", description: "The content to write to the file" },
        filePath: {
          type: "string",
          description: "The absolute path to the file to write (must be absolute)",
        },
      },
      required: ["content", "filePath"],
      additionalProperties: false,
    },
    async execute(args, identity) {
      const remotePath = resolveRemotePath(ctx, args.filePath)
      // Outside the canonical workspace root: one `external_directory` prompt
      // before the file is even read. The `edit` prompt (with the diff) follows.
      const target = await locate(ctx, remotePath, "file")
      await authorizeExternal(ctx, identity, [target])

      return ctx.locks.run([lockKey(ctx.ops, target.canonical)], async () => {
        const current = await readExistingText(ctx, remotePath)
        const existed = current !== null
        const oldContent = current?.text ?? ""

        // Preserve BOM: source.bom || next.bom (OpenCode semantics)
        const bom = (current?.bom ?? false) || splitBom(args.content).bom

        // Keep the file's own line ending; a new file defaults to LF.
        const ending = existed ? detectLineEnding(oldContent) : "\n"
        const newContent = applyLineEnding(splitBom(args.content).text, ending)

        // Diff preview for the permission request (LF-normalised: never show \r).
        // A new file is diffed against "" so the preview shows all of it.
        const diffPreview = generateDiffPreview(
          remotePath,
          existed ? normalizeToLf(oldContent) : "",
          normalizeToLf(args.content)
        )

        await assertAction(ctx, identity, [target], {
          action: "edit",
          metadata: { filepath: remotePath, diff: diffPreview },
        })

        await writeText(ctx, remotePath, newContent, bom, !existed)

        return {
          content: "Wrote file successfully.",
          metadata: {
            title: remotePath,
            filepath: remotePath,
            exists: existed,
          },
        }
      })
    },
  }
}

function generateDiffPreview(filePath: string, oldText: string, newText: string): string {
  return trimDiff(createTwoFilesPatch(filePath, filePath, oldText, newText))
}
