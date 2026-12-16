/**
 * ssh-pool-exec.ts — exec / SFTP reliability of the SSH pool against the mock
 * server: stdin EOF, signal deaths, TERM→KILL on timeout and abort, output
 * caps, mid-command drops (no blind re-run), queue wake-ups and timeouts, and
 * SFTP channel failures that must reject instead of hanging or crashing.
 *
 * Usage: pnpm run build && npx tsx test/ssh-pool-exec.ts
 */
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

import { createSSHPool, SFTP_CANCEL_GRACE_MS } from "../dist/ssh-pool.js"
import { startMockServer } from "./mock-ssh-server.ts"

if (process.platform === "win32") {
  console.log("SKIP ssh-pool exec suite (POSIX mock exec required)")
  process.exit(0)
}

const HERE = path.dirname(fileURLToPath(import.meta.url))
fs.mkdirSync(path.join(HERE, "tmp"), { recursive: true })
const TMP = fs.mkdtempSync(path.join(HERE, "tmp", "pool-exec-"))

let failures = 0
async function check(name: string, fn: () => Promise<string | void>) {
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

let serverCount = 0
async function withPool(
  fn: (pool: Awaited<ReturnType<typeof createSSHPool>>, server: Awaited<ReturnType<typeof startMockServer>>) => Promise<string | void>,
  sizes = { command: 1, file: 1 },
  poolOptions: Parameters<typeof createSSHPool>[1] = {}
) {
  const server = await startMockServer({ rootDir: path.join(TMP, `remote-${serverCount++}`), pipeStdin: true })
  const pool = await createSSHPool({
    host: "127.0.0.1",
    port: server.port,
    user: server.user,
    password: server.password,
    extraOptions: ["-o", `UserKnownHostsFile=${server.knownHostsFile}`],
    pool: { ...sizes, stagger: 0 },
  } as never, poolOptions)
  try {
    return await fn(pool, server)
  } finally {
    await pool.close().catch(() => {})
    await server.close().catch(() => {})
  }
}

try {
  await check("stdin is closed right after exec (cat sees EOF)", () =>
    withPool(async (pool) => {
      const started = Date.now()
      const r = await pool.exec("cat; echo done", { timeout: 5000 })
      assert.equal(r.timedOut, undefined)
      assert.equal(r.stdout, "done\n")
      const fed = await pool.exec("cat", { timeout: 5000, stdin: "fed via stdin" })
      assert.equal(fed.stdout, "fed via stdin")
      return `${Date.now() - started}ms`
    })
  )

  await check("signal death is non-zero with the signal name, never exit 0", () =>
    withPool(async (pool) => {
      const r = await pool.exec("kill -KILL $$", { timeout: 5000 })
      assert.equal(r.signal, "SIGKILL")
      assert.equal(r.exitCode, 137)
      assert.notEqual(r.killed, true, "the pool did not kill it")
      return `exitCode=${r.exitCode}`
    })
  )

  await check("timeout sends TERM and reports timedOut with partial output", () =>
    withPool(async (pool, server) => {
      const started = Date.now()
      const r = await pool.exec("echo partial; exec sleep 30", { timeout: 300, killGraceMs: 3000 })
      const elapsed = Date.now() - started
      assert.equal(r.timedOut, true)
      assert.equal(r.killed, true)
      assert.equal(r.exitCode, 124)
      assert.equal(r.stdout, "partial\n")
      assert.deepEqual(server.stats.signals, ["TERM"])
      assert.ok(elapsed < 2500, `TERM should end it well before the KILL grace (${elapsed}ms)`)
      assert.match((await pool.exec("echo reusable", { timeout: 5000 })).stdout, /reusable/)
      return `${elapsed}ms`
    })
  )

  await check("a TERM-ignoring command gets KILL after the grace period", () =>
    withPool(async (pool, server) => {
      const started = Date.now()
      const r = await pool.exec("trap '' TERM; while :; do sleep 0.05; done", { timeout: 200, killGraceMs: 300 })
      assert.equal(r.timedOut, true)
      assert.ok(Date.now() - started >= 450, "KILL waits for the grace period")
      await until(() => server.stats.signals.length === 2, 2000, "KILL to arrive")
      assert.deepEqual(server.stats.signals, ["TERM", "KILL"])
      return `${Date.now() - started}ms`
    })
  )

  await check("timeout <= 0 falls back to the bounded default instead of none", () =>
    withPool(async (pool) => {
      const r = await pool.exec("echo zero", { timeout: 0 })
      assert.equal(r.stdout, "zero\n")
    })
  )

  await check("AbortSignal terminates the remote command and rejects with AbortError", () =>
    withPool(async (pool, server) => {
      const controller = new AbortController()
      const running = pool.exec("echo started; exec sleep 30", { timeout: 60_000, signal: controller.signal })
      await until(() => server.stats.execs === 1, 5000, "exec start")
      // Wait for "started\n" to be sent, then give it time to cross the loopback
      // before aborting (a fixed delay alone raced on slow CI runners).
      await until(() => server.stats.stdoutBytes >= "started\n".length, 5000, "stdout sent")
      await sleep(100)
      const started = Date.now()
      controller.abort()
      await assert.rejects(running, (err: Error & { stdout?: string }) => {
        assert.equal(err.name, "AbortError")
        assert.equal(err.stdout, "started\n")
        return true
      })
      assert.deepEqual(server.stats.signals, ["TERM"])
      // An already-aborted signal never starts a command.
      await assert.rejects(pool.exec("echo never", { signal: controller.signal }), { name: "AbortError" })
      assert.equal(server.stats.execs, 1)
      return `${Date.now() - started}ms`
    })
  )

  await check("stdout/stderr are capped and flagged as truncated", () =>
    withPool(async (pool) => {
      const r = await pool.exec("head -c 200000 /dev/zero | tr '\\0' a; head -c 10 /dev/zero | tr '\\0' e >&2", {
        timeout: 10_000,
        maxOutputBytes: 1000,
      })
      assert.equal(r.exitCode, 0)
      assert.equal(r.stdout.length, 1000)
      assert.equal(r.truncated, true)
      assert.equal(r.stdoutTruncated, true)
      assert.equal(r.stderrTruncated, false)
      assert.equal(r.stderr, "eeeeeeeeee")
      const small = await pool.exec("echo small", { timeout: 5000 })
      assert.equal(small.truncated, undefined)
    })
  )

  await check("mid-command drop rejects as a transport error and is not re-run", () =>
    withPool(async (pool, server) => {
      const running = pool.exec("sleep 5; echo should-not-run-twice", { timeout: 20_000 })
      await until(() => server.stats.execs === 1, 5000, "exec start")
      server.dropConnections()
      await assert.rejects(running, (err: Error) => {
        assert.match(err.message, /without an exit status|connection/i)
        return true
      })
      await sleep(800)
      assert.equal(server.stats.execs, 1, "a command that may have run must not be re-executed")
      // The pool reconnects on demand and wakes the waiter when the new
      // connection is ready (C6: processQueue after the client is added).
      const again = await pool.exec("echo back", { timeout: 10_000 })
      assert.equal(again.stdout, "back\n")
    })
  )

  await check("queued acquire honours acquireTimeout and AbortSignal", () =>
    withPool(async (pool) => {
      const holder = pool.exec("sleep 1.5", { timeout: 10_000 })
      await sleep(200)
      const started = Date.now()
      await assert.rejects(pool.exec("echo queued", { acquireTimeout: 200 }), /waiting for a free SSH session/)
      assert.ok(Date.now() - started < 1000)
      const controller = new AbortController()
      const queued = pool.exec("echo queued", { signal: controller.signal })
      setTimeout(() => controller.abort(), 100)
      await assert.rejects(queued, { name: "AbortError" })
      assert.equal((await holder).exitCode, 0)
      assert.equal((await pool.exec("echo free")).stdout, "free\n")
    }, undefined, { maxChannelsPerConnection: 1 })
  )

  await check("SFTP: channel loss mid-operation rejects (no hang, no crash), pool recovers", () =>
    withPool(async (pool, server) => {
      let sawSession = false
      const pending = pool.withSftp(async () => {
        sawSession = true
        await new Promise(() => {}) // an operation that never gets its reply
      })
      await until(() => sawSession, 5000, "sftp session")
      server.dropConnections()
      await assert.rejects(pending, (err: Error & { transport?: boolean }) => {
        assert.equal(err.transport, true)
        return true
      })
      const real = await pool.withSftp(
        (sftp) => new Promise<string>((res, rej) => sftp.realpath(".", (e, p) => (e ? rej(e) : res(p)))),
        { idempotent: true }
      )
      assert.equal(typeof real, "string")
    })
  )

  await check("SFTP: per-call timeout rejects and retires the channel", () =>
    withPool(async (pool) => {
      const started = Date.now()
      await assert.rejects(
        pool.withSftp(() => new Promise(() => {}), { timeout: 300 }),
        /SFTP operation timed out after 300ms/
      )
      // 300ms timeout + the bounded cancellation grace for an fn that never settles.
      assert.ok(Date.now() - started < 300 + SFTP_CANCEL_GRACE_MS + 1500)
      const real = await pool.withSftp(
        (sftp) => new Promise<string>((res, rej) => sftp.realpath(".", (e, p) => (e ? rej(e) : res(p))))
      )
      assert.equal(typeof real, "string")
    })
  )

  await check("SFTP: a timed-out call aborts fn's signal and rejects only after fn has stopped", () =>
    withPool(async (pool) => {
      let seen: AbortSignal | undefined
      let finished = 0
      let mutatedAfterCancel = false
      await assert.rejects(
        pool.withSftp(async (_sftp, signal) => {
          seen = signal
          await new Promise((r) => setTimeout(r, 600))
          finished = Date.now()
          if (!signal.aborted) mutatedAfterCancel = true // a cooperative fn stops here
        }, { timeout: 150 }),
        /SFTP operation timed out after 150ms/
      )
      assert.equal(seen?.aborted, true, "fn's signal is aborted on timeout")
      assert.equal(mutatedAfterCancel, false)
      assert.ok(finished > 0, "the rejection waited for fn to settle (a write's lock is held until it stops)")
    })
  )

  await check("SFTP: fn errors propagate without evicting; abort rejects", () =>
    withPool(async (pool, server) => {
      const before = server.stats.connections
      await assert.rejects(pool.withSftp(async () => { throw new Error("app error") }), /app error/)
      const controller = new AbortController()
      const p = pool.withSftp(() => new Promise(() => {}), { signal: controller.signal })
      setTimeout(() => controller.abort(), 100)
      await assert.rejects(p, { name: "AbortError" })
      await pool.withSftp(async () => "ok")
      assert.equal(server.stats.connections, before, "application errors and aborts keep the connection")
    })
  )
} finally {
  fs.rmSync(TMP, { recursive: true, force: true })
}

if (failures > 0) {
  console.log(`\n${failures} ssh-pool exec check(s) failed`)
  process.exit(1)
}
console.log("\nall ssh-pool exec checks passed")
