import assert from "node:assert/strict"
import fs from "node:fs/promises"
import path from "node:path"
import os from "node:os"
import { splitArguments } from "../dist/target-arguments.js"
import { fileURLToPath } from "node:url"
import { OpenCode } from "@opencode/client"
import {
  parseArguments, sessionDirectory, assertLocalEndpoint, runCLI, attach, opencodeCommand, describeError, WINDOWS_AGENT_PIPE,
} from "../dist/cli.js"

const parsed = parseArguments(["alice@[::1]", "--workdir", "C:/My Project", "--port", "2222"])
assert.deepEqual(parseArguments(["host"]), {
  host: "host", user: os.userInfo().username, port: 22, workdir: "~", key: undefined, agentSocket: undefined, sessionID: undefined,
})
assert.equal(parsed.host, "::1")
assert.equal(parsed.user, "alice")
assert.equal(parsed.workdir, "C:/My Project")
assert.equal(parsed.port, 2222)
assert.equal(parseArguments(["--help"]), undefined)
for (const host of ["server.example", "192.168.1.20", "::1", "[::ffff:192.0.2.1]"]) {
  const defaults = parseArguments([host])
  assert.equal(defaults.user, os.userInfo().username)
  assert.equal(defaults.workdir, "~")
  assert.equal(defaults.port, 22)
}
const quoted = parseArguments(splitArguments(`alice@host --workdir '/path with spaces' --agent-socket "/agent socket"`), false)
assert.equal(quoted.workdir, "/path with spaces")
assert.equal(quoted.agentSocket, "/agent socket")
assert.deepEqual(splitArguments(`a\\ b 'literal $HOME $(id)' "C:\\Users\\alice" '' ab"cd"`),
  ["a b", "literal $HOME $(id)", "C:\\Users\\alice", "", "abcd"])
for (const text of ["'unfinished", '"unfinished', '"ends in escaped quote\\"']) assert.throws(() => splitArguments(text), /quote/)
// Backslashes are literal except before whitespace or a quote: unquoted Windows paths survive.
assert.deepEqual(splitArguments(String.raw`--agent-socket \\.\pipe\openssh-ssh-agent --key C:\Users\me\.ssh\id_ed25519`),
  ["--agent-socket", String.raw`\\.\pipe\openssh-ssh-agent`, "--key", String.raw`C:\Users\me\.ssh\id_ed25519`])
// A trailing backslash stays literal; quote a drive root that is followed by more arguments.
assert.deepEqual(splitArguments(`"\\\\server\\share\\x" 'C:\\' trailing\\ C:\\`),
  ["\\\\server\\share\\x", "C:\\", "trailing C:\\"])
assert.deepEqual(splitArguments(String.raw`it\'s "say \"hi\"" a\"b`), ["it's", 'say "hi"', 'a"b'])
assert.deepEqual(splitArguments("one\\\ntwo"), ["onetwo"])
for (const text of ["host:22", "[::1]:22", "[abcd]", "host --workdir", "host --unknown x", "host --session ses_test", "host --key k --agent-socket a"]) {
  assert.throws(() => parseArguments(splitArguments(text), false), undefined, text)
}
for (const args of [[], ["host", "--workdir"], ["host", "--port", "0"], ["host", "--port", "1e3"],
  ["host", "--port", "65536"], ["host", "--server", "http://elsewhere"], ["host", "--", "--standalone"],
  ["host", "extra"], ["a@host", "--user", "b"], ["ssh://host"], ["host", "--workdir", "a", "--workdir", "b"]]) {
  assert.throws(() => parseArguments(args), undefined, JSON.stringify(args))
}
assert.notEqual(sessionDirectory(parsed), sessionDirectory({ ...parsed, port: 22 }))
assert.notEqual(sessionDirectory(parsed), sessionDirectory({ ...parsed, workdir: "C:/My_Project" }))
assert.notEqual(sessionDirectory(parsed), sessionDirectory({ ...parsed, user: "bob" }))
// Case-insensitive hostnames and trailing separators name the same target directory.
const named = parseArguments(["alice@Server.Example", "--workdir", "/srv/app/"])
assert.equal(sessionDirectory(named), sessionDirectory({ ...named, host: "server.example", workdir: "/srv/app" }))
assert.equal(path.basename(sessionDirectory(named)).startsWith("server_example-"), true)
assert.equal(sessionDirectory({ ...named, workdir: "C:/" }), sessionDirectory({ ...named, workdir: "C:\\" }))
assert.notEqual(sessionDirectory({ ...named, workdir: "/" }), sessionDirectory({ ...named, workdir: "~" }))
for (const url of ["https://example.com", "http://192.0.2.1", "http://localhost.evil", "http://a:b@localhost"]) {
  assert.throws(() => assertLocalEndpoint({ url }))
}
assertLocalEndpoint({ url: "http://127.0.0.1:1234" })
await assert.rejects(runCLI(["host"], { env: {}, platform: "linux", ensure: () => assert.fail("must not start service") }), /SSH_AUTH_SOCK/)
await assert.rejects(runCLI(["host"], { env: { SSH_AUTH_SOCK: "  " }, platform: "linux", ensure: () => assert.fail("must not start service") }), /SSH_AUTH_SOCK/)
assert.equal(await runCLI(["--help"], { ensure: () => assert.fail("help must not start service"), report() {} }), 0)
console.log("PASS CLI arguments, target directory identity, local endpoint boundary, missing terminal agent")

const root = fileURLToPath(new URL("./tmp/", import.meta.url))
await fs.mkdir(root, { recursive: true })
const home = await fs.mkdtemp(path.join(root, "cli-flow-"))
const make = Object.getOwnPropertyDescriptor(OpenCode, "make")
try {
  const directory = sessionDirectory(parseArguments(["host"]), home)
  const endpoint = { url: "http://127.0.0.1:1234" }
  const location = { directory }
  const user = os.userInfo().username
  let connected = false, fail = false, attached = 0, created = 0
  let status: Record<string, unknown> = { phase: "local" }
  const commands = [], removed = [], connects = []
  Object.defineProperty(OpenCode, "make", { configurable: true, value: options => {
    assert.equal(options.baseUrl, endpoint.url)
    return {
      session: {
        create: async input => { assert.deepEqual(input, { location }); created++; return { id: "ses_test", location } },
        get: async input => ({ id: input.sessionID, location }),
        remove: async input => { removed.push(input.sessionID) },
        command: async input => { commands.push(input) },
      },
      rpc: () => ({
        status: async input => ({ sessionID: input.sessionID, ...status }),
        connect: async (input, context) => {
          connects.push(input)
          assert.deepEqual(context, { location })
          if (fail) throw Error("connect failed", { cause: Error("ssh handshake refused") })
          connected = true
          return { phase: "connected" }
        },
      }),
    }
  } })
  const deps = { home, env: { SSH_AUTH_SOCK: "/caller/agent" }, platform: "linux" as NodeJS.Platform, ensure: async () => endpoint, report() {},
    attach: async (...args) => {
      assert.equal(connected, true)
      assert.deepEqual(args, [endpoint, directory, "ses_test", deps.env])
      attached++
      return 7
    } }
  assert.equal(await runCLI(["host"], deps), 7)
  assert.deepEqual(connects, [{ sessionID: "ses_test", target: { host: "host", user, port: 22, workdir: "~", agentSocket: "/caller/agent" } }])
  // The plugin wake must not be `/remote status`, which queues a transcript message.
  assert.deepEqual(commands, [{ sessionID: "ses_test", name: "remote", text: "wake" }])
  assert.deepEqual(removed, [])

  fail = true; connected = false
  const error = await runCLI(["host"], deps).then(() => assert.fail("must reject"), error => error)
  assert.match(error.message, /connect failed/)
  assert.match(describeError(error), /connect failed\n  caused by: ssh handshake refused/)
  assert.equal(attached, 1, "connect failure must not open the TUI")
  assert.deepEqual(removed, ["ses_test"], "a newly created session is removed after a failed connect")
  // --session never deletes a session the launcher did not create.
  await assert.rejects(runCLI(["host", "--session", "ses_test"], deps), /connect failed/)
  assert.deepEqual(removed, ["ses_test"])
  fail = false

  // Reattach to a session already connected to the same target, without reconnecting.
  status = { phase: "connected", host: "HOST", port: 22, user, workdir: "/home/someone" }
  connects.length = 0; connected = true
  assert.equal(await runCLI(["host", "--session", "ses_test"], deps), 7)
  assert.equal(connects.length, 0)
  assert.equal(attached, 2)
  // An ssh-config alias reports its resolved HostName as host; the alias still matches.
  status = { phase: "connected", host: "10.0.0.5", alias: "Host", port: 22, user, workdir: "/home/someone" }
  assert.equal(await runCLI(["host", "--session", "ses_test"], deps), 7)
  assert.equal(connects.length, 0)
  assert.equal(attached, 3)
  status = { phase: "connected", host: "other", port: 22, user, workdir: "/home/someone" }
  await assert.rejects(runCLI(["host", "--session", "ses_test"], deps), /connected to .*other.*\/remote disconnect/)
  status = { phase: "connecting" }
  await assert.rejects(runCLI(["host", "--session", "ses_test"], deps), /still connecting/)
  const absolute = sessionDirectory(parseArguments(["host", "--workdir", "/srv/app"]), home)
  status = { phase: "connected", host: "host", port: 22, user, workdir: "/srv/other" }
  await assert.rejects(runCLI(["host", "--workdir", "/srv/app", "--session", "ses_test"], {
    ...deps, directory: () => directory,
  }), /\/srv\/other/)
  status = { phase: "connected", host: "host", port: 22, user, workdir: "/srv/app" }
  assert.equal(await runCLI(["host", "--workdir", "/srv/app/", "--session", "ses_test"], { ...deps, directory: () => directory }), 7)
  assert.notEqual(absolute, directory)
  assert.equal(attached, 4)
  assert.equal(created, 2)

  // Runtime missing: the created session is cleaned up and the cause is kept.
  status = { phase: "local" }
  Object.defineProperty(OpenCode, "make", { configurable: true, value: () => ({
    session: {
      create: async () => ({ id: "ses_lost", location }),
      remove: async input => { removed.push(input.sessionID) },
      command: async () => { throw Error("Unknown command") },
    },
    rpc: () => ({ status: async () => { throw Error("RPC is unavailable: remote-code.runtime") } }),
  }) })
  const unavailable = await runCLI(["host"], deps).then(() => assert.fail("must reject"), error => error)
  assert.match(describeError(unavailable), /Remote runtime unavailable[\s\S]*caused by: RPC is unavailable/)
  assert.deepEqual(removed, ["ses_test", "ses_lost"])
  console.log("PASS CLI caller agent, silent wake, connect-before-attach, reattach same target, failed connect cleanup, error causes")

  // Windows: the OpenSSH agent pipe is the default agent; `~\` expands like `~/`.
  let captured
  Object.defineProperty(OpenCode, "make", { configurable: true, value: () => ({
    session: { create: async () => ({ id: "ses_win", location }), command: async () => {} },
    rpc: () => ({ status: async () => ({ phase: "local" }), connect: async input => { captured = input.target; return { phase: "connected" } } }),
  }) })
  const win = { ...deps, env: {}, platform: "win32" as NodeJS.Platform, attach: async () => 0 }
  assert.equal(await runCLI(["host"], win), 0)
  assert.equal(captured.agentSocket, WINDOWS_AGENT_PIPE)
  assert.equal(WINDOWS_AGENT_PIPE, "\\\\.\\pipe\\openssh-ssh-agent")
  assert.equal(await runCLI(["host"], { ...win, env: { SSH_AUTH_SOCK: "/explicit/agent" } }), 0)
  assert.equal(captured.agentSocket, "/explicit/agent")
  assert.equal(await runCLI(["host", "--key", "~\\.ssh\\id_ed25519"], win), 0)
  assert.equal(captured.key, path.resolve(path.join(home, ".ssh\\id_ed25519")))
  assert.equal(captured.agentSocket, undefined)
  assert.equal(await runCLI(["host", "--agent-socket", "~/agent.sock"], { ...deps, attach: async () => 0 }), 0)
  assert.equal(captured.agentSocket, path.join(home, "agent.sock"))
  console.log("PASS CLI Windows agent pipe default, ~ expansion for --key and --agent-socket")
} finally {
  Object.defineProperty(OpenCode, "make", make)
  await fs.rm(home, { recursive: true, force: true })
}

{
  // POSIX spawns the binary directly; OPENCODE_BIN overrides it.
  assert.deepEqual(opencodeCommand(["a b"], {}, "linux"), { command: "opencode", args: ["a b"], verbatim: false })
  assert.equal(opencodeCommand([], { OPENCODE_BIN: "/opt/oc" }, "linux").command, "/opt/oc")
  // Windows resolves PATH x PATHEXT itself: Node's lookup never finds .cmd shims.
  const files = new Set(["C:\\npm\\opencode.cmd", "C:\\bin\\opencode.exe"])
  const exists = file => files.has(file.replace(/\.(EXE|CMD)$/, ext => ext.toLowerCase())) // NTFS is case-insensitive
  const env = { Path: "C:\\missing;C:\\npm;C:\\bin", PATHEXT: ".EXE;.CMD", ComSpec: "C:\\Windows\\cmd.exe" }
  const shim = opencodeCommand(["C:\\Users\\A B (x)\\dir", "--server", "http://127.0.0.1:1", "--session", "ses_1"], env, "win32", exists)
  assert.deepEqual(shim, {
    command: "C:\\Windows\\cmd.exe",
    args: ["/d", "/s", "/c", '""C:\\npm\\opencode.CMD" "C:\\Users\\A B (x)\\dir" "--server" "http://127.0.0.1:1" "--session" "ses_1""'],
    verbatim: true,
  })
  assert.throws(() => opencodeCommand(["C:\\100%dir"], env, "win32", exists), /OPENCODE_BIN/)
  assert.throws(() => opencodeCommand(['say "hi"'], env, "win32", exists), /OPENCODE_BIN/)
  assert.match(opencodeCommand(["C:\\dir\\"], env, "win32", exists).args[3], /"C:\\dir\\\\"/)
  files.delete("C:\\npm\\opencode.cmd")
  assert.deepEqual(opencodeCommand(["x"], env, "win32", exists), { command: "C:\\bin\\opencode.EXE", args: ["x"], verbatim: false })
  assert.equal(opencodeCommand(["x"], { ...env, OPENCODE_BIN: "D:\\oc\\opencode" }, "win32", file => file === "D:\\oc\\opencode.EXE").command, "D:\\oc\\opencode.EXE")
  assert.equal(opencodeCommand(["x"], { Path: "" }, "win32", () => false).command, "opencode")
  assert.equal(describeError({ message: "outer", cause: "inner" }), "outer\n  caused by: inner")
  assert.equal(describeError(undefined), "Launch failed")
  console.log("PASS CLI opencode spawn: POSIX direct, Windows PATHEXT resolution, quoted .cmd shims, unsafe arguments refused")
}

if (process.platform !== "win32") {
  const tmp = await fs.mkdtemp(path.join(root, "cli-attach-"))
  try {
    const report = path.join(tmp, "report.json")
    await fs.writeFile(path.join(tmp, "opencode"), `#!${process.execPath}
import fs from 'node:fs';
fs.writeFileSync(process.env.ATTACH_REPORT, JSON.stringify({argv:process.argv.slice(2), cwd:process.cwd(), password:process.env.OPENCODE_PASSWORD}));
// A terminal Ctrl+C reaches the whole foreground group; the launcher must survive it.
if (process.env.ATTACH_INTERRUPT) { process.kill(process.ppid, "SIGINT"); await new Promise(r => setTimeout(r, 200)); }
process.exit(9);
`, { mode: 0o700 })
    const env: NodeJS.ProcessEnv = { ...process.env, PATH: tmp, ATTACH_REPORT: report, OPENCODE_PASSWORD: "wrong inherited password" }
    delete env.OPENCODE_BIN
    const listeners = process.listenerCount("SIGINT")
    const endpoint = { url: "http://127.0.0.1:1234", auth: { type: "basic" as const, username: "opencode", password: "test service secret" } }
    assert.equal(await attach(endpoint, tmp, "ses_test", env), 9)
    const result = JSON.parse(await fs.readFile(report, "utf8"))
    assert.deepEqual(result.argv, [tmp, "--server", endpoint.url, "--session", "ses_test"])
    assert.equal(result.cwd, tmp)
    assert.equal(result.password, endpoint.auth.password)
    assert.equal(await attach({ url: endpoint.url }, tmp, "ses_test", env), 9)
    assert.equal(JSON.parse(await fs.readFile(report, "utf8")).password, undefined)
    assert.equal(await attach(endpoint, tmp, "ses_test", { ...env, ATTACH_INTERRUPT: "1" }), 9)
    assert.equal(process.listenerCount("SIGINT"), listeners, "SIGINT guard is removed after the TUI exits")
    await assert.rejects(attach(endpoint, tmp, "ses_test", { PATH: path.join(tmp, "missing") }), /ENOENT/)
    assert.equal(process.listenerCount("SIGINT"), listeners)
    console.log("PASS CLI attachment pins service/session, env-only authentication, exit status, parent ignores SIGINT, spawn failure")
  } finally { await fs.rm(tmp, { recursive: true, force: true }) }
}
