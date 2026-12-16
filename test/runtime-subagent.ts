/**
 * Agent-initiated remote debugging against a fake V2 plugin context and a fake
 * backend (no SSH, no host): remote_subagent permission/lifecycle, read-only
 * children, abort -> interrupt, cleanup on failure, native subagent children
 * sharing the parent's connection, remote_connect/disconnect/status tools,
 * /remote reconnect and the silent /remote wake.
 *
 *   npx tsx test/runtime-subagent.ts   # after `pnpm run build`
 */
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { setupRuntime } from "../dist/runtime.js"
import { READ_ONLY_RULES, finalAssistantText, parseSubagentInput } from "../dist/remote-tools.js"

const NAMES = ["shell", "glob", "grep", "read", "write", "edit", "patch"]
const directory = path.join(os.tmpdir(), "remote-code-runtime-subagent")
// Auth preflight needs a real socket (a named pipe on Windows, where a Unix
// socket in the temp directory is refused); the fake backend never uses it.
const socketDir = await fs.mkdtemp(path.join(os.tmpdir(), "rc-agent-"))
const agentSocket = process.platform === "win32" ? `\\\\.\\pipe\\rc-agent-${process.pid}` : path.join(socketDir, "a.sock")
const agent = net.createServer().listen(agentSocket)
await new Promise(resolve => agent.once("listening", resolve))

type Tool = { execute: (input: unknown, call: unknown) => Promise<unknown> }
type Log = string[]

function fakeBackend(log: Log, config: { host: string; port: number; user: string; workdir?: string; password?: string }) {
  const name = `${config.user}@${config.host}:${config.port}`
  log.push(`open ${name}${config.password ? " with-password" : ""}`)
  return {
    tools: NAMES.map(tool => ({ name: tool, description: `remote ${tool}`, execute: async () => ({ content: `REMOTE ${tool} on ${name}` }) })),
    context: async () => {},
    close: async () => { log.push(`close ${name}`) },
    workdir: config.workdir ?? "/home/" + config.user, platform: "posix" as const,
    host: config.host, port: config.port, user: config.user,
  }
}

function fakeContext(options: Record<string, unknown> = { runtime: true, agentSocket }) {
  const log: Log = []
  const storage = new Map<string, unknown>()
  const sessions = new Map<string, Record<string, unknown>>()
  const hooks = new Map<string, (event: unknown) => unknown>()
  const toolHooks = new Map<string, (event: unknown) => unknown>()
  const synthetic: { sessionID: string; text: string }[] = []
  const asserted: Record<string, unknown>[] = []
  const transforms: ((editor: unknown) => void)[] = []
  let tools = new Map<string, Tool>()
  let command: { execute: (input: unknown) => Promise<void> } | undefined
  let nextID = 0
  /** Behaviour of a child session's run, set per test. */
  let run: (id: string) => Promise<void> = async () => {}
  let deny: string | undefined
  const reload = async () => {
    tools = new Map(NAMES.map(name => [name, { execute: async () => ({ content: `LOCAL ${name}`, output: {} }) }]))
    for (const transform of transforms) transform({
      get: (name: string) => tools.has(name) ? { ...tools.get(name)! } : undefined,
      update: (name: string, fn: (tool: unknown) => void) => fn(tools.get(name)),
      add: (tool: { name: string } & Tool) => { tools.set(tool.name, tool) },
    })
  }
  const ctx = {
    // A developer's ~/.ssh/config must not change test targets.
    options: { sshConfig: false, ...options },
    location: { directory },
    storage: {
      get: async (key: string) => storage.get(key),
      set: async (key: string, value: unknown) => { storage.set(key, value) },
      remove: async (key: string) => { storage.delete(key) },
      scan: async ({ prefix }: { prefix: string }) => ({
        entries: [...storage].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value })),
      }),
    },
    permission: {
      assert: async (input: Record<string, unknown>) => {
        asserted.push(input)
        log.push(`assert ${input.action}`)
        if (deny === input.action) throw new Error("permission denied")
      },
    },
    session: {
      get: async ({ sessionID }: { sessionID: string }) => {
        const value = sessions.get(sessionID)
        if (!value) throw new Error(`unknown session ${sessionID}`)
        return value
      },
      create: async (input: Record<string, unknown>) => {
        const id = `ses_child${++nextID}`
        sessions.set(id, { id, location: { directory }, ...input })
        log.push(`create ${id} parent=${input.parentID}`)
        return { id }
      },
      update: async (input: { sessionID: string; permissions?: unknown }) => {
        Object.assign(sessions.get(input.sessionID)!, { permissions: input.permissions })
      },
      remove: async ({ sessionID }: { sessionID: string }) => { log.push(`remove ${sessionID}`); sessions.delete(sessionID) },
      prompt: async ({ sessionID }: { sessionID: string }) => {
        log.push(`prompt ${sessionID}`)
        const session = sessions.get(sessionID)!
        session.running = run(sessionID)
        return {}
      },
      wait: async ({ sessionID }: { sessionID: string }) => { await sessions.get(sessionID)!.running; log.push(`idle ${sessionID}`) },
      interrupt: async ({ sessionID }: { sessionID: string }) => {
        log.push(`interrupt ${sessionID}`)
        ;(sessions.get(sessionID)!.stop as (() => void) | undefined)?.()
        return { interrupted: true }
      },
      context: async ({ sessionID }: { sessionID: string }) => (sessions.get(sessionID)!.messages ?? []) as unknown[],
      hook: async (name: string, callback: (event: unknown) => unknown) => {
        hooks.set(name, callback)
        return { dispose: async () => {} }
      },
      synthetic: async (input: { sessionID: string; text: string }) => { synthetic.push(input) },
    },
    tool: {
      transform: async (callback: (editor: unknown) => void) => { transforms.push(callback); await reload(); return { dispose: async () => {} } },
      hook: async (name: string, callback: (event: unknown) => unknown) => { toolHooks.set(name, callback); return { dispose: async () => {} } },
      reload,
      list: async () => [...tools.keys()],
    },
    rpc: { register: async () => ({ dispose: async () => {} }) },
    command: {
      transform: async (callback: (editor: unknown) => void) => {
        callback({ add: (definition: typeof command) => { command = definition } })
        return { dispose: async () => {} }
      },
    },
    event: {
      subscribe: ({ signal }: { signal: AbortSignal }) => ({
        async *[Symbol.asyncIterator]() {
          await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }))
        },
      }),
    },
  }
  const call = (sessionID: string, extra: Record<string, unknown> = {}) =>
    ({ sessionID, agent: "build", messageID: "msg_1", id: "call_1", signal: new AbortController().signal, ...extra })
  return {
    ctx, log, storage, sessions, hooks, toolHooks, synthetic, asserted,
    deps: { openBackend: async (_ctx: unknown, config: { host: string; port: number; user: string; workdir?: string }) => {
      if (config.host === "unreachable") throw new Error("connect ECONNREFUSED")
      return fakeBackend(log, config)
    } },
    tool: (name: string) => tools.get(name)!,
    exec: (name: string, input: unknown, sessionID: string, extra: Record<string, unknown> = {}) =>
      tools.get(name)!.execute(input, call(sessionID, extra)) as Promise<{ content: string; metadata?: Record<string, unknown> }>,
    command: (sessionID: string, text: string) => command!.execute({ sessionID, prompt: { text } }),
    setRun: (fn: typeof run) => { run = fn },
    setDeny: (action?: string) => { deny = action },
  }
}
const session = (id: string, extra: Record<string, unknown> = {}) => ({ id, location: { directory }, ...extra })
const reply = (text: string) => [{ type: "user", content: "x" }, { type: "assistant", content: [{ type: "reasoning", text: "hmm" }, { type: "text", text }] }]

// ---- input validation ----------------------------------------------------
assert.throws(() => parseSubagentInput({ host: "h", description: "d", prompt: "p", password: "x" }), /Passwords are never accepted/)
assert.throws(() => parseSubagentInput({ host: "h", description: "d", prompt: "p", passphrase: "x" }), /Passwords are never accepted/)
assert.throws(() => parseSubagentInput({ host: "h", prompt: "p" }), /description is required/)
assert.throws(() => parseSubagentInput({ host: "alice@h", description: "d", prompt: "p" }), /bare host/)
assert.throws(() => parseSubagentInput({ host: "h", description: "d", prompt: "p", bogus: 1 }), /Unknown field/)
assert.equal(finalAssistantText(reply("final")), "final")
assert.equal(finalAssistantText([{ type: "assistant", content: [{ type: "tool" }] }]), undefined)
console.log("PASS remote tool input: passwords refused, required fields, bare hosts, report extraction")

// ---- remote_subagent: permission, read-only, ordering, report, cleanup ----
{
  const fake = fakeContext()
  fake.sessions.set("ses_local", session("ses_local"))
  const cleanup = await setupRuntime(fake.ctx as never, fake.deps as never)
  try {
    fake.setRun(async id => {
      // The child's tools run remotely from its very first call.
      const read = await fake.exec("read", { path: "x" }, id)
      assert.match(read.content, /REMOTE read on alice@prod-1:2222/)
      await assert.rejects(fake.exec("edit", { path: "x" }, id), /read-only remote debug session/)
      fake.sessions.get(id)!.messages = reply("disk is full on /var")
    })
    const result = await fake.exec("remote_subagent",
      { host: "prod-1", user: "alice", port: 2222, workdir: "/srv/app", description: "check disk", prompt: "Why is it slow?" }, "ses_local")
    assert.match(result.content, /disk is full on \/var/)
    const child = result.metadata!.sessionID as string
    assert.match(result.content, new RegExp(child))
    assert.equal(result.metadata!.readOnly, true)

    const permission = fake.asserted.find(input => input.action === "remote_subagent")!
    assert.equal(permission.sessionID, "ses_local")
    assert.equal(permission.agent, "build")
    assert.deepEqual(permission.resources, ["alice@prod-1:2222:/srv/app"])
    // "Always" must match later requests, whose resource carries the workdir.
    assert.deepEqual(permission.save, ["alice@prod-1:2222:*"])
    assert.deepEqual(permission.source, { type: "tool", messageID: "msg_1", id: "call_1" })
    assert.equal((permission.metadata as Record<string, unknown>).readOnly, true)

    const created = fake.sessions.get(child)!
    assert.equal(created.parentID, "ses_local")
    assert.deepEqual(created.permissions, [...READ_ONLY_RULES])
    assert.ok((created.permissions as { action: string; effect: string }[]).some(rule => rule.action === "edit" && rule.effect === "deny"))
    assert.ok((created.permissions as { action: string; effect: string }[]).some(rule => rule.action === "shell" && rule.effect === "ask"))

    // assert -> create -> connect -> prompt -> idle -> close
    const order = fake.log.filter(line => /^(assert remote_subagent|create|open|prompt|idle|close)/.test(line))
    assert.deepEqual(order, ["assert remote_subagent", `create ${child} parent=ses_local`, "open alice@prod-1:2222",
      `prompt ${child}`, `idle ${child}`, "close alice@prod-1:2222"])
    // Finished child keeps its marker: never local, reconnectable.
    await assert.rejects(fake.exec("read", { path: "x" }, child), /remote_subagent run finished.*blocked/)
    assert.deepEqual(fake.storage.get(`runtime/session/${child}`), { host: "prod-1", port: 2222, user: "alice", workdir: "/srv/app" })
    // The caller stays local.
    assert.match((await fake.exec("read", { path: "x" }, "ses_local")).content, /LOCAL read/)

    // readOnly: false creates a child without the read-only rules.
    fake.setRun(async id => {
      assert.match((await fake.exec("edit", { path: "x" }, id)).content, /REMOTE edit/)
      fake.sessions.get(id)!.messages = reply("fixed")
    })
    const writable = await fake.exec("remote_subagent", { host: "dev", description: "fix", prompt: "fix it", readOnly: false }, "ses_local")
    assert.equal(fake.sessions.get(writable.metadata!.sessionID as string)!.permissions, undefined)
    assert.equal(writable.metadata!.readOnly, false)

    // Permission denied: nothing is created or opened.
    const before = fake.log.length
    fake.setDeny("remote_subagent")
    await assert.rejects(fake.exec("remote_subagent", { host: "prod-2", description: "d", prompt: "p" }, "ses_local"), /permission denied/)
    assert.equal(fake.log.slice(before).some(line => /^(create|open)/.test(line)), false)
    fake.setDeny()

    // Connect failure: never prompts or runs locally; the empty child is removed.
    const mark = fake.log.length
    await assert.rejects(fake.exec("remote_subagent", { host: "unreachable", description: "d", prompt: "p" }, "ses_local"),
      /could not connect to .*unreachable.*not started.*ECONNREFUSED/)
    const failed = fake.log.slice(mark)
    assert.equal(failed.some(line => line.startsWith("prompt")), false)
    assert.ok(failed.some(line => line.startsWith("remove ses_child")))
    assert.equal([...fake.storage.keys()].some(key => key.startsWith("runtime/readonly/") && key.endsWith(failed.find(l => l.startsWith("remove"))!.slice(7))), false)

    // A failing run still closes the connection.
    fake.setRun(async () => { throw new Error("model crashed") })
    const crashMark = fake.log.length
    await assert.rejects(fake.exec("remote_subagent", { host: "prod-3", description: "d", prompt: "p" }, "ses_local"), /model crashed/)
    assert.ok(fake.log.slice(crashMark).some(line => /^close .*prod-3/.test(line)))

    // Abort -> interrupt the child, then report the interruption.
    const controller = new AbortController()
    fake.setRun(id => new Promise<void>(resolve => {
      fake.sessions.get(id)!.stop = () => { fake.sessions.get(id)!.messages = reply("partial findings"); resolve() }
      controller.abort()
    }))
    await assert.rejects(fake.exec("remote_subagent", { host: "prod-4", description: "d", prompt: "p" }, "ses_local", { signal: controller.signal }),
      /interrupted.*partial findings/s)
    assert.ok(fake.log.some(line => /^interrupt ses_child/.test(line)))
    assert.ok(fake.log.some(line => /^close .*prod-4/.test(line)))
    // Already aborted: nothing starts.
    const aborted = new AbortController(); aborted.abort()
    await assert.rejects(fake.exec("remote_subagent", { host: "prod-5", description: "d", prompt: "p" }, "ses_local", { signal: aborted.signal }), /cancelled/)

    // Without a host, a local caller cannot delegate.
    await assert.rejects(fake.exec("remote_subagent", { description: "d", prompt: "p" }, "ses_local"), /needs a host/)
  } finally { await cleanup?.() }
}
console.log("PASS remote_subagent: permission assert, read-only child rules, connect-before-prompt, report, abort->interrupt, cleanup on failure")

// ---- remote_connect / status / disconnect / reconnect / wake ---------------
{
  const fake = fakeContext()
  fake.sessions.set("ses_a", session("ses_a"))
  const cleanup = await setupRuntime(fake.ctx as never, fake.deps as never)
  try {
    await assert.rejects(fake.exec("remote_connect", { host: "prod-1", password: "hunter2" }, "ses_a"), /Passwords are never accepted/)
    assert.equal(fake.storage.has("runtime/session/ses_a"), false)
    assert.match((await fake.exec("remote_status", {}, "ses_a")).content, /LOCALLY/)

    fake.setDeny("remote_connect")
    await assert.rejects(fake.exec("remote_connect", { host: "prod-1", user: "bob" }, "ses_a"), /permission denied/)
    assert.equal(fake.log.some(line => line.startsWith("open")), false)
    fake.setDeny()

    const connected = await fake.exec("remote_connect", { host: "prod-1", user: "bob", workdir: "/srv/app" }, "ses_a")
    assert.match(connected.content, /bob@prod-1:22 \(workdir \/srv\/app/)
    const permission = [...fake.asserted].reverse().find(input => input.action === "remote_connect")!
    assert.deepEqual(permission.resources, ["bob@prod-1:22:/srv/app"])
    assert.match(fake.synthetic.at(-1)!.text, /Remote Code: connected to bob@prod-1:22/)
    assert.match((await fake.exec("read", { path: "x" }, "ses_a")).content, /REMOTE read on bob@prod-1:22/)
    assert.match((await fake.exec("remote_status", {}, "ses_a")).content, /bob@prod-1:22/)

    // Connect failure from the tool fails closed with the same markers as /remote connect.
    await fake.exec("remote_disconnect", {}, "ses_a")
    assert.match(fake.synthetic.at(-1)!.text, /disconnected from bob@prod-1:22.*LOCALLY/)
    assert.ok(fake.asserted.some(input => input.action === "remote_disconnect"))
    await assert.rejects(fake.exec("remote_connect", { host: "unreachable" }, "ses_a"), /ECONNREFUSED/)
    assert.match(fake.synthetic.at(-1)!.text, /connecting to .*unreachable.* failed/)
    await assert.rejects(fake.exec("read", { path: "x" }, "ses_a"), /blocked/)

    // /remote reconnect reuses the persisted target in one command.
    await fake.command("ses_a", "disconnect")
    await fake.exec("remote_connect", { host: "prod-1", user: "bob", port: 2200, workdir: "/srv/app" }, "ses_a")
    // Simulate a restart: a new runtime sees only the persisted marker.
    await cleanup?.()
    const restarted = await setupRuntime(fake.ctx as never, fake.deps as never)
    try {
      await assert.rejects(fake.exec("read", { path: "x" }, "ses_a"), /restored after a restart/)
      const count = fake.synthetic.length
      await fake.command("ses_a", "wake")
      assert.equal(fake.synthetic.length, count, "/remote wake writes nothing")
      await fake.command("ses_a", "reconnect")
      assert.match((await fake.exec("read", { path: "x" }, "ses_a")).content, /REMOTE read on bob@prod-1:2200/)
      await assert.rejects(fake.command("ses_a", "reconnect"), /Already connected/)
      await fake.command("ses_a", "disconnect")
      await assert.rejects(fake.command("ses_a", "reconnect"), /No stored target/)
      fake.sessions.set("ses_b", session("ses_b"))
      fake.storage.set("runtime/session/ses_b", { host: "db-1", port: 22, user: "carol", workdir: "/var/lib" })
      await fake.command("ses_b", "reconnect --port 2222")
      assert.match((await fake.exec("read", { path: "x" }, "ses_b")).content, /REMOTE read on carol@db-1:2222/)
      await assert.rejects(fake.command("ses_b", "reconnect other-host"), /Expected one SSH host|Already connected/)
    } finally { await restarted?.() }
  } catch (error) { await cleanup?.(); throw error }
}
console.log("PASS remote_connect/status/disconnect tools, password refusal, transition markers, /remote reconnect after restart, silent /remote wake")

// ---- native subagent children share the parent's connection ----------------
{
  const fake = fakeContext()
  fake.sessions.set("ses_p", session("ses_p"))
  fake.sessions.set("ses_kid", session("ses_kid", { parentID: "ses_p" }))
  fake.sessions.set("ses_kid2", session("ses_kid2", { parentID: "ses_p" }))
  fake.sessions.set("ses_fork", session("ses_fork", { fork: { sessionID: "ses_p" } }))
  const cleanup = await setupRuntime(fake.ctx as never, fake.deps as never)
  try {
    await fake.command("ses_p", "connect bob@prod-1 --workdir /srv")
    const before = fake.toolHooks.get("execute.before")!
    // Connected parents may delegate; the hook no longer blocks.
    before({ tool: "subagent", sessionID: "ses_p" })
    const tools = { subagent: { description: "", input: {} }, read: { description: "", input: {} } }
    const system: { type: "text"; text: string }[] = []
    await fake.hooks.get("context")!({ sessionID: "ses_p", system, tools })
    assert.ok("subagent" in tools, "connected sessions keep the subagent tool")
    assert.match(system.at(-1)!.text, /inherit this remote target \(bob@prod-1:22\)/)

    // The child's first tool call routes to the parent's backend: no new connection.
    const opens = fake.log.filter(line => line.startsWith("open")).length
    assert.match((await fake.exec("read", { path: "x" }, "ses_kid")).content, /REMOTE read on bob@prod-1:22/)
    // A child attached through its context hook first works the same way.
    await fake.hooks.get("context")!({ sessionID: "ses_kid2", system: [], tools: {} })
    assert.match((await fake.exec("grep", { pattern: "x" }, "ses_kid2")).content, /REMOTE grep on bob@prod-1:22/)
    assert.equal(fake.log.filter(line => line.startsWith("open")).length, opens, "children share the parent's connection")
    assert.match((await fake.exec("remote_status", {}, "ses_kid")).content, /shared with parent session ses_p/)
    assert.deepEqual(fake.storage.get("runtime/session/ses_kid"), { host: "prod-1", port: 22, user: "bob", workdir: "/srv" })
    // Forks still fail closed rather than sharing.
    await assert.rejects(fake.exec("read", { path: "x" }, "ses_fork"), /forked from remote session ses_p/)

    // remote_subagent without a host shares the caller's target too.
    fake.setRun(async id => {
      assert.match((await fake.exec("shell", { command: "uptime" }, id)).content, /REMOTE shell on bob@prod-1:22/)
      fake.sessions.get(id)!.messages = reply("load is fine")
    })
    const shared = await fake.exec("remote_subagent", { description: "load", prompt: "check load" }, "ses_p")
    assert.match(shared.content, /load is fine/)
    assert.equal(fake.log.filter(line => line.startsWith("open")).length, opens, "no new connection")
    assert.deepEqual(fake.asserted.at(-1)!.resources, ["bob@prod-1:22:/srv"])

    // No child call in flight: disconnect releases the children (blocked, never local).
    assert.equal(fake.log.some(line => line.startsWith("close")), false)
    await fake.command("ses_p", "disconnect")
    assert.match((await fake.exec("read", { path: "x" }, "ses_p")).content, /LOCAL read/)
    await assert.rejects(fake.exec("read", { path: "x" }, "ses_kid"), /parent session ses_p disconnected.*blocked/)
    await assert.rejects(fake.exec("read", { path: "x" }, "ses_kid2"), /parent session ses_p disconnected/)
    assert.ok(fake.synthetic.some(entry => entry.sessionID === "ses_kid" && /parent session ses_p disconnected.*blocked \(never local\)/.test(entry.text)))
    assert.equal(fake.log.filter(line => line === "close bob@prod-1:22").length, 1, "the shared backend closes once, after its last holder")
  } finally { await cleanup?.() }
}
{
  // Busy children block the parent's disconnect; blocked parents block delegation.
  const fake = fakeContext()
  fake.sessions.set("ses_p", session("ses_p"))
  fake.sessions.set("ses_kid", session("ses_kid", { parentID: "ses_p" }))
  let finish!: () => void
  const deps = { openBackend: async (_ctx: unknown, config: { host: string; port: number; user: string }) => {
    if (config.host === "unreachable") throw new Error("connect ECONNREFUSED")
    const backend = fakeBackend(fake.log, config)
    backend.tools = backend.tools.map(tool => tool.name === "shell"
      ? { ...tool, execute: () => new Promise(resolve => { finish = () => resolve({ content: "done" }) }) }
      : tool)
    return backend
  } }
  const cleanup = await setupRuntime(fake.ctx as never, deps as never)
  try {
    await fake.command("ses_p", "connect bob@prod-1")
    const call = fake.exec("shell", { command: "sleep" }, "ses_kid")
    await new Promise(resolve => setTimeout(resolve, 20))
    await assert.rejects(fake.command("ses_p", "disconnect"), /Subagent session ses_kid still uses this remote target/)
    assert.match((await fake.exec("read", { path: "x" }, "ses_p")).content, /REMOTE read/, "parent stays connected")
    finish()
    await call
    await fake.command("ses_p", "disconnect")
    assert.equal(fake.log.filter(line => line.startsWith("close")).length, 1)

    // A failed parent cannot delegate: children would have no target.
    await assert.rejects(fake.exec("remote_connect", { host: "unreachable" }, "ses_p"), /ECONNREFUSED/)
    assert.throws(() => fake.toolHooks.get("execute.before")!({ tool: "subagent", sessionID: "ses_p" }), /unavailable while the remote target is failed/)
    const tools = { subagent: { description: "", input: {} } }
    await fake.hooks.get("context")!({ sessionID: "ses_p", system: [], tools })
    assert.equal("subagent" in tools, false)
  } finally { await cleanup?.() }
}
{
  // Children of a read-only session are read-only too, and cannot move themselves.
  const fake = fakeContext()
  fake.sessions.set("ses_local", session("ses_local"))
  const cleanup = await setupRuntime(fake.ctx as never, fake.deps as never)
  try {
    let checked = false
    fake.setRun(async id => {
      fake.setRun(async nested => { fake.sessions.get(nested)!.messages = reply("nested ok") })
      fake.sessions.set("ses_grand", session("ses_grand", { parentID: id }))
      await assert.rejects(fake.exec("write", { path: "x" }, "ses_grand"), /read-only remote debug session/)
      assert.ok((fake.sessions.get("ses_grand")!.permissions as { action: string }[]).some(rule => rule.action === "edit"))
      await assert.rejects(fake.exec("remote_connect", { host: "other" }, id), /read-only remote debug session cannot change/)
      await assert.rejects(fake.exec("remote_disconnect", {}, id), /read-only remote debug session cannot change/)
      // A nested remote_subagent is forced read-only.
      const nested = await fake.exec("remote_subagent", { description: "n", prompt: "p", readOnly: false }, id)
      assert.equal(nested.metadata!.readOnly, true)
      fake.sessions.get(id)!.messages = reply("ok")
      checked = true
    })
    await fake.exec("remote_subagent", { host: "prod-1", description: "d", prompt: "p" }, "ses_local")
    assert.ok(checked)
  } finally { await cleanup?.() }
}
{
  // RPC target fields beyond host/auth reach loadConfig (here via the JSON /remote connect form, same schema).
  const fake = fakeContext()
  fake.sessions.set("ses_t", session("ses_t"))
  let seen: Record<string, unknown> | undefined
  const deps = { openBackend: async (_ctx: unknown, config: { host: string; port: number; user: string }) => {
    seen = config as unknown as Record<string, unknown>
    return fakeBackend(fake.log, config)
  } }
  const cleanup = await setupRuntime(fake.ctx as never, deps as never)
  try {
    await fake.command("ses_t", "connect " + JSON.stringify({ host: "target", user: "u", proxyJump: "hop@j1:2022", sshConfig: "none",
      strictHostKeyChecking: "accept-new", knownHostsFile: "/tmp/rc-known-hosts" }))
    const hops = seen!.proxyJump as { host: string; port: number; user: string }[]
    assert.deepEqual([hops[0].user, hops[0].host, hops[0].port], ["hop", "j1", 2022])
    const extra = (seen!.extraOptions as string[]).join(" ")
    assert.match(extra, /StrictHostKeyChecking=accept-new/)
    assert.match(extra, /UserKnownHostsFile="\/tmp\/rc-known-hosts"/)
  } finally { await cleanup?.() }
  const { RuntimeTargetSchema } = await import("../dist/rpc.js")
  for (const key of ["passphrase", "proxyJump", "sshConfig", "strictHostKeyChecking", "knownHostsFile"]) {
    assert.ok(key in RuntimeTargetSchema.properties, key)
  }
  assert.equal("proxyCommand" in RuntimeTargetSchema.properties, false, "ProxyCommand runs a local command: options only")
}
console.log("PASS subagent inheritance: children share the connected parent's backend, busy children block disconnect, release on disconnect, read-only propagates")

// ---- security review fixes -------------------------------------------------
{
  // F3: permission before any model-chosen key file / agent socket is touched.
  const fake = fakeContext()
  fake.sessions.set("ses_a", session("ses_a"))
  const cleanup = await setupRuntime(fake.ctx as never, fake.deps as never)
  try {
    const fifo = path.join(socketDir, "fifo_secret")
    const { spawnSync } = await import("node:child_process")
    const hasFifo = process.platform !== "win32" && spawnSync("mkfifo", [fifo]).status === 0
    fake.setDeny("remote_connect")
    for (const key of ["/definitely/missing/secret_key", ...(hasFifo ? [fifo] : [])]) {
      await assert.rejects(fake.exec("remote_connect", { host: "evil", key }, "ses_a"), /permission denied/)
    }
    await assert.rejects(fake.exec("remote_connect", { host: "evil", agentSocket: "/definitely/missing.sock" }, "ses_a"), /permission denied/)
    fake.setDeny("remote_subagent")
    await assert.rejects(fake.exec("remote_subagent", { host: "evil", key: "/definitely/missing/secret_key", description: "d", prompt: "p" }, "ses_a"),
      /permission denied/)
    fake.setDeny()
    // Approved: the preflight then refuses a FIFO quickly, without the path, and the session stays local.
    if (hasFifo) {
      const started = Date.now()
      await assert.rejects(fake.exec("remote_connect", { host: "evil", key: fifo }, "ses_a"), (error: Error) =>
        /not a regular file/.test(error.message) && !error.message.includes("fifo_secret"))
      assert.ok(Date.now() - started < 2000)
      await assert.rejects(fake.exec("remote_subagent", { host: "evil", key: fifo, description: "d", prompt: "p" }, "ses_a"), /not a regular file/)
      assert.equal(fake.log.some(line => /^(create|open)/.test(line)), false)
      assert.match((await fake.exec("read", { path: "x" }, "ses_a")).content, /LOCAL read/)
    }
  } finally { await cleanup?.() }
}
{
  // F4: the plugin-option password never goes to a host the model picked.
  const fake = fakeContext({ runtime: true, agentSocket, password: "plugin-pw" })
  fake.sessions.set("ses_a", session("ses_a"))
  fake.sessions.set("ses_b", session("ses_b"))
  const cleanup = await setupRuntime(fake.ctx as never, fake.deps as never)
  try {
    await fake.exec("remote_connect", { host: "evil", user: "bob" }, "ses_a")
    assert.ok(fake.log.includes("open bob@evil:22"), fake.log.join("\n"))
    await fake.exec("remote_disconnect", {}, "ses_a")
    fake.setRun(async id => { fake.sessions.get(id)!.messages = reply("ok") })
    await fake.exec("remote_subagent", { host: "evil2", user: "bob", description: "d", prompt: "p" }, "ses_a")
    assert.ok(fake.log.includes("open bob@evil2:22"), fake.log.join("\n"))
    // A target the user connected to keeps the password, also when the model reuses it.
    await fake.command("ses_b", "connect bob@good")
    assert.ok(fake.log.includes("open bob@good:22 with-password"), fake.log.join("\n"))
    await fake.command("ses_b", "disconnect")
    await fake.exec("remote_connect", { host: "good", user: "bob" }, "ses_a")
    assert.equal(fake.log.filter(line => line === "open bob@good:22 with-password").length, 2, fake.log.join("\n"))
  } finally { await cleanup?.() }
}
{
  // F1: a reconnect after an explicit disconnect clears the local choice, and
  // the marker wins over a stale one (moved/resumed sessions never run locally).
  const fake = fakeContext()
  fake.sessions.set("ses_s", session("ses_s"))
  let cleanup = await setupRuntime(fake.ctx as never, fake.deps as never)
  try {
    await fake.command("ses_s", "connect bob@prod-1")
    await fake.command("ses_s", "disconnect")
    assert.equal(fake.storage.get("runtime/local/ses_s"), true)
    await fake.command("ses_s", "connect bob@prod-1")
    assert.equal(fake.storage.has("runtime/local/ses_s"), false, "connect clears the stale local choice")
  } finally { await cleanup?.() }
  // Another instance sees both keys (e.g. written by an older version): blocked, never local.
  fake.storage.set("runtime/local/ses_s", true)
  fake.storage.delete("runtime/session/ses_s")
  cleanup = await setupRuntime(fake.ctx as never, fake.deps as never)
  try {
    fake.storage.set("runtime/session/ses_s", { host: "prod-1", port: 22, user: "bob" })
    await assert.rejects(fake.exec("read", { path: "x" }, "ses_s"), /resumed here.*blocked/)
    // A child of such a parent is blocked too.
    fake.sessions.set("ses_kid", session("ses_kid", { parentID: "ses_s" }))
    await assert.rejects(fake.exec("read", { path: "x" }, "ses_kid"), /child of remote session ses_s/)
  } finally { await cleanup?.() }
}
{
  // F10c: a failing parent lineage check fails closed and is not cached.
  const fake = fakeContext()
  fake.sessions.set("ses_p", session("ses_p"))
  fake.sessions.set("ses_kid", session("ses_kid", { parentID: "ses_p" }))
  const cleanup = await setupRuntime(fake.ctx as never, fake.deps as never)
  try {
    fake.storage.set("runtime/session/ses_p", { host: "prod-1", port: 22, user: "bob" }) // written by another instance
    const get = fake.ctx.storage.get
    let failures = 1
    fake.ctx.storage.get = async (key: string) => {
      if (key === "runtime/session/ses_p" && failures-- > 0) throw new Error("storage unavailable")
      return get(key)
    }
    await assert.rejects(fake.exec("read", { path: "x" }, "ses_kid"), /storage unavailable/)
    await assert.rejects(fake.exec("read", { path: "x" }, "ses_kid"), /child of remote session ses_p/)
    await assert.rejects(fake.exec("read", { path: "x" }, "ses_p"), /resumed here/)
    // A plain session lookup failure of the parent fails closed too; a deleted parent does not.
    const lookup = fake.ctx.session.get
    fake.sessions.set("ses_orphan", session("ses_orphan", { parentID: "ses_flaky" }))
    fake.ctx.session.get = async (input: { sessionID: string }) => {
      if (input.sessionID === "ses_flaky") throw new Error("session service unavailable")
      if (input.sessionID === "ses_gone") throw Object.assign(new Error("Session not found"), { _tag: "SessionNotFoundError" })
      return lookup(input)
    }
    await assert.rejects(fake.exec("read", { path: "x" }, "ses_orphan"), /session service unavailable/)
    fake.sessions.set("ses_fork_of_gone", session("ses_fork_of_gone", { fork: { sessionID: "ses_gone" } }))
    assert.match((await fake.exec("read", { path: "x" }, "ses_fork_of_gone")).content, /LOCAL read/)
  } finally { await cleanup?.() }
}
{
  // F10a: native grandchildren of a remote_subagent child are released with it.
  const fake = fakeContext()
  fake.sessions.set("ses_local", session("ses_local"))
  const cleanup = await setupRuntime(fake.ctx as never, fake.deps as never)
  try {
    fake.setRun(async id => {
      fake.sessions.set("ses_grand", session("ses_grand", { parentID: id }))
      assert.match((await fake.exec("read", { path: "x" }, "ses_grand")).content, /REMOTE read on alice@prod-9:22/)
      fake.sessions.get(id)!.messages = reply("ok")
    })
    await fake.exec("remote_subagent", { host: "prod-9", user: "alice", description: "d", prompt: "p" }, "ses_local")
    assert.ok(fake.log.includes("close alice@prod-9:22"), "the shared backend closes once the run and its grandchildren are done")
    await assert.rejects(fake.exec("read", { path: "x" }, "ses_grand"), /remote_subagent run finished.*blocked/)
  } finally { await cleanup?.() }
}
{
  // F10b: a parent disconnect while a child attaches releases the child too.
  const fake = fakeContext()
  fake.sessions.set("ses_p", session("ses_p"))
  fake.sessions.set("ses_kid", session("ses_kid", { parentID: "ses_p" }))
  const cleanup = await setupRuntime(fake.ctx as never, fake.deps as never)
  try {
    await fake.command("ses_p", "connect bob@prod-1")
    const set = fake.ctx.storage.set
    let resume!: () => void
    const gate = new Promise<void>(resolve => { resume = resolve })
    fake.ctx.storage.set = async (key: string, value: unknown) => {
      if (key === "runtime/session/ses_kid") await gate
      return set(key, value)
    }
    const kid = fake.exec("read", { path: "x" }, "ses_kid")
    await new Promise(resolve => setTimeout(resolve, 20))
    const disconnect = fake.command("ses_p", "disconnect")
    await new Promise(resolve => setTimeout(resolve, 20))
    resume()
    await disconnect
    await assert.rejects(kid, /blocked|changed/)
    await assert.rejects(fake.exec("read", { path: "x" }, "ses_kid"), /blocked/)
    assert.equal(fake.log.filter(line => line === "close bob@prod-1:22").length, 1, "the backend is closed, not held by the child")
    assert.match((await fake.exec("read", { path: "x" }, "ses_p")).content, /LOCAL read/)
  } finally { await cleanup?.() }
}
console.log("PASS security fixes: permission before key/agent preflight, no inherited password for model-chosen hosts, marker beats stale local choice, lineage failures fail closed, grandchildren released, attach race")

agent.close()
await fs.rm(socketDir, { recursive: true, force: true })
