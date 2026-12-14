/**
 * Remote platform detection.
 *
 * Deliberately a **pure function over `DetectProbe`** — it must not import
 * `ssh2` (or anything transport-related), so it can be unit-tested and so the
 * transport layer stays swappable.
 *
 * Why SFTP `realpath(".")` instead of `uname -s` / `ver`: SFTP is guaranteed to
 * exist (we need it anyway), it needs a single round trip, and it answers both
 * "is this Windows?" and "what is the login default directory?" at once.
 * Win32-OpenSSH answers `/C:/Users/zhouxiaokang`; a POSIX box answers `/home/x`.
 */
import { createPathOps, resolveRemoteInput, type PlatformKind, type RemotePathOps } from "./path.js"
import type { ExecResult } from "./dialect.js"

export interface DetectProbe {
  /** SFTP realpath of "." on the remote. */
  realpath(p: string): Promise<string>
  /**
   * Raw exec through the remote default shell. Used for one probe: `echo $SHELL`
   * on POSIX, and an `-EncodedCommand` PowerShell probe (pwsh, %TEMP%, code
   * pages) on Windows. Failures are tolerated.
   */
  exec(command: string, opts?: { timeout?: number }): Promise<ExecResult>
}

export interface DetectOptions {
  platform?: "auto" | PlatformKind
  workdir?: string
  shell?: string
  timeout?: number
}

export interface DetectResult {
  kind: PlatformKind
  pathOps: RemotePathOps
  /** Canonical login home, e.g. "C:/Users/zhouxiaokang" or "/home/zxk". */
  home: string
  /** Canonical absolute remote workdir (options.workdir expanded/resolved, else home). */
  workdir: string
  /** Scratch dir remote-side, windows: the probed `%TEMP%` (else "<home>/AppData/Local/Temp"), posix: "/tmp". */
  tempDir: string
  /** Windows: staging dirs to try when `tempDir` is unusable ("<home>/AppData/Local/Temp", "<home>"). */
  tempDirFallbacks: string[]
  /** "bash" | "zsh" | "sh" | "powershell.exe" | "pwsh.exe" etc. (explicit options.shell wins). */
  shell: string
  /** POSIX: the login shell reported by `$SHELL` (e.g. "/bin/zsh"), when the probe answered. */
  loginShell?: string
  /** Windows: OEM then ANSI code page from the registry, for decoding non-UTF-8 native output. */
  codePages: number[]
  pwshAvailable: boolean
}

/**
 * Win32-OpenSSH reports "/C:/Users/x" (some builds "C:/Users/x", "C:\\Users\\x"
 * or a bare drive root "C:\\"). Cygwin/MSYS2 sshd answers "/c/Users/x" or
 * "/cygdrive/c/...": those hosts run a POSIX shell and are POSIX on purpose.
 */
export function isWindowsRealpath(raw: string): boolean {
  let p = raw.replace(/\\/g, "/")
  if (p.startsWith("//?/") || p.startsWith("//./")) p = p.slice(4)
  return /^\/?[A-Za-z]:(\/|$)/.test(p)
}

/**
 * Windows probe, run as `powershell.exe -EncodedCommand` so it works whether
 * the OpenSSH default shell is cmd.exe or PowerShell. Prints `key=value` lines.
 */
const WINDOWS_PROBE = [
  "$ProgressPreference='SilentlyContinue'",
  "[Console]::OutputEncoding=[Text.Encoding]::UTF8",
  "$c=Get-Command pwsh.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1",
  "'pwsh=' + $(if ($c) { $c.Path } else { '' })",
  "'temp=' + $env:TEMP",
  "$n=Get-ItemProperty -LiteralPath 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Nls\\CodePage' -ErrorAction SilentlyContinue",
  "'oemcp=' + $n.OEMCP",
  "'acp=' + $n.ACP",
].join("\n")

export const WINDOWS_PROBE_COMMAND =
  "powershell.exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand " +
  Buffer.from(WINDOWS_PROBE, "utf16le").toString("base64")

/** `echo $SHELL` parses in sh, bash, zsh, fish, csh and tcsh alike. */
export const POSIX_PROBE_COMMAND = "echo $SHELL"

function parseProbe(stdout: string): Map<string, string> {
  const out = new Map<string, string>()
  for (const line of stdout.split(/\r?\n/)) {
    const m = /^(pwsh|temp|oemcp|acp)=(.*)$/.exec(line.trim())
    if (m) out.set(m[1] as string, (m[2] as string).trim())
  }
  return out
}

function runProbe(probe: DetectProbe, command: string, timeout?: number): Promise<ExecResult> {
  return Promise.resolve(timeout === undefined ? probe.exec(command) : probe.exec(command, { timeout }))
}

const POSIX_DEFAULT_HOME = "/"

export async function detectRemote(probe: DetectProbe, opts: DetectOptions = {}): Promise<DetectResult> {
  const requested = opts.platform ?? "auto"
  const explicit = requested === "windows" || requested === "posix"

  // ---- 1/2. platform + home --------------------------------------------
  // `home` needs the realpath regardless, so we always ask for it; when
  // `platform` is explicit the *shape* of the answer is simply ignored for
  // detection (the probe is then only a home lookup, and a failure is not fatal
  // as long as we can derive something sane).
  let rawHome: string | null = null
  try {
    rawHome = await probe.realpath(".")
  } catch (err) {
    if (!explicit) {
      throw new Error(
        `Cannot detect the remote platform: SFTP realpath(".") failed (${(err as Error).message}). ` +
          `Set options.platform to "windows" or "posix" to skip detection.`
      )
    }
  }

  let kind: PlatformKind
  if (explicit) {
    kind = requested as PlatformKind
  } else {
    kind = rawHome !== null && isWindowsRealpath(rawHome) ? "windows" : "posix"
  }

  const pathOps = createPathOps(kind)

  // ---- 3. canonical home -----------------------------------------------
  let home: string
  if (rawHome !== null && rawHome !== "") {
    home = pathOps.normalize(pathOps.fromSftp(rawHome))
  } else if (opts.workdir && pathOps.isAbsolute(opts.workdir)) {
    // realpath was unavailable (explicit platform): fall back to the workdir's root.
    home = pathOps.rootOf(pathOps.normalize(opts.workdir)) || POSIX_DEFAULT_HOME
  } else {
    throw new Error(
      `Cannot determine the remote home directory: realpath(".") returned nothing and no absolute options.workdir was given.`
    )
  }

  // ---- 4. one shell probe ------------------------------------------------
  let pwshAvailable = false
  let loginShell: string | undefined
  let probedTemp: string | undefined
  const codePages: number[] = []
  if (kind === "windows") {
    try {
      const res = await runProbe(probe, WINDOWS_PROBE_COMMAND, opts.timeout)
      const values = parseProbe(res.stdout)
      pwshAvailable = (values.get("pwsh") ?? "") !== ""
      const temp = values.get("temp") ?? ""
      if (temp !== "" && pathOps.isAbsolute(temp)) probedTemp = pathOps.normalize(temp)
      for (const key of ["oemcp", "acp"]) {
        const cp = Number(values.get(key))
        if (Number.isInteger(cp) && cp > 0 && !codePages.includes(cp)) codePages.push(cp)
      }
    } catch {
      // Probe failed: default temp dir, UTF-8-only decoding.
    }
    if (!pwshAvailable && codePages.length === 0 && probedTemp === undefined) {
      // The PowerShell probe produced nothing (no powershell.exe on PATH?): fall
      // back to the plain pwsh lookup. `where` alone would hit the `Where-Object`
      // alias inside PowerShell, so the executable name is spelled out.
      try {
        const res = await runProbe(probe, "where.exe pwsh", opts.timeout)
        pwshAvailable = res.exitCode === 0 && res.stdout.trim() !== ""
      } catch {
        pwshAvailable = false
      }
    }
  } else {
    try {
      const res = await runProbe(probe, POSIX_PROBE_COMMAND, opts.timeout)
      // Last absolute-path line: profile scripts may print banners before it.
      const lines = res.stdout
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => /^\/\S*$/.test(l))
      if (res.exitCode === 0 && lines.length > 0) loginShell = lines[lines.length - 1]
    } catch {
      // Probe failed: the dialect reports the shell as "sh".
    }
  }

  // ---- 5. shell ---------------------------------------------------------
  const shell =
    opts.shell && opts.shell !== "" && opts.shell !== "auto"
      ? opts.shell
      : kind === "windows"
        ? pwshAvailable
          ? "pwsh.exe"
          : "powershell.exe"
        : loginShell !== undefined
          ? (loginShell.split("/").pop() as string)
          : "sh"

  // ---- 6. workdir -------------------------------------------------------
  // "~" / "~/proj" expand against home, relative paths resolve against home, and
  // the ambiguous Windows shapes ("C:foo", "C:", "/Users/x", "//server") are
  // rejected instead of guessed (see resolveRemoteInput).
  let workdir: string
  if (opts.workdir && opts.workdir !== "") {
    try {
      workdir = resolveRemoteInput(pathOps, opts.workdir, { base: home, home })
    } catch (err) {
      throw new Error(`workdir: ${(err as Error).message}`)
    }
  } else {
    workdir = home
  }

  // ---- 7. scratch dir ---------------------------------------------------
  let tempDir = "/tmp"
  const tempDirFallbacks: string[] = []
  if (kind === "windows") {
    const profileTemp = pathOps.join(home, "AppData/Local/Temp")
    tempDir = probedTemp ?? profileTemp
    for (const dir of [profileTemp, home]) {
      if (!pathOps.equals(dir, tempDir) && !tempDirFallbacks.some((d) => pathOps.equals(d, dir))) {
        tempDirFallbacks.push(dir)
      }
    }
  }

  return {
    kind,
    pathOps,
    home,
    workdir,
    tempDir,
    tempDirFallbacks,
    shell,
    ...(loginShell === undefined ? {} : { loginShell }),
    codePages,
    pwshAvailable,
  }
}
