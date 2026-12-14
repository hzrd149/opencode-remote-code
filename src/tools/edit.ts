/**
 * `edit` — precise string replacement inside one remote file, directly over SFTP.
 *
 * Under the shared per-path lock (`ctx.locks`, also taken by `write` and
 * `patch`) the file is read into memory, the replacement is applied, the
 * permission prompt shows the diff, and the result is written back atomically
 * (`RemoteFs.writeFile`). A BOM survives; files that are not valid UTF-8 are
 * refused instead of being rewritten with U+FFFD.
 *
 * Matching follows native OpenCode V2's edit tool (`opencode.tool.edit`,
 * v2.5.1) exactly, because the model is prompted with its contract:
 *
 *  1. exact match (on LF-normalised content when the file contains `\r`);
 *  2. otherwise the same match ignoring typographic quote, dash and space
 *     variants (a length-preserving substitution, so offsets stay valid);
 *  3. otherwise line by line ignoring trailing whitespace (and the same
 *     typographic variants) on each line;
 *  4. otherwise fail. There is no fuzzy / "block anchor" / similarity matcher:
 *     those can silently rewrite the wrong code.
 *
 * Several matches without `replaceAll` fail. Line endings: `oldString` and
 * `newString` are written with `\n`; the replacement takes the ending of the
 * text it replaces (CRLF stays CRLF, a mixed region keeps each line's own
 * ending). An edit whose two strings differ only in `\r` is a line-ending edit
 * and applies to the exact bytes. An edit that would leave the file unchanged
 * fails instead of reporting success.
 */
import { splitBom } from "../bom.js"
import { fileDiff, trimDiff, type FileDiffInfo } from "../diff-utils.js"
import type { RemoteToolDefinition } from "../v2-bridge.js"
import { assertAction, authorizeExternal, locate } from "./authorize.js"
import { pathArgument, pathProperties } from "./args.js"
import { resolveRemotePath, type RemoteToolContext } from "./context.js"
import { readExistingText, writeText } from "./file-io.js"
import { lockKey } from "./locks.js"
import { normalizeToLf } from "./text.js"

// ========================================================================
// Matching (port of native OpenCode's edit matcher)
// ========================================================================

const CRLF = "\r\n"

/** Typographic quote, dash and space variants → ASCII. One code unit in, one out. */
export function normalizeTypography(text: string): string {
  return text
    .replace(/[‘’‚‛]/g, "'")
    .replace(/[“”„‟]/g, '"')
    .replace(/[‐‑‒–—―−]/g, "-")
    .replace(/[  -   　]/g, " ")
}

interface Range {
  start: number
  end: number
}

/** Non-overlapping occurrences of `needle` (non-empty) in `text`. */
function findAll(text: string, needle: string): Range[] {
  const ranges: Range[] = []
  let index = 0
  while ((index = text.indexOf(needle, index)) !== -1) {
    ranges.push({ start: index, end: index + needle.length })
    index += needle.length
  }
  return ranges
}

/**
 * Line-by-line match ignoring trailing whitespace (and typographic variants)
 * on each line. A match starts at a line start; it ends after the last line's
 * newline when `find` ends with one, else at the end of that line's content.
 */
function trailingWhitespaceMatches(content: string, find: string): Range[] {
  const finalNewline = find.endsWith("\n")
  const wanted = find.split("\n")
  if (finalNewline) wanted.pop()
  const lines = [...content.matchAll(/[^\n]*(?:\n|$)/g)]
    .filter((m) => m[0] !== "")
    .map((m) => {
      const newline = m[0].endsWith("\n")
      const text = newline ? m[0].slice(0, -1) : m[0]
      const start = m.index ?? 0
      return {
        start,
        end: start + m[0].length,
        text,
        contentEnd: start + text.length - (text.endsWith("\r") ? 1 : 0),
        newline,
      }
    })
  const key = (line: string) => normalizeTypography(line.trimEnd())
  const found: Range[] = []
  lines.forEach((line, index) => {
    const block = lines.slice(index, index + wanted.length)
    if (block.length !== wanted.length) return
    if (!block.every((candidate, i) => key(candidate.text) === key(wanted[i] as string))) return
    const last = block[block.length - 1]!
    if (finalNewline && !last.newline) return
    const range = { start: line.start, end: finalNewline ? last.end : last.contentEnd }
    if (found.some((r) => r.end > range.start && r.start < range.end)) return
    found.push(range)
  })
  return found
}

/** A `\n` that is not part of a `\r\n`. */
function hasLoneLf(text: string): boolean {
  for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) {
    if (i === 0 || text.charCodeAt(i - 1) !== 13) return true
  }
  return false
}

/** The dominant line ending of `text`; `fallback` when there is none or a tie. */
function dominantEnding(text: string, fallback: string): string {
  if (!text.includes(CRLF)) return text.includes("\n") ? "\n" : fallback
  const crlf = text.split(CRLF).length - 1
  const lf = text.split("\n").length - 1 - crlf
  if (crlf === lf) return fallback
  return crlf > lf ? CRLF : "\n"
}

/** Largest alignment table built for a mixed-ending region (cells). */
const MAX_ALIGNMENT_CELLS = 4_000_000

/**
 * LCS alignment of two line lists: `result[j]` is the index in `a` that line
 * `j` of `b` corresponds to (pairing unmatched runs positionally).
 */
function alignLines(a: string[], b: string[]): number[] {
  const width = b.length + 1
  const table = new Uint32Array((a.length + 1) * width)
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      table[i * width + j] =
        a[i] === b[j]
          ? (table[(i + 1) * width + j + 1] as number) + 1
          : Math.max(table[(i + 1) * width + j] as number, table[i * width + j + 1] as number)
    }
  }
  const result: number[] = []
  let before: number[] = []
  let after: number[] = []
  const flush = () => {
    after.forEach((j, k) => {
      if (before[k] !== undefined) result[j] = before[k] as number
    })
    before = []
    after = []
  }
  let i = 0
  let j = 0
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      flush()
      result[j++] = i++
      continue
    }
    if ((table[(i + 1) * width + j] as number) >= (table[i * width + j + 1] as number)) before.push(i++)
    else after.push(j++)
  }
  while (i < a.length) before.push(i++)
  while (j < b.length) after.push(j++)
  flush()
  return result
}

/**
 * Give the LF `replacement` the line endings of the `matched` original text:
 * uniform regions get their ending, a mixed region is aligned line by line.
 */
function reapplyEndings(matched: string, replacement: string, ending: string): string {
  if (!replacement.includes("\n")) return replacement
  if (!matched.includes("\n")) return ending === "\n" ? replacement : replacement.replaceAll("\n", ending)
  if (ending === "\n" && !matched.includes(CRLF)) return replacement
  if (ending === CRLF && !hasLoneLf(matched)) return replacement.replaceAll("\n", CRLF)
  const original = matched.split(/\r?\n/)
  const endings = [...matched.matchAll(/\r?\n/g)].map((m) => m[0])
  const next = replacement.split("\n")
  if ((original.length + 1) * (next.length + 1) > MAX_ALIGNMENT_CELLS) {
    return replacement.replaceAll("\n", ending)
  }
  const key = (line: string) => normalizeTypography(line.trimEnd())
  const map = alignLines(original.map(key), next.map(key))
  return next
    .map((line, j) => (j === next.length - 1 ? line : line + (endings[map[j] as number] ?? ending)))
    .join("")
}

/** Number of entries of the sorted `values` below `x`. */
function countBelow(values: number[], x: number): number {
  let lo = 0
  let hi = values.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if ((values[mid] as number) < x) lo = mid + 1
    else hi = mid
  }
  return lo
}

interface MatchPlan {
  matches: Range[]
  replace: (range: Range) => string
}

function planMatches(content: string, oldString: string, newString: string): MatchPlan {
  const hasCr = content.includes("\r")
  const lf = hasCr ? content.replaceAll(CRLF, "\n") : content
  const find = oldString.replaceAll(CRLF, "\n")
  const replacement = newString.replaceAll(CRLF, "\n")
  const exact = findAll(lf, find)
  const typographic = exact.length > 0 ? [] : findAll(normalizeTypography(lf), normalizeTypography(find))
  const lines =
    exact.length > 0 || typographic.length > 0 ? [] : trailingWhitespaceMatches(lf, find)
  const matches = exact.length > 0 ? exact : typographic.length > 0 ? typographic : lines
  if (!hasCr) return { matches, replace: () => replacement }

  // Map LF offsets back to the original: each removed `\r` sits before the
  // `\n` at LF offset `crlfs[k]`.
  const crlfs = [...content.matchAll(/\r\n/g)].map((m, k) => (m.index ?? 0) - k)
  const fileEnding = dominantEnding(content, "\n")
  return {
    matches: matches.map((r) => ({
      start: r.start + countBelow(crlfs, r.start),
      end: r.end + countBelow(crlfs, r.end),
    })),
    replace: (range) => {
      const matched = content.slice(range.start, range.end)
      return reapplyEndings(matched, replacement, dominantEnding(matched, fileEnding))
    },
  }
}

export interface EditOutcome {
  /** The file's new text (BOM not included). */
  content: string
  /** Matches found (all of them are replaced only with `replaceAll`). */
  count: number
}

/**
 * Apply one edit to `content` (BOM already split off) with native OpenCode's
 * matching rules and error messages. `path` only appears in messages.
 */
export function applyEdit(
  content: string,
  oldString: string,
  newString: string,
  replaceAll: boolean,
  path: string
): EditOutcome {
  if (oldString === newString) {
    throw new Error("No changes to apply: oldString and newString are identical.")
  }
  if (oldString === "") {
    throw new Error("oldString must not be empty. Use write to create or overwrite a file.")
  }
  // Strings that differ only in `\r` change line endings: exact bytes only.
  const endingsOnly = oldString.replaceAll("\r", "") === newString.replaceAll("\r", "")
  const { matches, replace } = endingsOnly
    ? { matches: findAll(content, oldString), replace: () => newString }
    : planMatches(content, oldString, newString)

  if (matches.length === 0) {
    const hint = alreadyAppliedHint(content, newString)
    throw new Error(
      `Could not find oldString in ${path}. It must match exactly, including whitespace and indentation.` +
        (hint ? `\n${hint}` : "")
    )
  }
  if (matches.length > 1 && !replaceAll) {
    throw new Error(
      `Found ${matches.length} matches for oldString, but expected exactly one. Add more surrounding context ` +
        `to make oldString unique, or set replaceAll to true to replace every occurrence.`
    )
  }
  const chosen = replaceAll ? matches : matches.slice(0, 1)
  let result = ""
  let cursor = 0
  for (const range of chosen) {
    result += content.slice(cursor, range.start) + replace(range)
    cursor = range.end
  }
  result += content.slice(cursor)
  if (result === content) {
    throw new Error(
      endingsOnly
        ? `No changes to apply: ${path} already has those line endings.`
        : `No changes to apply: the edit leaves ${path} unchanged. Line endings follow the file; ` +
            `to change them, write \\r explicitly in oldString or newString.`
    )
  }
  return { content: result, count: matches.length }
}

/**
 * Native also offers "the closest lines in the file" on a miss, but only when
 * `read` is allowed without asking; this tool cannot check that silently, so
 * it never echoes file content the caller was not shown — only this hint.
 */
function alreadyAppliedHint(content: string, newString: string): string | undefined {
  const replacement = newString.replaceAll(CRLF, "\n")
  if (replacement.trim().length < 20) return undefined
  return normalizeTypography(content.replaceAll(CRLF, "\n")).includes(normalizeTypography(replacement))
    ? "newString is already in the file, so this edit may already be applied."
    : undefined
}

/**
 * Diff for clients and the permission prompt. CRLF files are diffed as LF so
 * the patch does not carry `\r` on every line — unless the edit only changed
 * line endings, which an LF diff would hide.
 */
export function editDiff(file: string, before: string, after: string, status: FileDiffInfo["status"] = "modified"): FileDiffInfo {
  const lfBefore = normalizeToLf(before)
  const lfAfter = normalizeToLf(after)
  return lfBefore === lfAfter && before !== after
    ? fileDiff(file, before, after, status)
    : fileDiff(file, lfBefore, lfAfter, status)
}

// ========================================================================
// Tool definition
// ========================================================================

export function createEditTool(ctx: RemoteToolContext): RemoteToolDefinition {
  return {
    name: "edit",
    description: `Make precise text replacements in a remote file.`,
    input: {
      type: "object",
      properties: {
        ...pathProperties("The path to the file to modify (absolute, or relative to the workspace root)"),
        oldString: { type: "string", description: "The exact text to replace (must not be empty)" },
        newString: {
          type: "string",
          description: "The text to replace it with (must be different from oldString)",
        },
        replaceAll: {
          type: "boolean",
          description:
            "Replace every occurrence of oldString. When false (default), oldString must match exactly once.",
        },
      },
      required: ["oldString", "newString"],
      additionalProperties: false,
    },
    // Native `edit` output codec: the one-line summary string.
    output: { type: "string" },
    options: { codemode: false, permission: "edit" },
    async execute(args, identity) {
      const input = pathArgument(args)
      const oldString = typeof args.oldString === "string" ? args.oldString : ""
      const newString = typeof args.newString === "string" ? args.newString : ""
      // Cheap argument errors before any I/O or prompt (same text as applyEdit).
      if (oldString === newString) {
        throw new Error("No changes to apply: oldString and newString are identical.")
      }
      if (oldString === "") {
        throw new Error("oldString must not be empty. Use write to create or overwrite a file.")
      }

      const remotePath = resolveRemotePath(ctx, input)
      // Outside the canonical workspace root: one `external_directory` prompt
      // before the file is read. The `edit` prompt (with the diff) follows.
      const target = await locate(ctx, remotePath, "file")
      await authorizeExternal(ctx, identity, [target])

      return ctx.locks.run([lockKey(ctx.ops, target.canonical)], async () => {
        let current
        try {
          current = await readExistingText(ctx, remotePath)
        } catch (err) {
          throw new Error(`Unable to edit ${remotePath}: ${err instanceof Error ? err.message : String(err)}`)
        }
        if (current === null) throw new Error(`File not found: ${remotePath}`)

        const outcome = applyEdit(current.text, oldString, newString, args.replaceAll === true, remotePath)
        const diff = editDiff(target.resource, current.text, outcome.content)
        await assertAction(ctx, identity, [target], {
          action: "edit",
          metadata: { filepath: remotePath, diff: trimDiff(diff.patch), files: [diff] },
        })

        // A BOM typed into newString at the very start is folded into the flag.
        const next = splitBom(outcome.content)
        await writeText(ctx, remotePath, next.text, current.bom || next.bom, false)

        const summary = `Edited ${target.resource} (${outcome.count} replacement${outcome.count === 1 ? "" : "s"})`
        return { output: summary, content: summary, metadata: { files: [diff] } }
      })
    },
  }
}
