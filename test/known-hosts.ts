/**
 * known-hosts.ts — host-key verification (known_hosts parsing, policies) and
 * `-o` option mapping, plus end-to-end checks against the mock SSH server.
 *
 * Usage: pnpm run build && npx tsx test/known-hosts.ts
 */
import assert from "node:assert/strict"
import { createHmac, randomBytes } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import ssh2 from "ssh2"

import {
  checkHostKey,
  createHostVerifier,
  fingerprint,
  hostFieldMatches,
  knownHostsName,
  parseKnownHosts,
  parseKnownHostsFileList,
  parseStrictHostKeyChecking,
} from "../dist/known-hosts.js"
import { parseSshOptions, resolveConnectSettings } from "../dist/ssh-options.js"
import { createSSHPool } from "../dist/ssh-pool.js"
import { loadConfig as loadUserConfig } from "../dist/config.js"
import { mockHostPublicKey, startMockServer } from "./mock-ssh-server.ts"
/** Never read the developer's ~/.ssh/config; an explicit sshConfig still wins. */
const loadConfig = (options?: Record<string, unknown>) => loadUserConfig(options && { sshConfig: false, ...options })

const HERE = path.dirname(fileURLToPath(import.meta.url))
fs.mkdirSync(path.join(HERE, "tmp"), { recursive: true })
const TMP = fs.mkdtempSync(path.join(HERE, "tmp", "known-hosts-"))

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

function keyOf(type: "ed25519" | "ecdsa"): Buffer {
  const pair = ssh2.utils.generateKeyPairSync(type, type === "ecdsa" ? { bits: 256 } : undefined)
  const parsed = ssh2.utils.parseKey(pair.public)
  if (parsed instanceof Error) throw parsed
  return (Array.isArray(parsed) ? parsed[0] : parsed).getPublicSSH()
}
const typeOf = (blob: Buffer) => blob.subarray(4, 4 + blob.readUInt32BE(0)).toString("latin1")
const line = (hosts: string, blob: Buffer, marker = "") =>
  `${marker ? marker + " " : ""}${hosts} ${typeOf(blob)} ${blob.toString("base64")}`
function hashed(name: string): string {
  const salt = randomBytes(20)
  return `|1|${salt.toString("base64")}|${createHmac("sha1", salt).update(name).digest("base64")}`
}

const keyA = keyOf("ed25519")
const keyB = keyOf("ed25519")
const keyC = keyOf("ecdsa")

const silent = () => {}
let fileCounter = 0
function policyFile(content: string, strict: "yes" | "accept-new" | "no" = "yes") {
  const file = path.join(TMP, `kh-${fileCounter++}`)
  if (content !== "") fs.writeFileSync(file, content)
  return { file, policy: { strict, userKnownHostsFiles: [file], globalKnownHostsFiles: [] } }
}

await check("known_hosts parsing: comments, markers, malformed lines", () => {
  const entries = parseKnownHosts(
    [
      "# comment",
      "",
      line("host1,host2", keyA),
      line("*", keyB, "@revoked"),
      line("*.example.com", keyC, "@cert-authority"),
      "@unknown-marker host ssh-ed25519 AAAA",
      "host3 ssh-ed25519 not*base64",
      "too-short",
    ].join("\n")
  )
  assert.equal(entries.length, 3)
  assert.equal(entries[1]!.marker, "revoked")
  assert.equal(entries[2]!.marker, "cert-authority")
})

await check("host patterns: [host]:port, wildcards, negation, case, hashed", () => {
  assert.equal(knownHostsName("Example.COM", 22), "example.com")
  assert.equal(knownHostsName("example.com", 2222), "[example.com]:2222")
  assert.ok(hostFieldMatches("a,example.com", "example.com"))
  assert.ok(hostFieldMatches("*.example.com", "web.example.com"))
  assert.ok(hostFieldMatches("web?.example.com", "web1.example.com"))
  assert.ok(!hostFieldMatches("*.example.com,!bad.example.com", "bad.example.com"))
  assert.ok(hostFieldMatches("EXAMPLE.com", "example.com"))
  assert.ok(hostFieldMatches("[example.com]:2222", "[example.com]:2222"))
  assert.ok(!hostFieldMatches("example.com", "[example.com]:2222"), "port 22 entry must not cover another port")
  assert.ok(hostFieldMatches(hashed("[10.0.0.1]:2222"), "[10.0.0.1]:2222"))
  assert.ok(!hostFieldMatches(hashed("[10.0.0.1]:2222"), "[10.0.0.1]:2223"))
  assert.ok(!hostFieldMatches("|1|bogus|bogus", "x"))
})

await check("checkHostKey: match, mismatch, other-type, unknown, revoked, multiple keys", () => {
  const name = "[h]:2222"
  const entries = parseKnownHosts(
    [line(name, keyA), line(name, keyC), line("*.ca", keyB, "@cert-authority")].join("\n")
  )
  assert.equal(checkHostKey(entries, name, keyA).status, "match")
  assert.equal(checkHostKey(entries, name, keyC).status, "match", "second key for the same host")
  assert.equal(checkHostKey(entries, name, keyB).status, "mismatch")
  assert.equal(checkHostKey(parseKnownHosts(line(name, keyC)), name, keyA).status, "other-type")
  assert.equal(checkHostKey(entries, "[other]:2222", keyA).status, "unknown")
  // @cert-authority never vouches for a plain key.
  assert.equal(checkHostKey(parseKnownHosts(line("*", keyA, "@cert-authority")), name, keyA).status, "unknown")
  // @revoked wins even when a matching entry exists, in either order.
  const revokedAfter = parseKnownHosts([line(name, keyA), line("*", keyA, "@revoked")].join("\n"))
  assert.equal(checkHostKey(revokedAfter, name, keyA).status, "revoked")
  const revokedBefore = parseKnownHosts([line("*", keyA, "@revoked"), line(name, keyA)].join("\n"))
  assert.equal(checkHostKey(revokedBefore, name, keyA).status, "revoked")
})

await check("StrictHostKeyChecking values and UserKnownHostsFile lists", () => {
  assert.equal(parseStrictHostKeyChecking("ask"), "yes")
  assert.equal(parseStrictHostKeyChecking("Accept-New"), "accept-new")
  assert.equal(parseStrictHostKeyChecking("off"), "no")
  assert.equal(parseStrictHostKeyChecking("maybe"), undefined)
  assert.deepEqual(parseKnownHostsFileList(`~/kh "/a b/c" none`, "/home/u"), [path.join("/home/u", "kh"), "/a b/c"])
})

await check("verifier (yes): unknown host refused with an actionable message", () => {
  const { policy } = policyFile("")
  const v = createHostVerifier(policy, "10.1.2.3", 2222, silent)
  assert.equal(v.verify(keyA), false)
  const message = v.failure()!.message
  assert.match(message, /not in/)
  assert.match(message, /ssh-keyscan -p 2222 10\.1\.2\.3/)
  assert.match(message, /accept-new/)
  assert.ok(message.includes(fingerprint(keyA)))
})

await check("verifier (yes): known key accepted, changed key refused as MISMATCH, revoked refused", () => {
  const { policy } = policyFile(line(hashed("[10.1.2.3]:2222"), keyA) + "\n" + line("*", keyC, "@revoked") + "\n")
  const v = createHostVerifier(policy, "10.1.2.3", 2222, silent)
  assert.equal(v.verify(keyA), true)
  assert.equal(v.failure(), undefined)
  assert.equal(v.verify(keyB), false)
  assert.match(v.failure()!.message, /HOST KEY MISMATCH/)
  assert.match(v.failure()!.message, /ssh-keygen -R/)
  assert.equal(v.verify(keyC), false)
  assert.match(v.failure()!.message, /@revoked/)
})

await check("verifier (yes): other key type known → refused", () => {
  const { policy } = policyFile(line("[h]:22000", keyC) + "\n")
  const v = createHostVerifier(policy, "h", 22000, silent)
  assert.equal(v.verify(keyA), false)
  assert.match(v.failure()!.message, /lists only ecdsa/)
})

await check("verifier (accept-new): first use appends 0600 entry; later change refused", () => {
  const dir = path.join(TMP, "accept-new", ".ssh")
  const file = path.join(dir, "known_hosts")
  const policy = { strict: "accept-new" as const, userKnownHostsFiles: [file], globalKnownHostsFiles: [] }
  const warnings: string[] = []
  const v = createHostVerifier(policy, "Host.Example", 2222, (m) => warnings.push(m))
  assert.equal(v.verify(keyA), true)
  const text = fs.readFileSync(file, "utf8")
  assert.equal(text, `[host.example]:2222 ssh-ed25519 ${keyA.toString("base64")}\n`)
  if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777, 0o600)
  assert.match(warnings.join("\n"), /Permanently added/)
  assert.equal(v.verify(keyA), true)
  assert.equal(fs.readFileSync(file, "utf8"), text, "no duplicate entry")
  assert.equal(v.verify(keyB), false)
  assert.match(v.failure()!.message, /MISMATCH/)
  // A file without a trailing newline is not corrupted by the append.
  fs.writeFileSync(file, line("other", keyB))
  assert.equal(createHostVerifier(policy, "third", 22, silent).verify(keyA), true)
  assert.deepEqual(
    parseKnownHosts(fs.readFileSync(file, "utf8")).map((e) => e.hosts),
    ["other", "third"]
  )
})

await check("verifier (no): accepts unknown and changed keys with a warning, never revoked", () => {
  const { policy, file } = policyFile(line("[h]:2", keyA) + "\n" + line("*", keyC, "@revoked") + "\n", "no")
  const warnings: string[] = []
  const v = createHostVerifier(policy, "h", 2, (m) => warnings.push(m))
  assert.equal(v.verify(keyB), true)
  assert.match(warnings.join("\n"), /WARNING/)
  assert.equal(createHostVerifier(policy, "new-host", 2, (m) => warnings.push(m)).verify(keyA), true)
  assert.match(warnings.join("\n"), /StrictHostKeyChecking=no/)
  assert.equal(v.verify(keyC), false, "revoked keys are refused even with StrictHostKeyChecking=no")
  assert.equal(parseKnownHosts(fs.readFileSync(file, "utf8")).length, 2, "nothing written")
})

await check("-o parsing: Key=Value tokens, first wins, mapped to ssh2 settings", () => {
  const opts = parseSshOptions(["-o", "StrictHostKeyChecking=no", "-o", "stricthostkeychecking=yes", "-oConnectTimeout=7"])
  assert.equal(opts.get("stricthostkeychecking"), "no")
  assert.equal(opts.get("connecttimeout"), "7")
  const s = resolveConnectSettings(
    ["-o", "StrictHostKeyChecking=accept-new", "-o", "UserKnownHostsFile=~/kh /dev/null", "-o", "ConnectTimeout=7",
      "-o", "ServerAliveInterval=0", "-o", "ServerAliveCountMax=5"],
    "/home/u"
  )
  assert.equal(s.hostKeyPolicy.strict, "accept-new")
  assert.deepEqual(s.hostKeyPolicy.userKnownHostsFiles, [path.join("/home/u", "kh"), "/dev/null"])
  assert.equal(s.readyTimeout, 7000)
  assert.equal(s.keepaliveInterval, 0)
  assert.equal(s.keepaliveCountMax, 5)
  const d = resolveConnectSettings([], "/home/u")
  assert.equal(d.hostKeyPolicy.strict, "yes")
  assert.deepEqual(d.hostKeyPolicy.userKnownHostsFiles, [path.join("/home/u", ".ssh", "known_hosts"), path.join("/home/u", ".ssh", "known_hosts2")])
  assert.equal(d.readyTimeout, 20_000)
  assert.equal(d.keepaliveInterval, 10_000)
})

await check("config: -o emits Key=Value tokens; invalid values are dropped", () => {
  const warn = console.warn
  console.warn = () => {}
  try {
    const cfg = loadConfig({
      ssh: "ssh -o StrictHostKeyChecking=accept-new -o ConnectTimeout=abc -o ServerAliveInterval=15 -oStrictHostKeyChecking=bogus h",
    })
    assert.deepEqual(cfg.extraOptions, ["-o", "StrictHostKeyChecking=accept-new", "-o", "ServerAliveInterval=15"])
    const bad = loadConfig({ ssh: "ssh -o StrictHostKeyChecking=maybe h" })
    assert.deepEqual(bad.extraOptions, [], "an invalid value must leave the strict default in place")
  } finally {
    console.warn = warn
  }
})

/* ---------------------------- against the mock ---------------------------- */

const server = await startMockServer({ rootDir: path.join(TMP, "remote") })
const base = (extraOptions: string[]) => ({
  ...loadConfig({ host: "127.0.0.1", port: server.port, user: server.user, password: server.password,
    pool: { command: 1, file: 1 } }),
  extraOptions,
})
try {
  await check("pool: verified mock host key (UserKnownHostsFile) connects", async () => {
    const pool = await createSSHPool(base(["-o", `UserKnownHostsFile=${server.knownHostsFile}`]))
    try {
      assert.match((await pool.exec("echo verified")).stdout, /verified/)
    } finally {
      await pool.close()
    }
  })

  await check("pool: hashed known_hosts entry connects", async () => {
    const { file } = policyFile(line(hashed(`[127.0.0.1]:${server.port}`), mockHostPublicKey()) + "\n")
    const pool = await createSSHPool(base(["-o", `UserKnownHostsFile=${file}`]))
    await pool.close()
  })

  await check("pool: unknown host refused before authentication (default strict)", async () => {
    const { file } = policyFile("")
    const attempts = server.stats.authAttempts
    await assert.rejects(
      createSSHPool(base(["-o", `UserKnownHostsFile=${file}`])),
      (err: Error) => {
        assert.match(err.message, /host key verification failed/)
        assert.match(err.message, new RegExp(`ssh-keyscan -p ${server.port} 127\\.0\\.0\\.1`))
        return true
      }
    )
    assert.equal(server.stats.authAttempts, attempts, "no credentials may be sent to an unverified host")
  })

  await check("pool: changed host key refused (MITM)", async () => {
    const { file } = policyFile(line(`[127.0.0.1]:${server.port}`, keyA) + "\n")
    await assert.rejects(createSSHPool(base(["-o", `UserKnownHostsFile=${file}`])), /HOST KEY MISMATCH/)
  })

  await check("pool: accept-new records the key once, then connects", async () => {
    const file = path.join(TMP, "accept-new-pool", "known_hosts")
    const warn = console.warn
    console.warn = () => {}
    try {
      const pool = await createSSHPool(base(["-o", "StrictHostKeyChecking=accept-new", "-o", `UserKnownHostsFile=${file}`]))
      await pool.close()
    } finally {
      console.warn = warn
    }
    const entries = parseKnownHosts(fs.readFileSync(file, "utf8"))
    assert.equal(entries.length, 1, "two pooled connections must not write two entries")
    assert.ok(entries[0]!.key.equals(mockHostPublicKey()))
  })

  await check("pool: StrictHostKeyChecking=no connects without known_hosts", async () => {
    const warn = console.warn
    console.warn = () => {}
    try {
      const pool = await createSSHPool(base(["-o", "StrictHostKeyChecking=no", "-o", "UserKnownHostsFile=/dev/null"]))
      await pool.close()
    } finally {
      console.warn = warn
    }
  })
} finally {
  await server.close()
  fs.rmSync(TMP, { recursive: true, force: true })
}

if (failures > 0) {
  console.log(`\n${failures} known-hosts check(s) failed`)
  process.exit(1)
}
console.log("\nall known-hosts checks passed")
