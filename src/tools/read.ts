/**
 * `read` over SFTP.
 *
 * V2 detected the remote type with a shell `test`/`ls -1pA` triple and sniffed
 * binaries with `file`, `dd` and `od` — all POSIX-only. V3 asks SFTP instead:
 *
 *   ctx.fs.stat(p)                -> missing / directory / file / special file
 *   ctx.fs.readdir(p)             -> directory listing (`ls -1pA` replacement)
 *   ctx.fs.readdir(parent)        -> "did you mean" suggestions for a typo
 *   ctx.fs.readStream(p, …)       -> the bytes actually rendered
 *
 * The file is streamed straight from SFTP and decoded incrementally: reading
 * stops as soon as `offset + limit` lines (plus one, to know whether there is
 * more) or the 50 KB output cap are reached, so `read(offset=1, limit=50)` of
 * a 500 MB log transfers a few 32 KiB chunks, not the whole file. The NUL-byte
 * binary sniff runs on the first chunk of the same stream. `ignoreBOM: true`
 * keeps a UTF-8 BOM as a printable character instead of silently dropping it.
 */
import { isBinaryExtension } from "../remote/search.js"
import type { RemoteToolDefinition } from "../v2-bridge.js"
import { authorize, locate } from "./authorize.js"
import { resolveRemotePath, type RemoteToolContext } from "./context.js"

const DEFAULT_LIMIT = 2000
const MAX_BYTES = 50 * 1024
const MAX_LINE_LENGTH = 2000
/** Bytes inspected for NUL when sniffing for binary content (§7.3). */
const SNIFF_BYTES = 8 * 1024
const MAX_SUGGESTIONS = 3

/** How the file was refused, e.g. "binary extension (.png)". */
function binaryReason(fileName: string): string | null {
  if (isBinaryExtension(fileName)) {
    const dot = fileName.lastIndexOf(".")
    return dot <= 0 ? "binary extension" : `binary extension (${fileName.slice(dot)})`
  }
  return null
}

export function createReadTool(ctx: RemoteToolContext): RemoteToolDefinition {
  return {
    name: "read",
    description: `Read the contents of a file or list a directory on the remote machine.`,
    input: {
      type: "object",
      properties: {
        filePath: {
          type: "string",
          description: "The absolute path to the file or directory to read",
        },
        offset: {
          type: "number",
          description: "The line number to start reading from (1-indexed)",
        },
        limit: {
          type: "number",
          description: "The maximum number of lines to read (defaults to 2000)",
        },
      },
      required: ["filePath"],
      additionalProperties: false,
    },

    async execute(args, call) {
      const p = resolveRemotePath(ctx, args.filePath)

      // Always asked (native default rules prompt for `*.env`); a target that
      // resolves outside the workspace root also needs `external_directory`.
      const target = await locate(ctx, p, "auto")
      await authorize(ctx, call, [target], { action: "read" })

      const limit = countOr(args.limit, DEFAULT_LIMIT, 1)
      // 1-indexed on the way in, 0-indexed internally; a negative/NaN offset is
      // clamped rather than indexing past the start of the array.
      const offset = countOr(args.offset, 1, 1) - 1

      // ---- type detection: SFTP only -------------------------------------
      const stat = await ctx.fs.stat(p)

      if (stat === null) return await missingPath(ctx, p)

      if (stat.dir) {
        const entries = await ctx.fs.readdir(p)
        // `ls -1pA` suffixes: `/` for a directory, `@` for a symlink. A listing
        // attribute is lstat-like, so a symlink shows up as `@` even when it
        // points at a directory.
        const names = entries
          .map((entry) => (entry.dir ? `${entry.name}/` : entry.symlink ? `${entry.name}@` : entry.name))
          .sort((a, b) => a.localeCompare(b))

        const sliced = names.slice(offset, offset + limit)
        const truncated = offset + sliced.length < names.length

        return {
          content: [
            `<path>${p}</path>`,
            `<type>directory</type>`,
            `<entries>`,
            sliced.join("\n"),
            truncated
              ? `\n(Showing ${sliced.length} of ${names.length} entries. Use 'offset' parameter to read beyond entry ${offset + sliced.length + 1})`
              : `\n(${names.length} entries)`,
            `</entries>`,
          ].join("\n"),
          metadata: {
            title: p,
            preview: sliced.slice(0, 20).join("\n"),
            truncated,
          },
        }
      }

      // ---- binary gate (before the file is pulled over the wire) ---------
      const reason = binaryReason(p)
      if (reason !== null) {
        throw new Error(
          `Cannot read binary file: ${p}\n\nReason: ${reason}. Use the shell tool to inspect it if needed.`
        )
      }

      if (!stat.file) {
        throw new Error(
          `Cannot read ${p}: not a regular file (FIFO, socket or device). Use the shell tool to inspect it if needed.`
        )
      }

      const window = await readLineWindow(ctx, p, offset, limit)
      if (window.binary) {
        throw new Error(
          `Cannot read binary file: ${p}\n\nReason: NUL byte in the first ${SNIFF_BYTES} bytes. Use the shell tool to inspect it if needed.`
        )
      }

      // Offset validation (only decidable once the whole file has been seen).
      if (window.total !== undefined && offset > window.total && window.total > 0) {
        throw new Error(`Offset ${args.offset} is out of range (file has ${window.total} lines)`)
      }

      const start = offset
      const out = window.lines
      let output = [`<path>${p}</path>`, `<type>file</type>`, "<content>\n"].join("\n")
      output += out.map((line, i) => `${i + start + 1}: ${line}`).join("\n")
      const last = start + out.length
      const more = window.more || window.cut
      if (window.cut) {
        output += `\n\n(Output capped at ${MAX_BYTES / 1024} KB. Showing lines ${start + 1}-${last}. Use offset=${last + 1} to continue.)`
      } else if (window.more) {
        const of = window.total !== undefined ? ` of ${window.total}` : ""
        output += `\n\n(Showing lines ${start + 1}-${last}${of}. Use offset=${last + 1} to continue.)`
      } else {
        output += `\n\n(End of file - total ${window.total ?? last} lines)`
      }
      output += "\n</content>"

      return {
        content: output,
        metadata: {
          title: p,
          preview: out.slice(0, 20).join("\n"),
          truncated: more,
        },
      }
    },
  }
}

interface LineWindow {
  /** Rendered lines `[offset, offset + limit)`, each already length-capped. */
  lines: string[]
  /** Lines exist past the window. */
  more: boolean
  /** The output byte cap stopped the window early. */
  cut: boolean
  /** Total line count, known only when the stream reached EOF. */
  total?: number
  /** NUL byte in the first `SNIFF_BYTES` bytes: nothing was rendered. */
  binary: boolean
}

/**
 * Stream the file and collect the requested line window, stopping early.
 *
 * Lines are split on `"\n"` exactly like `content.split("\n")` would (a
 * trailing newline yields a final empty line, `\r` stays on CRLF lines), so
 * the output is identical to decoding the whole file, minus the transfer.
 * A single enormous line is never accumulated: only its first
 * `MAX_LINE_LENGTH + 1` characters are kept.
 */
async function readLineWindow(
  ctx: RemoteToolContext,
  p: string,
  offset: number,
  limit: number
): Promise<LineWindow> {
  const fresh = () => ({
    decoder: new TextDecoder("utf-8", { ignoreBOM: true }),
    /** Unterminated tail of the current line (capped). */
    carry: "",
    /** `carry` was cut at `MAX_LINE_LENGTH + 1` characters. */
    carryLong: false,
    /** Index of the next complete line. */
    lineNo: 0,
    /** Output bytes collected so far. */
    bytes: 0,
    /** Bytes checked for NUL so far. */
    sniffed: 0,
    stopped: false,
    win: { lines: [] as string[], more: false, cut: false, binary: false } as LineWindow,
  })
  let st = fresh()

  /** One complete line (index `lineNo`). Returns false to stop reading. */
  const take = (raw: string, long: boolean): boolean => {
    const index = st.lineNo++
    if (index < offset) return true
    const win = st.win
    if (win.lines.length >= limit) {
      win.more = true
      return false
    }
    const line =
      long || raw.length > MAX_LINE_LENGTH ? `${raw.substring(0, MAX_LINE_LENGTH)} ... (line truncated)` : raw
    const size = Buffer.byteLength(line, "utf-8") + (win.lines.length > 0 ? 1 : 0)
    if (st.bytes + size > MAX_BYTES) {
      win.cut = true
      win.more = true
      return false
    }
    win.lines.push(line)
    st.bytes += size
    return true
  }

  const feed = (text: string): boolean => {
    let from = 0
    for (;;) {
      const nl = text.indexOf("\n", from)
      if (nl === -1) break
      const raw = st.carry + text.slice(from, nl)
      const long = st.carryLong
      st.carry = ""
      st.carryLong = false
      if (!take(raw, long)) return false
      from = nl + 1
    }
    st.carry += text.slice(from)
    if (st.carry.length > MAX_LINE_LENGTH + 1) {
      st.carry = st.carry.slice(0, MAX_LINE_LENGTH + 1)
      st.carryLong = true
    }
    return true
  }

  const result = await ctx.fs.readStream(p, (chunk, position) => {
    if (position === 0) st = fresh() // a transport retry restarts the stream
    if (st.sniffed < SNIFF_BYTES) {
      const head = chunk.subarray(0, SNIFF_BYTES - st.sniffed)
      st.sniffed += head.length
      if (head.includes(0)) {
        st.win.binary = true
        return false
      }
    }
    if (!feed(st.decoder.decode(chunk, { stream: true }))) {
      st.stopped = true
      return false
    }
    return true
  })

  const win = st.win
  if (win.binary) return win
  if (result.eof && !st.stopped) {
    // Flush the decoder; the final segment is a line even when empty.
    if (feed(st.decoder.decode())) take(st.carry, st.carryLong)
    if (!win.more) win.total = st.lineNo
  }
  return win
}

/**
 * Missing path: list the parent over SFTP and offer up to three near-misses.
 * A model that typos `reacd.ts` recovers in one turn instead of two.
 */
async function missingPath(
  ctx: RemoteToolContext,
  p: string
): Promise<never> {
  const parent = ctx.ops.dirname(p)
  const wanted = ctx.ops.basename(p).toLowerCase()

  let suggestions: string[] = []
  try {
    const entries = await ctx.fs.readdir(parent)
    // `ops.dirname(p) === p` at a filesystem root, where readdir is useless.
    if (!ctx.ops.equals(parent, p) && wanted !== "") {
      suggestions = entries
        .map((entry) => entry.name)
        .filter((name) => {
          const lower = name.toLowerCase()
          // Prefix or substring, in either direction: `main` finds `main.ts`
          // and `index.tsx` is still offered for `index.ts`.
          return lower.includes(wanted) || wanted.includes(lower)
        })
        .sort((a, b) => a.localeCompare(b))
        .slice(0, MAX_SUGGESTIONS)
    }
  } catch {
    // Unreadable/absent parent: no suggestions, but never a different error —
    // the useful message is "this file does not exist".
  }

  if (suggestions.length > 0) {
    throw new Error(
      `File not found: ${p}\n\nDid you mean one of these?\n${suggestions.join("\n")}`
    )
  }
  throw new Error(`File not found: ${p}`)
}

/**
 * Coerce a model-supplied count. The JSON Schema says "number", but a schema is
 * a hint, not a guarantee: `NaN`, `Infinity`, `-3` and `"10"` all arrive in
 * practice, and any of them would either render garbage or throw a RangeError
 * from `Array.prototype.slice`.
 */
function countOr(value: unknown, fallback: number, minimum: number): number {
  const num = typeof value === "string" ? Number(value) : value
  if (typeof num !== "number" || !Number.isFinite(num)) return fallback
  return Math.max(minimum, Math.trunc(num))
}
