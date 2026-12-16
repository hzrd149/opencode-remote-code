/**
 * ssh-pool-mux.ts — the multiplexed transport, counted at the mock server:
 * one TCP connection per pool for concurrent shell + file work, one SFTP
 * subsystem reused across calls, the `MaxSessions` fallback (learned channel
 * limit, lazy extra connections), SFTP channel death and recovery, idle SFTP
 * reclaim, shared ref-counted pools and `HostKeyAlgorithms` list handling.
 *
 * Usage: pnpm run build && npx tsx test/ssh-pool-mux.ts
 */
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

import {
  acquireSharedPool,
  buildAlgorithms,
  createSSHPool,
  sharedPoolKey,
  sharedPoolRefs,
} from "../dist/ssh-pool.js"
import { createRemoteFs } from "../dist/remote/fs.js"
import { posixPathOps } from "../dist/platform/path.js"
import { startMockServer } from "./mock-ssh-server.ts"

if (process.platform === "win32") {
  console.log("SKIP ssh-pool multiplexing suite (POSIX mock exec required)")
  process.exit(0)
}

const HERE = path.dirname(fileURLToPath(import.meta.url))
fs.mkdirSync(path.join(HERE, "tmp"), { recursive: true })
const TMP = fs.mkdtempSync(path.join(HERE, "tmp", "pool-mux-"))

let failures = 0
async function check(name: string, fn: () => Promise<string | void> | string | void) {
  try {
    const detail = await fn()
    console.log(`PASS ${name}${detail ? ` (${detail})` : ""}`)
  } catch (err) {
    failures++
    console.log(`FAIL ${name}: ${(err as Error)?.stack ?? err}`)
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
async function until(cond: () => boolean, ms: number, label: string) {
  const deadline = Date.now() + ms
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await sleep(20)
  }
}

type Server = Awaited<ReturnType<typeof startMockServer>>
type Pool = Awaited<ReturnType<typeof createSSHPool>>

let serverCount = 0
async function newServer(extra: Parameters<typeof startMockServer>[0] = {}): Promise<Server> {
  return startMockServer({ rootDir: path.join(TMP, `remote-${serverCount++}`), ...extra })
}

function configFor(server: Server, pool = { command: 3, file: 4 }) {
  return {
    host: "127.0.0.1",
    port: server.port,
    user: server.user,
    password: server.password,
    extraOptions: ["-o", `UserKnownHostsFile=${server.knownHostsFile}`],
    pool: { ...pool, stagger: 0 },
  } as never
}

async function withPool(
  fn: (pool: Pool, server: Server) => Promise<string | void>,
  opts: {
    server?: Parameters<typeof startMockServer>[0]
    pool?: Parameters<typeof createSSHPool>[1]
    sizes?: { command: number; file: number }
  } = {}
) {
  const server = await newServer(opts.server)
  const pool = await createSSHPool(configFor(server, opts.sizes), opts.pool)
  try {
    return await fn(pool, server)
  } finally {
    await pool.close().catch(() => {})
    await server.close().catch(() => {})
  }
}

const realpath = (pool: Pool) =>
  pool.withSftp(
    (sftp) => new Promise<string>((res, rej) => sftp.realpath(".", (e, p) => (e ? rej(e) : res(p))))
  )

try {
  await check("one TCP connection carries concurrent shell + read + write + glob", () =>
    withPool(async (pool, server) => {
      const rfs = createRemoteFs(pool, posixPathOps)
      const home = await rfs.realpath(".")
      await rfs.writeFile(`${home}/seed.txt`, Buffer.from("seed\n"))
      const work = [
        pool.exec("sleep 0.2; echo shell-1", { timeout: 10_000 }),
        pool.exec("echo shell-2", { timeout: 10_000 }),
        rfs.readFile(`${home}/seed.txt`),
        ...Array.from({ length: 5 }, (_, i) => rfs.writeFile(`${home}/f${i}.txt`, Buffer.from(`file ${i}\n`))),
        rfs.readdir(home),
        rfs.stat(`${home}/seed.txt`),
      ]
      const results = await Promise.all(work)
      assert.equal((results[0] as { stdout: string }).stdout, "shell-1\n")
      assert.equal((results[2] as Buffer).toString(), "seed\n")
      const names = (await rfs.readdir(home)).map((d) => d.name).sort()
      for (let i = 0; i < 5; i++) assert.ok(names.includes(`f${i}.txt`), names.join(","))
      assert.equal(server.stats.connections, 1, "exactly one SSH connection")
      assert.equal(server.stats.sftpSessions, 1, "exactly one sftp subsystem")
      return `connections=${server.stats.connections}, sftp subsystems=${server.stats.sftpSessions}`
    })
  )

  await check("the SFTP session is reused: many calls, one subsystem request", () =>
    withPool(async (pool, server) => {
      for (let i = 0; i < 20; i++) await realpath(pool)
      await Promise.all(Array.from({ length: 50 }, () => realpath(pool)))
      assert.equal(server.stats.sftpSessions, 1)
      assert.equal(server.stats.connections, 1)
    })
  )

  await check("MaxSessions: refused channels lower the limit and spill onto a lazy 2nd connection", () =>
    withPool(
      async (pool, server) => {
        const errors = console.error
        const logged: string[] = []
        console.error = (...args: unknown[]) => void logged.push(args.map(String).join(" "))
        try {
          const runs = await Promise.all(
            Array.from({ length: 6 }, (_, i) => pool.exec(`sleep 0.3; echo run-${i}`, { timeout: 10_000 }))
          )
          runs.forEach((r, i) => assert.equal(r.stdout, `run-${i}\n`))
        } finally {
          console.error = errors
        }
        assert.ok(server.stats.refusedSessions >= 1, "the server refused at least one channel")
        assert.ok(server.stats.peakSessionsPerConnection <= 2)
        assert.equal(server.stats.connections, 2, "a second connection was opened, no more (cap 2)")
        assert.equal(server.stats.execs, 6, "a refused channel never ran its command, nothing ran twice")
        assert.ok(logged.some((l) => /limiting it to 2 concurrent channels/.test(l)), logged.join("\n"))
        return `refused=${server.stats.refusedSessions}, connections=${server.stats.connections}`
      },
      { server: { maxSessions: 2 }, sizes: { command: 2, file: 1 } }
    )
  )

  await check("MaxSessions with a single-connection cap queues instead of failing", () =>
    withPool(
      async (pool, server) => {
        const errors = console.error
        console.error = () => {}
        try {
          const runs = await Promise.all(
            Array.from({ length: 5 }, (_, i) => pool.exec(`sleep 0.1; echo q-${i}`, { timeout: 10_000 }))
          )
          runs.forEach((r, i) => assert.equal(r.stdout, `q-${i}\n`))
          // SFTP still fits once the learned limit frees a slot.
          assert.equal(typeof (await realpath(pool)), "string")
        } finally {
          console.error = errors
        }
        assert.equal(server.stats.connections, 1)
        assert.equal(server.stats.execs, 5)
      },
      { server: { maxSessions: 2 }, sizes: { command: 1, file: 1 } }
    )
  )

  await check("SFTP channel death mid-call rejects in-flight calls; the next call reopens it on the same connection", () =>
    withPool(async (pool, server) => {
      await realpath(pool)
      let started = 0
      const pending = Array.from({ length: 3 }, () =>
        pool.withSftp(async () => {
          started++
          await new Promise(() => {}) // a reply that never comes
        })
      )
      await until(() => started === 3, 5000, "calls to start")
      server.closeSftpChannels()
      for (const p of pending) {
        await assert.rejects(p, (err: Error & { transport?: boolean }) => {
          assert.equal(err.transport, true)
          assert.match(err.message, /SFTP channel/)
          return true
        })
      }
      assert.equal(typeof (await realpath(pool)), "string")
      assert.equal(server.stats.sftpSessions, 2, "reopened exactly once")
      assert.equal(server.stats.connections, 1, "the SSH connection survived")
      assert.equal((await pool.exec("echo still-up")).stdout, "still-up\n")
    })
  )

  await check("idempotent SFTP calls retry across a channel death", () =>
    withPool(async (pool, server) => {
      await realpath(pool)
      let calls = 0
      const result = pool.withSftp(
        (sftp) => {
          calls++
          if (calls === 1) {
            setTimeout(() => server.closeSftpChannels(), 50)
            return new Promise<string>(() => {})
          }
          return new Promise<string>((res, rej) => sftp.realpath(".", (e, p) => (e ? rej(e) : res(p))))
        },
        { idempotent: true }
      )
      assert.equal(typeof (await result), "string")
      assert.equal(calls, 2)
    })
  )

  await check("a per-call SFTP timeout retires the channel without disturbing other calls", () =>
    withPool(async (pool, server) => {
      await realpath(pool)
      const slow = pool.withSftp(
        (sftp) =>
          new Promise<string>((res, rej) =>
            setTimeout(() => sftp.realpath(".", (e, p) => (e ? rej(e) : res(p))), 400)
          )
      )
      await assert.rejects(pool.withSftp(() => new Promise(() => {}), { timeout: 100 }), /timed out after 100ms/)
      // The retired channel still serves the call already running on it...
      assert.equal(typeof (await slow), "string")
      // ...while new calls get a fresh channel.
      await realpath(pool)
      assert.equal(server.stats.sftpSessions, 2)
      assert.equal(server.stats.connections, 1)
    })
  )

  await check("an idle SFTP channel gives its slot back when exec would starve", () =>
    withPool(
      async (pool, server) => {
        await realpath(pool)
        const r = await pool.exec("echo after-sftp", { timeout: 5000, acquireTimeout: 3000 })
        assert.equal(r.stdout, "after-sftp\n")
        assert.equal(typeof (await realpath(pool)), "string")
        assert.equal(server.stats.connections, 1)
      },
      { pool: { maxChannelsPerConnection: 1 }, sizes: { command: 1, file: 1 } }
    )
  )

  await check("shared pools are ref-counted per transport key", async () => {
    const server = await newServer()
    try {
      const config = configFor(server)
      const key = sharedPoolKey(config)
      assert.equal(key, sharedPoolKey(configFor(server)), "same transport, same key")
      assert.notEqual(key, sharedPoolKey({ ...(config as object), user: "other" } as never))
      assert.notEqual(key, sharedPoolKey({ ...(config as object), password: "different" } as never))
      assert.ok(!key.includes(server.password), "no secret in the key")

      let created = 0
      const factory = () => {
        created++
        return createSSHPool(config)
      }
      const [a, b] = await Promise.all([acquireSharedPool(key, factory), acquireSharedPool(key, factory)])
      assert.equal(created, 1)
      assert.equal(sharedPoolRefs(key), 2)
      assert.equal((await a.exec("echo a")).stdout, "a\n")
      assert.equal((await b.exec("echo b")).stdout, "b\n")
      assert.equal(server.stats.connections, 1)

      await a.close()
      await a.close() // idempotent: drops one reference only
      assert.equal(sharedPoolRefs(key), 1)
      await assert.rejects(a.exec("echo x"), /closed/)
      assert.equal((await b.exec("echo still")).stdout, "still\n")

      await b.close()
      assert.equal(sharedPoolRefs(key), 0)
      await until(() => server.stats.activeConnections === 0, 3000, "the last release to close the connection")

      const c = await acquireSharedPool(key, factory)
      assert.equal(created, 2, "a fresh pool after the last release")
      await c.close()

      // A failing factory is not cached.
      await assert.rejects(acquireSharedPool("broken", () => Promise.reject(new Error("boom"))), /boom/)
      assert.equal(sharedPoolRefs("broken"), 0)
      const d = await acquireSharedPool("broken", factory)
      await d.close()
      return `factory calls=${created + 1}`
    } finally {
      await server.close().catch(() => {})
    }
  })

  await check("buildAlgorithms: HostKeyAlgorithms comma lists with +, -, ^ and replace (M8)", () => {
    const defaults = buildAlgorithms([]).serverHostKey
    assert.ok(defaults.includes("ssh-ed25519"))
    const o = (v: string) => ["-o", `HostKeyAlgorithms=${v}`]
    assert.deepEqual(buildAlgorithms(o("+ssh-dss,ssh-rsa")).serverHostKey, [...defaults, "ssh-dss"])
    assert.deepEqual(
      buildAlgorithms(o("-ssh-rsa,ecdsa-sha2-*")).serverHostKey,
      defaults.filter((a) => a !== "ssh-rsa" && !a.startsWith("ecdsa-sha2-"))
    )
    const front = buildAlgorithms(o("^rsa-sha2-256,ssh-ed25519")).serverHostKey
    assert.deepEqual(front.slice(0, 2), ["rsa-sha2-256", "ssh-ed25519"])
    assert.equal(front.length, defaults.length)
    assert.deepEqual(buildAlgorithms(o("ssh-ed25519, rsa-sha2-512")).serverHostKey, ["ssh-ed25519", "rsa-sha2-512"])
    // Keyword is case-insensitive, the first occurrence wins, attached -o works.
    assert.deepEqual(
      buildAlgorithms(["-ohostkeyalgorithms=ssh-ed25519", "-o", "HostKeyAlgorithms=ssh-rsa"]).serverHostKey,
      ["ssh-ed25519"]
    )
    const warn = console.warn
    console.warn = () => {}
    try {
      assert.deepEqual(buildAlgorithms(o("-*")).serverHostKey, defaults, "never an empty list")
    } finally {
      console.warn = warn
    }
  })
} finally {
  fs.rmSync(TMP, { recursive: true, force: true })
}

if (failures > 0) {
  console.log(`\n${failures} ssh-pool multiplexing check(s) failed`)
  process.exit(1)
}
console.log("\nall ssh-pool multiplexing checks passed")
