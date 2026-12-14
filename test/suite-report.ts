/** Folding a standalone suite's exit code and output into summary checks. */

export type SuiteCheck = { name: string; status: "pass" | "fail" | "skip"; detail: string }

/** `total: PASS=3 FAIL=0 ...` or `PASS=3 FAIL=0` (both forms are in use). */
const TOTAL_LINE = /^(?:total:\s*)?PASS=\d+/

/**
 * A child that exits 0 may still have skipped work (`SKIP ...` lines, e.g. the
 * real SSH-agent integration without OpenSSH tools). Those are reported as SKIP
 * checks of their own; a suite that only skipped is a SKIP, not a PASS.
 */
export function classifySuite(label: string, code: number | null, text: string): SuiteCheck[] {
  const lines = text.split(/\r?\n/)
  const totalLine = lines
    .slice()
    .reverse()
    .find((line) => TOTAL_LINE.test(line.trimStart()))
  if (code === 0) {
    const skips = lines.map((line) => line.trimStart()).filter((line) => /^SKIP\s/.test(line))
    const passed = lines.some((line) => /^PASS\s/.test(line.trimStart()))
    const skipChecks: SuiteCheck[] = skips.map((line) => ({
      name: `${label}: ${line.replace(/^SKIP\s*/, "")}`,
      status: "skip",
      detail: "skipped by the suite",
    }))
    if (skips.length && !passed) {
      return [{ name: label, status: "skip", detail: skips.join(" | ") }]
    }
    return [{ name: label, status: "pass", detail: totalLine ? totalLine.trim() : "" }, ...skipChecks]
  }
  const failures = lines.filter((line) => line.trimStart().startsWith("FAIL"))
  return [{
    name: label,
    status: "fail",
    detail: failures.length
      ? failures.slice(0, 3).join(" | ")
      : totalLine?.trim() || `exit code ${code}`,
  }]
}
