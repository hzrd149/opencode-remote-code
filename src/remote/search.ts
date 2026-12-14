/**
 * Content search (`grep`) over SFTP.
 *
 * V2 shelled out to `rg --json` with a `grep -Ern` fallback; neither exists on a
 * Windows remote, and two implementations meant two dialects. V3 reads files
 * over SFTP and matches with the JS `RegExp` engine, which is identical on both
 * platforms (§7.4).
 *
 * Budgets (all overridable) exist because this is the one tool that can read the
 * whole repository: 100 matches, 64 MiB actually transferred, 2 MiB per file and
 * 20 s wall clock. Hitting any of them returns *partial* results plus a reason,
 * which the tool renders as "narrow your pattern/path".
 *
 * Cost model per file: 1 SFTP `open` + ceil(size/32KiB) `read`s + 1 `close`.
 * The NUL sniff is taken from the *same* buffer as the content (first 8 KiB), so
 * binary detection costs no extra round trip.
 */
import type { RemotePathOps } from "../platform/path.js"
import type { RemoteFs } from "./fs.js"
import { assertValidGlob, matchGlob } from "./glob.js"
import { RegexMatcher } from "./search-matcher.js"
import { WALK_DEFAULTS, walk, type WalkLimits, type WalkResult } from "./walk.js"

export interface SearchOptions {
  /** Absolute canonical directory to search. */
  root: string
  /** Pattern; may start with `(?i)` / `(?-i)` (see {@link compileSearchPattern}). */
  pattern: string
  /** Glob on the walk-relative path, e.g. `*.ts`, `*.{ts,tsx}`, `packages/x/src/*.ts`. */
  include?: string
  /** Directory names to skip. Defaults to `walk`'s list. */
  ignore?: string[]
  /** Default 100. */
  maxMatches?: number
  /** Total bytes allowed to be read, default 64 MiB. */
  maxBytes?: number
  /** Files larger than this are skipped entirely, default 2 MiB. */
  maxFileSize?: number
  /** Default 45_000 ms. */
  maxMillis?: number
  /**
   * Hard cap on regex matching for one file, default 5000 ms. Matching runs in
   * a worker thread, which is terminated when this passes; the search then
   * fails with {@link RegexTimeoutError}.
   */
  regexTimeoutMillis?: number
  walkLimits?: WalkLimits
}

export interface SearchMatch {
  /** Absolute canonical remote path (`ops.join(root, rel)`). */
  path: string
  /** 1-based line number. */
  line: number
  /** Line content without the line terminator and without a trailing `\r`. */
  text: string
}

export interface SearchResult {
  matches: SearchMatch[]
  truncated: boolean
  reason?: "matches" | "bytes" | "time" | "walk"
  /**
   * The listing itself was cut short (depth / entries / time), independent of
   * `reason`: candidates that were never listed cannot be searched, so results
   * may be incomplete even when the read loop finished cleanly.
   */
  walkTruncated: boolean
  /** Why the walk stopped, when `walkTruncated` — lets the caller say which. */
  walkReason?: "entries" | "time" | "depth"
  /** Directory entries visited by the walk (files + dirs), for honest wording. */
  walkEntries: number
  /** Bytes actually transferred. */
  scannedBytes: number
  /** Files actually read. */
  scannedFiles: number
  /** Skipped as binary (extension blacklist or NUL in the first 8 KiB). */
  skippedBinary: number
  /** Skipped because `size > maxFileSize`. */
  skippedLarge: number
  /** FIFOs, sockets and devices skipped by the walk (never opened). */
  skippedSpecial: number
  /**
   * Lines longer than {@link MAX_SCAN_LINE_CHARS} characters that were only
   * matched on their first {@link MAX_SCAN_LINE_CHARS} characters.
   */
  longLines: number
}

export const SEARCH_DEFAULTS = {
  maxMatches: 100,
  maxBytes: 64 * 1024 * 1024,
  maxFileSize: 2 * 1024 * 1024,
  // 45 s (not 20 s): over SFTP each directory costs a round trip, and a linked
  // (tunnelled) remote takes 0.3–0.8 s per round trip.
  maxMillis: 45_000,
  regexTimeoutMillis: 5_000,
} as const

/**
 * Longest line prefix handed to the regex engine. Longer lines (minified
 * bundles, single-line JSON) are matched on this prefix only and counted in
 * `SearchResult.longLines`, which bounds per-line matching cost.
 */
export const MAX_SCAN_LINE_CHARS = 64 * 1024

/** Matched-line text returned to the caller is cut here (the tool shows 2000). */
const MAX_MATCH_TEXT_CHARS = 4 * 1024

/**
 * How long reads already in flight may still complete after `maxMillis`
 * before the search returns without them (a FIFO or a stalled server would
 * otherwise hold it forever).
 */
const READ_GRACE_MS = 2_000

/** How much of a file is inspected for NUL bytes. */
const SNIFF_BYTES = 8 * 1024

/**
 * Extension blacklist — same list the `read` tool uses (DESIGN §7.3: "扩展名黑名单
 * + readPrefix(8KB) 含 NUL"). Checked *before* any read, so a directory full of
 * build artefacts costs zero bytes.
 */
export const BINARY_EXTENSIONS: ReadonlySet<string> = new Set([
  // archives
  ".zip", ".tar", ".gz", ".tgz", ".bz2", ".xz", ".zst", ".7z", ".rar", ".jar", ".war",
  // executables / objects
  ".exe", ".dll", ".so", ".dylib", ".bin", ".o", ".a", ".obj", ".lib", ".class", ".wasm",
  // images
  ".jpg", ".jpeg", ".png", ".gif", ".webp", ".bmp", ".ico", ".tif", ".tiff", ".psd",
  // documents
  ".pdf", ".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx", ".odt",
  // media
  ".mp3", ".mp4", ".m4a", ".avi", ".mov", ".mkv", ".wav", ".flac", ".ogg", ".webm",
  // fonts / misc
  ".ttf", ".otf", ".woff", ".woff2", ".eot", ".pyc", ".pyo", ".pdb", ".sqlite", ".db",
])

/** `true` when the file name's extension is on the binary blacklist. */
export function isBinaryExtension(fileName: string): boolean {
  const slash = Math.max(fileName.lastIndexOf("/"), fileName.lastIndexOf("\\"))
  const name = slash === -1 ? fileName : fileName.slice(slash + 1)
  const dot = name.lastIndexOf(".")
  if (dot <= 0) return false
  return BINARY_EXTENSIONS.has(name.slice(dot).toLowerCase())
}

function hasNulByte(buf: Buffer): boolean {
  return buf.subarray(0, SNIFF_BYTES).includes(0)
}

// ---------------------------------------------------------------------------
// Pattern compilation
// ---------------------------------------------------------------------------

/** `(?i)`, `(?im)`, `(?-i)`, … as produced by ripgrep/Python users. */
const LEADING_FLAGS = /^\(\?(-?[a-zA-Z]+)\)/

/**
 * Files are matched **one line at a time** (like ripgrep without `-U`), so
 * nothing can match across a line break. Patterns that only make sense across
 * lines are rejected instead of silently never matching.
 */
function assertSingleLine(pattern: string, source: string, flags: string): void {
  if (flags.includes("s")) {
    throw new Error(
      `Pattern ${JSON.stringify(pattern)}: (?s) makes "." match newlines, but grep matches ` +
        `one line at a time, so a match can never span lines. Drop (?s) and search for ` +
        `one line, or use the read tool on the file.`
    )
  }
  for (let i = 0; i < source.length; i++) {
    const ch = source[i]
    if (ch === "\n" || (ch === "\\" && source[i + 1] === "n")) {
      throw new Error(
        `Pattern ${JSON.stringify(pattern)}: contains a newline (\\n), but grep matches ` +
          `one line at a time, so it can never match. Search for a single line instead.`
      )
    }
    if (ch === "\\") i += 1 // skip the escaped character (`\\n` is a literal backslash + n)
  }
}

/**
 * Compile a search pattern, lifting leading inline flags into `RegExp` flags
 * (DESIGN §7.4: JS has no `(?i)`).
 *
 *   "(?i)foo"    -> /foo/i
 *   "(?i)foo(?-i)" -> /foo/i   (only the *leading* group is lifted; a later
 *                               `(?-i)` is left to the engine, which rejects it)
 *
 * `(?m)` is accepted and harmless (each line is matched on its own, so `^`/`$`
 * already anchor at line boundaries). `(?s)` and `\n` are rejected: matching is
 * line by line. Anything the engine cannot parse throws an Error that names the
 * pattern and, for the common traps, says what to do instead.
 */
export function compileSearchPattern(pattern: string): RegExp {
  if (pattern === "") throw new Error("Empty search pattern: provide a regular expression to match")

  let source = pattern
  let flags = ""

  for (;;) {
    const m = LEADING_FLAGS.exec(source)
    if (m === null) break
    // `(?:`, `(?=`, `(?<name>` never match LEADING_FLAGS (non-letter after `?`).
    const group = m[1] as string
    const negated = group.startsWith("-")
    const letters = negated ? group.slice(1) : group
    for (const letter of letters) {
      if (!"ims".includes(letter)) {
        throw new Error(
          `Unsupported inline flag (?${letter}) in pattern ${JSON.stringify(pattern)}: ` +
            `only (?i), (?m) and (?s) can be lifted into JavaScript regex flags`
        )
      }
      if (negated) flags = flags.replace(letter, "")
      else if (!flags.includes(letter)) flags += letter
    }
    source = source.slice(m[0].length)
  }

  if (source === "") {
    throw new Error(`Pattern ${JSON.stringify(pattern)} contains only inline flags and nothing to match`)
  }

  assertSingleLine(pattern, source, flags)

  try {
    return new RegExp(source, flags)
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    if (/\(\?[a-zA-Z-]+\)/.test(source)) {
      throw new Error(
        `Invalid regular expression ${JSON.stringify(pattern)}: ${detail}. ` +
          `Inline flags like (?i) are only supported at the very start of the pattern.`
      )
    }
    throw new Error(`Invalid regular expression ${JSON.stringify(pattern)}: ${detail}`)
  }
}

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

/** A file that survived every no-I/O filter and may be read. */
interface Candidate {
  /** Absolute canonical remote path. */
  absolute: string
  /** Bytes admitted against the byte budget (min(size, maxFileSize)). */
  want: number
  /**
   * The listing entry is a symlink: its listing size is the link text, so the
   * target is resolved (realpath + stat) before reading.
   */
  symlink: boolean
}

type ReadOutcome =
  | { kind: "data"; buf: Buffer }
  /** Unreadable, vanished, or a symlink that is dangling / not a regular file / outside the root. */
  | { kind: "skip" }
  /** A symlink whose target is larger than `maxFileSize`. */
  | { kind: "large" }

interface PendingRead {
  candidate: Candidate
  /** Never rejects. */
  promise: Promise<ReadOutcome>
}

/** Thrown when one file's regex matching exceeds `regexTimeoutMillis`. */
export class RegexTimeoutError extends Error {
  constructor(pattern: string, path: string, millis: number) {
    super(
      `Regular expression ${JSON.stringify(pattern)} took longer than ${millis} ms on ${path} ` +
        `and was stopped. The pattern most likely backtracks catastrophically (nested ` +
        `quantifiers such as (a+)+ or (\\w+\\s*)+); simplify it or anchor it more tightly.`
    )
    this.name = "RegexTimeoutError"
  }
}

const TIMED_OUT = Symbol("timedOut")

/** Resolve `promise`, or `TIMED_OUT` once `deadline` (epoch ms) passes. */
function raceDeadline<T>(promise: Promise<T>, deadline: number): Promise<T | typeof TIMED_OUT> {
  const wait = deadline - Date.now()
  if (wait <= 0) return Promise.race([promise, Promise.resolve(TIMED_OUT)])
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), wait)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

export async function searchFiles(
  remoteFs: RemoteFs,
  ops: RemotePathOps,
  opts: SearchOptions
): Promise<SearchResult> {
  const maxMatches = Math.max(1, opts.maxMatches ?? SEARCH_DEFAULTS.maxMatches)
  const maxBytes = Math.max(0, opts.maxBytes ?? SEARCH_DEFAULTS.maxBytes)
  const maxFileSize = Math.max(0, opts.maxFileSize ?? SEARCH_DEFAULTS.maxFileSize)
  const maxMillis = Math.max(0, opts.maxMillis ?? SEARCH_DEFAULTS.maxMillis)
  const regexTimeoutMillis = Math.max(1, opts.regexTimeoutMillis ?? SEARCH_DEFAULTS.regexTimeoutMillis)

  // Compiled before walking: an invalid pattern or include glob must fail
  // before any I/O.
  const re = compileSearchPattern(opts.pattern)
  const caseInsensitiveGlob = ops.kind === "windows"
  const include = opts.include !== undefined && opts.include !== "" ? opts.include : undefined
  if (include !== undefined) assertValidGlob(include, { caseInsensitive: caseInsensitiveGlob })
  const startedAt = Date.now()
  const deadline = startedAt + maxMillis
  const root = ops.normalize(opts.root)

  // ---------------------------------------------------------------------
  // Listing. A root that cannot be listed is either a single file (search it)
  // or a real error (missing path, permission denied, dead transport) that
  // must reach the caller instead of becoming "no matches".
  // ---------------------------------------------------------------------
  let walkResult: WalkResult
  let singleFile: Candidate | null = null
  let singleFileLarge = false
  try {
    walkResult = await walk(remoteFs, ops, root, {
      ...(opts.walkLimits ?? {}),
      maxMillis: opts.walkLimits?.maxMillis ?? maxMillis,
      ignore: opts.ignore,
    })
  } catch (err) {
    const st = await remoteFs.stat(root).catch(() => null)
    if (st === null || st.dir) throw err
    if (!st.file) {
      throw new Error(`Cannot search ${root}: not a regular file or directory (FIFO, socket or device)`)
    }
    walkResult = { files: [], entries: 1, truncated: false, skippedSpecial: 0, unreadableDirs: 0 }
    if (st.size > maxFileSize) singleFileLarge = true
    else {
      singleFile = {
        absolute: root,
        want: st.size > 0 ? st.size : maxFileSize,
        symlink: false,
      }
    }
  }

  const matches: SearchMatch[] = []
  let scannedBytes = 0
  let scannedFiles = 0
  let skippedBinary = 0
  let skippedLarge = singleFileLarge ? 1 : 0
  let longLines = 0
  let truncated = false
  let reason: SearchResult["reason"]

  const walkTruncated = walkResult.truncated
  const walkReason = walkResult.reason
  const walkEntries = walkResult.entries

  /**
   * Blame the right budget. If the *listing* was already cut short and nothing
   * has been read yet, the honest reason is the walk — reporting "time" there
   * produced "0 files scanned" plus a message about narrowing the search.
   */
  const stopReasonForTime = (): NonNullable<SearchResult["reason"]> =>
    walkTruncated && scannedFiles === 0 ? "walk" : "time"

  let stopped = false
  const stopFor = (why: NonNullable<SearchResult["reason"]>): void => {
    if (stopped) return
    truncated = true
    reason = why
    stopped = true
  }

  // ---------------------------------------------------------------------
  // Candidate set — every filter that costs no I/O happens first, so the
  // `include` glob and the binary/size heuristics never touch the wire.
  // ---------------------------------------------------------------------
  const candidates: Candidate[] = singleFile !== null ? [singleFile] : []
  for (const file of walkResult.files) {
    if (file.dirent.dir) continue
    if (include !== undefined) {
      if (!matchGlob(include, file.rel, { caseInsensitive: caseInsensitiveGlob })) continue
    }
    if (isBinaryExtension(file.rel)) {
      skippedBinary += 1
      continue
    }
    const absolute = ops.join(root, file.rel)
    if (file.dirent.symlink) {
      // The listing size is the link text; the real size is checked after
      // resolving, against the full per-file cap admitted here.
      candidates.push({ absolute, want: maxFileSize, symlink: true })
      continue
    }
    if (file.dirent.size > maxFileSize) {
      skippedLarge += 1
      continue
    }
    candidates.push({
      absolute,
      // `size === 0` is "unknown" for a few servers; asking for the cap then
      // costs a single EOF read instead of silently searching nothing. The
      // unused part of the admission is refunded once the read completes.
      want: file.dirent.size > 0 ? Math.min(file.dirent.size, maxFileSize) : maxFileSize,
      symlink: false,
    })
  }

  // Resolved lazily, once: symlink targets must stay inside the search root.
  let rootReal: Promise<string> | null = null
  const resolveRoot = (): Promise<string> => {
    rootReal ??= remoteFs.realpath(root).then(
      (p) => ops.normalize(p),
      () => root
    )
    return rootReal
  }

  const readCandidate = async (candidate: Candidate): Promise<ReadOutcome> => {
    if (!candidate.symlink) {
      return { kind: "data", buf: await remoteFs.readPrefix(candidate.absolute, candidate.want) }
    }
    const [target, base] = await Promise.all([remoteFs.realpath(candidate.absolute), resolveRoot()])
    const real = ops.normalize(target)
    if (!ops.contains(base, real)) return { kind: "skip" }
    const st = await remoteFs.stat(real)
    if (st === null || !st.file) return { kind: "skip" }
    if (st.size > maxFileSize) return { kind: "large" }
    return { kind: "data", buf: await remoteFs.readPrefix(real, st.size > 0 ? st.size : maxFileSize) }
  }

  // ---------------------------------------------------------------------
  // Bounded read-ahead. SFTP is request/response: one file costs
  // open + ceil(size/32KiB) reads + close, i.e. ~3 round trips for a small
  // file. Reading `window` files at a time is what makes grep on a real
  // checkout finish inside the time budget; matches are still *appended in
  // walk order* because the window is drained FIFO.
  // ---------------------------------------------------------------------
  const window = Math.max(1, opts.walkLimits?.concurrency ?? WALK_DEFAULTS.concurrency)
  const inFlight: PendingRead[] = []
  let inFlightHead = 0
  let nextIndex = 0
  let admittedBytes = 0

  const fill = (): void => {
    while (!stopped && inFlight.length - inFlightHead < window && nextIndex < candidates.length) {
      if (Date.now() > deadline) {
        stopFor(stopReasonForTime())
        return
      }
      const candidate = candidates[nextIndex] as Candidate
      if (admittedBytes + candidate.want > maxBytes) {
        // Something still in flight may refund its admission; only give up
        // when nothing is pending.
        if (inFlight.length - inFlightHead === 0) stopFor("bytes")
        return
      }
      nextIndex += 1
      admittedBytes += candidate.want
      inFlight.push({
        candidate,
        // A file that vanished between listing and read must not abort a
        // whole-tree search.
        promise: readCandidate(candidate).catch((): ReadOutcome => ({ kind: "skip" })),
      })
    }
  }

  // Lazily started: a search with no candidates never spawns a worker.
  let matcher: RegexMatcher | null = null

  try {
    fill()
    // `stopped` only prevents *new* reads from being launched: buffers already
    // in hand are still scanned (their bytes are already paid for), within a
    // short grace period so a hung read (FIFO, stalled server) cannot hold the
    // search past its budget.
    while (inFlightHead < inFlight.length) {
      if (Date.now() > deadline) {
        stopFor(stopReasonForTime())
        break
      }
      const entry = inFlight[inFlightHead] as PendingRead
      inFlightHead += 1
      const outcome = await raceDeadline(entry.promise, deadline + READ_GRACE_MS)
      if (outcome === TIMED_OUT) {
        stopFor(stopReasonForTime())
        break
      }

      const received = outcome.kind === "data" ? outcome.buf.length : 0
      // Refund the unused part of the admission (empty files, `size === 0`
      // servers, symlinks, failed reads) before admitting more work.
      admittedBytes -= entry.candidate.want - Math.min(received, entry.candidate.want)

      if (outcome.kind === "large") {
        skippedLarge += 1
        fill()
        continue
      }
      if (outcome.kind === "skip") {
        fill()
        continue
      }
      const buf = outcome.buf

      scannedFiles += 1
      scannedBytes += buf.length

      if (hasNulByte(buf)) {
        skippedBinary += 1
        fill()
        continue
      }

      if (buf.length > 0) {
        matcher ??= new RegexMatcher({
          source: re.source,
          flags: re.flags,
          maxLineChars: MAX_SCAN_LINE_CHARS,
          maxTextChars: MAX_MATCH_TEXT_CHARS,
        })
        const budgetLeft = deadline + READ_GRACE_MS - Date.now()
        const timeout = Math.min(regexTimeoutMillis, Math.max(0, budgetLeft))
        const result = await matcher.match(buf, maxMatches - matches.length, timeout)
        if (result.timedOut) {
          // The overall budget ran out first: an honest time truncation.
          if (timeout < regexTimeoutMillis) {
            stopFor("time")
            break
          }
          throw new RegexTimeoutError(opts.pattern, entry.candidate.absolute, regexTimeoutMillis)
        }
        longLines += result.longLines
        for (const m of result.matches) {
          matches.push({ path: entry.candidate.absolute, line: m.line, text: m.text })
        }
        if (result.capHit) {
          stopFor("matches")
          break
        }
      }
      fill()
    }
    if (!stopped && nextIndex < candidates.length) stopFor("bytes")
  } finally {
    if (matcher !== null) void matcher.close()
  }

  // Reads still in flight when a budget tripped are already `.catch()`ed; give
  // them until the budget (plus grace) to close their SFTP handles, but never
  // hold the result hostage to a read that will not finish.
  const pendingReads = inFlight.slice(inFlightHead).map((entry) => entry.promise)
  if (pendingReads.length > 0) {
    const until = Math.min(deadline + READ_GRACE_MS, Date.now() + READ_GRACE_MS)
    await raceDeadline(Promise.allSettled(pendingReads), until)
  }

  if (!truncated && walkTruncated) {
    // The listing itself was cut short (depth/entries/time) — the caller must
    // tell the model, otherwise "no matches" would be a lie.
    stopFor("walk")
  }

  return {
    matches,
    truncated,
    reason,
    walkTruncated,
    walkReason,
    walkEntries,
    scannedBytes,
    scannedFiles,
    skippedBinary,
    skippedLarge,
    skippedSpecial: walkResult.skippedSpecial,
    longLines,
  }
}
