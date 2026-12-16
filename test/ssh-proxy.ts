/**
 * Suite: ProxyJump (chained through mock SSH servers with `direct-tcpip`),
 * ProxyCommand (a `node` netcat-like helper), per-hop host-key verification
 * and the shared transport between two backends.
 *
 * Usage: pnpm run build && npx tsx test/ssh-proxy.ts
 */
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import ssh2 from "ssh2"

import { createRemoteBackend, transportKey } from "../dist/backend.js"
import { loadConfig } from "../dist/config.js"
import { createSSHPool, sharedPoolRefs } from "../dist/ssh-pool.js"
import { mockKnownHostsLine, startMockServer, type MockServer } from "./mock-ssh-server.ts"

const { utils } = ssh2
const HERE = path.dirname(fileURLToPath(import.meta.url))
fs.mkdirSync(path.join(HERE, "tmp"), { recursive: true })
const TMP = fs.mkdtempSync(path.join(HERE, "tmp", "ssh-proxy-"))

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

// The jump hosts authenticate with a key (a password is never sent to a hop).
const pair = utils.generateKeyPairSync("ed25519")
const hopKey = path.join(TMP, "hop_key")
fs.writeFileSync(hopKey, pair.private, { mode: 0o600 })
const parsedHopKey = utils.parseKey(pair.private) as ssh2.ParsedKey

const servers: MockServer[] = []
async function server(options: Parameters<typeof startMockServer>[0] = {}) {
  const s = await startMockServer({ rootDir: path.join(TMP, "remote"), ...options })
  servers.push(s)
  return s
}

const target = await server()
const jump1 = await server({ allowTcpForwarding: true, user: "hopper", authorizedKey: parsedHopKey })
const jump2 = await server({ allowTcpForwarding: true, user: "hopper", authorizedKey: parsedHopKey })

const knownHosts = path.join(TMP, "known_hosts")
fs.writeFileSync(knownHosts, servers.map((s) => mockKnownHostsLine("127.0.0.1", s.port)).join("\n") + "\n")

function sshConfig(name: string, lines: string[]): string {
  const file = path.join(TMP, name)
  fs.writeFileSync(file, lines.join("\n") + "\n")
  return file
}

const baseConfig = sshConfig("config", [
  "Host target",
  "  HostName 127.0.0.1",
  `  Port ${target.port}`,
  `  User ${target.user}`,
  "  ProxyJump j1,j2",
  "Host j1",
  "  HostName 127.0.0.1",
  `  Port ${jump1.port}`,
  "Host j2",
  "  HostName 127.0.0.1",
  `  Port ${jump2.port}`,
  "Host j1 j2",
  "  User hopper",
  `  IdentityFile ${hopKey}`,
  "  IdentityAgent none",
  "Host *",
  `  UserKnownHostsFile ${knownHosts}`,
])

function options(extra: Record<string, unknown> = {}) {
  return { host: "target", password: target.password, sshConfig: baseConfig, pool: { command: 1, file: 1 }, ...extra }
}

async function execOnce(config: object): Promise<string> {
  const pool = await createSSHPool(config as never)
  try {
    const result = await pool.exec("echo via-proxy")
    return result.stdout.trim()
  } finally {
    await pool.close()
  }
}

async function waitFor(predicate: () => boolean, what: string, ms = 5000) {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > ms) throw new Error(`timed out waiting for ${what}`)
    await new Promise((r) => setTimeout(r, 25))
  }
}

try {
  await check("ProxyJump through two mock SSH servers (forwardOut chain, per-hop host keys)", async () => {
    const config = loadConfig(options())!
    assert.equal(config.proxyJump!.length, 2)
    const before = { j1: jump1.stats.forwards, j2: jump2.stats.forwards }
    assert.equal(await execOnce(config), "via-proxy")
    assert.equal(jump1.stats.forwards, before.j1 + 1, "hop 1 forwarded to hop 2")
    assert.equal(jump2.stats.forwards, before.j2 + 1, "hop 2 forwarded to the target")
    await waitFor(() => jump1.stats.activeConnections === 0 && jump2.stats.activeConnections === 0, "hop clients to close")
  })

  await check("ProxyJump: an unknown hop host key is refused, naming the hop", async () => {
    const strictKnownHosts = path.join(TMP, "known_hosts_strict")
    fs.writeFileSync(strictKnownHosts, mockKnownHostsLine("127.0.0.1", target.port) + "\n")
    const config = loadConfig(options({ knownHostsFile: strictKnownHosts }))!
    await assert.rejects(execOnce(config), (err: Error) =>
      /jump host 127\.0\.0\.1:\d+/.test(err.message) && /host key verification failed/.test(err.message))
    await waitFor(() => jump1.stats.activeConnections === 0, "the refused hop to close")
  })

  await check("ProxyJump: a hop without forwarding gives an actionable error", async () => {
    const closed = await server({ user: "hopper", authorizedKey: parsedHopKey })
    fs.appendFileSync(knownHosts, mockKnownHostsLine("127.0.0.1", closed.port) + "\n")
    const config = loadConfig(options({ proxyJump: `hopper@127.0.0.1:${closed.port}` }))!
    // The structured proxyJump hop is not in ssh config: it uses the plugin key.
    config.proxyJump![0]!.identityFiles = [hopKey]
    config.proxyJump![0]!.agentDisabled = true
    await assert.rejects(execOnce(config), /AllowTcpForwarding/)
    assert.equal(closed.stats.refusedForwards, 1)
  })

  await check("ProxyCommand: node netcat helper carries the connection; killed on close", async () => {
    const script = path.join(TMP, "nc.cjs")
    fs.writeFileSync(script, [
      "const net = require('node:net')",
      "const [host, port] = process.argv.slice(2)",
      "const s = net.connect(Number(port), host)",
      "process.stdin.pipe(s); s.pipe(process.stdout)",
      "s.on('close', () => process.exit(0)); process.stdin.on('end', () => s.end())",
      "process.stderr.write('helper started\\n')",
    ].join("\n"))
    const file = sshConfig("config-cmd", [
      "Host cmd",
      "  HostName 127.0.0.1",
      `  Port ${target.port}`,
      `  ProxyCommand "${process.execPath}" "${script}" %h %p`,
      `  UserKnownHostsFile ${knownHosts}`,
    ])
    const config = loadConfig({ host: "cmd", user: target.user, password: target.password, sshConfig: file, pool: { command: 1, file: 1 } })!
    assert.ok(config.proxyCommand!.endsWith(`127.0.0.1 ${target.port}`))
    const connectionsBefore = target.stats.connections
    assert.equal(await execOnce(config), "via-proxy")
    assert.equal(target.stats.connections, connectionsBefore + 1)
    await waitFor(() => target.stats.activeConnections === 0, "the proxied connection to close")

    const failing = loadConfig({ host: "127.0.0.1", port: target.port, user: target.user, password: target.password,
      sshConfig: false, proxyCommand: `"${process.execPath}" -e "process.exit(3)"` })!
    await assert.rejects(execOnce({ ...failing, extraOptions: ["-o", `UserKnownHostsFile=${knownHosts}`] }), /ProxyCommand exited|closed|lost/i)
  })

  await check("two backends to the same target share one SSH connection (and hop chain)", async () => {
    const config = loadConfig(options({ workdir: "/", platform: "posix", shell: "bash", remoteAgentsMd: false }))!
    const ctx = { permission: { assert: async () => {} } } as never
    const connections = target.stats.connections
    const forwards = jump1.stats.forwards
    const a = await createRemoteBackend(ctx, config)
    const b = await createRemoteBackend(ctx, { ...config, logTag: "other-session" })
    try {
      assert.equal(target.stats.connections, connections + 1, "one target connection for both backends")
      assert.equal(jump1.stats.forwards, forwards + 1, "one hop chain for both backends")
      assert.equal(sharedPoolRefs(transportKey(config).split("~")[0]!), 0, "the key includes proxy fields")
      await a.close()
      // The second backend still works after the first one closed.
      assert.ok(target.stats.activeConnections >= 1)
    } finally {
      await a.close()
      await b.close()
    }
    await waitFor(() => target.stats.activeConnections === 0, "the shared connection to close with the last backend")
    const other = loadConfig(options({ proxyJump: "none" }))!
    assert.notEqual(transportKey(other), transportKey(config), "a different proxy route is a different transport")
  })
} finally {
  for (const s of servers) await s.close().catch(() => {})
  fs.rmSync(TMP, { recursive: true, force: true })
}

if (failures > 0) {
  console.log(`RESULT: FAIL (${failures})`)
  process.exit(1)
}
console.log("RESULT: PASS")
