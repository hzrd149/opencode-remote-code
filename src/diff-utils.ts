import { formatPatch, structuredPatch } from "diff"

/**
 * Trim common leading whitespace from diff content lines.
 * Ported from OpenCode edit.ts trimDiff.
 *
 * Only lines after the first `@@` hunk header are content: a removed line
 * whose text starts with `--` (`---flag`) or an added `++i` is content, not a
 * `---`/`+++` file header, and must be trimmed like any other line.
 */
export function trimDiff(diff: string): string {
  const lines = diff.split("\n")
  const firstHunk = lines.findIndex((line) => line.startsWith("@@"))
  const isContent = (line: string, index: number) =>
    firstHunk !== -1 &&
    index > firstHunk &&
    (line.startsWith("+") || line.startsWith("-") || line.startsWith(" "))

  const contentLines = lines.filter(isContent)
  if (contentLines.length === 0) return diff

  let min = Infinity
  for (const line of contentLines) {
    const content = line.slice(1)
    if (content.trim().length > 0) {
      const match = content.match(/^(\s*)/)
      if (match) min = Math.min(min, match[1].length)
    }
  }
  if (min === Infinity || min === 0) return diff
  const trimmedLines = lines.map((line, index) =>
    isContent(line, index) ? line[0] + line.slice(1).slice(min) : line
  )

  return trimmedLines.join("\n")
}

/** Native `FileDiff.Info` (`@opencode/schema/file-diff`): what clients render diffs from. */
export interface FileDiffInfo {
  /** Root-relative inside the workspace, absolute outside it (the permission resource). */
  file: string
  /** Unified diff of the change. */
  patch: string
  additions: number
  deletions: number
  status: "added" | "deleted" | "modified"
}

/**
 * Build a `FileDiff.Info` exactly like native OpenCode's `fileDiff()` helper:
 * a jsdiff unified patch whose `+`/`-` lines are counted, with a hand-built
 * single hunk when either side is empty (an added or deleted file).
 */
export function fileDiff(
  file: string,
  before: string,
  after: string,
  status: FileDiffInfo["status"] = "modified"
): FileDiffInfo {
  if (before === "" || after === "") return wholeFileDiff(file, before, after, status)
  const patch = structuredPatch(file, file, before, after)
  let additions = 0
  let deletions = 0
  for (const hunk of patch.hunks) {
    for (const line of hunk.lines) {
      if (line[0] === "+") additions++
      else if (line[0] === "-") deletions++
    }
  }
  return { file, patch: formatPatch(patch), status, additions, deletions }
}

function wholeFileDiff(
  file: string,
  before: string,
  after: string,
  status: FileDiffInfo["status"]
): FileDiffInfo {
  const header = `Index: ${file}\n${"=".repeat(67)}\n--- ${file}\n+++ ${file}\n`
  const adding = before === ""
  const text = adding ? after : before
  if (text === "") return { file, patch: header, status, additions: 0, deletions: 0 }
  const sign = adding ? "+" : "-"
  const finalNewline = text.endsWith("\n")
  const body = finalNewline ? text.slice(0, -1) : text
  const count = body.split("\n").length
  const range = adding ? `@@ -0,0 +1,${count} @@` : `@@ -1,${count} +0,0 @@`
  const patch =
    `${header}${range}\n${sign}${body.replaceAll("\n", `\n${sign}`)}\n` +
    (finalNewline ? "" : "\\ No newline at end of file\n")
  return { file, patch, status, additions: adding ? count : 0, deletions: adding ? 0 : count }
}
