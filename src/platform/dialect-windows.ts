/**
 * Windows / PowerShell dialect (validated on real PS 5.1).
 *
 * Two hard problems this file solves:
 *
 * 1. **Quoting hell.** The script is never spliced into a command line as text.
 *    It is embedded in a fixed template and shipped as
 *    `-EncodedCommand <base64(UTF-16LE(template))>`, which survives cmd.exe, the
 *    SSH channel and PowerShell's own parser without a single escape rule. The
 *    only interpolated value is `cwd`, and there we double `'` (PS rule).
 *
 * 2. **stderr pollution.** An uncaught terminating error makes PS serialise the
 *    whole error into CLIXML (`#< CLIXML <Objs …>`), including source lines.
 *    The template catches terminating errors and writes the plain message to
 *    the real stderr via `[Console]::Error`. Non-terminating errors (and, on PS
 *    5.1, native stderr lines) can still arrive as CLIXML: `decode()` turns the
 *    CLIXML block on stderr back into the plain error/warning text.
 *
 * Error preference: there is deliberately NO global `$ErrorActionPreference =
 * 'Stop'`. On PS 5.1 it turns every stderr line of a native program (`git`
 * progress, `curl.exe`, `docker`, `nginx -t`) into a terminating error when
 * stderr is redirected. Only `Set-Location` gets `-ErrorAction Stop`, so a bad
 * cwd fails before the script runs; non-terminating cmdlet errors behave as in
 * an ordinary PowerShell session (reported on stderr, script continues).
 *
 * Exit codes: measured — `powershell -Command "cmd /c exit 3"` exits **1**; the
 * trailing `exit $LASTEXITCODE` is what makes the real code survive.
 *
 * The success path deliberately ends *without* `exit 0`: on PS 5.1 a trailing
 * `exit` discards output that the format engine has not flushed yet (a bare
 * `Get-Location` prints nothing when stdout is redirected — measured).
 */
import { randomBytes } from "node:crypto"

import { windowsPathOps, type RemotePathOps } from "./path.js"
import { decodeCodePage, decodeUtf8Strict } from "./codepage.js"
import type {
  DecodeStream,
  DialectCreateOptions,
  ExecOptions,
  RemoteDialect,
  StagedScript,
} from "./dialect.js"

/**
 * Base64 length above which we stop using `-EncodedCommand`. Windows `exec`
 * runs through `cmd.exe /c`, whose command line is capped at ~8191 characters;
 * UTF-16 + base64 inflates the script ~2.67x. 6000 leaves ample headroom for
 * the fixed flags and the rest of the command.
 */
export const ENCODED_COMMAND_MAX_LENGTH = 6000

/** PS 5.1 flags shared by the inline and the staged form. */
const PS_FLAGS = "-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass"

const PRELUDE = [
  "$ProgressPreference='SilentlyContinue'",
  "[Console]::OutputEncoding=[Text.Encoding]::UTF8",
  "$OutputEncoding=[Text.Encoding]::UTF8",
  "$global:LASTEXITCODE=0",
]

const FOOTER = [
  "} catch {",
  "  [Console]::Error.WriteLine($_.Exception.Message)",
  "  exit 1",
  "}",
  // NOTE: no trailing `exit 0` on purpose. Measured on PS 5.1: a script that ends
  // with `exit 0` drops pending host output — a bare `Get-Location` prints nothing
  // when redirected, because `exit` tears the host down before the formatter
  // flushes. Ending without `exit` lets the process exit 0 naturally and keeps the
  // output; the failure branch above still propagates native exit codes.
  "if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }",
]

const PROMPT_HINT = [
  "The remote shell is PowerShell. Prefer native cmdlets (Get-ChildItem, Get-Content,",
  "Select-String, Test-Path, New-Item); `&&` is unavailable, use `;` to chain commands.",
  "Quote paths with single quotes. Paths may use forward slashes.",
].join("\n")

/** PowerShell single-quoted string escaping: `'` -> `''`. */
function quotePs(value: string): string {
  return `'${value.replace(/'/g, "''")}'`
}

const HOISTABLE_RE = /^\s*(?:using\s+(?:namespace|module|assembly)\s|#requires\b)/i
const PREAMBLE_LINE_RE = /^\s*(?:#[^\n]*)?$/

/**
 * Split a script into the statements PowerShell only accepts at the very top
 * (`using namespace|module|assembly`, `#requires`) and the rest. Only the
 * leading run of such lines (interleaved with blank/`#` comment lines) is
 * hoisted, verbatim, above the template prelude; everything else stays in the
 * `try` body. A top-level `param(...)` block is NOT hoisted: an inline or
 * staged tool script never receives arguments, so it has no use.
 */
export function splitHoistable(script: string): { hoisted: string[]; body: string } {
  const lines = script.split("\n")
  let end = 0
  let found = false
  while (end < lines.length) {
    const line = lines[end] as string
    if (HOISTABLE_RE.test(line)) found = true
    else if (!PREAMBLE_LINE_RE.test(line)) break
    end++
  }
  if (!found) return { hoisted: [], body: script }
  return { hoisted: lines.slice(0, end), body: lines.slice(end).join("\n") }
}

/**
 * The validated PS 5.1 template. The payload is embedded **verbatim**: adding
 * indentation would break here-strings, whose terminator must start at column 0.
 * `selfDelete` is for staged `.ps1` files: PowerShell has parsed the whole
 * file before its first statement runs, so the file can remove itself at once
 * and nothing is left behind even if the process is killed mid-run.
 */
function buildTemplate(script: string, cwd?: string, selfDelete = false): string {
  const { hoisted, body } = splitHoistable(script)
  const lines = [...hoisted]
  if (selfDelete) {
    lines.push("Remove-Item -LiteralPath $PSCommandPath -Force -ErrorAction SilentlyContinue")
  }
  lines.push(...PRELUDE, "try {")
  if (cwd) {
    lines.push(`  Set-Location -LiteralPath ${quotePs(cwd)} -ErrorAction Stop`)
  }
  lines.push(body)
  lines.push(...FOOTER)
  return `${lines.join("\n")}\n`
}

/**
 * Staged paths made only of these characters are passed as `-File "<path>"`
 * (the validated form): nothing in them is special to cmd.exe or to PowerShell
 * inside double quotes, whichever default shell the OpenSSH server uses.
 */
const FILE_ARG_SAFE_RE = /^[A-Za-z0-9 _.\-:/~()]+$/

/**
 * Tiny `-EncodedCommand` launcher for a staged script whose path is not
 * `FILE_ARG_SAFE_RE`-safe (`%`, `$`, backtick, quotes, non-ASCII, ...): `&`
 * with a PowerShell-quoted literal keeps the path away from cmd.exe `%VAR%` and
 * PowerShell `$`/backtick expansion entirely. `exit N` inside the script sets
 * `$LASTEXITCODE`, which is propagated.
 */
function buildLauncher(remotePath: string): string {
  return (
    [
      "$ProgressPreference='SilentlyContinue'",
      "$global:LASTEXITCODE=0",
      `try { & ${quotePs(remotePath)} } catch {`,
      "  [Console]::Error.WriteLine($_.Exception.Message)",
      "  exit 1",
      "}",
      "if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }",
    ].join("\n") + "\n"
  )
}

function encodeCommand(exe: string, script: string): string {
  return `${exe} ${PS_FLAGS} -EncodedCommand ${Buffer.from(script, "utf16le").toString("base64")}`
}

/** `"pwsh.exe"` when PS7 is available, otherwise `"powershell.exe"` (PS 5.1, present on Win10+). */
function resolveExecutable(opts: DialectCreateOptions): string {
  const declared = (opts.shell ?? "").trim().toLowerCase()
  if (declared) {
    if (declared.includes("pwsh")) return "pwsh.exe"
    if (declared.includes("powershell")) return "powershell.exe"
  }
  return opts.pwsh === true ? "pwsh.exe" : "powershell.exe"
}

function decodeXmlText(text: string): string {
  return text
    .replace(/_x([0-9A-Fa-f]{4})_/g, (_m: string, hex: string) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_m: string, d: string) => String.fromCodePoint(Number(d)))
    .replace(/&#x([0-9A-Fa-f]+);/g, (_m: string, h: string) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&amp;/g, "&")
}

/** Plain text of the error/warning records inside one `<Objs>` payload. */
function clixmlMessages(objs: string): string {
  let out = ""
  const re = /<S S="(Error|Warning)">([\s\S]*?)<\/S>/gi
  for (let m = re.exec(objs); m !== null; m = re.exec(objs)) {
    const text = decodeXmlText(m[2] as string)
    out += (m[1] as string).toLowerCase() === "warning" ? `WARNING: ${text}` : text
  }
  return out
}

/**
 * Replace PowerShell's CLIXML stderr serialisation with the plain error and
 * warning text it carries (progress records and markup are dropped). Only a
 * `#< CLIXML` banner line and the `<Objs …>…</Objs>` payload that follows it
 * are touched: text without the banner, including any literal `<Objs` or
 * `_x000A_` a program printed, passes through unchanged.
 */
export function stripClixml(text: string): string {
  const banner = /^[ \t]*#<[ \t]*CLIXML[^\r\n]*(?:\r?\n)?/m
  const found = banner.exec(text)
  if (found === null) return text
  const before = text.slice(0, found.index)
  let rest = text.slice(found.index + found[0].length)
  let out = ""
  // One banner may be followed by several <Objs> payloads (one per record batch).
  for (;;) {
    const open = /^[ \t\r\n]*<Objs\b/.exec(rest)
    if (open === null) break
    const close = rest.indexOf("</Objs>")
    if (close === -1) {
      // Truncated payload: salvage the complete records, drop the rest.
      out += clixmlMessages(rest)
      rest = ""
      break
    }
    out += clixmlMessages(rest.slice(0, close))
    rest = rest.slice(close + "</Objs>".length).replace(/^\r?\n/, "")
  }
  return before + out + stripClixml(rest)
}

/**
 * Decode Windows output: strict UTF-8 first (what the template asks every
 * PowerShell stream for), then the detected code pages in order (OEM, then
 * ANSI), and finally lossy UTF-8 so invalid bytes show up as U+FFFD instead of
 * being reinterpreted in an unrelated code page.
 */
export function decodeWindowsBytes(buf: Buffer, codePages: readonly number[] = []): string {
  const utf8 = decodeUtf8Strict(buf)
  if (utf8 !== undefined) return utf8
  for (const cp of codePages) {
    const text = decodeCodePage(buf, cp)
    if (text !== undefined) return text
  }
  return new TextDecoder("utf-8").decode(buf)
}

export function createWindowsDialect(opts: DialectCreateOptions = {}): RemoteDialect {
  const pathOps: RemotePathOps = opts.pathOps ?? windowsPathOps
  const exe = resolveExecutable(opts)
  const codePages = (opts.codePages ?? []).filter((cp) => Number.isInteger(cp) && cp > 0)

  return {
    id: "windows-powershell",
    shellName: opts.pwsh === true || exe === "pwsh.exe" ? "PowerShell 7 (pwsh)" : "PowerShell 5.1",

    async buildCommand(script: string, execOpts: ExecOptions = {}): Promise<StagedScript> {
      const cwd = execOpts.cwd ? pathOps.normalize(execOpts.cwd) : undefined
      const inline = encodeCommand(exe, buildTemplate(script, cwd))
      const base64Length = inline.length - inline.lastIndexOf(" ") - 1

      if (base64Length <= ENCODED_COMMAND_MAX_LENGTH) {
        return { command: inline }
      }

      // ---- staging path: script goes to %TEMP%/oc-<128-bit hex>.ps1 over SFTP ----
      const deps = opts.deps
      const dirs = [opts.tempDir, ...(opts.tempDirFallbacks ?? [])]
        .filter((d): d is string => typeof d === "string" && d !== "")
        .map((d) => pathOps.normalize(d))
        .filter((d, i, all) => all.findIndex((x) => pathOps.equals(x, d)) === i)
      if (!deps || dirs.length === 0) {
        throw new Error(
          `PowerShell script exceeds the ${ENCODED_COMMAND_MAX_LENGTH}-char -EncodedCommand budget ` +
            `(${base64Length} chars) and cannot be staged: ` +
            `createDialect() requires both "deps" (upload/unlink) and "tempDir" for the staged fallback.`
        )
      }

      // Windows PowerShell needs the BOM to read a .ps1 as UTF-8 (otherwise the ANSI code page).
      const content = `\uFEFF${buildTemplate(script, cwd, true)}`
      const name = `oc-${randomBytes(16).toString("hex")}.ps1`
      let remotePath: string | undefined
      let lastError: unknown
      for (const dir of dirs) {
        const candidate = pathOps.join(dir, name)
        try {
          await deps.upload(candidate, content)
          remotePath = candidate
          break
        } catch (err) {
          lastError = err
        }
      }
      if (remotePath === undefined) {
        const reason = lastError instanceof Error ? lastError.message : String(lastError)
        throw new Error(
          `PowerShell script exceeds the -EncodedCommand budget and could not be staged in ` +
            `${dirs.join(", ")}: ${reason}`
        )
      }
      const staged = remotePath

      return {
        command: FILE_ARG_SAFE_RE.test(staged)
          ? `${exe} ${PS_FLAGS} -File "${staged}"`
          : encodeCommand(exe, buildLauncher(staged)),
        cleanup: async () => {
          // The script normally deletes itself on start; this covers scripts that
          // never started (parse errors, `#requires` failures, early kills).
          try {
            await deps.unlink(staged)
          } catch {
            // Best effort: a leftover temp script must never fail a tool call.
          }
        },
      }
    },

    decode(buf: Buffer, stream?: DecodeStream): string {
      const text = decodeWindowsBytes(buf, codePages)
      // CLIXML is PowerShell's *stderr* serialisation; stdout is left untouched.
      // Callers that do not say which stream they decode get the banner-gated
      // scrub, which leaves banner-less text alone.
      return stream === "stdout" ? text : stripClixml(text)
    },

    promptHint(): string {
      return PROMPT_HINT
    },
  }
}
