/**
 * Suite: `~/.ssh/config` resolution, proxy option parsing, auth selection
 * (encrypted keys, IdentitiesOnly agent filtering, Windows agent default,
 * keyboard-interactive) and the agent-forwarding refusal. Pure unit checks:
 * no SSH server, no real agent.
 *
 * Usage: pnpm run build && npx tsx test/ssh-config.ts
 */
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import ssh2 from "ssh2"

import { describeRemoteConfig, loadConfig, redactSecrets } from "../dist/config.js"
import {
  expandSshTokens,
  parseProxyJump,
  parseSshConfigLine,
  resolveSshConfig,
  sshPatternListMatch,
} from "../dist/ssh-config.js"
import { FilteredAgent, MAX_KEY_FILE_BYTES, resolveSSHAuth, WINDOWS_OPENSSH_AGENT_PIPE } from "../dist/ssh-auth.js"
import { parseSshOptions } from "../dist/ssh-options.js"

const { utils } = ssh2

let failures = 0
async function check(name: string, fn: () => void | Promise<void>) {
  try {
    await fn()
    console.log(`PASS ${name}`)
  } catch (err) {
    failures++
    console.log(`FAIL ${name}: ${(err as Error)?.stack ?? err}`)
  }
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "oc-sshcfg-"))
const HOME = path.join(TMP, "home")
fs.mkdirSync(path.join(HOME, ".ssh", "conf.d"), { recursive: true })

/** Capture console.warn while `fn` runs. */
function captureWarnings(fn: () => void): string[] {
  const warnings: string[] = []
  const original = console.warn
  console.warn = (...args: unknown[]) => void warnings.push(args.map(String).join(" "))
  try {
    fn()
  } finally {
    console.warn = original
  }
  return warnings
}

function writeConfig(name: string, text: string): string {
  const file = path.join(TMP, name)
  fs.writeFileSync(file, text)
  return file
}

await check("config lines: Key Value, Key=Value, quotes and comments", () => {
  assert.deepEqual(parseSshConfigLine("  HostName example.com # comment")?.args, ["example.com"])
  assert.deepEqual(parseSshConfigLine("Port=2222")?.args, ["2222"])
  assert.deepEqual(parseSshConfigLine('IdentityFile "/a b/id_ed25519"')?.args, ["/a b/id_ed25519"])
  assert.equal(parseSshConfigLine("ProxyCommand nc %h %p # keep")?.raw, "nc %h %p # keep")
  assert.equal(parseSshConfigLine("# only a comment"), undefined)
  assert.equal(parseSshConfigLine("   "), undefined)
})

await check("host patterns: wildcards, ? and negation veto", () => {
  assert.equal(sshPatternListMatch("web1.example.com", ["*.example.com"]), true)
  assert.equal(sshPatternListMatch("web1.example.com", ["web?.example.com"]), true)
  assert.equal(sshPatternListMatch("bad.example.com", ["*.example.com", "!bad.example.com"]), false)
  assert.equal(sshPatternListMatch("WEB1.EXAMPLE.COM", ["web1.example.com"]), true)
  assert.equal(sshPatternListMatch("other", ["a,b,other"]), true)
  assert.equal(sshPatternListMatch("x", ["!y"]), false, "negation alone never matches")
})

await check("first value wins, IdentityFile accumulates, Include globs relative to ~/.ssh", () => {
  fs.writeFileSync(path.join(HOME, ".ssh", "conf.d", "10-a.conf"), "Host box\n  User from-include\n  IdentityFile ~/.ssh/inc_key\n")
  fs.writeFileSync(path.join(HOME, ".ssh", "conf.d", "20-b.conf"), "Host box\n  Port 2200\n")
  const file = writeConfig("first-wins", [
    "Host box",
    "  HostName box.internal",
    "  IdentityFile ~/.ssh/first",
    "Include conf.d/*.conf",
    "Host *",
    "  User fallback",
    "  Port 22",
    "  HostName ignored.example",
    "  IdentityFile ~/.ssh/second",
  ].join("\n"))
  const cfg = resolveSshConfig({ host: "box", file, home: HOME })
  assert.equal(cfg.get("hostname"), "box.internal")
  assert.equal(cfg.get("user"), "from-include")
  assert.equal(cfg.get("port"), "2200")
  assert.deepEqual(cfg.all("identityfile"), ["~/.ssh/first", "~/.ssh/inc_key", "~/.ssh/second"])
  const other = resolveSshConfig({ host: "other", file, home: HOME })
  assert.equal(other.get("user"), "fallback")
  assert.equal(other.get("hostname"), "ignored.example")
})

await check("Match host/originalhost/user/all and negation; Match exec is never run", () => {
  const marker = path.join(TMP, "exec-ran")
  const file = writeConfig("match", [
    "Host alias",
    "  HostName real.example",
    "Match host real.example user deploy",
    "  Port 2022",
    "Match originalhost alias !user root",
    "  ConnectTimeout 7",
    `Match exec "touch ${marker}"`,
    "  IdentitiesOnly yes",
    "Match all",
    "  ServerAliveInterval 15",
  ].join("\n"))
  let cfg!: ReturnType<typeof resolveSshConfig>
  const warnings: string[] = []
  cfg = resolveSshConfig({ host: "alias", user: "deploy", file, home: HOME, warn: (_k, m) => warnings.push(m) })
  assert.equal(cfg.get("port"), "2022")
  assert.equal(cfg.get("connecttimeout"), "7")
  assert.equal(cfg.get("identitiesonly"), undefined, "Match exec blocks do not apply")
  assert.equal(cfg.get("serveraliveinterval"), "15")
  assert.ok(warnings.some((w) => /Match exec/.test(w)), "a warning explains Match exec")
  assert.equal(fs.existsSync(marker), false, "the exec command never ran")
  const root = resolveSshConfig({ host: "alias", user: "root", file, home: HOME, warn: () => {} })
  assert.equal(root.get("connecttimeout"), undefined)
  assert.equal(root.get("port"), undefined)
})

await check("tokens %h %p %r %u %d %n %% expand", () => {
  const out = expandSshTokens("%h:%p:%r:%n:%%:%d", { h: "host", p: "22", r: "me", n: "alias", d: "/home/me" })
  assert.equal(out, "host:22:me:alias:%:/home/me")
  assert.equal(expandSshTokens("%Z stays", {}), "%Z stays")
})

await check("loadConfig: alias resolution, tokens and explicit values win", () => {
  const file = writeConfig("alias", [
    "Host prod",
    "  HostName 10.0.0.5",
    "  User deploy",
    "  Port 2222",
    "  IdentityFile ~/.ssh/%h_%r_%p",
    "  IdentitiesOnly yes",
    "  StrictHostKeyChecking accept-new",
    "  UserKnownHostsFile ~/.ssh/kh_%h",
    "  ServerAliveInterval 30",
  ].join("\n"))
  const config = loadConfig({ host: "prod", sshConfig: file })!
  assert.equal(config.host, "10.0.0.5")
  assert.equal(config.hostAlias, "prod")
  assert.equal(config.user, "deploy")
  assert.equal(config.port, 2222)
  assert.deepEqual(config.identityFiles, [path.join(os.homedir(), ".ssh", "10.0.0.5_deploy_2222")])
  assert.equal(config.identitiesOnly, true)
  const opts = parseSshOptions(config.extraOptions)
  assert.equal(opts.get("stricthostkeychecking"), "accept-new")
  assert.equal(opts.get("userknownhostsfile"), "~/.ssh/kh_10.0.0.5")
  assert.equal(opts.get("serveraliveinterval"), "30")

  const explicit = loadConfig({
    ssh: "ssh -p 2200 -o StrictHostKeyChecking=yes root@prod",
    sshConfig: file,
  })!
  assert.equal(explicit.port, 2200)
  assert.equal(explicit.user, "root")
  assert.equal(parseSshOptions(explicit.extraOptions).get("stricthostkeychecking"), "yes", "-o beats ssh config")

  const structured = loadConfig({
    ssh: "ssh -o StrictHostKeyChecking=accept-new prod",
    sshConfig: file,
    strictHostKeyChecking: "no",
    knownHostsFile: ["~/kh one", "/etc/kh"],
  })!
  const so = parseSshOptions(structured.extraOptions)
  assert.equal(so.get("stricthostkeychecking"), "no", "structured option beats -o")
  assert.equal(so.get("userknownhostsfile"), `"${path.join(os.homedir(), "kh one")}" "/etc/kh"`)
  assert.throws(() => loadConfig({ host: "h", sshConfig: false, strictHostKeyChecking: "maybe" }), /strictHostKeyChecking/)
})

await check("sshConfig: false / -F none disable ssh config; -F <file> selects one", () => {
  const file = writeConfig("disable", "Host thing\n  HostName resolved.example\n  Port 2022\n")
  assert.equal(loadConfig({ host: "thing", sshConfig: false })!.host, "thing")
  assert.equal(loadConfig({ host: "thing", sshConfig: "none" })!.host, "thing")
  assert.equal(loadConfig({ ssh: `ssh -F none thing` })!.host, "thing")
  const viaFlag = loadConfig({ ssh: `ssh -F ${file} thing` })!
  assert.equal(viaFlag.host, "resolved.example")
  assert.equal(viaFlag.port, 2022)
})

await check("ProxyJump values: chains, user@host:port, IPv6 and none", () => {
  assert.deepEqual(parseProxyJump("a, bob@b:2222,ssh://c@[::1]:22"), [
    { host: "a" },
    { host: "b", user: "bob", port: 2222 },
    { host: "::1", user: "c", port: 22 },
  ])
  assert.deepEqual(parseProxyJump("none"), [])
  assert.throws(() => parseProxyJump("bad host:x"), /invalid ProxyJump hop/)
})

await check("ProxyJump: -J, -o, structured and ssh config; hops resolved through ssh config", () => {
  const file = writeConfig("jump", [
    "Host target",
    "  HostName 192.0.2.10",
    "  ProxyJump bastion",
    "Host bastion",
    "  HostName bastion.example",
    "  User jumper",
    "  Port 2201",
    "  IdentityFile ~/.ssh/bastion_key",
    "  ProxyJump outer",
    "Host outer",
    "  HostName outer.example",
    "Host loop1",
    "  ProxyJump loop2",
    "Host loop2",
    "  ProxyJump loop1",
  ].join("\n"))
  const fromConfig = loadConfig({ host: "target", user: "me", sshConfig: file })!
  assert.deepEqual(fromConfig.proxyJump!.map((h) => `${h.user}@${h.host}:${h.port}`), [
    `${os.userInfo().username}@outer.example:22`,
    "jumper@bastion.example:2201",
  ])
  assert.deepEqual(fromConfig.proxyJump![1]!.identityFiles, [path.join(os.homedir(), ".ssh", "bastion_key")])
  assert.match(describeRemoteConfig(fromConfig), /jump=.*outer\.example:22>jumper@bastion\.example:2201/)

  const flag = loadConfig({ ssh: "ssh -J a@j1:2022,j2 me@h", sshConfig: false })!
  assert.deepEqual(flag.proxyJump!.map((h) => `${h.user}@${h.host}:${h.port}`), [
    "a@j1:2022",
    `${os.userInfo().username}@j2:22`,
  ])
  assert.equal(loadConfig({ ssh: "ssh -o ProxyJump=j me@h", sshConfig: false })!.proxyJump![0]!.host, "j")
  assert.equal(loadConfig({ host: "h", proxyJump: "x@j", sshConfig: false })!.proxyJump![0]!.user, "x")
  assert.equal(loadConfig({ host: "target", proxyJump: "none", sshConfig: file })!.proxyJump, undefined, "explicit none wins")
  assert.throws(() => loadConfig({ host: "loop1", sshConfig: file }), /ProxyJump loop/)
  assert.throws(() => loadConfig({ host: "h", proxyJump: "j", proxyCommand: "nc %h %p", sshConfig: false }), /keep exactly one/)
})

await check("ProxyCommand: tokens expanded; first of ProxyJump/ProxyCommand wins; never logged", () => {
  const file = writeConfig("proxycmd", [
    "Host cmd",
    "  HostName real.example",
    "  User bob",
    "  ProxyCommand cloudflared access ssh --hostname %h --port %p --user %r %%",
    "  ProxyJump ignored",
  ].join("\n"))
  const config = loadConfig({ host: "cmd", sshConfig: file })!
  assert.equal(config.proxyCommand, "cloudflared access ssh --hostname real.example --port 22 --user bob %")
  assert.equal(config.proxyJump, undefined)
  assert.ok(!describeRemoteConfig(config).includes("cloudflared"), "the command is never logged")
  assert.match(describeRemoteConfig(config), /proxy=command/)
  assert.equal(loadConfig({ host: "cmd", sshConfig: file, proxyCommand: "none" })!.proxyCommand, undefined)
  const flag = loadConfig({ ssh: `ssh -o "ProxyCommand=nc %h %p" box`, sshConfig: false })!
  assert.equal(flag.proxyCommand, "nc box 22")
})

await check("IdentityAgent: none disables the agent, paths expand, explicit agentSocket wins", () => {
  const file = writeConfig("agent", "Host off\n  IdentityAgent none\nHost sock\n  IdentityAgent ~/agent.%r\n")
  assert.equal(loadConfig({ host: "off", sshConfig: file })!.agentDisabled, true)
  assert.equal(loadConfig({ host: "sock", user: "u", sshConfig: file })!.agentSocket, path.join(os.homedir(), "agent.u"))
  assert.equal(loadConfig({ host: "sock", agentSocket: "/x.sock", sshConfig: file })!.agentSocket, "/x.sock")
})

await check("-A / ForwardAgent are refused with a clear warning, never silently", () => {
  const file = writeConfig("fwd", "Host fwd\n  ForwardAgent yes\n")
  const warnings = captureWarnings(() => {
    loadConfig({ ssh: "ssh -A user@host-a", sshConfig: false })
    loadConfig({ host: "fwd", sshConfig: file })
  })
  assert.ok(warnings.some((w) => /agent forwarding is intentionally not supported/i.test(w)), warnings.join("\n"))
})

await check("mirror option is ignored with a warning and absent from the description", () => {
  const warnings = captureWarnings(() => {
    const config = loadConfig({ host: "h", mirror: "/tmp/somewhere", sshConfig: false })!
    assert.ok(!describeRemoteConfig(config).includes("mirror"))
    assert.notEqual(config.mirrorRoot, "/tmp/somewhere")
  })
  assert.ok(warnings.some((w) => /"mirror" is ignored/.test(w)), warnings.join("\n"))
})

// ---- auth ---------------------------------------------------------------------

const keyDir = path.join(TMP, "keys")
fs.mkdirSync(keyDir)
function writeKey(name: string, passphrase?: string) {
  const pair = utils.generateKeyPairSync("ed25519", passphrase ? { passphrase, cipher: "aes256-ctr", rounds: 4 } : undefined)
  const file = path.join(keyDir, name)
  fs.writeFileSync(file, pair.private, { mode: 0o600 })
  fs.writeFileSync(`${file}.pub`, `${pair.public}\n`)
  const parsed = utils.parseKey(pair.public)
  return { file, blob: (Array.isArray(parsed) ? parsed[0] : parsed as ssh2.ParsedKey).getPublicSSH() }
}
const plain = writeKey("plain")
const locked = writeKey("locked_secret_name", "correct horse")

await check("encrypted key: actionable error without the path; passphrase option decrypts", () => {
  let message = ""
  try {
    resolveSSHAuth({ identity: locked.file, agentDisabled: true, user: "u" }, {})
  } catch (err) {
    message = (err as Error).message
  }
  assert.match(message, /passphrase-protected \(encrypted\)/)
  assert.match(message, /ssh-add/)
  assert.ok(!message.includes("locked_secret_name") && !message.includes(keyDir), message)
  const ok = resolveSSHAuth({ identity: locked.file, passphrase: "correct horse", user: "u" }, {})
  assert.ok(Buffer.isBuffer(ok.privateKey))
  assert.throws(() => resolveSSHAuth({ identity: locked.file, passphrase: "wrong", user: "u" }, {}), /passphrase does not decrypt/)
  assert.throws(() => resolveSSHAuth({ identity: path.join(keyDir, "missing_secret"), user: "u" }, {}), (err: Error) =>
    /cannot read the private key/.test(err.message) && !err.message.includes("missing_secret"))
  // The passphrase is redacted from text that may reach logs.
  assert.equal(redactSecrets("x correct horse y", { passphrase: "correct horse" }), "x <passphrase> y")
})

await check("key preflight refuses FIFOs, devices, directories and oversized files (no hang, no huge read, no path)", () => {
  const refuse = (file: string, pattern: RegExp) => {
    const started = Date.now()
    assert.throws(() => resolveSSHAuth({ identity: file, agentDisabled: true, user: "u" }, {}), (err: Error) => {
      assert.match(err.message, pattern)
      assert.ok(!err.message.includes(file), err.message)
      return true
    })
    assert.ok(Date.now() - started < 1000, `${file} took ${Date.now() - started}ms`)
  }
  refuse(keyDir, /not a regular file/)
  const big = path.join(keyDir, "huge_secret")
  fs.writeFileSync(big, Buffer.alloc(MAX_KEY_FILE_BYTES + 1, 0x41))
  refuse(big, /too large/)
  if (process.platform !== "win32") {
    refuse("/dev/zero", /not a regular file/)
    const fifo = path.join(keyDir, "fifo_secret")
    const made = spawnSync("mkfifo", [fifo])
    if (made.status === 0) {
      refuse(fifo, /not a regular file/)
      // An identity file from ssh config that is a FIFO is skipped/refused the same way.
      assert.throws(() => resolveSSHAuth({ identityFiles: [fifo], agentDisabled: true, user: "u" }, {}), /not a regular file|no SSH-agent/)
    }
  }
})

/** A unix socket so the agent preflight accepts the path (no agent protocol is spoken). */
async function withFakeSocket(fn: (socket: string) => void | Promise<void>) {
  if (process.platform === "win32") return fn("\\\\.\\pipe\\fake")
  const socket = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "oc-s-")), "a")
  const server = net.createServer(() => {})
  await new Promise<void>((resolve) => server.listen(socket, resolve))
  try {
    await fn(socket)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
}

await check("encrypted explicit key falls back to an agent holding the same key (filtered)", async () => {
  await withFakeSocket((socket) => {
    const auth = resolveSSHAuth({ identity: locked.file, agentSocket: socket, user: "u" }, {})
    assert.ok(auth.agent instanceof FilteredAgent)
    assert.equal((auth.authHandler as { type: string }[])[0]!.type, "agent")
  })
})

await check("IdentitiesOnly: agent offers only keys matching the identity files", async () => {
  const other = writeKey("other")
  const fakeAgent = {
    getIdentities(cb: (err: Error | undefined, keys?: unknown[]) => void) {
      cb(undefined, [other.blob, plain.blob, locked.blob].map((blob) => utils.parseKey(blob)))
    },
    sign(_pubKey: unknown, _data: Buffer, _opts: unknown, cb: (err: Error | undefined, sig?: Buffer) => void) {
      cb(undefined, Buffer.alloc(0))
    },
  }
  const filtered = new FilteredAgent(fakeAgent as never, [plain.blob, locked.blob])
  const keys = await new Promise<ssh2.ParsedKey[]>((resolve, reject) =>
    filtered.getIdentities((err, list) => (err ? reject(err) : resolve(list as ssh2.ParsedKey[]))))
  assert.deepEqual(keys.map((k) => k.getPublicSSH().toString("base64")), [plain.blob, locked.blob].map((b) => b.toString("base64")))

  await withFakeSocket((socket) => {
    const auth = resolveSSHAuth({
      identityFiles: [locked.file, plain.file, path.join(keyDir, "absent")],
      identitiesOnly: true,
      agentSocket: socket,
      user: "u",
    }, {})
    const methods = auth.authHandler as { type: string; agent?: unknown }[]
    assert.deepEqual(methods.map((m) => m.type), ["agent", "publickey"], "agent first, then loadable files in order")
    assert.ok(methods[0]!.agent instanceof FilteredAgent)
    const unfiltered = resolveSSHAuth({ identityFiles: [plain.file], agentSocket: socket, user: "u" }, {})
    assert.equal((unfiltered.authHandler as { agent?: unknown }[])[0]!.agent, socket, "without IdentitiesOnly the agent is unfiltered")
  })
  // No agent and only an encrypted ssh-config key: actionable error.
  assert.throws(() => resolveSSHAuth({ identityFiles: [locked.file], agentDisabled: true, user: "u" }, {}), /passphrase-protected/)
  // A stale SSH_AUTH_SOCK is skipped when a key file can authenticate.
  const auth = resolveSSHAuth({ identityFiles: [plain.file], user: "u" }, { SSH_AUTH_SOCK: path.join(TMP, "stale") })
  assert.deepEqual((auth.authHandler as { type: string }[]).map((m) => m.type), ["publickey"])
  // Windows: a missing socket file is stale too; pipes and pageant are trusted unchecked.
  const win = resolveSSHAuth({ identityFiles: [plain.file], user: "u" }, { SSH_AUTH_SOCK: path.join(TMP, "stale") }, "win32")
  assert.deepEqual((win.authHandler as { type: string }[]).map((m) => m.type), ["publickey"])
  const pipe = resolveSSHAuth({ identityFiles: [plain.file], user: "u" }, { SSH_AUTH_SOCK: "\\\\.\\pipe\\openssh-ssh-agent" }, "win32")
  assert.deepEqual((pipe.authHandler as { type: string }[]).map((m) => m.type), ["agent", "publickey"])
})

await check("Windows: OpenSSH agent pipe by default, pageant when configured", () => {
  const auth = resolveSSHAuth({ user: "u" }, {}, "win32")
  assert.equal(auth.agent, WINDOWS_OPENSSH_AGENT_PIPE)
  const pageant = resolveSSHAuth({ agentSocket: "pageant", user: "u" }, {}, "win32")
  assert.equal(pageant.agent, "pageant")
  assert.throws(() => resolveSSHAuth({ user: "u" }, {}, "linux"), /no SSH-agent socket/)
})

await check("password: keyboard-interactive answered once with the password, never 2FA prompts", () => {
  const auth = resolveSSHAuth({ password: "pw", user: "u" }, {})
  const methods = auth.authHandler as { type: string; prompt?: Function }[]
  assert.deepEqual(methods.map((m) => m.type), ["password", "keyboard-interactive"])
  const answers: string[][] = []
  const prompt = methods[1]!.prompt!
  prompt("", "", "", [{ prompt: "Password: ", echo: false }], (a: string[]) => answers.push(a))
  prompt("", "", "", [{ prompt: "Verification code: ", echo: false }], (a: string[]) => answers.push(a))
  assert.deepEqual(answers, [["pw"], []])
  assert.equal(auth.agentForward, false)
})

await check("ProxyCommand refuses shell metacharacters in model-reachable host/user tokens", () => {
  const file = writeConfig("proxy-inject", ["Host *", "  ProxyCommand nc %h %p"].join("\n"))
  for (const host of ["x$(touch pwned)", "a;b", "-oProxy", "x`id`"]) {
    assert.throws(() => loadConfig({ host, user: "u", sshConfig: file }), /unsafe in a local shell command/, host)
  }
  assert.throws(() => loadConfig({ host: "ok", user: "u;id", sshConfig: file }), /user name/)
  const fine = loadConfig({ host: "web-1.example.com", user: "deploy", sshConfig: file })!
  assert.equal(fine.proxyCommand, "nc web-1.example.com 22")
})

fs.rmSync(TMP, { recursive: true, force: true })
if (failures > 0) {
  console.log(`RESULT: FAIL (${failures})`)
  process.exit(1)
}
console.log("RESULT: PASS")
