/**
 * test/dialect.ts — RemoteDialect conformance (no SSH needed).
 *
 * Covers the POSIX `cd -- <quoted> || exit $?` prelude (executed with the
 * local /bin/sh), login-shell handling, the validated PS 5.1 template,
 * `-EncodedCommand`, the stdin form for oversized scripts, code page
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
import { quotePs, splitHoistable } from "../dist/platform/dialect-windows.js"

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
const LONG_SCRIPT = "Write-Output 'padding line for the stdin path'\n".repeat(400)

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

await check("windows buildCommand: typographic single quotes (U+2018..U+201B) in cwd are doubled too", async () => {
  // PowerShell treats ‘ ’ ‚ ‛ exactly like ': undoubled they end the literal and inject code.
  const cwd = "C:/x\u2019+$(Remove-Item C:/important)+\u2018\u201A\u201B'"
  const expected = "Set-Location -LiteralPath 'C:/x\u2019\u2019+$(Remove-Item C:/important)+\u2018\u2018\u201A\u201A\u201B\u201B''' -ErrorAction Stop\n"
  const inline = decodeEncodedCommand((await windows.buildCommand("Get-Location", { cwd })).command)
  assert.ok(inline.includes(expected), inline)
  const long = await windows.buildCommand(LONG_SCRIPT, { cwd })
  assert.ok(Buffer.from(long.stdin!.trim(), "base64").toString("utf8").includes(expected))
  assert.equal(quotePs("a\u2018b"), "'a\u2018\u2018b'")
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

await check("windows buildCommand: long script goes over stdin to a fixed -EncodedCommand bootstrap (H6)", async () => {
  const { uploads, deps } = fakeDeps()
  // deps/tempDir are still accepted but nothing is staged on the remote disk.
  const d = createDialect("windows", { deps, tempDir: "C:/Users/x/AppData/Local/Temp" })
  const staged = await d.buildCommand(LONG_SCRIPT, { cwd: "C:/Users/x" })
  assert.equal(uploads.length, 0, "nothing may be uploaded")
  assert.equal(staged.cleanup, undefined)
  assert.ok(staged.command.startsWith(PS_PREFIX), staged.command.slice(0, 120))
  assert.ok(staged.command.length - PS_PREFIX.length <= ENCODED_COMMAND_MAX_LENGTH, "bootstrap fits the command line")
  assert.ok(!staged.command.includes("-File") && !/ -Command -/.test(staged.command), "no -File staging, no line-by-line -Command -")
  assert.equal(typeof staged.stdin, "string")
  // stdin carries base64(UTF-8(template)): ASCII-only, immune to the console code page.
  assert.match(staged.stdin, /^[A-Za-z0-9+/=]+\n$/)
  const template = Buffer.from(staged.stdin.trim(), "base64").toString("utf8")
  assert.ok(template.startsWith("$ProgressPreference='SilentlyContinue'\n"), template.slice(0, 80))
  assert.ok(template.includes("  Set-Location -LiteralPath 'C:/Users/x' -ErrorAction Stop\n"))
  assert.ok(template.includes(LONG_SCRIPT), "script body must be embedded verbatim (no indentation)")
  assert.ok(template.includes("[Console]::Error.WriteLine($_.Exception.Message)\n"), "plain-stderr catch kept")
  assert.ok(template.trimEnd().endsWith("if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }"), "exit code propagation kept")
  assert.ok(!template.includes("$PSCommandPath"), "no self-deleting staged file")
})

await check("windows buildCommand: stdin bootstrap parses the whole script at once and fails loudly on empty stdin", async () => {
  const staged = await windows.buildCommand(LONG_SCRIPT)
  const bootstrap = decodeEncodedCommand(staged.command)
  assert.ok(bootstrap.includes("$input"), "reads the redirected stdin pipeline")
  assert.ok(bootstrap.includes("[Convert]::FromBase64String("), bootstrap)
  assert.ok(bootstrap.includes("[Text.Encoding]::UTF8.GetString("), bootstrap)
  assert.ok(bootstrap.includes("[ScriptBlock]::Create("), "parsed in one piece, not line by line")
  assert.ok(/\nexit 1\n|  exit 1\n/.test(bootstrap), "empty stdin / parse errors exit non-zero")
  assert.ok(bootstrap.includes("expected the PowerShell script on stdin"))
  // Dot-sourced at top level so `exit N` in the template ends the process with N,
  // and no trailing `exit 0` (it would discard unflushed output on PS 5.1).
  assert.ok(bootstrap.trimEnd().endsWith(". $__ocScript"), bootstrap)
  assert.ok(!/\nexit 0\s*$/.test(bootstrap))
  // A pwsh dialect bootstraps with pwsh.exe.
  const pwsh = await createDialect("windows", { pwsh: true }).buildCommand(LONG_SCRIPT)
  assert.ok(pwsh.command.startsWith(PWSH_PREFIX))
})

await check("windows buildCommand: stdin payload keeps non-ASCII and hoisted using/#requires", async () => {
  const script = "using namespace System.Text\n" + "Write-Output '中文 ünïcode'\n".repeat(400)
  const staged = await windows.buildCommand(script)
  assert.ok(staged.stdin, "expected the stdin form")
  const template = Buffer.from(staged.stdin!, "base64").toString("utf8")
  assert.ok(template.startsWith("using namespace System.Text\n$ProgressPreference="), template.slice(0, 80))
  assert.ok(template.includes("Write-Output '中文 ünïcode'\n"))
})

await check("windows buildCommand: short script has no stdin", async () => {
  const staged = await windows.buildCommand("Write-Output hi")
  assert.equal(staged.stdin, undefined)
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
