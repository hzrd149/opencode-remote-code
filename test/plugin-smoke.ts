/**
 * plugin-smoke.ts — loads `dist/index.js` with a fake OpenCode **V2** plugin
 * context, asserts the plugin registers the seven remote tools, and executes
 * every one of them end-to-end against the mock SSH server:
 *
 *   shell, write, read, edit, patch (update + `*** Move to:` over an existing
 *   file + add), glob, grep
 *
 * Each call's effect is checked on the mock server's backing directory, and a
 * recording `permission.assert` verifies the actions each tool requested.
 *
 * Everything fails hard: a missing or unimportable `dist/index.js`, a non-V2
 * export or a failing tool call is a FAIL, never a SKIP.
 */

import fsp from "node:fs/promises"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import type { Check } from "./types.ts"
import { mockKnownHostsFile } from "./mock-ssh-server.ts"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(HERE, "..")
const DEFAULT_DIST = path.join(REPO_ROOT, "dist", "index.js")

const REQUIRED_TOOLS = ["shell", "read", "write", "edit", "patch", "glob", "grep"]
const SETUP_TIMEOUT_MS = 90_000

function withTimeout(promise, ms, label) {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms)
    if (timer.unref) timer.unref()
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

/**
 * Describe what a default export is, without running it.
 * @returns {{kind: "v2"|"v1-function"|"v1-object"|"unknown", detail: string}}
 */
function classify(exported) {
  if (typeof exported === "function") {
    return { kind: "v1-function", detail: "default export is a function (V1 `(input, options) => Hooks` form)" }
  }
  if (exported && typeof exported === "object") {
    if (typeof exported.setup === "function") {
      return { kind: "v2", detail: `V2 plugin definition (id=${exported.id ?? "?"})` }
    }
    if (typeof exported.effect === "function") {
      return { kind: "v2", detail: `V2 effect-style plugin (id=${exported.id ?? "?"})` }
    }
    if (typeof exported.server === "function" || exported.server) {
      return { kind: "v1-object", detail: 'default export is `{ id, server }` (V1 shape)' }
    }
    return {
      kind: "unknown",
      detail: `object without setup/effect/server (keys: ${Object.keys(exported).join(", ") || "none"})`,
    }
  }
  return { kind: "unknown", detail: `default export is ${typeof exported}` }
}

/** Build the fake V2 context described in the task. */
function makeMockContext({ port, user, password }) {
  const asserts: { action: string; resources: string[] }[] = []
  const projectDir = process.cwd()
  const added = []
  const notes = []
  const hooks = new Map<string, (event: any) => void | Promise<void>>()

  const editor = {
    add: (tool) => {
      added.push(tool)
      return tool
    },
    list: () => added.slice(),
    get: (id) => added.find((t) => t.name === id),
    namespace: () => {},
    update: () => {},
    remove: () => {},
  }

  const ctx = {
    options: {
      // Host-key verification stays on: the mock server writes a known_hosts file.
      ssh: `ssh -F none -p ${port} -o UserKnownHostsFile="${mockKnownHostsFile(port)}" ${user}@127.0.0.1`,
      workdir: "/",
      password,
    },
    location: {
      directory: projectDir,
      project: { id: "p", directory: projectDir, canonical: projectDir },
    },
    tool: {
      // V2: `transform` resolves to a Registration ({ dispose }), exactly like
      // ctx.session.hook / ctx.tool.hook do.
      transform: async (cb) => {
        await cb(editor)
        globalThis.__addedTools = added
        return {
          dispose: async () => {
            notes.push("tool registration disposed")
          },
        }
      },
      list: async () => added.slice(),
      reload: async () => {},
      hook: async (name) => {
        notes.push(`tool.hook(${typeof name === "string" ? name : "?"})`)
        return { dispose: async () => {} }
      },
    },
    session: {
      hook: async (name, callback) => {
        notes.push(`session.hook(${typeof name === "string" ? name : "?"})`)
        hooks.set(name, callback)
        return { dispose: async () => { hooks.delete(name) } }
      },
    },
    event: {
      subscribe: () => ({
        [Symbol.asyncIterator]: async function* () {},
      }),
    },
    // Recording permission service: every request is allowed and kept.
    permission: {
      assert: async (input) => {
        asserts.push({ action: input.action, resources: [...(input.resources ?? [])] })
      },
    },
    storage: {
      get: async () => undefined,
      set: async () => {},
      remove: async () => {},
      scan: async () => ({ entries: [] }),
    },
  }

  return { ctx, added, notes, hooks, asserts }
}

/**
 * @param {object} opts
 * @param {number} opts.port          mock SSH server port
 * @param {string} [opts.user]
 * @param {string} [opts.password]
 * @param {string} [opts.distPath]
 * @param {string} [opts.prefix]
 * @returns {Promise<{status:"pass"|"fail"|"skip", checks:Array, reason?:string}>}
 */
export async function runPluginSmoke(opts: {
  port: number
  user?: string
  password?: string
  distPath?: string
  prefix?: string
  /** Real directory behind the mock server's virtual "/" (default test/tmp/remote). */
  rootDir?: string
}) {
  const {
    port,
    user = "testuser",
    password = "testpass",
    distPath = DEFAULT_DIST,
    prefix = "[plugin] ",
    rootDir = path.join(HERE, "tmp", "remote"),
  } = opts

  const checks: Check[] = []
  const say = (line) => console.log(`${prefix}${line}`)
  const record = (name: string, status: "pass" | "fail" | "skip", detail?: string) => {
    checks.push({ name, status, detail })
    if (status === "pass") say(`PASS ${name}`)
    else if (status === "fail") say(`FAIL ${name}\n${prefix}     ${detail}`)
    else say(`SKIP ${name}${detail ? ` (${detail})` : ""}`)
  }
  const failAll = (reason) => {
    record("plugin smoke", "fail", reason)
    return { status: "fail", checks, reason }
  }

  /* ------------------------------ preconditions ------------------------- */

  let stat = null
  try {
    stat = await fsp.stat(distPath)
  } catch {
    /* missing */
  }
  if (!stat || !stat.isFile()) {
    return failAll(`dist/index.js not found at ${distPath} - run \`npm run build\` first`)
  }

  let mod
  try {
    mod = await import(pathToFileURL(distPath).href)
  } catch (err) {
    return failAll(`import failed: ${(err && err.message) || err}`)
  }

  const exported = mod.default
  const shape = classify(exported)
  if (shape.kind !== "v2") {
    return failAll(`dist/index.js is not a V2 plugin -- ${shape.detail}`)
  }

  /* ------------------------------ setup --------------------------------- */

  const { ctx, added, notes, hooks, asserts } = makeMockContext({ port, user, password })

  // Env fallbacks, in case the ported plugin still reads process.env.
  const savedEnv = {
    REMOTE_SSH: process.env.REMOTE_SSH,
    REMOTE_WORKDIR: process.env.REMOTE_WORKDIR,
    REMOTE_PASSWORD: process.env.REMOTE_PASSWORD,
  }
  process.env.REMOTE_SSH = ctx.options.ssh
  process.env.REMOTE_WORKDIR = ctx.options.workdir
  process.env.REMOTE_PASSWORD = ctx.options.password

  const restoreEnv = () => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }

  let cleanup = null
  try {
    const entry = typeof exported.setup === "function" ? exported.setup : exported.effect
    cleanup = await withTimeout(Promise.resolve().then(() => entry.call(exported, ctx)), SETUP_TIMEOUT_MS, "setup")
    record("setup(ctx) completes", "pass")
  } catch (err) {
    record("setup(ctx) completes", "fail", (err && err.message) || String(err))
    restoreEnv()
    return { status: "fail", checks }
  }

  /* ------------------------------ tools --------------------------------- */

  for (const name of ["context", "generate", "compaction"]) {
    try {
      const hook = hooks.get(name)
      if (!hook) throw new Error(`missing ${name} hook`)
      const agent = { type: "text", text: "Custom agent instructions" }
      const event = {
        system: [agent, {
          type: "text", text: "Local workspace",
          metadata: { experimental: { instructions: [{ key: "core/environment", text: "Local workspace" }] } },
        }],
        messages: [{ role: "user", content: [{ type: "text", text: "Keep this message" }] }],
      }
      const messages = JSON.stringify(event.messages)
      await hook(event)
      if (event.system[0] !== agent || event.system[0].text !== "Custom agent instructions") throw new Error("agent prompt changed")
      if (!event.system[1].text.includes("Working directory: /") || event.system[1].text.includes("Local workspace")) throw new Error("remote environment not substituted")
      if (JSON.stringify(event.messages) !== messages) throw new Error("messages changed")
      record(`${name} hook preserves agent and messages, replaces environment`, "pass")
    } catch (err) {
      record(`${name} hook preserves agent and messages, replaces environment`, "fail", err.message)
    }
  }
  record("title hook is not overridden", hooks.has("title") ? "fail" : "pass")

  record(
    "tool.transform registers tools",
    added.length > 0 ? "pass" : "fail",
    added.length > 0 ? "" : "no tools were added through ctx.tool.transform()"
  )

  const names = added.map((t) => t.name)
  for (const required of REQUIRED_TOOLS) {
    const tool = added.find((t) => t.name === required)
    if (!tool) record(`tool "${required}" registered`, "fail", `registered tools: ${names.join(", ") || "none"}`)
    else if (typeof tool.execute !== "function")
      record(`tool "${required}" registered`, "fail", "missing execute() function")
    else record(`tool "${required}" registered`, "pass")
  }

  const extra = names.filter((n) => !REQUIRED_TOOLS.includes(n))
  if (extra.length) say(`NOTE extra tools registered: ${extra.join(", ")}`)
  if (added.length > REQUIRED_TOOLS.length && extra.length === 0) {
    say(`NOTE ${added.length} tools registered (some registered twice?)`)
  }
  if (notes.length) say(`NOTE ${notes.join(", ")}`)

  /* --------------------------- live tool calls ------------------------- */

  const call = {
    sessionID: "ses_mock",
    messageID: "msg_mock",
    id: "tool_mock",
    agent: "build",
    signal: new AbortController().signal,
  }
  const local = (p: string) => path.join(rootDir, ...p.split("/").filter(Boolean))
  const readLocal = (p: string) => fsp.readFile(local(p), "utf8")
  const summary = (list) => list.map((a) => `${a.action}:${a.resources.join("|")}`)

  /**
   * Execute one tool, then check its output, its effect and the permission
   * actions it requested (exactly `expected`, in order).
   */
  const run = async (
    label: string,
    name: string,
    args: Record<string, unknown>,
    expected: string[],
    verify: (text: string) => Promise<void> | void
  ) => {
    const tool = added.find((t) => t.name === name)
    try {
      if (!tool) throw new Error(`tool ${name} is not registered`)
      const before = asserts.length
      const result = await withTimeout(Promise.resolve().then(() => tool.execute(args, call)), 60_000, `${name} execute`)
      const text = typeof result?.content === "string" ? result.content : JSON.stringify(result ?? "")
      await verify(text)
      const got = summary(asserts.slice(before))
      if (JSON.stringify(got) !== JSON.stringify(expected)) {
        throw new Error(`permission requests ${JSON.stringify(got)}, expected ${JSON.stringify(expected)}`)
      }
      record(label, "pass")
    } catch (err) {
      record(label, "fail", (err && err.message) || String(err))
    }
  }
  const expect = (cond: unknown, message: string) => {
    if (!cond) throw new Error(message)
  }

  await fsp.rm(local("/smoke"), { recursive: true, force: true })

  await run("shell executes over the mock server", "shell", { command: "echo plugin-smoke-ok", description: "echo" },
    ["shell:echo plugin-smoke-ok"], (text) => expect(text.includes("plugin-smoke-ok"), `unexpected output: ${text.slice(0, 400)}`))

  await run("write creates a file (and its parent directory)", "write", { filePath: "/smoke/a.txt", content: "alpha\nbeta\n" },
    ["edit:smoke/a.txt"], async () => expect((await readLocal("/smoke/a.txt")) === "alpha\nbeta\n", "file content differs"))

  await run("read returns numbered lines", "read", { path: "/smoke/a.txt" },
    ["read:smoke/a.txt"], (text) => expect(text.includes("1: alpha") && text.includes("2: beta"), `unexpected read: ${text.slice(0, 400)}`))

  await run("edit replaces text in place", "edit", { filePath: "/smoke/a.txt", oldString: "beta", newString: "gamma" },
    ["edit:smoke/a.txt"], async () => expect((await readLocal("/smoke/a.txt")) === "alpha\ngamma\n", "edit not applied"))

  await fsp.writeFile(local("/smoke/b.txt"), "stale b\n")
  const patchText = [
    "*** Begin Patch",
    "*** Update File: smoke/a.txt",
    "*** Move to: smoke/b.txt",
    "@@",
    " alpha",
    "-gamma",
    "+delta",
    "*** Add File: smoke/c.txt",
    "+created by patch",
    "*** End Patch",
  ].join("\n")
  await run("patch updates, moves over an existing file and adds", "patch", { patchText },
    ["edit:smoke/a.txt|smoke/b.txt|smoke/c.txt"], async () => {
      expect((await readLocal("/smoke/b.txt")) === "alpha\ndelta\n", "moved file content differs")
      expect((await readLocal("/smoke/c.txt")) === "created by patch\n", "added file content differs")
      const gone = await fsp.stat(local("/smoke/a.txt")).then(() => false, () => true)
      expect(gone, "move source still exists")
    })

  await run("glob lists matching files", "glob", { pattern: "*.txt", path: "/smoke" },
    ["glob:*.txt"], (text) => expect(text.includes("/smoke/b.txt") && text.includes("/smoke/c.txt"), `unexpected glob: ${text}`))

  await run("grep finds file contents", "grep", { pattern: "delta", path: "/smoke" },
    ["grep:delta"], (text) => expect(text.includes("/smoke/b.txt:") && text.includes("Line 2: delta"), `unexpected grep: ${text}`))

  await run("grep reports no matches honestly", "grep", { pattern: "no-such-token-xyz", path: "/smoke" },
    ["grep:no-such-token-xyz"], (text) => expect(text.includes("No matches found"), `unexpected grep: ${text}`))

  const leftovers = (await fsp.readdir(local("/smoke")).catch(() => [])).filter((n) => /\.(tmp|bak)$/.test(n))
  record("no temp files left behind", leftovers.length === 0 ? "pass" : "fail", leftovers.join(", "))

  /* ------------------------------ cleanup ------------------------------- */

  if (typeof cleanup === "function") {
    try {
      await withTimeout(Promise.resolve().then(() => cleanup()), 30_000, "cleanup")
      record("cleanup() runs", "pass")
    } catch (err) {
      record("cleanup() runs", "fail", (err && err.message) || String(err))
    }
  }
  restoreEnv()

  const failed = checks.filter((c) => c.status === "fail")
  return { status: failed.length === 0 ? "pass" : "fail", checks }
}

export default runPluginSmoke
