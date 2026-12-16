/**
 * Whole-file text I/O for `write`, `edit` and `patch`, directly over SFTP.
 *
 * There is no local mirror: the current remote bytes are read into memory,
 * transformed and written back with `RemoteFs.writeFile` (temp file + rename,
 * so a failed write never truncates the original). Callers hold the
 * per-path lock (`ctx.locks`) around the whole read-modify-write.
 */
import { decodeWithBom, encodeWithBom } from "../bom.js"
import type { RemoteToolContext } from "./context.js"

/**
 * Largest file the editing tools load into memory. Bigger files are refused
 * with a clear error instead of being downloaded whole (use the shell tool).
 */
export const MAX_EDIT_FILE_BYTES = 10 * 1024 * 1024

export interface ExistingText {
  /** Decoded content without the BOM. */
  text: string
  bom: boolean
}

/**
 * Current content of a remote text file, or `null` when it does not exist.
 * Directories, FIFOs/sockets/devices and files over `MAX_EDIT_FILE_BYTES` are
 * refused before any content is transferred.
 */
export async function readExistingText(
  ctx: Pick<RemoteToolContext, "fs">,
  p: string
): Promise<ExistingText | null> {
  const stat = await ctx.fs.stat(p)
  if (stat === null) return null
  if (stat.dir) throw new Error(`Remote Code: ${p} is a directory, not a file`)
  if (!stat.file) {
    throw new Error(`Remote Code: ${p} is not a regular file (FIFO, socket or device); refusing to open it`)
  }
  if (stat.size > MAX_EDIT_FILE_BYTES) {
    throw new Error(
      `Remote Code: ${p} is ${stat.size} bytes, over the ${MAX_EDIT_FILE_BYTES}-byte limit for whole-file edits. ` +
        `Use the shell tool for very large files.`
    )
  }
  const buf = await ctx.fs.readFile(p, { maxBytes: MAX_EDIT_FILE_BYTES })
  return decodeWithBom(buf)
}

/**
 * Write `text` (BOM restored when `bom`) to `p`. `created` marks a file that
 * did not exist, whose parent directories may be missing too.
 */
export async function writeText(
  ctx: Pick<RemoteToolContext, "fs" | "ops">,
  p: string,
  text: string,
  bom: boolean,
  created: boolean
): Promise<void> {
  if (created) {
    const parent = ctx.ops.dirname(p)
    if (parent !== "" && !ctx.ops.equals(parent, p)) await ctx.fs.mkdirp(parent)
  }
  await ctx.fs.writeFile(p, encodeWithBom(text, bom))
}
