/**
 * `patch` — apply a native OpenCode patch (`*** Begin Patch …`) or a unified
 * diff to remote files, directly over SFTP.
 *
 * Remote plumbing:
 *  - remote paths go through `resolveRemotePath()` (nothing here knows about
 *    POSIX path syntax);
 *  - every involved path (sources and `*** Move to:` destinations) is located
 *    and one `external_directory` prompt covers all outside directories;
 *  - every involved path is then locked (`ctx.locks`, shared with
 *    `write`/`edit`), every target is read into memory and every hunk is
 *    applied *before* the single `edit` prompt (which carries the per-file
 *    diffs) and before anything is written: a hunk that does not apply leaves
 *    every file untouched;
 *  - `*** Delete File:` unlinks the file (`RemoteFs.unlink`), like native
 *    OpenCode; deleting a path that does not exist fails verification;
 *  - "move to" is `RemoteFs.rename()` (`posix-rename@openssh.com` when the
 *    server offers it, so an existing destination is replaced), followed by an
 *    atomic write of the patched content.
 *
 * The native format is parsed exactly as native OpenCode V2 parses it
 * (`Patch.parse`, v2.5.1): the first line must be `*** Begin Patch` and the
 * last `*** End Patch`; `Add File` bodies may only contain `+` lines; update
 * hunks may only contain ` `/`-`/`+` lines (an empty line is a blank context
 * line), `@@` markers and `*** End of File`; anything else is rejected with its
 * line number instead of being silently dropped.
 *
 * Line endings: the incoming `patchText` is normalised to LF for parsing, each
 * target file's own ending is detected from its current content, hunks are
 * applied to the LF form and the result is re-encoded with that ending. Files
 * created by a patch get `"\n"`. Files that are not valid UTF-8 are refused
 * for updates (they would be corrupted), not for adds or deletes.
 *
 * Result (native `patch`): `output` is `{}`, `content` lists every operation
 * as `A|M|D <file>`, and `metadata.files` holds one `FileDiff.Info` per
 * operation.
 */
import { decodeWithBom, InvalidUtf8Error, splitBom } from "../bom.js"
import { trimDiff, type FileDiffInfo } from "../diff-utils.js"
import type { RemoteToolDefinition } from "../v2-bridge.js"
import { assertAction, authorizeExternal, locate, locateEntry, type RemoteTarget } from "./authorize.js"
import { resolveRemotePath, type RemoteToolContext } from "./context.js"
import { editDiff } from "./edit.js"
import { MAX_EDIT_FILE_BYTES, readExistingText, writeText, type ExistingText } from "./file-io.js"
import { lockKey } from "./locks.js"
import { applyLineEnding, detectLineEnding, normalizeToLf } from "./text.js"

// ========================================================================
// Native patch format (port of OpenCode V2 `Patch.parse` / `applyChunks`)
// ========================================================================

export type Hunk =
  | { type: "add"; path: string; contents: string }
  | { type: "delete"; path: string }
  | { type: "update"; path: string; move_path?: string; chunks: UpdateFileChunk[] }

export interface UpdateFileChunk {
  old_lines: string[]
  new_lines: string[]
  change_context?: string
  is_end_of_file?: boolean
}

const BEGIN = "*** Begin Patch"
const END = "*** End Patch"

/** Native `Patch.InvalidHunkError` / `Patch.BoundaryError` message shapes. */
function invalidHunk(line: string, lineNumber: number, reason?: string): Error {
  return new Error(
    reason
      ? `Invalid hunk at line ${lineNumber}: ${reason}`
      : `Invalid hunk at line ${lineNumber}: '${line}' is not a valid hunk header. Valid hunk headers: ` +
          `'*** Add File: {path}', '*** Delete File: {path}', '*** Update File: {path}'`
  )
}

function isBoundary(line: string): boolean {
  return (
    line === END ||
    line.startsWith("*** Add File: ") ||
    line.startsWith("*** Delete File: ") ||
    line.startsWith("*** Update File: ")
  )
}

function stripHeredoc(input: string): string {
  return input.match(/^(?:cat\s+)?<<(['"]?)(\w+)\1\s*\n([\s\S]*?)\n\2\s*$/)?.[3] ?? input
}

/**
 * Parse a native `*** Begin Patch` document. Throws with the (1-based) line
 * number of the first offending line; nothing is ever silently skipped.
 */
export function parsePatch(patchText: string): { hunks: Hunk[] } {
  const lines = stripHeredoc(patchText.trim())
    .split("\n")
    .map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line))
  const begin = lines[0]?.trim() === BEGIN ? 0 : -1
  const end = lines[lines.length - 1]?.trim() === END ? lines.length - 1 : -1
  if (begin === -1) throw new Error(`The first line of the patch must be '${BEGIN}'`)
  if (end === -1 || begin >= end) throw new Error(`The last line of the patch must be '${END}'`)

  const hunks: Hunk[] = []
  let i = begin + 1
  while (i < end) {
    const line = (lines[i] as string).trim()
    if (i === begin + 1 && line.startsWith("*** Environment ID:") && line.slice(19).trim()) {
      i++
      continue
    }
    if (line.startsWith("*** Add File: ")) {
      const path = headerPath(line, "*** Add File: ", i)
      let contents = ""
      let j = i + 1
      while (j < end && !isBoundary((lines[j] as string).trim())) {
        const body = lines[j] as string
        if (!body.startsWith("+")) {
          throw invalidHunk(
            body.trim(),
            j + 1,
            `Invalid Add File line for '${path}': expected a line starting with '+', got '${body.trim()}'`
          )
        }
        contents += `${body.slice(1)}\n`
        j++
      }
      hunks.push({ type: "add", path, contents })
      i = j
      continue
    }
    if (line.startsWith("*** Delete File: ")) {
      const path = headerPath(line, "*** Delete File: ", i)
      const next = lines[i + 1]?.trim()
      if (i + 1 < end && next !== undefined && !isBoundary(next)) {
        if (next.startsWith("*** ")) throw invalidHunk(next, i + 2)
        throw invalidHunk(
          next,
          i + 2,
          `Unexpected line after Delete File '${path}': '${next}'. Delete hunks do not contain body lines`
        )
      }
      hunks.push({ type: "delete", path })
      i++
      continue
    }
    if (line.startsWith("*** Update File: ")) {
      const path = headerPath(line, "*** Update File: ", i)
      let j = i + 1
      while (lines[j]?.trimEnd() === "*** End of File") j++
      let movePath: string | undefined
      const move = lines[j]?.trimEnd()
      if (move === "*** Move to:" || move?.startsWith("*** Move to: ")) {
        movePath = (move as string).slice(13).trim()
        if (!movePath) {
          throw invalidHunk((lines[j] as string).trim(), j + 1, `Move destination for '${path}' must not be empty`)
        }
        j++
      }
      const parsed = parseUpdateChunks(lines, j, end, path, i)
      hunks.push({ type: "update", path, ...(movePath ? { move_path: movePath } : {}), chunks: parsed.chunks })
      i = parsed.next
      continue
    }
    throw invalidHunk(line, i + 1)
  }
  return { hunks }
}

function headerPath(line: string, prefix: string, index: number): string {
  const path = line.slice(prefix.length).trim()
  if (!path) throw invalidHunk(line, index + 1, `missing path after '${prefix.trim()}'`)
  return path
}

function parseUpdateChunks(
  lines: string[],
  start: number,
  end: number,
  path: string,
  headerIndex: number
): { chunks: UpdateFileChunk[]; next: number } {
  const chunks: UpdateFileChunk[] = []
  const unexpected = (line: string) =>
    `Unexpected line found in update hunk: '${line}'. Every line should start with ' ' (context line), ` +
    `'+' (added line), or '-' (removed line)`
  let i = start
  let afterEof = false
  while (i < end) {
    const raw = lines[i] as string
    const line = raw.trimEnd()
    if (afterEof) {
      if (line === "") {
        i++
        continue
      }
      if (line === "@@" || line.startsWith("@@ ")) afterEof = false
      else if (isBoundary(line)) break
      else throw invalidHunk(raw, i + 1, `Expected update hunk to start with a @@ context marker, got: '${raw}'`)
    }
    if (line === "*** End of File") {
      const last = chunks[chunks.length - 1]
      if (last && last.old_lines.length === 0 && last.new_lines.length === 0) {
        throw invalidHunk(line, i + 1, "Update hunk does not contain any lines")
      }
      if (last) {
        last.is_end_of_file = true
        afterEof = true
      }
      i++
      continue
    }
    if (isBoundary(line)) break
    if (line === "@@" || line.startsWith("@@ ")) {
      const last = chunks[chunks.length - 1]
      if (last && last.old_lines.length === 0 && last.new_lines.length === 0) {
        throw invalidHunk(raw, i + 1, unexpected(raw))
      }
      chunks.push({ old_lines: [], new_lines: [], ...(line === "@@" ? {} : { change_context: line.slice(3) }) })
      i++
      continue
    }
    if (chunks.length === 0) chunks.push({ old_lines: [], new_lines: [] })
    const chunk = chunks[chunks.length - 1] as UpdateFileChunk
    if (raw === "") {
      // An empty line is a blank context line (editors strip the lone space).
      chunk.old_lines.push("")
      chunk.new_lines.push("")
    } else if (raw.startsWith(" ")) {
      chunk.old_lines.push(raw.slice(1))
      chunk.new_lines.push(raw.slice(1))
    } else if (raw.startsWith("-")) {
      chunk.old_lines.push(raw.slice(1))
    } else if (raw.startsWith("+")) {
      chunk.new_lines.push(raw.slice(1))
    } else {
      const started = chunk.old_lines.length > 0 || chunk.new_lines.length > 0
      throw invalidHunk(
        raw,
        i + 1,
        started ? `Expected update hunk to start with a @@ context marker, got: '${raw}'` : unexpected(raw)
      )
    }
    i++
  }
  if (chunks.length === 0) {
    throw invalidHunk((lines[headerIndex] as string).trim(), headerIndex + 1, `Update file hunk for path '${path}' is empty`)
  }
  const last = chunks[chunks.length - 1] as UpdateFileChunk
  if (last.old_lines.length === 0 && last.new_lines.length === 0) {
    const line = (lines[i] ?? "").trim()
    throw invalidHunk(line, i + 1, line === END ? "Update hunk does not contain any lines" : unexpected(line))
  }
  return { chunks, next: i }
}

/**
 * Apply update chunks to LF text (BOM already split off). The result always
 * ends with a newline, like native OpenCode.
 */
export function applyChunks(filePath: string, chunks: UpdateFileChunk[], text: string): string {
  const lines = text.split("\n")
  if (lines[lines.length - 1] === "") lines.pop()
  const replacements = computeReplacements(lines, filePath, chunks)
  for (const [start, length, segment] of replacements.reverse()) lines.splice(start, length, ...segment)
  lines.push("")
  return lines.join("\n")
}

function computeReplacements(
  lines: string[],
  filePath: string,
  chunks: UpdateFileChunk[]
): Array<[number, number, string[]]> {
  const replacements: Array<[number, number, string[]]> = []
  let lineIndex = 0
  for (const chunk of chunks) {
    if (chunk.change_context) {
      const contextIdx = seekSequence(lines, [chunk.change_context], lineIndex)
      if (contextIdx === -1) throw new Error(`Failed to find context '${chunk.change_context}' in ${filePath}`)
      lineIndex = contextIdx + 1
    }
    if (chunk.old_lines.length === 0) {
      replacements.push([lines.length, 0, chunk.new_lines])
      continue
    }
    let pattern = chunk.old_lines
    let segment = chunk.new_lines
    let found = seekSequence(lines, pattern, lineIndex, chunk.is_end_of_file)
    if (found === -1 && pattern[pattern.length - 1] === "") {
      pattern = pattern.slice(0, -1)
      if (segment[segment.length - 1] === "") segment = segment.slice(0, -1)
      found = seekSequence(lines, pattern, lineIndex, chunk.is_end_of_file)
    }
    if (found === -1 && chunk.old_lines.every((line) => line === "")) {
      const what =
        chunk.old_lines.length === 1 ? "an expected blank line" : `${chunk.old_lines.length} consecutive blank lines`
      throw new Error(`Failed to find ${what} in ${filePath}`)
    }
    if (found === -1) {
      throw new Error(`Failed to find expected lines in ${filePath}:\n${chunk.old_lines.join("\n")}`)
    }
    replacements.push([found, pattern.length, segment])
    lineIndex = found + pattern.length
  }
  return replacements.sort((a, b) => a[0] - b[0])
}

function normalizeUnicode(text: string): string {
  return text
    .replace(/[‘’‚‛]/g, "'")
    .replace(/[“”„‟]/g, '"')
    .replace(/[‐‑‒–—―−]/g, "-")
    .replace(/[  -   　]/g, " ")
}

type Comparator = (a: string, b: string) => boolean

const COMPARATORS: Comparator[] = [
  (a, b) => a === b,
  (a, b) => a.trimEnd() === b.trimEnd(),
  (a, b) => a.trim() === b.trim(),
  (a, b) => normalizeUnicode(a.trim()) === normalizeUnicode(b.trim()),
]

function matchesAt(lines: string[], pattern: string[], at: number, compare: Comparator): boolean {
  return pattern.every((line, j) => compare(lines[at + j] as string, line))
}

/** Each comparator over every position before the next, looser one; `eof` only tries the end. */
function seekSequence(lines: string[], pattern: string[], startIndex: number, eof = false): number {
  if (pattern.length === 0) return -1
  if (eof) {
    const at = lines.length - pattern.length
    if (at < startIndex) return -1
    return COMPARATORS.some((compare) => matchesAt(lines, pattern, at, compare)) ? at : -1
  }
  for (const compare of COMPARATORS) {
    for (let i = startIndex; i <= lines.length - pattern.length; i++) {
      if (matchesAt(lines, pattern, i, compare)) return i
    }
  }
  return -1
}

// ========================================================================
// Unified diffs (`--- a/x` / `+++ b/x` / `@@ -l,n +l,n @@`)
// ========================================================================

export interface UnifiedHunk {
  oldStart: number
  oldCount: number
  newStart: number
  newCount: number
  /** Prefixed hunk lines (` `, `-`, `+`). */
  lines: string[]
  /** `\ No newline at end of file` followed the last old-side line. */
  oldNoEol: boolean
  /** `\ No newline at end of file` followed the last new-side line. */
  newNoEol: boolean
  /** 1-based line of the `@@` header. */
  line: number
}

export interface UnifiedDiffFile {
  oldPath: string | null
  newPath: string | null
  hunks: UnifiedHunk[]
}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/
const NO_NEWLINE = "\\ No newline at end of file"
/** Lines that may end a hunk: the next hunk, or git's per-file header lines. */
const SECTION_BOUNDARY =
  /^(@@|diff |index |old mode |new mode |deleted file mode |new file mode |similarity index |dissimilarity index |rename (from|to) |copy (from|to) |Binary files )/

/**
 * Parse a unified diff. Lines between files (`diff --git`, `index`, mode
 * lines) are headers and ignored; inside a hunk only ` `, `-`, `+`, an empty
 * line (blank context) and `\ No newline at end of file` are accepted, and a
 * hunk line outside any hunk, a malformed `@@` header or a `---` without its
 * `+++` is rejected with its line number.
 */
export function parseUnifiedPatch(patchText: string): UnifiedDiffFile[] {
  const lines = patchText.split("\n")
  const files: UnifiedDiffFile[] = []
  let current: UnifiedDiffFile | null = null
  let hunk: UnifiedHunk | null = null
  /** Per line of `hunk`: it came from a literally empty input line. */
  let fromEmpty: boolean[] = []

  const closeHunk = () => {
    if (!hunk) return
    // Trailing empty lines are usually the patch text's own final newline, not
    // blank context: drop them unless the header counts say they belong.
    let trailing = 0
    while (trailing < hunk.lines.length && fromEmpty[hunk.lines.length - 1 - trailing]) trailing++
    if (trailing > 0) {
      const side = (prefix: string) => hunk!.lines.filter((l) => l[0] === " " || l[0] === prefix).length
      if (side("-") !== hunk.oldCount || side("+") !== hunk.newCount) {
        hunk.lines = hunk.lines.slice(0, hunk.lines.length - trailing)
      }
    }
    hunk = null
    fromEmpty = []
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string
    const lineNo = i + 1

    if (hunk) {
      const fileHeader =
        (line.startsWith("--- ") && (lines[i + 1] ?? "").startsWith("+++ ")) || line.startsWith("+++ ")
      if (!fileHeader && (line === "" || line[0] === " " || line[0] === "-" || line[0] === "+")) {
        // An empty line inside a hunk is a blank context line whose lone
        // space was stripped by an editor.
        hunk.lines.push(line === "" ? " " : line)
        fromEmpty.push(line === "")
        continue
      }
      if (line.startsWith("\\")) {
        const previous = hunk.lines[hunk.lines.length - 1]
        if (line !== NO_NEWLINE || previous === undefined) {
          throw new Error(`Invalid unified diff at line ${lineNo}: unexpected '${line}'`)
        }
        if (previous[0] === "-" || previous[0] === " ") hunk.oldNoEol = true
        if (previous[0] === "+" || previous[0] === " ") hunk.newNoEol = true
        // The marker pins the line before it: it is never a stripped blank.
        fromEmpty = fromEmpty.map(() => false)
        continue
      }
      if (!fileHeader && !SECTION_BOUNDARY.test(line)) {
        throw new Error(
          `Invalid unified diff at line ${lineNo}: unexpected line inside the hunk started at line ${hunk.line}: '${line}' ` +
            `(hunk lines start with ' ', '-', '+' or '\\')`
        )
      }
      closeHunk()
    }

    if (line.startsWith("--- ")) {
      const next = lines[i + 1] ?? ""
      if (!next.startsWith("+++ ")) {
        throw new Error(`Invalid unified diff at line ${lineNo}: '--- ' file header is not followed by '+++ '`)
      }
      current = { oldPath: headerName(line.slice(4)), newPath: headerName(next.slice(4)), hunks: [] }
      files.push(current)
      i++
      continue
    }
    if (line.startsWith("+++ ")) {
      throw new Error(`Invalid unified diff at line ${lineNo}: '+++ ' file header without a preceding '--- '`)
    }
    if (line.startsWith("@@")) {
      const match = line.match(HUNK_HEADER)
      if (!match) throw new Error(`Invalid unified diff at line ${lineNo}: malformed hunk header '${line}'`)
      if (!current) {
        throw new Error(`Invalid unified diff at line ${lineNo}: hunk header before any '--- '/'+++ ' file header`)
      }
      hunk = {
        oldStart: parseInt(match[1] as string, 10),
        oldCount: parseInt(match[2] ?? "1", 10),
        newStart: parseInt(match[3] as string, 10),
        newCount: parseInt(match[4] ?? "1", 10),
        lines: [],
        oldNoEol: false,
        newNoEol: false,
        line: lineNo,
      }
      current.hunks.push(hunk)
      continue
    }
    if (current && current.hunks.length > 0 && /^[-+ \\]/.test(line)) {
      throw new Error(`Invalid unified diff at line ${lineNo}: hunk line outside a hunk: '${line}'`)
    }
    // Anything else between files is header noise (`diff --git`, `index`, ...).
  }
  closeHunk()
  for (const file of files) {
    for (const h of file.hunks) {
      if (h.lines.length === 0) throw new Error(`Invalid unified diff at line ${h.line}: empty hunk`)
    }
  }
  return files
}

/** `a/x\t2024-01-01` → `a/x`; `/dev/null` → null. */
function headerName(raw: string): string | null {
  let name = raw
  const tab = name.indexOf("\t")
  if (tab >= 0) name = name.slice(0, tab)
  name = name.trim()
  return name === "" || name === "/dev/null" ? null : name
}

/** Apply hunks to LF text; trailing-newline state follows the `\ No newline` markers. */
export function applyUnifiedDiff(content: string, hunks: UnifiedHunk[]): string {
  const lines = content === "" ? [] : content.split("\n")
  const hadTrailingNewline = lines.length > 0 && lines[lines.length - 1] === ""
  if (hadTrailingNewline) lines.pop()

  for (let h = hunks.length - 1; h >= 0; h--) {
    const hunk = hunks[h] as UnifiedHunk
    const matchIdx = findHunkPosition(lines, hunk)
    if (matchIdx === -1) {
      throw new Error(`Patch does not apply: could not find hunk context near line ${hunk.oldStart} (hunk at patch line ${hunk.line})`)
    }
    const newLines = hunk.lines.filter((ln) => ln[0] === " " || ln[0] === "+").map((ln) => ln.slice(1))
    const oldCount = hunk.lines.filter((ln) => ln[0] === " " || ln[0] === "-").length
    lines.splice(matchIdx, oldCount, ...newLines)
  }

  let finalNewline: boolean
  if (hunks.some((h) => h.newNoEol)) finalNewline = false
  else if (hunks.some((h) => h.oldNoEol)) finalNewline = true
  else finalNewline = content === "" ? true : hadTrailingNewline
  if (lines.length === 0) return ""
  return lines.join("\n") + (finalNewline ? "\n" : "")
}

function findHunkPosition(lines: string[], hunk: UnifiedHunk): number {
  const expectedIndex = hunk.oldStart - 1
  const oldLines = hunk.lines.filter((ln) => ln[0] === " " || ln[0] === "-").map((ln) => ln.slice(1))
  if (oldLines.length === 0) {
    // Pure insertion. `@@ -0,0 +1,N @@` (new file) has oldStart 0 and means
    // "insert at the beginning"; otherwise insert after line `oldStart`.
    const insertAt = hunk.oldStart <= 0 ? 0 : hunk.oldStart
    return insertAt >= 0 && insertAt <= lines.length ? insertAt : -1
  }
  const exact = tryMatchUnified(lines, expectedIndex, oldLines)
  if (exact >= 0) return exact
  for (let offset = 1; offset <= 20; offset++) {
    const up = tryMatchUnified(lines, expectedIndex - offset, oldLines)
    if (up >= 0) return up
    const down = tryMatchUnified(lines, expectedIndex + offset, oldLines)
    if (down >= 0) return down
  }
  return -1
}

function tryMatchUnified(lines: string[], idx: number, oldLines: string[]): number {
  if (idx < 0 || idx + oldLines.length > lines.length) return -1
  for (let i = 0; i < oldLines.length; i++) {
    if (lines[idx + i] !== oldLines[i]) return -1
  }
  return idx
}

// ========================================================================
// Tool definition
// ========================================================================

/** One file operation prepared from the patch (paths canonical). */
type PatchOp =
  | { kind: "add"; path: string; contents: string }
  | { kind: "delete"; path: string }
  | { kind: "update"; path: string; moveTo?: string; apply: (lf: string) => string }

/** In-memory state of one path while a patch is being applied. */
interface FileState {
  path: string
  /** Existed before the patch started. */
  existed: boolean
  /** Exists after the operations applied so far. */
  exists: boolean
  /** Current content without the BOM (the file's own line endings). */
  text: string
  bom: boolean
  /** The text came from a lenient decode (not valid UTF-8): never patch it. */
  invalidUtf8: boolean
}

/** A prepared write (or delete) and the diff shown for it. */
interface Step {
  op: PatchOp
  /** Final destination of the content. */
  path: string
  text: string
  bom: boolean
  created: boolean
  diff: FileDiffInfo
}

export function createPatchTool(ctx: RemoteToolContext): RemoteToolDefinition {
  return {
    name: "patch",
    description: `Apply a patch to files on the remote machine.`,
    input: {
      type: "object",
      properties: {
        patchText: {
          type: "string",
          description: "The full patch text that describes all changes to be made",
        },
      },
      required: ["patchText"],
      additionalProperties: false,
    },
    // Native `patch` output codec: an empty object (the summary is `content`).
    output: { type: "object", additionalProperties: false },
    options: { codemode: false, permission: "edit" },
    async execute(args, identity) {
      if (typeof args.patchText !== "string" || !args.patchText.trim()) {
        throw new Error("patchText is required")
      }

      // Parsing always happens on LF text (CRLF patches are common on Windows).
      const patchText = normalizeToLf(args.patchText)
      let ops: PatchOp[]
      try {
        ops = patchText.includes(BEGIN)
          ? prepareNative(patchText, ctx)
          : prepareUnified(patchText, ctx)
      } catch (err) {
        throw new Error(`patch verification failed: ${err instanceof Error ? err.message : String(err)}`)
      }
      if (ops.length === 0) throw new Error("patch rejected: empty patch")

      // Every source and every `*** Move to:` destination, inside the
      // workspace or not: one `external_directory` prompt covers all outside
      // directories before anything is read.
      // Deletes and renames act on the directory entry (a symlink itself),
      // so those paths are also judged by their canonical parent + name; their
      // content is still read through the link, so the link target counts too.
      const involved: string[] = []
      const entries = new Set<string>()
      for (const op of ops) {
        involved.push(op.path)
        if (op.kind === "delete") entries.add(op.path)
        if (op.kind === "update" && op.moveTo) {
          involved.push(op.moveTo)
          entries.add(op.path)
          entries.add(op.moveTo)
        }
      }
      const paths = [...new Set(involved)]
      const targets = new Map<string, RemoteTarget>()
      const located: RemoteTarget[] = []
      for (const [p, content, entry] of await Promise.all(
        paths.map(async (p) => [p, await locate(ctx, p, "file"), entries.has(p) ? await locateEntry(ctx, p) : undefined] as const)
      )) {
        located.push(content)
        if (entry && !ctx.ops.equals(entry.canonical, content.canonical)) located.push(entry)
        targets.set(p, entry ?? content)
      }
      await authorizeExternal(ctx, identity, located)
      const resourceOf = (p: string) => (targets.get(p) as RemoteTarget).resource

      const keys = located.map((t) => lockKey(ctx.ops, t.canonical))
      const steps = await ctx.locks.run(keys, async () => {
        // ---- phase 1: read and apply everything in memory ----------------
        const state = new Map<string, FileState>()
        const key = (p: string) => lockKey(ctx.ops, (targets.get(p) as RemoteTarget).canonical)
        const load = async (p: string): Promise<FileState> => {
          const known = state.get(key(p))
          if (known) return known
          const current = await readLenient(ctx, p)
          const loaded: FileState = {
            path: p,
            existed: current !== null,
            exists: current !== null,
            text: current?.text ?? "",
            bom: current?.bom ?? false,
            invalidUtf8: current?.invalidUtf8 ?? false,
          }
          state.set(key(p), loaded)
          return loaded
        }
        const fail = (message: string): never => {
          throw new Error(`patch verification failed: ${message}`)
        }

        const prepared: Step[] = []
        for (const op of ops) {
          const source = await load(op.path)
          if (op.kind === "add") {
            // New files get LF; an existing file keeps its own ending and BOM.
            const ending = source.exists ? detectLineEnding(source.text) : "\n"
            const incoming = splitBom(op.contents)
            const next = applyLineEnding(incoming.text, ending)
            const bom = (source.exists && source.bom) || incoming.bom
            const before = source.exists ? source.text : ""
            const diff = patchDiff(resourceOf(op.path), before, next, source.exists ? "modified" : "added")
            prepared.push({ op, path: op.path, text: next, bom, created: !source.exists, diff })
            Object.assign(source, { exists: true, text: next, bom, invalidUtf8: false })
            continue
          }
          if (op.kind === "delete") {
            if (!source.exists) fail(`Failed to delete ${resourceOf(op.path)}: file does not exist`)
            const diff = patchDiff(resourceOf(op.path), source.text, "", "deleted")
            prepared.push({ op, path: op.path, text: "", bom: false, created: false, diff })
            Object.assign(source, { exists: false, text: "", bom: false, invalidUtf8: false })
            continue
          }
          if (!source.exists) fail(`Failed to read file to update ${op.path}: file does not exist`)
          if (source.invalidUtf8) fail(`Failed to read file to update ${op.path}: ${new InvalidUtf8Error().message}`)
          let patchedLf: string
          try {
            patchedLf = op.apply(normalizeToLf(source.text))
          } catch (err) {
            return fail(err instanceof Error ? err.message : String(err))
          }
          const next = applyLineEnding(splitBom(patchedLf).text, detectLineEnding(source.text))
          const bom = source.bom || splitBom(patchedLf).bom
          const destination = op.moveTo ?? op.path
          const diff = patchDiff(resourceOf(destination), source.text, next, "modified")
          if (op.moveTo) {
            const dest = await load(op.moveTo)
            prepared.push({ op, path: op.moveTo, text: next, bom, created: !dest.exists, diff })
            Object.assign(source, { exists: false, text: "", bom: false })
            Object.assign(dest, { exists: true, text: next, bom, invalidUtf8: false })
          } else {
            prepared.push({ op, path: op.path, text: next, bom, created: false, diff })
            Object.assign(source, { text: next, bom })
          }
        }

        // ---- one `edit` prompt, with every diff ---------------------------
        const files = prepared.map((s) => s.diff)
        await assertAction(ctx, identity, located, {
          action: "edit",
          metadata: {
            filepath: located.map((t) => t.resource).join(", "),
            diff: files.map((f) => `${f.patch}\n`).join(""),
            files,
          },
        })

        // ---- phase 2: write ----------------------------------------------
        const done: string[] = []
        for (const step of prepared) {
          const op = step.op
          try {
            if (op.kind === "update" && op.moveTo) {
              // Rename first so the destination keeps the source's mode/owner;
              // the atomic write then replaces its content.
              if (step.created) {
                const parent = ctx.ops.dirname(op.moveTo)
                if (!ctx.ops.equals(parent, op.moveTo)) await ctx.fs.mkdirp(parent)
              }
              await ctx.fs.rename(op.path, op.moveTo)
              await writeText(ctx, op.moveTo, step.text, step.bom, false)
              done.push(`${resourceOf(op.path)} -> ${resourceOf(op.moveTo)}`)
            } else if (op.kind === "delete") {
              // Native semantics: the file is removed (a symlink itself, not its target).
              await ctx.fs.unlink(op.path)
              done.push(resourceOf(op.path))
            } else {
              await writeText(ctx, step.path, step.text, step.bom, step.created)
              done.push(resourceOf(step.path))
            }
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err)
            const completed = done.length > 0 ? done.join("\n") : "(none)"
            throw new Error(
              `patch failed while writing ${step.path}: ${message}\n\nCompleted before failure:\n${completed}`
            )
          }
        }
        return prepared
      })

      const files = steps.map((s) => s.diff)
      const letter = (status: FileDiffInfo["status"]) => (status === "added" ? "A" : status === "deleted" ? "D" : "M")
      return {
        output: {},
        content: ["Success. Updated the following files:", ...files.map((f) => `${letter(f.status)} ${f.file}`)].join("\n"),
        metadata: { files },
      }
    },
  }
}

/** Native patch diffs carry the common indentation trimmed (`trimDiff`). */
function patchDiff(file: string, before: string, after: string, status: FileDiffInfo["status"]): FileDiffInfo {
  const diff = editDiff(file, before, after, status)
  return { ...diff, patch: trimDiff(diff.patch) }
}

/** Current text, or `null` when missing; non-UTF-8 content is decoded leniently and flagged. */
async function readLenient(
  ctx: RemoteToolContext,
  p: string
): Promise<(ExistingText & { invalidUtf8: boolean }) | null> {
  try {
    const current = await readExistingText(ctx, p)
    return current === null ? null : { ...current, invalidUtf8: false }
  } catch (err) {
    if (!(err instanceof InvalidUtf8Error)) throw err
    const lenient = decodeWithBom(await ctx.fs.readFile(p, { maxBytes: MAX_EDIT_FILE_BYTES }), { fatal: false })
    return { ...lenient, invalidUtf8: true }
  }
}

function prepareNative(patchText: string, ctx: RemoteToolContext): PatchOp[] {
  return parsePatch(patchText).hunks.map((hunk): PatchOp => {
    const path = patchPath(ctx, hunk.path)
    if (hunk.type === "add") return { kind: "add", path, contents: hunk.contents }
    if (hunk.type === "delete") return { kind: "delete", path }
    const moveTo = hunk.move_path ? patchPath(ctx, hunk.move_path) : undefined
    const chunks = hunk.chunks
    return {
      kind: "update",
      path,
      // A "move" onto the same path is a plain update.
      ...(moveTo && moveTo !== path ? { moveTo } : {}),
      apply: (lf) => applyChunks(hunk.path, chunks, lf),
    }
  })
}

function prepareUnified(patchText: string, ctx: RemoteToolContext): PatchOp[] {
  const ops: PatchOp[] = []
  for (const file of parseUnifiedPatch(patchText)) {
    const oldPath = file.oldPath === null ? null : patchPath(ctx, stripGitPrefix(file.oldPath))
    const newPath = file.newPath === null ? null : patchPath(ctx, stripGitPrefix(file.newPath))
    if (newPath === null && oldPath !== null) {
      ops.push({ kind: "delete", path: oldPath })
      continue
    }
    if (newPath === null) continue
    const hunks = file.hunks
    if (oldPath === null) {
      ops.push({ kind: "add", path: newPath, contents: applyUnifiedDiff("", hunks) })
      continue
    }
    if (hunks.length === 0 && oldPath === newPath) continue
    ops.push({
      kind: "update",
      path: oldPath,
      ...(oldPath !== newPath ? { moveTo: newPath } : {}),
      apply: (lf) => applyUnifiedDiff(lf, hunks),
    })
  }
  return ops
}

function stripGitPrefix(p: string): string {
  return p.startsWith("a/") || p.startsWith("b/") ? p.slice(2) : p
}

/** Patch header path → canonical remote path (relative paths resolve against the workspace root). */
function patchPath(ctx: RemoteToolContext, raw: string): string {
  const p = raw.trim()
  if (p === "") throw new Error("empty file path in patch")
  return resolveRemotePath(ctx, p)
}
