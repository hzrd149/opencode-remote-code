/** What the TUI sidebar/footer say for each status, and how they poll for it. */
import assert from "node:assert/strict"
import { createStatusSource, describe, type StatusView } from "../dist/tui-status.js"
import type { StatusSnapshot } from "../dist/status-rpc.js"

const target = { host: "10.0.0.1", alias: "server", port: 22, user: "alice", workdir: "/srv/project", platform: "posix" }
const connected: StatusSnapshot = { mode: "runtime", phase: "connected", tools: "remote", target, link: { state: "up" } }
const local: StatusSnapshot = { mode: "runtime", phase: "local", tools: "local" }

assert.equal(describe(local), undefined)
assert.deepEqual(describe(connected), { tone: "success", title: "● Connected", details: ["alice@server:22", "/srv/project", "posix"], footer: "● alice@server" })
assert.equal(describe({ ...connected, target: { host: "::1", port: 2222, user: "a" } })!.footer, "● a@[::1]:2222")
assert.equal(describe({ ...connected, phase: "connecting", tools: "blocked" })!.footer, "◌ connecting server")
const retry = describe({ ...connected, link: { state: "reconnecting", attempt: 2, maxAttempts: 3, error: "read\n ECONNRESET\u001b[31m" } })!
assert.equal(retry.title, "↻ Reconnecting (attempt 2 of 3)")
assert.equal(retry.error, "read ECONNRESET [31m", "control characters never reach the terminal")
assert.equal(retry.footer, "↻ reconnecting server")
const lost = describe({ ...connected, link: { state: "down", error: "x".repeat(500) } })!
assert.equal(lost.tone, "error")
assert.equal(lost.footer, "✗ lost server")
assert.equal(lost.error!.length, 160)
const blocked = describe({ mode: "runtime", phase: "failed", tools: "blocked", target, reason: "auth failed" })!
assert.equal(blocked.title, "✗ Not connected, tools blocked")
assert.equal(blocked.error, "auth failed")
assert.match(blocked.hint!, /\/remote reconnect/)
assert.doesNotMatch(describe({ mode: "runtime", phase: "failed", tools: "blocked" })!.hint!, /reconnect/)
const fixed = describe({ mode: "fixed", phase: "failed", tools: "local", target, reason: "refused" })!
assert.match(fixed.title, /tools are LOCAL/)
assert.equal(fixed.hint, undefined, "/remote does not exist in fixed mode")
assert.deepEqual(describe({ ...connected, readOnly: true, sharedWith: "ses_p" })!.details.slice(-2), ["read-only", "shared with parent session"])
console.log("PASS status text: every state, alias/port/IPv6, truncation, control characters")

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
{
  let calls = 0, active = 0, peak = 0
  let answer: () => Promise<StatusSnapshot> = async () => local
  const source = createStatusSource(async () => {
    calls++; active++; peak = Math.max(peak, active)
    try { return await answer() } finally { active-- }
  }, { interval: 10, timeout: 100 })
  const seen: (StatusView | undefined)[] = [], footer: (StatusView | undefined)[] = []
  const offA = source.subscribe("s", view => seen.push(view))
  const offB = source.subscribe("s", view => footer.push(view))
  assert.equal(calls, 1, "sidebar and footer share one poll")

  answer = async () => { throw new Error("rpc.unavailable") }
  await sleep(50)
  assert.equal(seen.at(-1), undefined, "a dormant plugin stays hidden")
  answer = async () => { await sleep(30); return connected }
  await sleep(150)
  assert.equal(seen.at(-1)?.title, "● Connected")
  assert.equal(footer.at(-1)?.title, "● Connected")
  assert.equal(peak, 1, "slow polls never overlap")
  answer = () => new Promise(() => {})
  await sleep(300)
  assert.match(seen.at(-1)!.title, /unavailable/, "a hung service must not leave a stale Connected")
  offA()
  active = 0
  answer = async () => connected
  await sleep(200)
  assert.equal(footer.at(-1)?.title, "● Connected", "recovers by itself, for the remaining subscriber")
  offB()
  const stopped = calls
  await sleep(60)
  assert.equal(calls, stopped, "polling stops with the last subscriber")
  source.subscribe("s", () => {})
  source.dispose()
  const disposed = calls
  await sleep(60)
  assert.equal(calls, disposed, "dispose stops everything")
}
console.log("PASS status polling: shared, never overlapping, timeout, recovery, stop")
