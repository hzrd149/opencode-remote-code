/**
 * test/dialect.ts — RemoteDialect conformance (no SSH needed).
 *
 * Covers the POSIX `cd -- <quoted> || exit $?` prelude (executed with the
 * local /bin/sh), login-shell handling, the validated PS 5.1 template,
 * `-EncodedCommand`, the staged-script fallback and its cleanup, code page
 * decoding and the CLIXML scrubbing that PowerShell's error stream forces on us.
 *
 *   npm run build && npx tsx test/dialect.ts      # exit 0 = all PASS
 */

import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { createDialect, ENCODED_COMMAND_MAX_LENGTH } from "../dist/platform/dialect.js"
import { splitHoistable } from "../dist/platform/dialect-windows.js"

let pass = 0
const failures = []

async function check(name: string, fn: () => void | Promise<void>) {
  try {
    await fn()
    pass++
    console.log(`PASS ${name}`)
  } catch (err) {
    failures.push({ name, message: (err && err.message) || String(err) })
    console.log(`FAIL ${name}`)
    console.error(`     ${((err && err.message) || String(err)).split("\n").join("\n     ")}`)
  }
}

/** Collect upload/unlink calls so the cleanup contract can be asserted. */
function fakeDeps() {
  const uploads = []
  const unlinks = []
  return {
    uploads,
    unlinks,
    deps: {
      async upload(remotePath, content) {
        uploads.push({ remotePath, content })
      },
      async unlink(remotePath) {
        unlinks.push(remotePath)
      },
    },
  }
}

/** Decode the base64 argument of `-EncodedCommand` back to the PS script text. */
function decodeEncodedCommand(command: string) {
  const m = command.match(/-EncodedCommand\s+(\S+)\s*$/)
  assert.ok(m, `command does not end with -EncodedCommand <base64>: ${command.slice(0, 120)}…`)
  return Buffer.from(m[1], "base64").toString("utf16le")
}

const PS_PREFIX = "powershell.exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand "
const PWSH_PREFIX = "pwsh.exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand "
const LONG_SCRIPT = "Write-Output 'padding line for the staging path'\n".repeat(400)

// ===========================================================================
// POSIX
// ===========================================================================
const posix = createDialect("posix")
const SBIN_LINE =
  'for __oc_d in /usr/local/sbin /usr/sbin /sbin; do case ":$PATH:" in *":$__oc_d:"*) ;; ' +
  '*) PATH="${PATH:+$PATH:}$__oc_d" ;; esac; done; unset __oc_d; export PATH'

await check("posix: id/shellName/promptHint (unknown login shell -> sh)", () => {
  assert.equal(posix.id, "posix-sh")
  assert.equal(posix.shellName, "sh")
  assert.equal(posix.promptHint(), "")
})

await check("posix buildCommand: no cwd -> sbin PATH line + script verbatim", async () => {
  const staged = await posix.buildCommand("echo hi && pwd")
  assert.equal(staged.command, `${SBIN_LINE}\necho hi && pwd`)
  assert.equal(staged.cleanup, undefined)
})

await check("posix buildCommand: cd -- <cwd> || exit $? on its own line (H5)", async () => {
  const staged = await posix.buildCommand("ls -la", { cwd: "/home/x" })
  assert.equal(staged.command, `${SBIN_LINE}\ncd -- /home/x || exit $?\nls -la`)
})

await check("posix buildCommand: quoteShell handles spaces and single quotes", async () => {
  const staged = await posix.buildCommand("ls -la", { cwd: "/home/it's proj" })
  assert.equal(staged.command, `${SBIN_LINE}\ncd -- '/home/it'"'"'s proj' || exit $?\nls -la`)
})

/** Run a generated command with the local /bin/sh (POSIX hosts only). */
function runSh(command: string, env: Record<string, string> = {}) {
  const res = spawnSync("/bin/sh", ["-c", command], {
    encoding: "utf8",
    cwd: os.tmpdir(),
    env: { ...process.env, HOME: os.tmpdir(), ...env },
  })
  return { stdout: res.stdout, stderr: res.stderr, status: res.status }
}

const canRunSh = process.platform !== "win32" && fs.existsSync("/bin/sh")

await check("posix exec: failed cd never runs the script (multi-line, ;, || true)", async () => {
  if (!canRunSh) return
  const script = "echo first\necho second; echo third || true"
  const staged = await posix.buildCommand(script, { cwd: "/nonexistent/oc-dialect-test" })
  const res = runSh(staged.command)
  assert.notEqual(res.status, 0, "a failed cd must fail the command")
  assert.equal(res.stdout, "", `nothing may run after a failed cd, got ${JSON.stringify(res.stdout)}`)
})

await check("posix exec: leading # comment and multi-line scripts work", async () => {
  if (!canRunSh) return
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oc-dialect-"))
  try {
    const staged = await posix.buildCommand("# a comment first\npwd\necho done", { cwd: dir })
    const res = runSh(staged.command)
    assert.equal(res.status, 0, res.stderr)
    assert.equal(res.stdout, `${fs.realpathSync(dir)}\ndone\n`)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

await check("posix exec: missing sbin dirs are appended to PATH, present ones are not duplicated", async () => {
  if (!canRunSh) return
  const staged = await posix.buildCommand('printf "%s" "$PATH"')
  assert.equal(runSh(staged.command, { PATH: "/usr/bin:/bin" }).stdout, "/usr/bin:/bin:/usr/local/sbin:/usr/sbin:/sbin")
  assert.equal(
    runSh(staged.command, { PATH: "/usr/sbin:/usr/bin:/bin:/sbin:/usr/local/sbin" }).stdout,
    "/usr/sbin:/usr/bin:/bin:/sbin:/usr/local/sbin"
  )
})

await check("posix exec: script exit codes propagate", async () => {
  if (!canRunSh) return
  const staged = await posix.buildCommand("exit 7", { cwd: os.tmpdir() })
  assert.equal(runSh(staged.command).status, 7)
})

await check("posix: detected POSIX login shell is reported and not wrapped (M7)", async () => {
  const d = createDialect("posix", { loginShell: "/usr/bin/zsh", shell: "zsh" })
  assert.equal(d.shellName, "zsh")
  const staged = await d.buildCommand("echo hi")
  assert.ok(staged.command.startsWith("for __oc_d"), staged.command)
  assert.equal(createDialect("posix", { loginShell: "/bin/bash" }).shellName, "bash")
  assert.equal(createDialect("posix", { loginShell: "-dash" }).shellName, "dash")
})

await check("posix: non-POSIX login shell (fish) is wrapped in /bin/sh and reported as sh", async () => {
  const d = createDialect("posix", { loginShell: "/usr/bin/fish", shell: "fish" })
  assert.equal(d.shellName, "sh")
  const staged = await d.buildCommand("echo 'x'", { cwd: "/srv" })
  const inner = `${SBIN_LINE}\ncd -- /srv || exit $?\necho 'x'`
  assert.equal(staged.command, `exec /bin/sh -c '${inner.replace(/'/g, `'"'"'`)}'`)
  if (canRunSh) assert.equal(runSh(staged.command).stdout, "x\n")
})

await check("posix: fish login shell gets backslashes doubled inside the single quotes", async () => {
  const d = createDialect("posix", { loginShell: "/usr/bin/fish" })
  const staged = await d.buildCommand("printf 'a\\\\b\\n'")
  // fish turns `\\` into `\` inside single quotes, so the doubled form reaches sh verbatim.
  assert.ok(staged.command.includes("printf '\"'\"'a\\\\\\\\b\\\\n'\"'\"''"), JSON.stringify(staged.command))
})

await check("posix: csh login shell gets backslash-escaped newlines inside the quotes", async () => {
  const d = createDialect("posix", { loginShell: "/bin/tcsh" })
  assert.equal(d.shellName, "sh")
  const staged = await d.buildCommand("echo a\necho b")
  assert.ok(staged.command.startsWith("exec /bin/sh -c '"), staged.command)
  assert.ok(staged.command.includes("\\\necho a\\\necho b'"), JSON.stringify(staged.command))
})

await check("posix: explicit options.shell differing from the login shell is honoured", async () => {
  const d = createDialect("posix", { loginShell: "/bin/sh", shell: "/bin/bash" })
  assert.equal(d.shellName, "bash")
  const staged = await d.buildCommand("echo $BASH_VERSION", { cwd: "/tmp" })
  assert.ok(staged.command.startsWith("exec /bin/bash -c '"), staged.command)
  if (canRunSh && fs.existsSync("/bin/bash")) {
    assert.match(runSh(staged.command).stdout, /^\d+\./)
  }
})

await check("posix decode: UTF-8 passthrough", () => {
  const text = "hello 中文 ok\r\n"
  assert.equal(posix.decode(Buffer.from(text, "utf-8")), text)
})

// ===========================================================================
// WINDOWS
// ===========================================================================
const windows = createDialect("windows")

await check("windows: id/shellName/promptHint", () => {
  assert.equal(windows.id, "windows-powershell")
  assert.equal(windows.shellName, "PowerShell 5.1")
  const hint = windows.promptHint()
  assert.ok(hint.length > 0, "expected a non-empty prompt hint")
  assert.ok(/PowerShell/.test(hint))
  assert.ok(/&&/.test(hint))
  assert.ok(/Get-ChildItem/.test(hint))
})

await check("windows buildCommand: powershell.exe + -EncodedCommand prefix", async () => {
  const staged = await windows.buildCommand("Write-Output hi", { cwd: "C:/Users/x" })
  assert.ok(staged.command.startsWith(PS_PREFIX), `unexpected command: ${staged.command.slice(0, 80)}`)
  assert.equal(staged.cleanup, undefined)
})

await check("windows buildCommand: payload is base64(UTF-16LE(template)) with cwd line", async () => {
  const staged = await windows.buildCommand("Write-Output hi", { cwd: "C:/Users/x" })
  const script = decodeEncodedCommand(staged.command)

  // template shape (§6.2)
  assert.ok(script.startsWith("$ProgressPreference='SilentlyContinue'\n"), "missing ProgressPreference header")
  // H6: no global Stop preference (PS 5.1 turns native stderr into terminating errors).
  assert.ok(!script.includes("$ErrorActionPreference"), "template must not set $ErrorActionPreference")
  assert.ok(script.includes("[Console]::OutputEncoding=[Text.Encoding]::UTF8\n"))
  assert.ok(script.includes("$OutputEncoding=[Text.Encoding]::UTF8\n"))
  assert.ok(script.includes("$global:LASTEXITCODE=0\n"))
  assert.ok(script.includes("try {\n"))
  assert.ok(
    script.includes("  Set-Location -LiteralPath 'C:/Users/x' -ErrorAction Stop\n"),
    "missing Set-Location line (scoped -ErrorAction Stop)"
  )
  assert.ok(script.includes("Write-Output hi\n"), "payload must be embedded verbatim")
  assert.ok(script.includes("} catch {\n"))
  assert.ok(script.includes("[Console]::Error.WriteLine($_.Exception.Message)\n"))
  assert.ok(script.includes("if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }\n"))
  // Measured on PS 5.1: a trailing `exit 0` discards unflushed host output
  // (bare `Get-Location` prints nothing when redirected), so the success path
  // must end *without* an explicit exit.
  assert.ok(!/\nexit 0\s*$/.test(script), "template must NOT end with an explicit `exit 0`")
  assert.ok(script.trimEnd().endsWith("if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }"))
})

await check("windows buildCommand: no cwd -> no Set-Location line", async () => {
  const staged = await windows.buildCommand("Get-Location")
  const script = decodeEncodedCommand(staged.command)
  assert.ok(!script.includes("Set-Location"), "Set-Location must only appear when cwd is given")
  assert.ok(script.includes("Get-Location\n"))
})

await check("windows buildCommand: single quote in cwd is doubled", async () => {
  const staged = await windows.buildCommand("Get-Location", { cwd: "C:/Users/o'brien" })
  const script = decodeEncodedCommand(staged.command)
  assert.ok(script.includes("Set-Location -LiteralPath 'C:/Users/o''brien' -ErrorAction Stop\n"))
})

await check("windows buildCommand: pwsh:true uses pwsh.exe", async () => {
  const d = createDialect("windows", { pwsh: true })
  assert.equal(d.shellName, "PowerShell 7 (pwsh)")
  const staged = await d.buildCommand("Get-Location", { cwd: "C:/Users/x" })
  assert.ok(staged.command.startsWith(PWSH_PREFIX), `unexpected command: ${staged.command.slice(0, 80)}`)
})

await check("windows buildCommand: short script stays on -EncodedCommand", async () => {
  const staged = await windows.buildCommand("Write-Output hi", { cwd: "C:/Users/x" })
  const base64 = staged.command.slice(staged.command.lastIndexOf(" ") + 1)
  assert.ok(base64.length <= ENCODED_COMMAND_MAX_LENGTH)
  assert.ok(!staged.command.includes("-File"))
})

await check("windows buildCommand: long script is staged with -File, self-deletes and is cleaned up", async () => {
  const { uploads, unlinks, deps } = fakeDeps()
  const d = createDialect("windows", { deps, tempDir: "C:/Users/x/AppData/Local/Temp" })
  const staged = await d.buildCommand(LONG_SCRIPT, { cwd: "C:/Users/x" })

  assert.ok(!staged.command.includes("-EncodedCommand"), "long payload must not use -EncodedCommand")
  assert.ok(/ -File "[^"]+\.ps1"$/.test(staged.command), `unexpected staged command: ${staged.command}`)

  assert.equal(uploads.length, 1, "expected exactly one upload")
  const { remotePath, content } = uploads[0]
  // 128-bit random name.
  assert.ok(/^C:\/Users\/x\/AppData\/Local\/Temp\/oc-[0-9a-f]{32}\.ps1$/.test(remotePath), remotePath)
  // UTF-8 with BOM, or PS 5.1 would read the file in the ANSI code page.
  assert.equal(content.charCodeAt(0), 0xfeff)
  assert.ok(content.includes("Set-Location -LiteralPath 'C:/Users/x' -ErrorAction Stop"))
  // The script removes itself as soon as PowerShell has parsed it.
  assert.ok(
    content.slice(1).startsWith("Remove-Item -LiteralPath $PSCommandPath -Force -ErrorAction SilentlyContinue\n"),
    content.slice(0, 120)
  )

  assert.ok(staged.command.endsWith(`-File "${remotePath}"`), "command must reference the staged path")

  assert.equal(typeof staged.cleanup, "function", "staged script must expose cleanup()")
  await staged.cleanup()
  assert.deepEqual(unlinks, [remotePath])
})

await check("windows buildCommand: unsafe staged path (quote/%/$/non-ASCII) uses an -EncodedCommand launcher", async () => {
  for (const tempDir of ["C:/Users/o'brien %TEMP% $x/Temp", "C:/Users/张三/AppData/Local/Temp", "C:/a`b&c"]) {
    const { uploads, deps } = fakeDeps()
    const d = createDialect("windows", { deps, tempDir })
    const staged = await d.buildCommand(LONG_SCRIPT)
    assert.ok(staged.command.startsWith(PS_PREFIX), `unexpected staged command: ${staged.command.slice(0, 120)}`)
    assert.ok(/^[A-Za-z0-9+/=]+$/.test(staged.command.slice(PS_PREFIX.length)), "command line must be pure base64")
    const launcher = decodeEncodedCommand(staged.command)
    const quoted = `'${uploads[0].remotePath.replace(/'/g, "''")}'`
    assert.ok(launcher.includes(`try { & ${quoted} } catch {`), launcher)
    assert.ok(launcher.trimEnd().endsWith("if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }"))
    assert.ok(!/\nexit 0\s*$/.test(launcher), "launcher must not end with `exit 0`")
  }
})

await check("windows buildCommand: staging falls back to tempDirFallbacks when the upload fails", async () => {
  const tried = []
  const deps = {
    async upload(remotePath) {
      tried.push(remotePath)
      if (remotePath.startsWith("D:/Temp/")) throw new Error("No such file")
    },
    async unlink() {},
  }
  const d = createDialect("windows", { deps, tempDir: "D:/Temp", tempDirFallbacks: ["C:/Users/x/AppData/Local/Temp", "C:/Users/x"] })
  const staged = await d.buildCommand(LONG_SCRIPT)
  assert.equal(tried.length, 2)
  assert.ok(tried[1].startsWith("C:/Users/x/AppData/Local/Temp/oc-"), tried[1])
  assert.ok(staged.command.endsWith(`-File "${tried[1]}"`), staged.command)
})

await check("windows buildCommand: staging reports every failed dir", async () => {
  const deps = {
    async upload() {
      throw new Error("denied")
    },
    async unlink() {},
  }
  const d = createDialect("windows", { deps, tempDir: "D:/Temp", tempDirFallbacks: ["C:/Users/x"] })
  await assert.rejects(() => d.buildCommand(LONG_SCRIPT), /could not be staged in D:\/Temp, C:\/Users\/x: denied/)
})

await check("windows buildCommand: leading using/#requires are hoisted above the prelude, body stays verbatim", async () => {
  const script = "#requires -Version 5\nusing namespace System.Text\n\n$sb = [StringBuilder]::new()\n@'\nhere\n'@"
  const staged = await windows.buildCommand(script, { cwd: "C:/Users/x" })
  const text = decodeEncodedCommand(staged.command)
  assert.ok(text.startsWith("#requires -Version 5\nusing namespace System.Text\n\n$ProgressPreference="), text.slice(0, 120))
  // Here-string terminator still at column zero, body inside try.
  assert.ok(text.includes("try {\n  Set-Location -LiteralPath 'C:/Users/x' -ErrorAction Stop\n$sb = [StringBuilder]::new()\n@'\nhere\n'@\n} catch {"), text)
})

await check("windows buildCommand: no hoisting when using appears later in the script", async () => {
  const script = "Write-Output 1\nusing namespace X"
  const text = decodeEncodedCommand((await windows.buildCommand(script)).command)
  assert.ok(text.startsWith("$ProgressPreference="))
  assert.ok(text.includes("try {\nWrite-Output 1\nusing namespace X\n} catch {"))
})

await check("windows buildCommand: cleanup() swallows unlink errors", async () => {
  const deps = {
    async upload() {},
    async unlink() {
      throw new Error("permission denied")
    },
  }
  const d = createDialect("windows", { deps, tempDir: "C:/T" })
  const staged = await d.buildCommand(LONG_SCRIPT)
  await staged.cleanup() // must not reject
})

await check("windows buildCommand: staging without deps throws", async () => {
  const d = createDialect("windows", { tempDir: "C:/T" })
  await assert.rejects(
    () => d.buildCommand(LONG_SCRIPT),
    /requires both "deps" \(upload\/unlink\) and "tempDir"/
  )
})

await check("windows buildCommand: staging without tempDir throws", async () => {
  const { deps } = fakeDeps()
  const d = createDialect("windows", { deps })
  await assert.rejects(
    () => d.buildCommand(LONG_SCRIPT),
    /requires both "deps" \(upload\/unlink\) and "tempDir"/
  )
})

await check("windows decode: plain UTF-8 passthrough", () => {
  const text = "Get-ChildItem output\r\n中文文件名.txt\r\n"
  assert.equal(windows.decode(Buffer.from(text, "utf-8")), text)
})

await check("windows decode: detected code pages decode non-UTF-8 output (M8)", () => {
  // 0xD6 0xD0 0xCE 0xC4 == "中文" in CP936/GBK, invalid as UTF-8.
  const gbk = Buffer.from([0xd6, 0xd0, 0xce, 0xc4])
  assert.equal(createDialect("windows", { codePages: [936, 936] }).decode(gbk), "中文")
  // CP437 box drawing / umlauts: "Ä─ö" (0x8E 0xC4 0x94).
  const cp437 = Buffer.from([0x8e, 0xc4, 0x94])
  assert.equal(createDialect("windows", { codePages: [437, 1252] }).decode(cp437), "Ä─ö")
  // CP850 "ø" (0x9B) vs CP1252 "Grüße" (0xFC 0xDF).
  assert.equal(createDialect("windows", { codePages: [850] }).decode(Buffer.from([0x9b])), "ø")
  assert.equal(createDialect("windows", { codePages: [1252] }).decode(Buffer.from([0x47, 0x72, 0xfc, 0xdf, 0x65])), "Grüße")
  // Shift-JIS "日本" (0x93 0xFA 0x96 0x7B).
  assert.equal(createDialect("windows", { codePages: [932] }).decode(Buffer.from([0x93, 0xfa, 0x96, 0x7b])), "日本")
})

await check("windows decode: no unconditional gb18030 reinterpretation of Western bytes", () => {
  // "Grüße" in CP1252: must not turn into CJK without a CJK code page.
  const buf = Buffer.from([0x47, 0x72, 0xfc, 0xdf, 0x65])
  const text = windows.decode(buf)
  assert.ok(!/[\u4e00-\u9fff]/.test(text), `unexpected CJK: ${text}`)
  assert.ok(text.startsWith("Gr") && text.endsWith("e"))
  // An invalid multi-byte candidate falls through to the next code page.
  assert.equal(createDialect("windows", { codePages: [932, 1252] }).decode(Buffer.from([0x81])), "\u0081")
})

await check("windows decode: CLIXML block on stderr becomes its plain error text", () => {
  const clixml =
    '#< CLIXML\r\n<Objs Version="1.1.0.1" xmlns="http://schemas.microsoft.com/powershell/2004/04">' +
    '<S S="Error">boom &lt;x&gt; &amp; y_x000D__x000A_</S></Objs>\r\n'
  assert.equal(windows.decode(Buffer.from(clixml, "utf-8"), "stderr"), "boom <x> & y\r\n")
  // Callers that do not pass the stream get the same banner-gated scrub.
  assert.equal(windows.decode(Buffer.from(clixml, "utf-8")), "boom <x> & y\r\n")
})

await check("windows decode: progress records are dropped, warnings kept", () => {
  const clixml =
    '#< CLIXML\n<Objs Version="1.1.0.1"><Obj S="progress" RefId="0"><TN RefId="0"><T>System.Management.Automation.PSCustomObject</T></TN>' +
    '<MS><I64 N="SourceId">1</I64></MS></Obj><S S="warning">careful_x000A_</S></Objs>'
  assert.equal(windows.decode(Buffer.from(clixml, "utf-8"), "stderr"), "WARNING: careful\n")
})

await check("windows decode: CLIXML after real stderr keeps the real text", () => {
  const mixed =
    "real line\r\n" +
    '#< CLIXML\r\n<Objs Version="1.1.0.1"><S S="Error">boom_x000D__x000A_</S></Objs>\r\ntrailing\r\n'
  assert.equal(windows.decode(Buffer.from(mixed, "utf-8"), "stderr"), "real line\r\nboom\r\ntrailing\r\n")
})

await check("windows decode: truncated CLIXML keeps complete records only", () => {
  const cut = '#< CLIXML\n<Objs Version="1.1.0.1"><S S="Error">one_x000A_</S><S S="Err'
  assert.equal(windows.decode(Buffer.from(cut, "utf-8"), "stderr"), "one\n")
})

await check("windows decode: stdout is never scrubbed; text without a banner is untouched", () => {
  const xml = '<Objs Version="1.1.0.1"><S S="Error">x</S></Objs> a_x000D__x000A_b\n'
  assert.equal(windows.decode(Buffer.from(xml, "utf-8"), "stderr"), xml)
  const withBanner = '#< CLIXML\n<Objs><S S="Error">x</S></Objs>'
  assert.equal(windows.decode(Buffer.from(withBanner, "utf-8"), "stdout"), withBanner)
})

// ===========================================================================
// factory dispatch
// ===========================================================================
await check("createDialect dispatches on kind", () => {
  assert.equal(createDialect("posix").id, "posix-sh")
  assert.equal(createDialect("windows").id, "windows-powershell")
  assert.equal(createDialect("windows").promptHint().length > 0, true)
  assert.equal(createDialect("posix").promptHint(), "")
})

await check("splitHoistable: CRLF scripts and comments before using", () => {
  const { hoisted, body } = splitHoistable("# hi\r\nusing namespace X\r\nWrite-Output 1\r\n")
  assert.deepEqual(hoisted, ["# hi\r", "using namespace X\r"])
  assert.equal(body, "Write-Output 1\r\n")
  assert.deepEqual(splitHoistable("<# block #>\nusing namespace X").hoisted, [])
})

// ===========================================================================
// summary
// ===========================================================================
console.log("")
console.log(`PASS=${pass} FAIL=${failures.length}`)
if (failures.length > 0) {
  console.error("RESULT: FAIL")
  for (const f of failures) console.error(`  - ${f.name}: ${f.message}`)
}
process.exit(failures.length ? 1 : 0)
