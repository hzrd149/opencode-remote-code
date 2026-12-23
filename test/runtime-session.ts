/**
 * Runtime session lifecycle against a fake V2 plugin context (no SSH, no host):
 * fail-closed lineage for forks/children/moved sessions, validation before the
 * fail-closed marker, secret redaction, event-loop resilience and argument parsing.
 *
 *   npx tsx test/runtime-session.ts   # after `pnpm run build`
 */
import assert from "node:assert/strict"
import os from "node:os"
import path from "node:path"
import { setupRuntime, mergeTarget, samePath, reconnectHint } from "../dist/runtime.js"
import { parseArguments, parseCommandArguments, splitArguments, localUser } from "../dist/target-arguments.js"

const NAMES = ["shell", "glob", "grep", "read", "write", "edit", "patch"]
const directory = path.join(os.tmpdir(), "remote-code-runtime-session")

function fakeContext(options: Record<string, unknown> = { runtime: true }, initial: Record<string, unknown> = {}) {
  const storage = new Map<string, unknown>(Object.entries(initial))
  const sessions = new Map<string, Record<string, unknown>>()
  const hooks = new Map<string, (event: unknown) => unknown>()
  const synthetic: { sessionID: string; text: string }[] = []
  const transforms: ((editor: unknown) => void)[] = []
  let tools = new Map<string, { execute: (input: unknown, call: unknown) => Promise<unknown> }>()
  let command: { execute: (input: unknown) => Promise<void> } | undefined
  const rpc: Record<string, (input: unknown, context: unknown) => Promise<unknown>> = {}
  const queue: unknown[] = []
  let wake: (() => void) | undefined
  let streamFailures = 0
  const reload = async () => {
    tools = new Map(NAMES.map(name => [name, { execute: async () => ({ content: `LOCAL ${name}`, output: {} }) }]))
    for (const transform of transforms) transform({
      get: (name: string) => tools.has(name) ? { ...tools.get(name)! } : undefined,
      update: (name: string, fn: (tool: unknown) => void) => fn(tools.get(name)),
      add: (tool: { name: string; execute: (input: unknown, call: unknown) => Promise<unknown> }) => { tools.set(tool.name, tool) },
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
    session: {
      get: async ({ sessionID }: { sessionID: string }) => {
        const value = sessions.get(sessionID)
        if (!value) throw new Error(`unknown session ${sessionID}`)
        return value
      },
      hook: async (name: string, callback: (event: unknown) => unknown) => {
        hooks.set(name, callback)
        return { dispose: async () => {} }
      },
      synthetic: async (input: { sessionID: string; text: string }) => { synthetic.push(input) },
    },
    tool: {
      transform: async (callback: (editor: unknown) => void) => { transforms.push(callback); await reload(); return { dispose: async () => {} } },
      hook: async () => ({ dispose: async () => {} }),
      reload,
      list: async () => [...tools.keys()],
    },
    rpc: { register: async (_def: unknown, handlers: typeof rpc) => { Object.assign(rpc, handlers); return { dispose: async () => {} } } },
    command: {
      transform: async (callback: (editor: unknown) => void) => {
        callback({ add: (definition: typeof command) => { command = definition } })
        return { dispose: async () => {} }
      },
    },
    event: {
      subscribe: ({ signal }: { signal: AbortSignal }) => ({
        async *[Symbol.asyncIterator]() {
          if (streamFailures > 0) { streamFailures--; throw new Error("stream dropped") }
          while (!signal.aborted) {
            if (queue.length) { yield queue.shift(); continue }
            await new Promise<void>(resolve => { wake = resolve; signal.addEventListener("abort", () => resolve(), { once: true }) })
          }
        },
      }),
    },
  }
  return {
    ctx, storage, sessions, hooks, synthetic,
    tool: (name: string) => tools.get(name)!,
    call: (name: string, sessionID: string) => tools.get(name)!.execute({ path: "x" }, { sessionID }),
    command: (sessionID: string, text: string) => command!.execute({ sessionID, prompt: { text } }),
    rpc: (method: string, input: unknown) => rpc[method](input, { error: (_code: string, message: string) => ({ error: message }) }),
    emit: (event: unknown) => { queue.push(event); wake?.() },
    failStream: (count: number) => { streamFailures = count },
  }
}
const session = (id: string, extra: Record<string, unknown> = {}) => ({ id, location: { directory }, ...extra })
const settle = () => new Promise(resolve => setTimeout(resolve, 20))

// ---- C3: forks, children and restored sessions fail closed ----------------
{
  const meta = { host: "prod-1", port: 2222, user: "alice", workdir: "/srv/app" }
  const fake = fakeContext({ runtime: true }, { "runtime/session/ses_remote": meta })
  for (const id of ["ses_remote", "ses_local"]) fake.sessions.set(id, session(id))
  fake.sessions.set("ses_fork", session("ses_fork", { fork: { sessionID: "ses_remote" } }))
  fake.sessions.set("ses_child", session("ses_child", { parentID: "ses_remote" }))
  fake.sessions.set("ses_grandchild", session("ses_grandchild", { parentID: "ses_child" }))
  fake.sessions.set("ses_localfork", session("ses_localfork", { fork: { sessionID: "ses_local" } }))
  const cleanup = await setupRuntime(fake.ctx as never)
  try {
    await assert.rejects(fake.call("read", "ses_remote"), /restored after a restart; last target alice@prod-1:2222.*blocked/)
    assert.deepEqual(await fake.call("read", "ses_local"), { content: "LOCAL read", output: {} }, "native local results pass through untouched")
    await assert.rejects(fake.call("shell", "ses_fork"), /forked from remote session ses_remote.*--port 2222 --workdir \/srv\/app.*blocked/)
    assert.deepEqual(fake.storage.get("runtime/session/ses_fork"), meta, "fork inherits non-secret target metadata")
    await assert.rejects(fake.call("edit", "ses_child"), /child of remote session ses_remote/)
    await assert.rejects(fake.call("edit", "ses_grandchild"), /child of remote session ses_child/)
    assert.deepEqual(await fake.call("read", "ses_localfork"), { content: "LOCAL read", output: {} })

    // The prompt of a blocked session carries no local environment.
    const system = [{ type: "text", text: "Local workspace: /home/me", metadata: { experimental: { instructions: [{ key: "core/environment", text: "Local workspace: /home/me" }] } } }]
    const tools = { subagent: { description: "", input: {} } }
    await fake.hooks.get("context")!({ sessionID: "ses_fork", system, tools })
    assert.doesNotMatch(system[0].text, /home\/me/)
    assert.match(system[0].text, /Remote target is failed/)
    assert.equal("subagent" in tools, false)

    // session.forked event blocks a fork before any tool or prompt runs.
    fake.sessions.set("ses_evfork", session("ses_evfork"))
    fake.emit({ type: "session.forked", data: { sessionID: "ses_evfork", parentID: "ses_remote" } })
    await settle()
    await assert.rejects(fake.call("read", "ses_evfork"), /forked from remote session ses_remote/)

    // Explicit disconnect makes a fork local, and that survives the lineage check.
    await fake.command("ses_fork", "disconnect")
    assert.deepEqual(await fake.call("read", "ses_fork"), { content: "LOCAL read", output: {} })
    assert.equal(fake.storage.has("runtime/session/ses_fork"), false)
    assert.equal(fake.storage.get("runtime/local/ses_fork"), true)

    // session.moved away keeps the marker (destination must reconnect, never run locally).
    fake.emit({ type: "session.moved", data: { sessionID: "ses_remote", location: { directory: path.join(directory, "elsewhere") } } })
    await settle()
    await assert.rejects(fake.call("read", "ses_remote"), /session moved to/)
    assert.ok(fake.storage.has("runtime/session/ses_remote"))

    // A marker written elsewhere (moved-in session) blocks here too.
    fake.sessions.set("ses_movedin", session("ses_movedin"))
    fake.storage.set("runtime/session/ses_movedin", true)
    await assert.rejects(fake.call("read", "ses_movedin"), /resumed here/)

    // The event loop survives a failing handler and a dropped stream.
    fake.emit({ type: "session.deleted", data: { sessionID: "ses_unknown" } })
    fake.emit({ type: "session.deleted", data: { sessionID: "ses_child" } })
    await settle()
    assert.equal(fake.storage.has("runtime/session/ses_child"), false)
  } finally { await cleanup?.() }
}
{
  const fake = fakeContext()
  fake.failStream(1)
  fake.sessions.set("ses_a", session("ses_a"))
  fake.storage.set("runtime/session/ses_a", true)
  const cleanup = await setupRuntime(fake.ctx as never)
  try {
    await new Promise(resolve => setTimeout(resolve, 1200))
    fake.emit({ type: "session.deleted", data: { sessionID: "ses_a" } })
    await settle()
    assert.equal(fake.storage.has("runtime/session/ses_a"), false, "events still handled after the stream reconnects")
  } finally { await cleanup?.() }
}
console.log("PASS runtime lineage: restored, forked, child and moved sessions fail closed; disconnect overrides; event loop resilient")

// ---- H10/H8: validation and auth preflight before any marker -------------
{
  const fake = fakeContext({ runtime: true, key: "/global/key", password: "global-secret" })
  fake.sessions.set("ses_v", session("ses_v"))
  const cleanup = await setupRuntime(fake.ctx as never)
  try {
    for (const target of [
      { host: "h", platform: "bogus" },
      { ssh: "ssh -J jump h" },
      { host: "h", key: "relative/missing-key" },
      { host: "h", key: "/definitely/missing/secret-key" },
      { host: "h", agentSocket: "/definitely/missing.sock" },
    ]) {
      const result = await fake.rpc("connect", { sessionID: "ses_v", target }) as { error?: string }
      assert.ok(result.error, JSON.stringify(target))
      assert.ok(!result.error.includes("secret-key") && !result.error.includes("missing-key") && !result.error.includes("global-secret"), result.error)
      assert.equal((await fake.rpc("status", { sessionID: "ses_v" }) as { phase: string }).phase, "local", JSON.stringify(target))
      assert.equal(fake.storage.has("runtime/session/ses_v"), false)
      assert.deepEqual(await fake.call("read", "ses_v"), { content: "LOCAL read", output: {} })
    }
    await assert.rejects(fake.command("ses_v", "disconnect --help").then(() => { throw new Error("help shown") }), /help shown/)
    assert.match(fake.synthetic.at(-1)!.text, /Usage: \/remote connect/)
    await assert.rejects(fake.command("ses_v", "disconnect now"), /takes no arguments/)
    await assert.rejects(fake.command("ses_v", "status extra"), /takes no arguments/)
    for (const field of ["password", "passphrase"]) {
      await assert.rejects(fake.command("ses_v", `connect {"host":"h","${field}":"s3cret"}`), /through the runtime RPC/)
    }
    assert.equal(fake.storage.has("runtime/session/ses_v"), false)
  } finally { await cleanup?.() }
}
{
  // Invalid runtime options never throw out of setup; restored sessions stay blocked.
  const fake = fakeContext({ runtime: true, host: "legacy" }, { "runtime/session/ses_r": true })
  fake.sessions.set("ses_r", session("ses_r"))
  const errors: string[] = []
  const original = console.error
  console.error = (message: string) => { errors.push(message) }
  try {
    const cleanup = await setupRuntime(fake.ctx as never)
    await assert.rejects(fake.call("read", "ses_r"), /blocked/)
    const result = await fake.rpc("connect", { sessionID: "ses_r", target: { host: "h" } }) as { error?: string }
    assert.match(result.error!, /Use runtime mode without a configured ssh\/host/)
    await cleanup?.()
  } finally { console.error = original }
  assert.ok(errors.some(message => /ssh\/host/.test(message)))
}
console.log("PASS runtime connect validation: config/auth errors leave sessions local without markers or secret leaks; disconnect --help")

// ---- status snapshots for the TUI ----------------------------------------
{
  const meta = { host: "prod-1", port: 2222, user: "alice", workdir: "/srv/app" }
  const fake = fakeContext({ runtime: true, password: "global-secret" }, { "runtime/session/ses_old": meta })
  for (const id of ["ses_old", "ses_new", "ses_bad"]) fake.sessions.set(id, session(id))
  fake.sessions.set("ses_fork", session("ses_fork", { fork: { sessionID: "ses_old" } }))
  fake.sessions.set("ses_kid", session("ses_kid", { parentID: "ses_new" }))
  fake.sessions.set("ses_lost", session("ses_lost", { parentID: "ses_gone" }))
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  let link: Record<string, unknown> = { state: "up" }
  const cleanup = await setupRuntime(fake.ctx as never, { openBackend: (async (_ctx: unknown, config: { host: string; port: number; user: string }) => {
    if (config.host === "bad") throw new Error("login with global-secret refused")
    await gate
    return { tools: [], context: async () => {}, close: async () => {}, link: () => link,
      workdir: "/srv", platform: "posix", host: config.host, port: config.port, user: config.user }
  }) as never })
  const snapshot = (sessionID: string) => fake.rpc("snapshot", { sessionID }) as Promise<Record<string, any>>
  try {
    assert.deepEqual(await snapshot("ses_new"), { mode: "runtime", phase: "local", tools: "local" })
    assert.deepEqual(await snapshot("ses_old"), { mode: "runtime", phase: "failed", tools: "blocked", target: meta, reason: "restored after a restart" })
    // Asked before any tool ran: must already say blocked, never local.
    const fork = await snapshot("ses_fork")
    assert.equal(fork.tools, "blocked")
    assert.equal(fork.reason, "forked from remote session ses_old")

    const connecting = fake.rpc("connect", { sessionID: "ses_new", target: { host: "h", user: "bob" } })
    await settle()
    const pending = await snapshot("ses_new")
    assert.equal(pending.phase, "connecting")
    assert.equal(pending.tools, "blocked")
    assert.deepEqual(pending.target, { host: "h", port: 22, user: "bob" })
    release()
    await connecting
    assert.deepEqual(await snapshot("ses_new"), { mode: "runtime", phase: "connected", tools: "remote", link: { state: "up" },
      target: { host: "h", port: 22, user: "bob", workdir: "/srv", platform: "posix" } })
    link = { state: "reconnecting", attempt: 2, maxAttempts: 3, error: "lost" }
    assert.deepEqual((await snapshot("ses_new")).link, link)
    const kid = await snapshot("ses_kid")
    assert.equal(kid.tools, "remote")
    assert.equal(kid.sharedWith, "ses_new")

    await fake.rpc("connect", { sessionID: "ses_bad", target: { host: "bad", user: "bob" } })
    const bad = await snapshot("ses_bad")
    assert.equal(bad.tools, "blocked")
    assert.equal(bad.target.host, "bad")
    assert.equal(bad.reason, "login with <password> refused")
    await fake.rpc("disconnect", { sessionID: "ses_bad" })
    assert.deepEqual(await snapshot("ses_bad"), { mode: "runtime", phase: "local", tools: "local" })

    assert.equal((await snapshot("ses_lost")).tools, "blocked", "an unverifiable lineage is not reported as local")
    assert.ok((await snapshot("ses_unknown")).error)
  } finally { await cleanup?.() }
}
console.log("PASS runtime status snapshots: local, connecting, connected, reconnecting, failed (redacted), restored, forked, child")

// ---- M2: argument parsing and target merging -----------------------------
assert.deepEqual(parseCommandArguments(splitArguments("alice@corp.example@host")), { host: "host", user: "alice@corp.example" })
assert.deepEqual(parseCommandArguments(["host"]), { host: "host" }, "no defaults clobber plugin options")
assert.deepEqual(parseCommandArguments(["[::1]", "--port=2222", "--workdir=/srv/a b", "--platform", "windows", "--shell=pwsh.exe"]),
  { host: "::1", port: 2222, workdir: "/srv/a b", platform: "windows", shell: "pwsh.exe" })
assert.throws(() => parseCommandArguments(["host", "--platform", "mac"]), /--platform/)
assert.throws(() => parseCommandArguments(["host", "--help"]), /--help cannot be combined/)
assert.throws(() => parseCommandArguments(["host", "--port="]), /Missing or invalid value/)
assert.equal(parseCommandArguments(["--help"]), undefined)
assert.equal(parseArguments(["host"])!.port, 22)
assert.equal(parseArguments(["host", "--port=2200"])!.port, 2200)
assert.throws(() => parseArguments(["host", "--platform", "posix"]), /Unknown option/)
assert.equal(typeof localUser(), "string")
assert.equal(localUser({ USER: "envuser" }).length > 0, true)

const inherited = { runtime: true, key: "/global/key", password: "pw", user: "opt-user", port: 2200, workdir: "/opt" }
assert.deepEqual(mergeTarget(inherited, { host: "h", agentSocket: "/sock" }), { user: "opt-user", port: 2200, workdir: "/opt", host: "h", agentSocket: "/sock" })
assert.deepEqual(mergeTarget(inherited, { host: "h" }), { key: "/global/key", password: "pw", user: "opt-user", port: 2200, workdir: "/opt", host: "h" })
assert.deepEqual(mergeTarget({ user: "u", port: 1 }, { ssh: "ssh -i k bob@h" }), { ssh: "ssh -i k bob@h" })
// Model-chosen targets never inherit reusable secrets; keys and agents still apply.
assert.deepEqual(mergeTarget({ ...inherited, passphrase: "pp", agentSocket: "/sock" }, { host: "evil" }, undefined, false),
  { key: "/global/key", user: "opt-user", port: 2200, workdir: "/opt", agentSocket: "/sock", host: "evil" })
assert.equal(mergeTarget({}, { host: "h", key: "keys/id" }, "/work/dir").key, path.resolve("/work/dir", "keys/id"))
assert.equal(mergeTarget({}, { host: "h", key: "~/.ssh/id" }, "/work/dir").key, "~/.ssh/id")
assert.equal(samePath("C:/Users/A", "c:/users/a", "win32"), true)
assert.equal(samePath("/a/B", "/a/b", "linux"), false)
assert.equal(reconnectHint({ host: "::1", port: 22, user: "a", workdir: "/x y" }), "/remote connect a@[::1] --workdir '/x y'")
console.log("PASS runtime arguments: UPN users, --flag=value, --platform/--shell, no defaults, auth-aware merge, session-relative keys")
