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
