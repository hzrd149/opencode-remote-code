/** Opt-in real V2 host + real SSH/SFTP test; only a local fake model, no user config edits. */
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import path from "node:path"
import os from "node:os"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { fileURLToPath } from "node:url"
import { startMockServer } from "./mock-ssh-server.ts"
import { startToolModel } from "./mock-tool-model.ts"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
await fs.mkdir(path.join(root, "tmp_test_artifacts"), { recursive: true })
const tmp = await fs.mkdtemp(path.join(root, "tmp_test_artifacts/runtime-"))
const report = path.join(tmp, "report.json")
const remote = await startMockServer({ rootDir: path.join(tmp, "remote"), bashPath: "/bin/bash", user: os.userInfo().username })
await fs.writeFile(path.join(tmp, "remote", "sentinel"), "REMOTE ONLY")
await fs.writeFile(path.join(tmp, "sentinel"), "LOCAL ONLY")
// Runtime targets verify host keys against ~/.ssh/known_hosts: give the host a
// private home that trusts the mock server.
await fs.mkdir(path.join(tmp, "home/.ssh"), { recursive: true })
await fs.writeFile(path.join(tmp, "home/.ssh/known_hosts"), remote.knownHostsLine + "\n")
const model = await startToolModel([
  { name: "read", arguments: { path: "sentinel" } },
  { name: "glob", arguments: { pattern: "sentinel" } },
  { name: "grep", arguments: { pattern: "REMOTE ONLY" } },
  { name: "shell", arguments: { command: "printf PIPELINE_SHELL" } },
  { name: "write", arguments: { path: "pipeline-file", content: "before" } },
  { name: "edit", arguments: { path: "pipeline-file", oldString: "before", newString: "after" } },
  { name: "patch", arguments: { patchText: "*** Begin Patch\n*** Add File: pipeline-patch\n+patched\n*** End Patch" } },
])
// remote_subagent smoke: a parent model delegates to a remote subagent whose own
// model (via a dedicated agent) reads the remote sentinel.
const subModel = await startToolModel([{ name: "read", arguments: { path: "sentinel" } }])
const parentModel = await startToolModel([{ name: "remote_subagent", arguments: {
  host: remote.host, port: remote.port, user: remote.user, workdir: "/", agent: "remote-probe",
  description: "Read the sentinel", prompt: "Read the file named sentinel and report its contents.",
} }])
// Native subagent from a CONNECTED session: the child inherits the parent's target.
const delegateModel = await startToolModel([{ name: "subagent", arguments: {
  agent: "remote-probe", description: "Read the sentinel", prompt: "Read the file named sentinel and report its contents.",
} }])
const child = spawn(process.env.OPENCODE_BIN ?? "opencode", ["serve", "--hostname", "127.0.0.1", "--port", "0"], {
  cwd: tmp,
  env: { ...process.env, OPENCODE_DB: ":memory:", XDG_CONFIG_HOME: path.join(tmp, "config"),
    HOME: path.join(tmp, "home"), USERPROFILE: path.join(tmp, "home"),
    XDG_DATA_HOME: path.join(tmp, "data"), XDG_STATE_HOME: path.join(tmp, "state"),
    RUNTIME_TEST_REPORT: report,
    OPENCODE_CONFIG_CONTENT: JSON.stringify({
      model: "runtime-test/test",
      agents: { "remote-probe": { model: "runtime-sub/test", mode: "subagent", description: "Remote probe" } },
      providers: {
        "runtime-sub": { package: "@opencode/ai/providers/openai-compatible", settings: { baseURL: subModel.baseURL, apiKey: "test" },
          models: { test: { capabilities: { tools: true }, limit: { context: 128000, output: 4096 } } } },
        "runtime-delegate": { package: "@opencode/ai/providers/openai-compatible", settings: { baseURL: delegateModel.baseURL, apiKey: "test" },
          models: { test: { capabilities: { tools: true }, limit: { context: 128000, output: 4096 } } } },
        "runtime-parent": { package: "@opencode/ai/providers/openai-compatible", settings: { baseURL: parentModel.baseURL, apiKey: "test" },
          models: { test: { capabilities: { tools: true }, limit: { context: 128000, output: 4096 } } } }, "runtime-test": { package: "@opencode/ai/providers/openai-compatible",
        settings: { baseURL: model.baseURL, apiKey: "test" },
        models: {
          test: { capabilities: { tools: true }, limit: { context: 128000, output: 4096 } },
          "gpt-5": { capabilities: { tools: true }, limit: { context: 128000, output: 4096 } },
        } } },
      permissions: [{ action: "*", resource: "*", effect: "allow" }],
      plugins: [
      { package: root, options: { runtime: true, password: remote.password, mirror: path.join(tmp, "mirror"), pool: { command: 1, file: 1 } } },
      path.join(root, "test/fixtures/runtime-probe"),
    ] }),
  }, stdio: ["ignore", "pipe", "pipe"],
})
let logs = ""
try {
  const { url, password } = await new Promise<{ url: string; password: string }>((resolve, reject) => {
    const timer = setTimeout(() => reject(Error("Private host did not start")), 30000)
    const collect = data => {
      logs += data
      const url = logs.match(/server listening on (http:\/\/[^\s]+)/)?.[1]
      const password = logs.match(/server password ([^\s]+)/)?.[1]
      if (url && password) { clearTimeout(timer); resolve({ url, password }) }
    }
    child.stdout.on("data", collect)
    child.stderr.on("data", collect)
    child.once("error", error => { clearTimeout(timer); reject(error) })
    child.once("exit", code => { clearTimeout(timer); reject(Error(`Private host exited ${code}`)) })
  })
  const request = async (endpoint, body) => {
    const response = await fetch(url + endpoint, {
      method: "POST", headers: { "Content-Type": "application/json", Authorization: "Basic " + Buffer.from("opencode:" + password).toString("base64") },
      body: JSON.stringify(body), signal: AbortSignal.timeout(30000),
    })
    const text = await response.text()
    assert(response.ok, `${response.status}: ${text}`)
    return text ? JSON.parse(text) : undefined
  }
  const create = async () => (await request("/api/session", { location: { directory: tmp }, title: "Runtime integration" })).data.id
  const a = await create(), b = await create()
  const command = async (id, input) => {
    await request(`/api/session/${id}/command`, { name: "runtime-probe", text: JSON.stringify(input) })
    return JSON.parse(await fs.readFile(report, "utf8"))
  }
  const target = { host: remote.host, port: remote.port, user: remote.user, password: remote.password, workdir: "/" }
  const schemas = await command(a, { action: "schemas" })
  assert.deepEqual(schemas.map(t => t.name).sort(), ["edit", "glob", "grep", "patch", "read", "shell", "write"])
  assert(schemas.every(t => t.name === "grep" ? !t.declaresOutput : t.declaresOutput), "only grep (content-only remotely) drops the native output codec")
  assert.equal(await command(a, { action: "capture" }), "captured")
  const connected = await command(a, { action: "connect", target })
  assert.equal(connected.phase, "connected", JSON.stringify(connected))
  // Through the host, so the declared output schema is enforced too.
  const live = await command(a, { action: "snapshot" })
  assert.deepEqual({ ...live, target: live.target?.host }, { mode: "runtime", phase: "connected", tools: "remote", link: { state: "up" }, target: remote.host }, JSON.stringify(live))
  assert.deepEqual(await command(b, { action: "snapshot" }), { mode: "runtime", phase: "local", tools: "local" })
  await request(`/api/session/${a}/prompt`, { text: "Exercise remote tools." })
  await request(`/api/experimental/session/${a}/wait`, {})
  assert.equal(model.results.length, 6, JSON.stringify(model.results))
  const pipelineOutput = JSON.stringify(model.results)
  assert.doesNotMatch(pipelineOutput, /Tool result missing|Tool did not return|tool\.execution|declared output|invalid value for its output schema/)
  assert.match(pipelineOutput, /REMOTE ONLY/)
  assert.match(pipelineOutput, /PIPELINE_SHELL/)
  assert.equal(await fs.readFile(path.join(tmp, "remote/pipeline-file"), "utf8"), "after")
  // Exercise native delegation through the same validation path, not just execute().
  await request(`/api/session/${b}/prompt`, { text: "Exercise local tools." })
  await request(`/api/experimental/session/${b}/wait`, {})
  assert.equal(model.results.length, 6, JSON.stringify(model.results))
  assert.doesNotMatch(JSON.stringify(model.results), /Tool result missing|tool\.execution|declared output|invalid value for its output schema/)
  assert.match(JSON.stringify(model.results), /PIPELINE_SHELL/)
  assert.match(JSON.stringify(model.results), /LOCAL ONLY/)
  assert.equal(await fs.readFile(path.join(tmp, "pipeline-file"), "utf8"), "after")
  assert.match((await command(a, { action: "stale", args: { path: "sentinel" } })).error, /Target changed/)
  const remoteRead = await command(a, { action: "tool", args: { path: "sentinel" } })
  assert.match(remoteRead.content, /REMOTE ONLY/, JSON.stringify(remoteRead))
  assert.match((await command(b, { action: "tool", args: { path: "sentinel" } })).content, /LOCAL ONLY/)
  const c = await create()
  assert.equal((await command(c, { action: "connect", target })).phase, "connected")
  // Core offers patch rather than write/edit for GPT models.
  await request(`/api/session/${c}/model`, { model: { providerID: "runtime-test", id: "gpt-5" } })
  await request(`/api/session/${c}/prompt`, { text: "Exercise remote patch tools." })
  await request(`/api/experimental/session/${c}/wait`, {})
  assert.equal(model.results.length, 5, JSON.stringify(model.results))
  assert.doesNotMatch(JSON.stringify(model.results), /Tool result missing|tool\.execution|declared output|invalid value for its output schema/)
  assert.equal(await fs.readFile(path.join(tmp, "remote/pipeline-patch"), "utf8"), "patched\n")
  assert.match((await command(c, { action: "tool", args: { path: "sentinel" } })).content, /REMOTE ONLY/)
  const written = await command(a, { action: "tool", tool: "write", args: { path: "created", content: "one" } })
  assert(!written.error, JSON.stringify(written))
  assert.equal(await fs.readFile(path.join(tmp, "remote/created"), "utf8"), "one")
  assert.match((await command(c, { action: "tool", args: { path: "created" } })).content, /one/)
  const edited = await command(a, { action: "tool", tool: "edit", args: { path: "created", oldString: "one", newString: "two" } })
  assert(!edited.error, JSON.stringify(edited))
  assert.equal(await fs.readFile(path.join(tmp, "remote/created"), "utf8"), "two")
  const patched = await command(a, { action: "tool", tool: "patch", args: { patchText: "*** Begin Patch\n*** Add File: patched\n+new\n*** End Patch" } })
  assert(!patched.error, JSON.stringify(patched))
  assert.equal(await fs.readFile(path.join(tmp, "remote/patched"), "utf8"), "new\n")
  assert.match((await command(a, { action: "tool", tool: "glob", args: { pattern: "created" } })).content, /created/)
  assert.match((await command(a, { action: "tool", tool: "grep", args: { pattern: "two" } })).content, /two/)
  assert.equal((await command(c, { action: "disconnect" })).phase, "local")
  const shell = await command(a, { action: "tool", tool: "shell", args: { command: "printf REMOTE_SHELL" } })
  assert.match(shell.content, /REMOTE_SHELL/)
  assert.equal(shell.output.exitCode, 0)
  assert.equal(shell.output.exit, 0)
  assert(Number.isFinite(shell.output.wallTimeSeconds) && shell.output.wallTimeSeconds >= 0)
  assert.equal(await command(a, { action: "capture" }), "captured")
  assert.equal((await command(a, { action: "disconnect" })).phase, "local")
  assert.match((await command(a, { action: "stale", args: { path: "sentinel" } })).error, /Target changed/)
  assert.match((await command(a, { action: "tool", args: { path: "sentinel" } })).content, /LOCAL ONLY/)
  assert((await command(a, { action: "connect", target: { ...target, password: "incorrect" } })).error)
  assert.equal((await command(a, { action: "status" })).phase, "failed")
  const refused = await command(a, { action: "snapshot" })
  assert(refused.tools === "blocked" && refused.reason && !refused.reason.includes("incorrect"), JSON.stringify(refused))
  assert.match((await command(a, { action: "tool", args: { path: "sentinel" } })).error, /blocked/)
  assert.match((await command(b, { action: "tool", args: { path: "sentinel" } })).content, /LOCAL ONLY/)
  assert.equal((await command(a, { action: "disconnect" })).phase, "local")
  const { password: _password, ...slashTarget } = target
  await request(`/api/session/${a}/command`, { name: "remote", text: `connect ${JSON.stringify(slashTarget)}` })
  assert.equal((await command(a, { action: "status" })).phase, "connected")
  await request(`/api/session/${a}/command`, { name: "remote", text: "status" })
  await request(`/api/session/${a}/command`, { name: "remote", text: "disconnect" })
  assert.equal((await command(a, { action: "status" })).phase, "local")
  await request(`/api/session/${a}/command`, { name: "remote", text: `connect ${remote.host} --port ${remote.port}` })
  const defaults = await command(a, { action: "status" })
  assert.equal(defaults.phase, "connected")
  assert.equal(defaults.user, os.userInfo().username)
  assert.equal(defaults.workdir, "/")
  assert.match((await command(a, { action: "tool", args: { path: "sentinel" } })).content, /REMOTE ONLY/)
  // A fork copies the remote transcript: it must fail closed, never run locally.
  const fork = (await request(`/api/session/${a}/fork`, {})).data.id
  assert.match((await command(fork, { action: "tool", args: { path: "sentinel" } })).error, /forked from remote session.*blocked/)
  assert.equal((await command(fork, { action: "status" })).phase, "failed")
  await request(`/api/session/${fork}/command`, { name: "remote", text: "disconnect" })
  assert.match((await command(fork, { action: "tool", args: { path: "sentinel" } })).content, /LOCAL ONLY/)
  await request(`/api/session/${a}/command`, { name: "remote", text: "disconnect" })
  for (const [text, error] of [
    ["connect host --unknown value", /Unknown option/],
    ["connect host --port", /Missing or invalid value/],
    ["connect host --workdir 'unfinished", /Unterminated quote/],
    ["connect host:2222", /specify ports with --port/],
  ] as const) {
    await assert.rejects(request(`/api/session/${a}/command`, { name: "remote", text }), error)
    assert.equal((await command(a, { action: "status" })).phase, "local")
  }
  await request(`/api/session/${a}/command`, { name: "remote", text: "connect --help" })
  assert.equal((await command(a, { action: "status" })).phase, "local")
  await fs.mkdir(path.join(tmp, "remote", "path with spaces"))
  await fs.writeFile(path.join(tmp, "remote", "path with spaces", "quoted"), "QUOTED REMOTE")
  await request(`/api/session/${a}/command`, { name: "remote", text: `connect ${remote.user}@${remote.host} --port ${remote.port} --workdir '/path with spaces'` })
  assert.equal((await command(a, { action: "status" })).workdir, "/path with spaces")
  assert.match((await command(a, { action: "tool", args: { path: "quoted" } })).content, /QUOTED REMOTE/)
  await request(`/api/session/${a}/command`, { name: "remote", text: "disconnect" })
  // remote_subagent from a LOCAL session: child session connects first, runs remotely, reports back.
  const d = await create()
  await request(`/api/session/${d}/model`, { model: { providerID: "runtime-parent", id: "test" } })
  await request(`/api/session/${d}/prompt`, { text: "Delegate to a remote subagent." })
  await request(`/api/experimental/session/${d}/wait`, {})
  const delegated = JSON.stringify(parentModel.results)
  assert.match(delegated, /Remote subagent session ses\w+ on .*\(read-only\) finished/, delegated)
  assert.doesNotMatch(delegated, /could not connect|LOCAL ONLY/, delegated)
  assert.match(JSON.stringify(subModel.results), /REMOTE ONLY/, JSON.stringify(subModel.results))
  assert.doesNotMatch(JSON.stringify(subModel.results), /LOCAL ONLY/)
  assert.equal((await command(d, { action: "status" })).phase, "local", "the caller stays local")
  const e = await create()
  assert.equal((await command(e, { action: "connect", target })).phase, "connected")
  await request(`/api/session/${e}/model`, { model: { providerID: "runtime-delegate", id: "test" } })
  await request(`/api/session/${e}/prompt`, { text: "Delegate to a native subagent." })
  await request(`/api/experimental/session/${e}/wait`, {})
  const spawned = JSON.stringify(delegateModel.results)
  const kid = spawned.match(/ses_[A-Za-z0-9]+/)?.[0]
  assert(kid && !/unavailable|disabled/.test(spawned), spawned)
  await request(`/api/experimental/session/${kid}/wait`, {})
  assert.match(JSON.stringify(subModel.results), /REMOTE ONLY/, JSON.stringify(subModel.results))
  assert.equal((await command(kid, { action: "status" })).phase, "connected", "the child shares the parent's target")
  assert.match((await command(kid, { action: "tool", args: { path: "sentinel" } })).content, /REMOTE ONLY/)
  assert.equal((await command(e, { action: "disconnect" })).phase, "local")
  assert.match((await command(kid, { action: "tool", args: { path: "sentinel" } })).error, /parent session .* disconnected.*blocked/)
  console.log("PASS runtime real host: native subagent of a connected session inherits its remote target and is released with it")
  console.log("PASS runtime real host: remote_subagent child session connects, runs remote tools and reports to a local parent")
  console.log("PASS runtime real host: validated model/tool pipeline (all seven remote tools and local delegation), RPC, session isolation, stale calls, failure isolation, disconnect, forks fail closed, shell-style connect arguments")
} finally {
  const exit = child.exitCode === null ? once(child, "exit") : Promise.resolve()
  child.kill("SIGTERM")
  await exit
  await remote.close()
  await model.close()
  await subModel.close()
  await parentModel.close()
  await delegateModel.close()
  await fs.rm(tmp, { recursive: true, force: true })
}
