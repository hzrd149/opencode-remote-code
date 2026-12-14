import assert from "node:assert/strict"
import { RuntimeRouter } from "../dist/runtime-router.js"

const markers = new Set()
const router = new RuntimeRouter(async (id, remote) => { if (remote) markers.add(id); else markers.delete(id) })
let localCalls = 0
let closed = 0
const local = async () => { localCalls++; return "local" }
const remote = async () => "remote"
const open = async () => ({ close: async () => { closed++ } })
const before = router.snapshot()
await router.connect("remote", open)
assert.equal(await router.route(before, "local", local, remote), "local")
await assert.rejects(router.route(before, "remote", local, remote), /Target changed/)
const connected = router.snapshot()
assert.equal(await router.route(connected, "remote", local, remote), "remote")
await assert.rejects(router.route(connected, "remote", local, async () => { throw Error("SSH lost") }), /SSH lost/)
assert.equal(localCalls, 1)
await router.connect("second", open)
assert.equal(await router.route(connected, "remote", local, remote), "remote")
await router.disconnect("remote")
assert.equal(closed, 1)
assert(!markers.has("remote"))
await assert.rejects(router.route(connected, "remote", local, remote), /Target changed/)
assert.equal(await router.route(router.snapshot(), "remote", local, remote), "local")
await router.connect("remote", open)
await assert.rejects(router.route(connected, "remote", local, remote), /Target changed/)
assert.equal(await router.route(router.snapshot(), "remote", local, remote), "remote")

await assert.rejects(router.connect("failed", async () => { throw Error("unreachable") }), /unreachable/)
assert.equal(router.status("failed"), "failed")
await assert.rejects(router.route(router.snapshot(), "failed", local, remote), /Local execution is blocked/)
assert(markers.has("failed"))
const restored = new RuntimeRouter()
restored.restore("failed")
await assert.rejects(restored.route(restored.snapshot(), "failed", local, remote), /blocked/)

let release
const running = router.route(router.snapshot(), "local", () => new Promise(resolve => { release = resolve }), remote)
await assert.rejects(router.connect("local", open), /still running/)
release()
await running

let finishConnect
const pending = router.connect("pending", () => new Promise(resolve => { finishConnect = resolve }))
await Promise.resolve()
await assert.rejects(router.disconnect("pending"), /still pending/)
const closing = router.close()
finishConnect(await open())
await assert.rejects(pending, /cancelled/)
await closing
assert.equal(closed, 4)
await assert.rejects(router.route(connected, "local", local, remote), /unavailable/)
const deletion = new RuntimeRouter()
let deletedClosed = 0
await deletion.connect("deleted", async () => ({ close: async () => { deletedClosed++ } }))
const deletedSnapshot = deletion.snapshot()
await deletion.forget("deleted")
assert.equal(deletedClosed, 1)
await assert.rejects(deletion.route(deletedSnapshot, "deleted", local, remote), /Target changed/)
// forget() drops the entry instead of keeping it in memory forever.
assert.equal(deletion.status("deleted"), "local")
assert.equal(deletion.snapshot().has("deleted"), false)
assert.equal(await deletion.forget("never-seen"), false)
await deletion.close()

// C4: a disconnect in flight blocks the session and rejects a concurrent connect;
// the late disconnect can neither revert a newer state nor leak a new pool.
{
  const marks = new Map()
  const race = new RuntimeRouter(async (id, remote, meta) => { if (remote) marks.set(id, meta ?? true); else marks.delete(id) })
  let opened = 0, closedRace = 0, releaseClose
  await race.connect("s", async () => { opened++; return { close: () => new Promise(resolve => { releaseClose = () => { closedRace++; resolve() } }) } }, { host: "h", port: 22, user: "u" })
  assert.deepEqual(marks.get("s"), { host: "h", port: 22, user: "u" })
  const disconnecting = race.disconnect("s")
  await Promise.resolve()
  assert.equal(race.status("s"), "failed")
  assert.equal(race.busy("s"), true)
  await assert.rejects(race.route(race.snapshot(), "s", local, remote), /blocked/)
  await assert.rejects(race.connect("s", open), /in progress/)
  await assert.rejects(race.disconnect("s"), /in progress/)
  const closing = race.close()
  let closeDone = false
  closing.then(() => { closeDone = true })
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(closeDone, false, "close() must await an in-flight disconnect")
  releaseClose()
  assert.equal(await disconnecting, true)
  await closing
  assert.equal(opened, 1)
  assert.equal(closedRace, 1)
  assert(!marks.has("s"))
}

// A failing close() still completes the disconnect; a failing marker removal keeps it blocked.
{
  let failMark = false
  const fragile = new RuntimeRouter(async (_id, remote) => { if (!remote && failMark) throw Error("storage down") })
  await fragile.connect("a", async () => ({ close: async () => { throw Error("close failed") } }))
  assert.equal(await fragile.disconnect("a"), true)
  assert.equal(fragile.status("a"), "local")
  await fragile.connect("b", open)
  failMark = true
  await assert.rejects(fragile.disconnect("b"), /storage down/)
  assert.equal(fragile.status("b"), "failed")
  failMark = false
  await fragile.disconnect("b")
  assert.equal(fragile.status("b"), "local")
  assert.equal(await fragile.disconnect("never"), false)
  await fragile.close()
}

// C3 support: block() only affects idle local sessions and carries a reason; release() keeps the marker.
{
  const marks = new Set()
  const lineage = new RuntimeRouter(async (id, remote) => { if (remote) marks.add(id); else marks.delete(id) })
  await lineage.connect("parent", open)
  assert.equal(lineage.block("parent", "x"), false)
  assert.equal(lineage.block("fork", "forked from remote session parent"), true)
  await assert.rejects(lineage.route(lineage.snapshot(), "fork", local, remote), /forked from remote session parent.*blocked/)
  let releasedClosed = 0
  await lineage.connect("moved", async () => ({ close: async () => { releasedClosed++ } }))
  assert.equal(await lineage.release("moved", "session moved"), true)
  assert.equal(releasedClosed, 1)
  assert.equal(lineage.status("moved"), "failed")
  assert(marks.has("moved"), "release keeps the fail-closed marker")
  assert.equal(await lineage.release("unknown", "x"), false)
  // A connect cancelled by forget() while opening closes its own connection.
  let finish, cancelledClosed = 0
  const opening = lineage.connect("cancel", () => new Promise(resolve => { finish = resolve }))
  await Promise.resolve()
  const forgetting = lineage.forget("cancel")
  finish({ close: async () => { cancelledClosed++ } })
  await assert.rejects(opening, /cancelled/)
  assert.equal(await forgetting, true)
  assert.equal(cancelledClosed, 1)
  assert.equal(lineage.status("cancel"), "local")
  assert(!marks.has("cancel"))
  await lineage.close()
}
console.log("PASS runtime router: session isolation, failures, stale snapshots, serialized disconnect, active calls, restart markers, lineage blocks, cleanup")
