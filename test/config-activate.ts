/**
 * Suite: `activateIn` scoping + the 3.0.1 default changes.
 *
 * `npx tsx test/config-activate.ts` — exit 0 = all PASS.
 *
 * Why this exists: the seven tools are NAME OVERRIDES, so an active plugin means
 * the session has no local file access at all. `activateIn` is the escape hatch —
 * one global config, remote tools only where the user asked for them. A bug here
 * is silent (the plugin just replaces the local tools everywhere), so the
 * boundary cases are spelled out.
 */
import assert from "node:assert/strict"
import os from "node:os"
import path from "node:path"

import {
  DEFAULT_POOL,
  describeRemoteConfig,
  isWithinActivateIn,
  loadConfig as loadUserConfig,
  resolveActivateIn,
} from "../dist/config.js"
import { DEFAULT_IGNORE, DEFAULT_TOOL_LIMITS, resolveIgnore } from "../dist/limits.js"

/** Never read the developer's ~/.ssh/config; an explicit sshConfig still wins. */
const loadConfig = (options?: Record<string, unknown>) => loadUserConfig(options && { sshConfig: false, ...options })

let pass = 0
let fail = 0
const failures = []

async function check(name: string, fn: () => void | Promise<void>) {
  try {
    await fn()
    pass += 1
    console.log(`PASS ${name}`)
  } catch (error) {
    fail += 1
    failures.push(`${name}: ${error.message}`)
    console.log(`FAIL ${name}\n     ${error.message}`)
  }
}

const { hostname } = os
const isWin = process.platform === "win32"
const sessions = isWin ? "C:/Users/WIN11/.opencode/remote-sessions" : `${os.homedir()}/.opencode/remote-sessions`

const base = { ssh: "ssh -p 2222 zxk@127.0.0.1" }

/* ------------------------------- parsing -------------------------------- */

await check("resolveActivateIn: absent -> empty (always active)", () => {
  assert.deepEqual(resolveActivateIn(undefined), [])
  assert.deepEqual(resolveActivateIn(null), [])
  assert.deepEqual(resolveActivateIn([]), [])
})

await check("resolveActivateIn: single string is accepted", () => {
  const out = resolveActivateIn(sessions)
  assert.equal(out.length, 1)
  assert.equal(out[0], path.resolve(sessions))
})

await check("resolveActivateIn: trailing separator is stripped", () => {
  const out = resolveActivateIn([sessions + "/", sessions + path.sep])
  assert.deepEqual(out, [path.resolve(sessions), path.resolve(sessions)])
  assert.ok(!out[0].endsWith("/") && !out[0].endsWith("\\"))
})

await check("resolveActivateIn: ~ is expanded", () => {
  const out = resolveActivateIn("~/.opencode/remote-sessions")
  assert.equal(out[0], path.join(os.homedir(), ".opencode", "remote-sessions"))
})

await check("resolveActivateIn: malformed input is rejected, never widened to everywhere", () => {
  for (const raw of ["", "   ", [""], ["   "], [42], [null], [sessions, 42], 42, true, { dir: sessions }]) {
    assert.throws(() => resolveActivateIn(raw), /activateIn/, JSON.stringify(raw))
  }
  assert.throws(() => loadConfig({ ...base, activateIn: "" }), /activateIn/)
})

await check("resolveActivateIn: roots keep their separator", () => {
  assert.deepEqual(resolveActivateIn("/"), [path.resolve("/")])
  if (isWin) {
    assert.deepEqual(resolveActivateIn("C:\\"), ["C:\\"])
    assert.equal(isWithinActivateIn(["C:\\"], "C:\\Users\\x"), true)
    assert.equal(isWithinActivateIn(["C:/"], "D:/x"), false)
  } else {
    assert.equal(isWithinActivateIn(["/"], "/srv/x"), true)
  }
})

/* ------------------------------ matching -------------------------------- */

await check("isWithinActivateIn: exact match", () => {
  assert.equal(isWithinActivateIn([sessions], sessions), true)
})

await check("isWithinActivateIn: nested session directory", () => {
  assert.equal(isWithinActivateIn([sessions], `${sessions}/frp-use.com_C_Users_x_proj`), true)
})

await check("isWithinActivateIn: sibling with a shared name prefix is NOT inside", () => {
  // The classic boundary bug: `/a/remote-sessions-archive` must not match
  // `/a/remote-sessions`.
  assert.equal(isWithinActivateIn([sessions], `${sessions}-archive`), false)
  assert.equal(isWithinActivateIn([sessions], `${sessions}-archive/x`), false)
})

await check("isWithinActivateIn: parent / unrelated directory is NOT inside", () => {
  assert.equal(isWithinActivateIn([sessions], path.dirname(sessions)), false)
  assert.equal(isWithinActivateIn([sessions], os.homedir()), false)
  assert.equal(isWithinActivateIn([sessions], path.join(os.tmpdir(), "elsewhere")), false)
})

await check("isWithinActivateIn: separators follow the local host", () => {
  const slashed = sessions.replaceAll("\\", "/")
  const backslashed = sessions.replaceAll("/", "\\")
  assert.equal(isWithinActivateIn([slashed], `${slashed}/a`), true)
  // Backslashes are literal filename characters on POSIX, not separators.
  assert.equal(isWithinActivateIn([backslashed], `${slashed}/a`), isWin)
})

await check("isWithinActivateIn: case-insensitive on Windows only", () => {
  const upper = sessions.toUpperCase()
  if (isWin) assert.equal(isWithinActivateIn([sessions], upper), true)
  else assert.equal(isWithinActivateIn([sessions], upper), false)
})

await check("isWithinActivateIn: extended-length prefix is tolerated", () => {
  if (!isWin) return
  assert.equal(isWithinActivateIn([sessions], `\\\\?\\${sessions.replaceAll("/", "\\")}\\x`), true)
})

await check("isWithinActivateIn: missing directory is outside (never guess)", () => {
  assert.equal(isWithinActivateIn([sessions], undefined), false)
  assert.equal(isWithinActivateIn([sessions], ""), false)
  assert.equal(isWithinActivateIn([sessions], "   "), false)
})

await check("isWithinActivateIn: empty roots -> every directory is outside", () => {
  // The caller skips the check entirely when the list is empty; the helper itself
  // must never claim "inside" for it.
  assert.equal(isWithinActivateIn([], sessions), false)
})

await check("isWithinActivateIn: a child named ..foo is inside", () => {
  assert.equal(isWithinActivateIn([sessions], `${sessions}/..foo`), true)
  assert.equal(isWithinActivateIn([sessions], `${sessions}/..`), false)
})

await check("isWithinActivateIn: symlinked roots and directories are resolved", async () => {
  if (isWin) return
  const fs = await import("node:fs/promises")
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "activate-"))
  try {
    await fs.mkdir(path.join(dir, "real", "child"), { recursive: true })
    await fs.symlink(path.join(dir, "real"), path.join(dir, "link"))
    assert.equal(isWithinActivateIn([path.join(dir, "link")], path.join(dir, "real", "child")), true)
    assert.equal(isWithinActivateIn([path.join(dir, "real")], path.join(dir, "link", "child")), true)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

/* ------------------------------ config ---------------------------------- */


await check("loadConfig: activateIn defaults to []", () => {
  const config = loadConfig({ ...base })
  assert.deepEqual(config.activateIn, [])
})

await check("loadConfig: activateIn accepts a string and an array", () => {
  const one = loadConfig({ ...base, activateIn: sessions })
  assert.deepEqual(one.activateIn, [path.resolve(sessions)])

  const many = loadConfig({ ...base, activateIn: [sessions, path.join(os.tmpdir(), "x")] })
  assert.equal(many.activateIn.length, 2)
})

await check("loadConfig: kebab-case alias works", () => {
  const config = loadConfig({ ...base, "activate-in": sessions })
  assert.deepEqual(config.activateIn, [path.resolve(sessions)])
})

await check("describeRemoteConfig: reports the scope, never the password", () => {
  const always = describeRemoteConfig(loadConfig({ ...base }))
  assert.match(always, /scope=always/)

  const scoped = describeRemoteConfig(
    loadConfig({ ...base, password: "hunter2", activateIn: sessions })
  )
  assert.match(scoped, /scope=/)
  assert.ok(!scoped.includes("hunter2"))
})

/* --------------------------- secret redaction --------------------------- */

await check("ssh URL passwords never reach an error message, even when the URL is malformed", () => {
  for (const ssh of ["ssh://alice:hunter2@host", "ssh://alice:hunter2@[bad", "ssh://alice:hunter2@host:99999"]) {
    try {
      loadConfig({ ssh })
      assert.fail(`expected an error for ${ssh}`)
    } catch (error) {
      assert.ok(!error.message.includes("hunter2"), error.message)
      assert.match(error.message, /passwords in the ssh URL/)
    }
  }
  assert.throws(() => loadConfig({ ssh: "ssh 'ssh://a:hunter2@h" }), (error: Error) => !error.message.includes("hunter2"))
})

await check("ssh URL IPv6 hosts drop their brackets", () => {
  const config = loadConfig({ ssh: "ssh://alice@[::1]:2222" })
  assert.equal(config.host, "::1")
  assert.equal(config.port, 2222)
})

await check("identity conflicts do not echo key paths", () => {
  try {
    loadConfig({ ssh: "ssh -i /secret/one user@h", key: "/secret/two" })
    assert.fail("expected conflict")
  } catch (error) {
    assert.match(error.message, /identity file/)
    assert.ok(!error.message.includes("/secret/"), error.message)
  }
})

await check("passwords are used verbatim (not trimmed)", () => {
  assert.equal(loadConfig({ host: "h", password: " pass word " }).password, " pass word ")
})

await check("redactSecrets removes passwords, key paths and URL userinfo", async () => {
  const { redactSecrets } = await import("../dist/config.js")
  const text = redactSecrets(
    `ENOENT: open '${os.homedir()}/.ssh/id_test' (~/.ssh/id_test) pw=s3cret ssh://bob:pw@host`,
    { key: "~/.ssh/id_test", password: "s3cret" }
  )
  assert.ok(!text.includes("id_test") && !text.includes("s3cret") && !text.includes("bob:pw@"), text)
  assert.match(text, /<key file>/)
  assert.match(text, /<password>/)
})

await check("redactSecrets matches key paths spelled with either separator", async () => {
  const { redactSecrets } = await import("../dist/config.js")
  const text = redactSecrets("open 'C:\\Users\\me/.ssh/id_x' and C:\\Users\\me\\.ssh\\id_x and C:/Users/me/.ssh/id_x",
    { key: "C:/Users/me/.ssh/id_x" })
  assert.ok(!text.includes("id_x"), text)
  assert.equal(text.match(/<key file>/g)?.length, 3, text)
})

await check("remoteAgentsMd defaults on and can be disabled", () => {
  assert.equal(loadConfig({ ...base }).remoteAgentsMd, true)
  assert.equal(loadConfig({ ...base, remoteAgentsMd: false }).remoteAgentsMd, false)
  assert.throws(() => loadConfig({ ...base, remoteAgentsMd: "maybe" }), /remoteAgentsMd/)
})

/* ------------------------- changed 3.0.1 defaults ------------------------ */

await check("DEFAULT_POOL.file is 4 (walk issues up to 8 concurrent readdirs)", () => {
  assert.equal(DEFAULT_POOL.file, 4)
  const config = loadConfig({ ...base })
  assert.equal(config.pool.file, 4)
  assert.equal(config.pool.command, 3)
})

await check("pool option still overrides the defaults", () => {
  const config = loadConfig({ ...base, pool: { file: 2 } })
  assert.equal(config.pool.file, 2)
})

await check("walk/search time budget is 45 s", () => {
  assert.equal(DEFAULT_TOOL_LIMITS.searchMillis, 45_000)
  const config = loadConfig({ ...base })
  assert.equal(config.limits.searchMillis, 45_000)
})

await check("limits option still overrides the budget", () => {
  const config = loadConfig({ ...base, limits: { searchMillis: 5000 } })
  assert.equal(config.limits.searchMillis, 5000)
})

await check("ignore list covers volume-root noise", () => {
  for (const name of ["$RECYCLE.BIN", "System Volume Information", "Windows.old", ".pnpm-store", ".Trash"]) {
    assert.ok(DEFAULT_IGNORE.includes(name), `${name} missing from DEFAULT_IGNORE`)
  }
  // Plain entries extend the defaults ("!name" / "!*" remove them).
  const extended = resolveIgnore(["custom-noise"])
  assert.ok(extended.includes("custom-noise"))
  assert.ok(extended.includes("node_modules"))
  assert.ok(extended.includes("$RECYCLE.BIN"))
})

await check("the walk ignore list matches the tool ignore list", async () => {
  const { DEFAULT_WALK_IGNORE } = await import("../dist/remote/walk.js")
  for (const name of ["$RECYCLE.BIN", "System Volume Information", ".pnpm-store"]) {
    assert.ok(DEFAULT_WALK_IGNORE.includes(name), `${name} missing from DEFAULT_WALK_IGNORE`)
  }
})

await check("search budget constants agree between limits.ts and search.ts", async () => {
  const { SEARCH_DEFAULTS } = await import("../dist/remote/search.js")
  const { WALK_DEFAULTS } = await import("../dist/remote/walk.js")
  assert.equal(SEARCH_DEFAULTS.maxMillis, DEFAULT_TOOL_LIMITS.searchMillis)
  assert.equal(WALK_DEFAULTS.maxMillis, DEFAULT_TOOL_LIMITS.searchMillis)
})

console.log(`\ntotal: PASS=${pass} FAIL=${fail}`)
if (fail > 0) {
  console.log("\nfailures:")
  for (const failure of failures) console.log(`  - ${failure}`)
}
console.log(fail === 0 ? "RESULT: PASS" : "RESULT: FAIL")
process.exit(fail === 0 ? 0 : 1)
