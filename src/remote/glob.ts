/**
 * Glob → RegExp matcher.
 *
 * Replaces `rg --glob` / `find -name`. The semantics are deliberately
 * ripgrep-flavoured, because that is what the model has been trained on:
 *
 * | pattern        | means                                                        |
 * | -------------- | ------------------------------------------------------------ |
 * | `*`            | any run of non-`/` characters (never crosses a separator)     |
 * | `?`            | exactly one non-`/` character                                 |
 * | `**`           | any run of characters, separators included                    |
 * | `**\/`         | zero *or more* complete directories (so it also matches the   |
 * |                | file directly inside the root)                                |
 * | `{a,b}`        | alternation; nested, and commas may be escaped by nesting     |
 * |                | (capped at 256 alternatives; `{id}` without a comma is literal) |
 * | `[abc]`        | character class; `[!abc]` / `[^abc]` negated (never matches `/`) |
 *
 * Two conveniences the tools depend on:
 *
 * 1. **A pattern without `/` is matched against the BASENAME**, so `*.ts` finds
 *    `src/deep/a.ts` (this is `rg --glob '*.ts'` behaviour). A pattern that
 *    contains `/` is matched against the whole relative path.
 * 2. **Backslashes in either the pattern or the path are treated as path
 *    separators**, not as escapes: models type `src\*.ts` on Windows and the
 *    canonical internal form is always `/`. (Consequence, documented as a
 *    limitation: a POSIX filename that literally contains `\` cannot be globbed.)
 *
 * Everything else is literal: `.` is escaped, so `a.b` never matches `axb`.
 */
export interface GlobOptions {
  /** Fold case. Callers pass `ops.kind === "windows"`; NTFS is case-insensitive. */
  caseInsensitive?: boolean
}

/** Bound for the compiled-pattern cache (tools call `matchGlob` once per file). */
const CACHE_LIMIT = 128

// ---------------------------------------------------------------------------
// Normalisation
// ---------------------------------------------------------------------------

/** Most alternatives one pattern may expand to (`{a,b}` × 25 would be 2^25 strings). */
export const MAX_BRACE_EXPANSION = 256
/** Deepest allowed `{…{…}…}` nesting. */
export const MAX_BRACE_NESTING = 8

function toForwardSlashes(p: string): string {
  return p.replace(/\\/g, "/")
}

/** Repeated `./` prefixes are noise — §7.4 normalises them away before matching. */
function stripDotSlash(p: string): string {
  let out = p
  while (out.startsWith("./")) out = out.slice(2)
  return out
}

/**
 * Separators, `./`, and the redundant-wildcard rewrites that keep the compiled
 * regexp free of stacked quantifiers (catastrophic backtracking):
 *
 *   `***`        -> `**`
 *   `**\/**\/`   -> `**\/`         (repeated "any directories")
 *   `a/**\/**`   -> `a/**`
 *   `src/`       -> `src/**`       (a trailing separator names a directory;
 *   `src/**\/`   -> `src/**`        the walk lists files, so match its contents)
 */
function normalizePattern(pattern: string): string {
  let out = stripDotSlash(toForwardSlashes(pattern))
  out = out.replace(/\*{3,}/g, "**")
  let prev: string
  do {
    prev = out
    out = out.replace(/(^|\/)\*\*\/\*\*(?=\/|$)/g, "$1**")
  } while (out !== prev)
  if (out.length > 1 && out.endsWith("/")) {
    out = out.replace(/\/+$/, "")
    if (out === "") out = "**"
    else if (!out.endsWith("**")) out = `${out}/**`
  }
  return out
}

function basenameOf(relPath: string): string {
  const i = relPath.lastIndexOf("/")
  return i === -1 ? relPath : relPath.slice(i + 1)
}

// ---------------------------------------------------------------------------
// Brace expansion
// ---------------------------------------------------------------------------

/**
 * `a{b,c}d` -> `["abd","acd"]`. Nested braces and commas inside nested braces
 * are handled; an unbalanced brace is left literal, and so is a brace group
 * without a top-level comma (`[id].tsx`-style routes such as `{id}` or
 * `{...slug}` are names, not alternations — same as bash).
 *
 * Throws when the expansion would exceed {@link MAX_BRACE_EXPANSION}
 * alternatives or {@link MAX_BRACE_NESTING} levels: a model-supplied pattern
 * must never be able to allocate exponentially many strings.
 */
export function expandBraces(pattern: string): string[] {
  checkNesting(pattern)
  const out: string[] = []
  expandInto(pattern, 0, out, pattern)
  return out
}

function checkNesting(pattern: string): void {
  let depth = 0
  let max = 0
  for (const ch of pattern) {
    if (ch === "{") max = Math.max(max, ++depth)
    else if (ch === "}" && depth > 0) depth -= 1
  }
  if (max > MAX_BRACE_NESTING) {
    throw new Error(
      `Glob pattern ${JSON.stringify(pattern)} nests braces ${max} levels deep ` +
        `(limit ${MAX_BRACE_NESTING}); simplify the pattern`
    )
  }
}

function expandInto(pattern: string, from: number, out: string[], original: string): void {
  let open = pattern.indexOf("{", from)
  let close = -1
  let parts: string[] | null = null
  while (open !== -1) {
    close = findClosingBrace(pattern, open)
    if (close === -1) {
      open = -1
      break
    }
    const split = splitTopLevel(pattern.slice(open + 1, close))
    if (split.length > 1) {
      parts = split
      break
    }
    // `{id}`: literal braces; keep looking inside and after it.
    open = pattern.indexOf("{", open + 1)
  }

  if (open === -1 || parts === null) {
    if (out.length >= MAX_BRACE_EXPANSION) throw tooManyAlternatives(original)
    out.push(pattern)
    return
  }

  const prefix = pattern.slice(0, open)
  const suffix = pattern.slice(close + 1)
  for (const alternative of parts) {
    // Re-scan from the start of the alternative: it may hold nested groups.
    expandInto(prefix + alternative + suffix, prefix.length, out, original)
  }
}

function tooManyAlternatives(pattern: string): Error {
  return new Error(
    `Glob pattern ${JSON.stringify(pattern)} expands to more than ${MAX_BRACE_EXPANSION} ` +
      `alternatives; use fewer or smaller {a,b} groups`
  )
}

function findClosingBrace(pattern: string, open: number): number {
  let depth = 0
  for (let i = open; i < pattern.length; i++) {
    const ch = pattern[i]
    if (ch === "{") depth += 1
    else if (ch === "}") {
      depth -= 1
      if (depth === 0) return i
    }
  }
  return -1
}

function splitTopLevel(body: string): string[] {
  const parts: string[] = []
  let depth = 0
  let current = ""
  for (const ch of body) {
    if (ch === "{") depth += 1
    else if (ch === "}") depth -= 1
    if (ch === "," && depth === 0) {
      parts.push(current)
      current = ""
      continue
    }
    current += ch
  }
  parts.push(current)
  return parts
}

// ---------------------------------------------------------------------------
// Pattern -> regex source
// ---------------------------------------------------------------------------

const REGEX_METACHARS = /[.*+?^${}()|[\]\\]/

function escapeLiteral(ch: string): string {
  return REGEX_METACHARS.test(ch) ? `\\${ch}` : ch
}

/** Escape one character for use inside a regex `[...]` class. */
function escapeClassChar(ch: string): string {
  return ch === "\\" || ch === "]" || ch === "^" || ch === "-" || ch === "[" ? `\\${ch}` : ch
}

/**
 * `[abc]`, `[a-z]`, `[!a-z]`, `[^a-z]`; returns `null` when the class is
 * unterminated (then `[` is literal). A class never matches `/` — `*` does not
 * cross a separator, so neither may `[!x]` or a range such as `[.-0]` that
 * happens to span it. A reversed range (`[z-a]`) is a clear error instead of an
 * unhandled `SyntaxError` from the regex engine.
 */
function parseCharClass(
  pattern: string,
  start: number
): { source: string; next: number } | null {
  let i = start + 1
  let negate = false
  if (pattern[i] === "!" || pattern[i] === "^") {
    negate = true
    i += 1
  }

  const chars = [...pattern.slice(i)]
  let body = ""
  let count = 0
  for (let k = 0; k < chars.length; k++) {
    const ch = chars[k] as string
    if (ch === "]" && count > 0) {
      const consumed = chars.slice(0, k + 1).join("").length
      const source = negate ? `[^/${body}]` : `(?!/)[${body}]`
      return { source, next: i + consumed }
    }
    const next = chars[k + 1]
    const after = chars[k + 2]
    if (next === "-" && after !== undefined && after !== "]") {
      if ((ch.codePointAt(0) as number) > (after.codePointAt(0) as number)) {
        throw new Error(
          `Invalid glob character range [${ch}-${after}] in ${JSON.stringify(pattern)}: ` +
            `the start of a range must not be after its end`
        )
      }
      body += `${escapeClassChar(ch)}-${escapeClassChar(after)}`
      k += 2
    } else {
      body += escapeClassChar(ch)
    }
    count += 1
  }
  return null
}

function patternToSource(pattern: string): string {
  let out = ""
  let i = 0
  const n = pattern.length

  while (i < n) {
    const ch = pattern[i] as string

    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        const atSegmentStart = i === 0 || pattern[i - 1] === "/"
        if (atSegmentStart && pattern[i + 2] === "/") {
          // "**/" also matches zero directories: "**/a.ts" matches "a.ts".
          out += "(?:[^/]+/)*"
          i += 3
          continue
        }
        // Bare "**": crosses everything.
        out += ".*"
        i += 2
        continue
      }
      out += "[^/]*"
      i += 1
      continue
    }

    if (ch === "?") {
      out += "[^/]"
      i += 1
      continue
    }

    if (ch === "/") {
      // A trailing "/**" also matches the directory itself ("src/**" ~ "src"
      // and everything inside it) — matches gitignore/ripgrep intuition.
      if (pattern.slice(i + 1) === "**") {
        out += "(?:/.*)?"
        i = n
        continue
      }
      out += "/"
      i += 1
      continue
    }

    if (ch === "[") {
      const cls = parseCharClass(pattern, i)
      if (cls !== null) {
        out += cls.source
        i = cls.next
        continue
      }
      out += "\\["
      i += 1
      continue
    }

    out += escapeLiteral(ch)
    i += 1
  }

  return out
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Compile a glob pattern to an **anchored** RegExp.
 *
 * Note: when the pattern contains no `/`, the regexp is meant to be applied to a
 * *basename* (see {@link matchGlob}); applying it to a full relative path would
 * never match.
 *
 * Throws a descriptive `Error` for patterns that cannot be compiled safely
 * (too many brace alternatives, reversed ranges).
 */
export function globToRegExp(pattern: string, opts: GlobOptions = {}): RegExp {
  return build(expandBraces(normalizePattern(pattern)), opts)
}

function build(alternatives: string[], opts: GlobOptions): RegExp {
  const source = alternatives.map(patternToSource).join("|")
  return new RegExp(`^(?:${source})$`, opts.caseInsensitive ? "i" : "")
}

interface CompiledMatcher {
  re: RegExp
  basenameOnly: boolean
}

const matcherCache = new Map<string, CompiledMatcher>()

function compile(pattern: string, opts: GlobOptions): CompiledMatcher {
  const key = `${opts.caseInsensitive ? "i" : "-"}\u0000${pattern}`
  const cached = matcherCache.get(key)
  if (cached !== undefined) return cached

  const alternatives = expandBraces(normalizePattern(pattern))
  const matcher: CompiledMatcher = {
    re: build(alternatives, opts),
    basenameOnly: !alternatives.some((alt) => alt.includes("/")),
  }
  if (matcherCache.size >= CACHE_LIMIT) matcherCache.clear()
  matcherCache.set(key, matcher)
  return matcher
}

/**
 * Validate a glob up front (before any I/O). Throws the same descriptive error
 * `matchGlob` would.
 */
export function assertValidGlob(pattern: string, opts: GlobOptions = {}): void {
  compile(pattern, opts)
}

/** Does `relPath` (a walk-relative path, forward slashes) match `pattern`? */
export function matchGlob(pattern: string, relPath: string, opts: GlobOptions = {}): boolean {
  const matcher = compile(pattern, opts)
  const target = stripDotSlash(toForwardSlashes(relPath))
  return matcher.re.test(matcher.basenameOnly ? basenameOf(target) : target)
}
