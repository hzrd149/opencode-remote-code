/**
 * `read` over SFTP, with native OpenCode V2's result shape.
 *
 *   ctx.fs.stat(p)                -> missing / directory / file / special file
 *   ctx.fs.readdir(p)             -> directory listing
 *   ctx.fs.readdir(parent)        -> "did you mean" suggestions for a typo
 *   ctx.fs.readStream(p, …)       -> the bytes actually rendered
 *
 * The file is streamed straight from SFTP and decoded incrementally: reading
 * stops as soon as `offset + limit` lines (plus one, to know whether there is
 * more) or the 50 KB output cap are reached, so `read(offset=1, limit=50)` of
 * a 500 MB log transfers a few 32 KiB chunks, not the whole file. The first
 * chunk decides what the file is: an image or PDF (magic bytes) is returned as
 * a `Tool.FileContent` attachment, a UTF-16LE file (with BOM) is decoded as
 * such, a binary extension or a NUL byte is refused, anything else is UTF-8.
 *
 * Rendering follows native `read` (v2.5.1):
 *
 *   Read file <path>, lines 1-3
 *   1: first
 *   2: second
 *   3: third
 *   [Output truncated. Continue reading with offset: 4]
 *
 * Lines are split on `\n`; a trailing newline does not make an extra empty
 * line, `\r` is dropped from CRLF lines and a BOM is not shown. A negative
 * offset reads from the end (`-20` = the last 20 lines).
 *
 * `output` follows native `ReadTool` content: `{ type: "text", offset, content,
 * next? }`, `{ type: "directory", entries, next? }` or `{ type: "media", mime,
 * name, uri }` (the `uri` is a `data:` URI: a remote file has no local URL).
 */
import { isBinaryExtension } from "../remote/search.js"
import type { RemoteToolDefinition } from "../v2-bridge.js"
import { pathArgument, pathProperties } from "./args.js"
import { authorize, locate } from "./authorize.js"
import { resolveRemotePath, type RemoteToolContext } from "./context.js"

const DEFAULT_LIMIT = 2000
const MAX_BYTES = 50 * 1024
const MAX_LINE_LENGTH = 2000
/** Bytes inspected for NUL when sniffing for binary content. */
const SNIFF_BYTES = 8 * 1024
const MAX_SUGGESTIONS = 3
/** Native media ingestion limit (20 MiB). */
const MAX_MEDIA_BYTES = 20 * 1024 * 1024

/** Native `ReadTool` output codec (JSON Schema form). */
const READ_OUTPUT_SCHEMA = {
  anyOf: [
    {
      type: "object",
      properties: {
        type: { type: "string", enum: ["text"] },
        offset: { type: "integer", exclusiveMinimum: 0 },
        next: { type: "integer", exclusiveMinimum: 0 },
        content: { type: "string" },
      },
      required: ["type", "offset", "content"],
    },
    {
      type: "object",
      properties: {
        type: { type: "string", enum: ["directory"] },
        next: { type: "integer", exclusiveMinimum: 0 },
        entries: { type: "array", items: { type: "string" } },
      },
      required: ["type", "entries"],
    },
    {
      type: "object",
      properties: {
        type: { type: "string", enum: ["media"] },
        mime: { type: "string" },
        name: { type: "string" },
        uri: { type: "string" },
      },
      required: ["type", "mime", "uri"],
    },
  ],
}

export function createReadTool(ctx: RemoteToolContext): RemoteToolDefinition {
  return {
    name: "read",
    description: `Read the contents of a file or list a directory on the remote machine.`,
    input: {
      type: "object",
      properties: {
        ...pathProperties("The path to the file or directory to read (absolute, or relative to the workspace root)"),
        offset: {
          type: "integer",
          description: "The line or directory entry to start reading from (1-based; negative counts from the end of a file)",
        },
        limit: {
          type: "integer",
          description: "The maximum number of lines or directory entries to read (defaults to and capped at 2000)",
        },
      },
      required: [],
      additionalProperties: false,
    },
    output: READ_OUTPUT_SCHEMA,
    // Native tools are direct calls unless full Code Mode is configured.
    options: { codemode: false },

    async execute(args, call) {
      const input = pathArgument(args)
      if (input.startsWith("skill://")) {
        throw new Error(
          `Remote Code: ${input} is an OpenCode skill file, not a remote file; the remote read tool cannot serve it.`
        )
      }
      const rawLimit = integerOr(args.limit)
      if (rawLimit !== undefined && rawLimit <= 0) throw new Error("Limit must be a positive integer")
      const limit = Math.min(rawLimit ?? DEFAULT_LIMIT, DEFAULT_LIMIT)
      const requested = integerOr(args.offset)
      const offset = requested === undefined || requested === 0 ? 1 : requested

      const p = resolveRemotePath(ctx, input)

      // Always asked (native default rules prompt for `*.env`); a target that
      // resolves outside the workspace root also needs `external_directory`.
      const target = await locate(ctx, p, "auto")
      await authorize(ctx, call, [target], { action: "read" })

      const stat = await ctx.fs.stat(p)
      if (stat === null) return await missingPath(ctx, p)

      if (stat.dir) {
        if (offset < 0) throw new Error(`A negative offset only works for files, and ${p} is a directory`)
        return await listDirectory(ctx, p, offset, limit)
      }

      if (!stat.file) {
        throw new Error(
          `Cannot read ${p}: not a regular file (FIFO, socket or device). Use the shell tool to inspect it if needed.`
        )
      }

      let window: TextWindow
      if (offset > 0) {
        window = await readWindow(ctx, p, offset, limit)
      } else if (-offset <= limit) {
        window = await readTail(ctx, p, -offset)
      } else {
        // The tail window is longer than one page: count, then read the page.
        const counted = await readWindow(ctx, p, Number.MAX_SAFE_INTEGER, 1)
        if (counted.kind !== "text") window = counted
        else window = await readWindow(ctx, p, Math.max(1, (counted.total ?? 0) + 1 + offset), limit)
      }

      if (window.kind === "binary") {
        throw new Error(`Cannot read binary file: ${p}\n\nReason: ${window.reason}. Use the shell tool to inspect it if needed.`)
      }
      if (window.kind === "media") return await readMedia(ctx, p, window.mime, stat.size)

      if (offset > 0 && window.total !== undefined && offset > window.total && window.total > 0) {
        throw new Error(`Offset ${requested} is out of range (file has ${window.total} lines)`)
      }

      const first = window.offset
      const header =
        window.lines.length === 0
          ? `Read file ${p}, 0 lines`
          : `Read file ${p}, lines ${first}-${first + window.lines.length - 1}`
      const rendered = [header, ...window.lines.map((line, i) => `${first + i}: ${line}`)]
      if (window.next !== undefined) rendered.push(`[Output truncated. Continue reading with offset: ${window.next}]`)

      return {
        output: {
          type: "text",
          offset: first,
          content: window.lines.join("\n"),
          ...(window.next !== undefined ? { next: window.next } : {}),
        },
        content: rendered.join("\n"),
        metadata: { truncated: window.next !== undefined },
      }
    },
  }
}

async function listDirectory(ctx: RemoteToolContext, p: string, offset: number, limit: number) {
  // Native order: directories first (with a trailing `/`), then everything
  // else, each group by name. FIFOs, sockets and devices are left out.
  const entries = (await ctx.fs.readdir(p))
    .filter((entry) => entry.dir || entry.symlink || entry.file !== false)
    .map((entry) => ({ name: entry.dir ? `${entry.name}/` : entry.name, dir: entry.dir }))
    .sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name))
  const shown = entries.slice(offset - 1, offset - 1 + limit).map((entry) => entry.name)
  const next = offset - 1 + shown.length < entries.length ? offset + shown.length : undefined
  const rendered = [
    shown.length === 0 ? `Read directory ${p}, 0 entries` : `Read directory ${p}, entries ${offset}-${offset + shown.length - 1}`,
    ...shown,
  ]
  if (next !== undefined) rendered.push(`[Output truncated. Continue reading with offset: ${next}]`)
  return {
    output: { type: "directory", entries: shown, ...(next !== undefined ? { next } : {}) },
    content: rendered.join("\n"),
    metadata: { truncated: next !== undefined },
  }
}

async function readMedia(ctx: RemoteToolContext, p: string, mime: string, size: number) {
  if (size > MAX_MEDIA_BYTES) {
    throw new Error(`Media exceeds ${MAX_MEDIA_BYTES} byte ingestion limit: ${p}`)
  }
  const bytes = await ctx.fs.readFile(p, { maxBytes: MAX_MEDIA_BYTES })
  const uri = `data:${mime};base64,${bytes.toString("base64")}`
  const name = ctx.ops.basename(p)
  const kind = mime === "application/pdf" ? "PDF" : "Image"
  return {
    output: { type: "media", mime, name, uri },
    content: [
      { type: "text" as const, text: `${kind} read successfully` },
      { type: "file" as const, uri, mime, name: p },
    ],
    metadata: { truncated: false },
  }
}

// ========================================================================
// Content sniffing
// ========================================================================

type Sniff =
  | { kind: "text"; encoding: "utf-8" | "utf-16le" }
  | { kind: "media"; mime: string }
  | { kind: "binary"; reason: string }

/** Media types native `read` attaches instead of rendering, by magic bytes. */
export function mediaType(head: Uint8Array): string | undefined {
  const starts = (bytes: number[], at = 0) => bytes.every((b, i) => head[at + i] === b)
  if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png"
  if (starts([0xff, 0xd8, 0xff])) return "image/jpeg"
  if (starts([0x47, 0x49, 0x46, 0x38]) && (head[4] === 0x37 || head[4] === 0x39) && head[5] === 0x61) return "image/gif"
  if (starts([0x52, 0x49, 0x46, 0x46]) && starts([0x57, 0x45, 0x42, 0x50], 8)) return "image/webp"
  if (starts([0x25, 0x50, 0x44, 0x46, 0x2d])) return "application/pdf"
  return undefined
}

function sniffHead(head: Uint8Array, fileName: string): Sniff {
  const mime = mediaType(head)
  if (mime) return { kind: "media", mime }
  if (head[0] === 0xff && head[1] === 0xfe) return { kind: "text", encoding: "utf-16le" }
  if (isBinaryExtension(fileName)) {
    const dot = fileName.lastIndexOf(".")
    return { kind: "binary", reason: dot <= 0 ? "binary extension" : `binary extension (${fileName.slice(dot)})` }
  }
  return { kind: "text", encoding: "utf-8" }
}

// ========================================================================
// Streaming line reader
// ========================================================================

type TextWindow =
  | {
      kind: "text"
      /** Rendered lines, each already length-capped, without `\r`. */
      lines: string[]
      /** 1-based number of `lines[0]`. */
      offset: number
      /** First line not shown when the window stopped early. */
      next?: number
      /** Total line count, known only when the stream reached EOF. */
      total?: number
    }
  | { kind: "media"; mime: string }
  | { kind: "binary"; reason: string }

/**
 * Stream `p` and call `onLine(text, index)` for every line (0-based index),
 * until it returns `false` or the file ends. A trailing newline does not
 * produce an extra empty line; `\r` before `\n` and a leading BOM are dropped;
 * a single enormous line is never accumulated (only its first
 * `MAX_LINE_LENGTH + 1` characters are kept). A transport retry restarts the
 * stream at offset 0: `onRestart` must then drop everything `onLine` collected.
 */
async function streamLines(
  ctx: RemoteToolContext,
  p: string,
  onLine: (line: string, index: number) => boolean,
  onRestart: () => void
): Promise<{ kind: "text"; total?: number } | { kind: "media"; mime: string } | { kind: "binary"; reason: string }> {
  const fresh = () => ({
    sniff: undefined as Sniff | undefined,
    decoder: undefined as InstanceType<typeof TextDecoder> | undefined,
    carry: "",
    carryLong: false,
    lineNo: 0,
    sniffed: 0,
    stopped: false,
  })
  let st = fresh()

  const emit = (raw: string, long: boolean): boolean => {
    const text = raw.endsWith("\r") && !long ? raw.slice(0, -1) : raw
    const line =
      long || text.length > MAX_LINE_LENGTH ? `${text.substring(0, MAX_LINE_LENGTH)} ... (line truncated)` : text
    return onLine(line, st.lineNo++)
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
      if (!emit(raw, long)) return false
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
    if (position === 0) {
      // A transport retry restarts the stream: forget the first attempt's lines.
      st = fresh()
      onRestart()
    }
    if (st.sniff === undefined) {
      st.sniff = sniffHead(chunk, ctx.ops.basename(p))
      if (st.sniff.kind !== "text") return false
      // Default `ignoreBOM: false`: the decoder drops a leading BOM itself.
      st.decoder = new TextDecoder(st.sniff.encoding)
    }
    if (st.sniff.kind === "text" && st.sniff.encoding === "utf-8" && st.sniffed < SNIFF_BYTES) {
      const head = chunk.subarray(0, SNIFF_BYTES - st.sniffed)
      st.sniffed += head.length
      if (head.includes(0)) {
        st.sniff = { kind: "binary", reason: `NUL byte in the first ${SNIFF_BYTES} bytes` }
        return false
      }
    }
    if (!feed((st.decoder as InstanceType<typeof TextDecoder>).decode(chunk, { stream: true }))) {
      st.stopped = true
      return false
    }
    return true
  })

  const sniff = st.sniff ?? { kind: "text", encoding: "utf-8" }
  if (sniff.kind !== "text") return sniff
  if (result.eof && !st.stopped) {
    const tail = st.decoder ? st.decoder.decode() : ""
    if (feed(tail) && (st.carry !== "" || st.carryLong)) {
      if (!emit(st.carry, st.carryLong)) return { kind: "text" }
    }
    return { kind: "text", total: st.lineNo }
  }
  return { kind: "text" }
}

/** Lines `[offset, offset + limit)` (1-based), within the output byte cap. */
async function readWindow(ctx: RemoteToolContext, p: string, offset: number, limit: number): Promise<TextWindow> {
  let lines: string[] = []
  let bytes = 0
  let next: number | undefined
  const restart = () => {
    lines = []
    bytes = 0
    next = undefined
  }
  const result = await streamLines(ctx, p, (line, index) => {
    if (index < offset - 1) return true
    if (lines.length >= limit) {
      next = index + 1
      return false
    }
    const size = Buffer.byteLength(line, "utf-8") + (lines.length > 0 ? 1 : 0)
    if (lines.length > 0 && bytes + size > MAX_BYTES) {
      next = index + 1
      return false
    }
    lines.push(line)
    bytes += size
    return true
  }, restart)
  if (result.kind !== "text") return result
  return {
    kind: "text",
    lines,
    offset,
    ...(next !== undefined ? { next } : {}),
    ...(result.total !== undefined ? { total: result.total } : {}),
  }
}

/** The last `count` lines (count ≤ one page), trimmed from the front to the byte cap. */
async function readTail(ctx: RemoteToolContext, p: string, count: number): Promise<TextWindow> {
  let ring: string[] = []
  const result = await streamLines(ctx, p, (line) => {
    ring.push(line)
    if (ring.length > count) ring.shift()
    return true
  }, () => { ring = [] })
  if (result.kind !== "text") return result
  const total = result.total ?? ring.length
  let bytes = ring.reduce((sum, line, i) => sum + Buffer.byteLength(line, "utf-8") + (i > 0 ? 1 : 0), 0)
  while (bytes > MAX_BYTES && ring.length > 1) bytes -= Buffer.byteLength(ring.shift() as string, "utf-8") + 1
  return { kind: "text", lines: ring, offset: Math.max(1, total - ring.length + 1), total }
}

/**
 * Missing path: list the parent over SFTP and offer up to three near-misses.
 * A model that typos `reacd.ts` recovers in one turn instead of two.
 */
async function missingPath(ctx: RemoteToolContext, p: string): Promise<never> {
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
        .map((name) => ctx.ops.join(parent, name))
    }
  } catch {
    // Unreadable/absent parent: no suggestions, but never a different error —
    // the useful message is "this file does not exist".
  }

  if (suggestions.length > 0) {
    throw new Error(`File not found: ${p}\n\nDid you mean one of these?\n${suggestions.join("\n")}`)
  }
  throw new Error(`File not found: ${p}`)
}

/**
 * Coerce a model-supplied integer. The JSON Schema says "integer", but a
 * schema is a hint, not a guarantee: `NaN`, `Infinity` and `"10"` all arrive in
 * practice. `undefined` when absent or unusable.
 */
function integerOr(value: unknown): number | undefined {
  const num = typeof value === "string" && value.trim() !== "" ? Number(value) : value
  if (typeof num !== "number" || !Number.isFinite(num)) return undefined
  return Math.trunc(num)
}
