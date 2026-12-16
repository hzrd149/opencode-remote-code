/**
 * test/detect.ts — detectRemote() over a fake probe (no SSH needed).
 *
 * Covers platform classification (Win32-OpenSSH realpath shapes vs Cygwin/MSYS2),
 * the POSIX `$SHELL` probe, the Windows PowerShell probe (pwsh, %TEMP%, code
 * pages) with its fallbacks, and workdir resolution (`~`, relative, rejected
 * Windows shapes).
 *
 *   npm run build && npx tsx test/detect.ts      # exit 0 = all PASS
 */

import assert from "node:assert/strict"

import {
  detectRemote,
  isWindowsRealpath,
  POSIX_PROBE_COMMAND,
  WINDOWS_PROBE_COMMAND,
} from "../dist/platform/detect.js"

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

/** Fake probe: `realpath` answers `home`, `exec` answers from a command -> result map. */
function fakeProbe(home: string, answers: Record<string, { stdout: string; exitCode?: number } | Error> = {}) {
  const calls = []
  return {
    calls,
    probe: {
      async realpath() {
        return home
      },
      async exec(command: string) {
        calls.push(command)
        const a = answers[command]
        if (a === undefined) return { stdout: "", stderr: "not found", exitCode: 127 }
        if (a instanceof Error) throw a
        return { stdout: a.stdout, stderr: "", exitCode: a.exitCode ?? 0 }
      },
    },
  }
}

function decodeProbe(command: string) {
  const m = command.match(/-EncodedCommand (\S+)$/)
  assert.ok(m, command)
  return Buffer.from(m[1], "base64").toString("utf16le")
}

// ===========================================================================
// classification
// ===========================================================================
await check("isWindowsRealpath: Win32-OpenSSH shapes", () => {
  for (const p of ["/C:/Users/x", "/C:", "/c:/", "C:/Users/x", "C:\\Users\\x", "C:\\", "C:", "\\\\?\\C:\\Users"]) {
    assert.equal(isWindowsRealpath(p), true, p)
  }
})

await check("isWindowsRealpath: POSIX, Cygwin and MSYS2 shapes stay POSIX", () => {
  for (const p of ["/home/x", "/", "/c/Users/x", "/cygdrive/c/Users/x", "/C", "/Cx:/y", "//server/share"]) {
    assert.equal(isWindowsRealpath(p), false, p)
  }
})

// ===========================================================================
// POSIX
// ===========================================================================
await check("posix: $SHELL probe sets shell + loginShell, ignoring profile noise", async () => {
  const { probe, calls } = fakeProbe("/home/x/", {
    [POSIX_PROBE_COMMAND]: { stdout: "Welcome to box!\n/usr/bin/zsh\n" },
  })
  const d = await detectRemote(probe)
  assert.equal(d.kind, "posix")
  assert.equal(d.home, "/home/x", "trailing slash from realpath must be normalised")
  assert.equal(d.shell, "zsh")
  assert.equal(d.loginShell, "/usr/bin/zsh")
  assert.equal(d.tempDir, "/tmp")
  assert.deepEqual(d.tempDirFallbacks, [])
  assert.deepEqual(d.codePages, [])
  assert.deepEqual(calls, [POSIX_PROBE_COMMAND])
})

await check("posix: failed probe -> shell 'sh', no loginShell", async () => {
  const { probe } = fakeProbe("/home/x", { [POSIX_PROBE_COMMAND]: new Error("channel closed") })
  const d = await detectRemote(probe)
  assert.equal(d.shell, "sh")
  assert.equal(d.loginShell, undefined)
})

await check("posix: explicit options.shell wins", async () => {
  const { probe } = fakeProbe("/home/x", { [POSIX_PROBE_COMMAND]: { stdout: "/bin/sh\n" } })
  const d = await detectRemote(probe, { shell: "/bin/bash" })
  assert.equal(d.shell, "/bin/bash")
  assert.equal(d.loginShell, "/bin/sh")
})

await check("posix workdir: ~, ~/x, relative and absolute", async () => {
  const { probe } = fakeProbe("/home/x")
  assert.equal((await detectRemote(probe, { workdir: "~" })).workdir, "/home/x")
  assert.equal((await detectRemote(probe, { workdir: "~/proj/" })).workdir, "/home/x/proj")
  assert.equal((await detectRemote(probe, { workdir: "proj" })).workdir, "/home/x/proj")
  assert.equal((await detectRemote(probe, { workdir: "/srv/app" })).workdir, "/srv/app")
})

// ===========================================================================
// WINDOWS
// ===========================================================================
await check("windows: probe is an -EncodedCommand script asking for pwsh, TEMP and code pages", () => {
  assert.ok(WINDOWS_PROBE_COMMAND.startsWith("powershell.exe "), WINDOWS_PROBE_COMMAND.slice(0, 60))
  const script = decodeProbe(WINDOWS_PROBE_COMMAND)
  for (const needle of ["pwsh.exe", "$env:TEMP", "OEMCP", "ACP", "[Console]::OutputEncoding=[Text.Encoding]::UTF8"]) {
    assert.ok(script.includes(needle), `probe lacks ${needle}`)
  }
  assert.ok(!/\bexit\b/.test(script), "probe must not end with exit (PS 5.1 output flush)")
})

await check("windows: probe results -> tempDir = %TEMP%, fallbacks, code pages, pwsh", async () => {
  const { probe, calls } = fakeProbe("/C:/Users/x", {
    [WINDOWS_PROBE_COMMAND]: {
      stdout: "pwsh=C:\\Program Files\\PowerShell\\7\\pwsh.exe\r\ntemp=C:\\Users\\X~1\\AppData\\Local\\Temp\r\noemcp=437\r\nacp=1252\r\n",
    },
  })
  const d = await detectRemote(probe)
  assert.equal(d.kind, "windows")
  assert.equal(d.home, "C:/Users/x")
  assert.equal(d.pwshAvailable, true)
  assert.equal(d.shell, "pwsh.exe")
  assert.equal(d.tempDir, "C:/Users/X~1/AppData/Local/Temp")
  assert.deepEqual(d.tempDirFallbacks, ["C:/Users/x/AppData/Local/Temp", "C:/Users/x"])
  assert.deepEqual(d.codePages, [437, 1252])
  assert.deepEqual(calls, [WINDOWS_PROBE_COMMAND], "no where.exe fallback when the probe answered")
})

await check("windows: same OEM/ANSI page listed once; profile temp not duplicated", async () => {
  const { probe } = fakeProbe("/C:/Users/x", {
    [WINDOWS_PROBE_COMMAND]: { stdout: "pwsh=\ntemp=C:\\Users\\x\\AppData\\Local\\Temp\noemcp=936\nacp=936\n" },
  })
  const d = await detectRemote(probe)
  assert.equal(d.pwshAvailable, false)
  assert.equal(d.shell, "powershell.exe")
  assert.deepEqual(d.codePages, [936])
  assert.equal(d.tempDir, "C:/Users/x/AppData/Local/Temp")
  assert.deepEqual(d.tempDirFallbacks, ["C:/Users/x"])
})

await check("windows: failed probe -> where.exe fallback, profile temp default", async () => {
  const { probe, calls } = fakeProbe("/C:/Users/x", {
    "where.exe pwsh": { stdout: "C:\\pwsh\\pwsh.exe\r\n" },
  })
  const d = await detectRemote(probe)
  assert.deepEqual(calls, [WINDOWS_PROBE_COMMAND, "where.exe pwsh"])
  assert.equal(d.pwshAvailable, true)
  assert.equal(d.tempDir, "C:/Users/x/AppData/Local/Temp")
  assert.deepEqual(d.tempDirFallbacks, ["C:/Users/x"])
  assert.deepEqual(d.codePages, [])
})

await check("windows: bare drive-root realpath (C:\\) is Windows", async () => {
  const { probe } = fakeProbe("C:\\")
  const d = await detectRemote(probe)
  assert.equal(d.kind, "windows")
  assert.equal(d.home, "C:/")
})

await check("windows workdir: ~ expansion and relative paths", async () => {
  const { probe } = fakeProbe("/C:/Users/x")
  assert.equal((await detectRemote(probe, { workdir: "~\\proj" })).workdir, "C:/Users/x/proj")
  assert.equal((await detectRemote(probe, { workdir: "src\\app" })).workdir, "C:/Users/x/src/app")
  assert.equal((await detectRemote(probe, { workdir: "d:\\work" })).workdir, "D:/work")
})

await check("windows workdir: drive-relative, bare drive, drive-less and share-less UNC are rejected", async () => {
  const { probe } = fakeProbe("/C:/Users/x")
  for (const w of ["C:foo", "C:", "/Users/x", "\\Users\\x", "//server", "\\\\server\\"]) {
    await assert.rejects(() => detectRemote(probe, { workdir: w }), /^Error: workdir: path ".*" is not usable on a Windows remote/, w)
  }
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
