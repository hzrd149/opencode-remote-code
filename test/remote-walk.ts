/**
 * test/remote-walk.ts — `walk()`, `searchFiles()` and the SFTP error mapping of
 * `createRemoteFs()`, all against in-memory fakes (no SSH, no network).
 *
 * Coverage:
 *   walk    depth limit, ignore list, symlinked dirs not followed, maxEntries
 *           truncation, includeDirs, unreadable directories, ordering, time budget
 *   search  glob include filtering, CRLF handling, binary skip (extension + NUL),
 *           large-file skip, match/byte/time/walk budgets, absolute paths,
 *           `(?i)` lifting and the regex error messages
 *   fs      code 2 (NO_SUCH_FILE) -> null / no-op, code 3 (PERMISSION_DENIED) ->
 *           Error naming the path, canonical <-> SFTP path conversion, mtime in ms
 *
 *   npm run build && npx tsx test/remote-walk.ts      # exit 0 = all PASS
 */

import assert from "node:assert/strict"

import { posixPathOps, windowsPathOps } from "../dist/platform/path.js"
import { createRemoteFs } from "../dist/remote/fs.js"
import { compileSearchPattern, searchFiles } from "../dist/remote/search.js"
import { walk } from "../dist/remote/walk.js"
import type { RemoteFs } from "../dist/remote/fs.js"
import type { SSHPool } from "../dist/ssh-pool.js"
import type { SFTPWrapper } from "ssh2"

const ops = posixPathOps
const DEFAULT_MTIME = 1_700_000_000_000

let pass = 0
const failures = []

async function check(name: string, fn: () => void | Promise<void>) {
  try {
    await fn()
    pass++
    console.log(`PASS ${name}`)
  } catch (err) {
    failures.push({ name, message: (err && err.message) || String(err) })
    console.log(`FAIL ${name}`)
    console.error(`     ${((err && err.message) || String(err)).split("\n").join("\n     ")}`)
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const rels = (result) => result.files.map((f) => f.rel)

// ===========================================================================
// Fake in-memory RemoteFs
// ===========================================================================
/**
 * A `RemoteFs` backed by a Map, with the SFTP listing semantics that matter:
 * `readdir` reports lstat-like attributes (a symlink is `symlink: true`), and
 * paths that were never created simply do not exist.
 */
interface FakeNode {
  dir: boolean
  symlink: boolean
  /** FIFO / socket / device: listed with `file: false`. */
  special?: boolean
  /** Symlink target (absolute). */
  target?: string
  content: Buffer
  mtime: number
}

class FakeFs implements RemoteFs {
  nodes: Map<string, FakeNode>
  denied: Set<string>
  readdirDelayMs: number
  readDelayMs: number
  readdirPaths: string[]
  readsInFlight: number
  maxConcurrentReads: number
  /** Paths whose reads never complete (a FIFO on a real server). */
  hang: Set<string>
  readPaths: string[]
  constructor() {
    this.hang = new Set()
    this.readPaths = []
    this.nodes = new Map()
    this.denied = new Set()
    this.readdirDelayMs = 0
    this.readDelayMs = 0
    this.readdirPaths = []
    this.readsInFlight = 0
    this.maxConcurrentReads = 0
  }

  put(p: string, spec: Partial<Omit<FakeNode, "content">> & { content?: string | Buffer } = {}) {
    const path = ops.normalize(p)
    const parent = ops.dirname(path)
    if (parent !== path && !this.nodes.has(parent)) this.put(parent, { dir: true })
    this.nodes.set(path, {
      dir: spec.dir ?? false,
      symlink: spec.symlink ?? false,
      special: spec.special,
      target: spec.target,
      content: Buffer.isBuffer(spec.content) ? spec.content : Buffer.from(spec.content ?? "", "utf8"),
      mtime: spec.mtime ?? DEFAULT_MTIME,
    })
    return this
  }

  dir(p: string, mtime?: number) {
    return this.put(p, { dir: true, mtime })
  }

  file(p: string, content: string | Buffer, mtime?: number) {
    return this.put(p, { content, mtime })
  }

  /** A symlink that points at a directory (must never be traversed). */
  symlinkDir(p) {
    return this.put(p, { dir: true, symlink: true })
  }

  /** A symlink to a file: still a usable result, but never descended into. */
  symlinkFile(p) {
    return this.put(p, { symlink: true, content: "" })
  }

  /** A POSIX symlink as SFTP lists it: lstat attributes, `dir: false`, size = link text. */
  symlinkTo(p: string, target: string) {
    return this.put(p, { symlink: true, target: ops.normalize(target) })
  }

  /** A FIFO / socket / device node. */
  special(p: string) {
    return this.put(p, { special: true })
  }

  /** Follow symlinks; `undefined` when dangling. */
  resolve(path: string, hops = 0): string | undefined {
    const node = this.nodes.get(path)
    if (node === undefined) return undefined
    if (node.symlink && node.target !== undefined) {
      if (hops > 8) return undefined
      return this.resolve(node.target, hops + 1)
    }
    return path
  }

  deny(p) {
    this.denied.add(ops.normalize(p))
    return this
  }

  sizeOf(node) {
    if (node.symlink && node.target !== undefined) return node.target.length
    return node.dir ? 0 : node.content.length
  }

  direntOf(path) {
    const node = this.nodes.get(path)
    return {
      name: ops.basename(path),
      dir: node.dir,
      symlink: node.symlink,
      ...(node.special ? { file: false } : node.dir || node.symlink ? {} : { file: true }),
      size: this.sizeOf(node),
      mtime: node.mtime,
    }
  }

  // --- RemoteFs ------------------------------------------------------------
  async realpath(p) {
    const resolved = this.resolve(ops.normalize(p))
    if (resolved === undefined) throw new Error(`no such file: ${p}`)
    return resolved
  }

  async stat(p) {
    const resolved = this.resolve(ops.normalize(p))
    return resolved === undefined ? null : this.lstat(resolved)
  }

  async lstat(p) {
    const node = this.nodes.get(ops.normalize(p))
    if (node === undefined) return null
    return {
      dir: node.dir,
      file: !node.dir && !node.symlink && !node.special,
      symlink: node.symlink,
      size: this.sizeOf(node),
      mtime: node.mtime,
    }
  }

  async readdir(p) {
    const path = ops.normalize(p)
    this.readdirPaths.push(path)
    if (this.readdirDelayMs > 0) await sleep(this.readdirDelayMs)
    if (this.denied.has(path)) throw new Error(`permission denied: ${path}`)
    const node = this.nodes.get(path)
    if (node === undefined || !node.dir) throw new Error(`not a directory: ${path}`)
    const out = []
    for (const key of this.nodes.keys()) {
      if (ops.dirname(key) === path) out.push(this.direntOf(key))
    }
    return out
  }

  async readPrefix(p, bytes) {
    const path = ops.normalize(p)
    this.readPaths.push(path)
    if (this.hang.has(path)) return new Promise<Buffer>(() => {})
    this.readsInFlight += 1
    this.maxConcurrentReads = Math.max(this.maxConcurrentReads, this.readsInFlight)
    try {
      if (this.readDelayMs > 0) await sleep(this.readDelayMs)
      const node = this.nodes.get(path)
      if (node === undefined || node.dir) throw new Error(`no such file: ${p}`)
      return node.content.subarray(0, Math.max(0, bytes))
    } finally {
      this.readsInFlight -= 1
    }
  }

  async readFile(p) {
    return this.readPrefix(p, Number.MAX_SAFE_INTEGER)
  }

  async writeFile(p, data) {
    this.put(p, { content: data })
  }

  async mkdirp(p) {
    this.dir(p)
  }

  async unlink(p) {
    this.nodes.delete(ops.normalize(p))
  }

  async rename(from, to) {
    const node = this.nodes.get(ops.normalize(from))
    if (node === undefined) throw new Error(`no such file: ${from}`)
    this.nodes.delete(ops.normalize(from))
    this.nodes.set(ops.normalize(to), node)
  }
}

// ===========================================================================
// walk()
// ===========================================================================
await check("walk: nested files get `/`-separated rel paths and a full listing", async () => {
  const f = new FakeFs()
  f.file("/root/a.txt", "hello")
  f.file("/root/b.md", "# b")
  f.file("/root/src/c.ts", "export const c = 1")
  f.file("/root/src/deep/d.ts", "export const d = 2")

  const r = await walk(f, ops, "/root")
  assert.deepEqual(rels(r), ["a.txt", "b.md", "src/c.ts", "src/deep/d.ts"])
  assert.equal(r.truncated, false)
  assert.equal(r.reason, undefined)
  // 3 entries in /root + 2 in /root/src + 1 in /root/src/deep
  assert.equal(r.entries, 6)
  for (const file of r.files) {
    assert.equal(file.rel.startsWith("./"), false, `rel must not start with ./ (${file.rel})`)
    assert.equal(file.rel.includes("\\"), false, `rel must use / (${file.rel})`)
  }
  assert.equal(r.files[0].dirent.size, 5)
  assert.equal(r.files[0].dirent.mtime, DEFAULT_MTIME)
})

await check("walk: results are sorted by rel regardless of listing order", async () => {
  const f = new FakeFs()
  f.file("/root/z.txt", "z")
  f.file("/root/m/n.txt", "n")
  f.file("/root/a.txt", "a")
  const r = await walk(f, ops, "/root")
  assert.deepEqual(rels(r), ["a.txt", "m/n.txt", "z.txt"])
})

await check("walk: default ignore list skips node_modules/.git/… at any depth", async () => {
  const f = new FakeFs()
  f.file("/root/keep.ts", "x")
  f.file("/root/node_modules/pkg/index.js", "x")
  f.file("/root/.git/HEAD", "x")
  f.file("/root/src/dist/bundle.js", "x")
  const r = await walk(f, ops, "/root")
  assert.deepEqual(rels(r), ["keep.ts"])
  assert.equal(r.truncated, false)
})

await check("walk: an explicit ignore list replaces the defaults", async () => {
  const f = new FakeFs()
  f.file("/root/node_modules/pkg/index.js", "x")
  f.file("/root/skip/y.js", "x")
  f.file("/root/keep.ts", "x")
  const r = await walk(f, ops, "/root", { ignore: ["skip"] })
  assert.deepEqual(rels(r), ["keep.ts", "node_modules/pkg/index.js"])
})

await check("walk: maxDepth cuts the deepest level and reports reason `depth`", async () => {
  const f = new FakeFs()
  f.file("/root/a.txt", "a")
  f.file("/root/d1/f.ts", "f") // depth 2: kept
  f.file("/root/d1/d2/d3/deep.ts", "d") // depth 4: cut
  const r = await walk(f, ops, "/root", { maxDepth: 2 })
  assert.deepEqual(rels(r), ["a.txt", "d1/f.ts"])
  assert.equal(r.truncated, true)
  assert.equal(r.reason, "depth")
})

await check("walk: symlinked directories are reported but never followed", async () => {
  const f = new FakeFs()
  f.file("/root/src/a.ts", "a")
  f.symlinkDir("/root/link")
  f.symlinkFile("/root/alias.ts")
  const r = await walk(f, ops, "/root")
  assert.deepEqual(rels(r), ["alias.ts", "src/a.ts"])
  assert.equal(
    f.readdirPaths.includes("/root/link"),
    false,
    "walk must not readdir a symlinked directory (infinite-loop protection)"
  )
})

await check("walk: maxEntries truncates and reports reason `entries`", async () => {
  const f = new FakeFs()
  for (let i = 0; i < 10; i++) f.file(`/root/f${i}.txt`, "x")
  const r = await walk(f, ops, "/root", { maxEntries: 3 })
  assert.equal(r.files.length, 3)
  assert.equal(r.entries, 4) // the 4th entry is the one that tripped the budget
  assert.equal(r.truncated, true)
  assert.equal(r.reason, "entries")
})

await check("walk: includeDirs also reports directories", async () => {
  const f = new FakeFs()
  f.file("/root/src/a.ts", "a")
  const r = await walk(f, ops, "/root", { includeDirs: true })
  assert.deepEqual(rels(r), ["src", "src/a.ts"])
  assert.equal(r.files[0].dirent.dir, true)
  assert.equal(r.files[1].dirent.dir, false)
})

await check("walk: an unreadable directory is counted, skipped and not fatal", async () => {
  const f = new FakeFs()
  f.file("/root/ok.txt", "x")
  f.dir("/root/locked")
  f.file("/root/locked/secret.txt", "s")
  f.deny("/root/locked")
  const r = await walk(f, ops, "/root")
  assert.deepEqual(rels(r), ["ok.txt"])
  assert.equal(r.truncated, false)
  // ok.txt + locked (listed) + locked (unreadable, counted once more)
  assert.equal(r.entries, 3)
})

await check("walk: a root that cannot be listed is an error, not an empty result", async () => {
  const f = new FakeFs()
  f.file("/root/a.txt", "a")
  f.dir("/root/locked")
  f.deny("/root/locked")
  await assert.rejects(walk(f, ops, "/root/a.txt"), /not a directory/)
  await assert.rejects(walk(f, ops, "/root/missing"), /not a directory/)
  await assert.rejects(walk(f, ops, "/root/locked"), /permission denied/)
})

await check("walk: the time budget stops the walk and reports reason `time`", async () => {
  const f = new FakeFs()
  f.file("/root/d1/a.ts", "a")
  f.file("/root/d2/b.ts", "b")
  // Wide margins (4x, 150 ms of slack) keep this stable on loaded CI runners.
  f.readdirDelayMs = 200
  const r = await walk(f, ops, "/root", { maxMillis: 50, concurrency: 1 })
  assert.deepEqual(r.files, [])
  assert.equal(r.truncated, true)
  assert.equal(r.reason, "time")
})

await check("walk: concurrency > 1 still produces a complete, sorted listing", async () => {
  const f = new FakeFs()
  for (let i = 0; i < 12; i++) f.file(`/root/d${i}/f.ts`, "x")
  const r = await walk(f, ops, "/root", { concurrency: 4 })
  assert.equal(r.files.length, 12)
  const sorted = [...rels(r)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  assert.deepEqual(rels(r), sorted)
})

// ===========================================================================
// searchFiles()
// ===========================================================================
await check("search: reports line numbers and absolute remote paths", async () => {
  const f = new FakeFs()
  f.file("/root/a.txt", "foo\nbar\nfoo again\n")
  const r = await searchFiles(f, ops, { root: "/root", pattern: "foo" })
  assert.deepEqual(r.matches, [
    { path: "/root/a.txt", line: 1, text: "foo" },
    { path: "/root/a.txt", line: 3, text: "foo again" },
  ])
  assert.equal(r.truncated, false)
  assert.equal(r.reason, undefined)
  assert.equal(r.scannedFiles, 1)
  assert.ok(r.scannedBytes > 0)
})

await check("search: CRLF is tolerated and the `\\r` is stripped from `text`", async () => {
  const f = new FakeFs()
  f.file("/root/crlf.txt", "alpha\r\nbeta\r\ngamma\r\n")
  const r = await searchFiles(f, ops, { root: "/root", pattern: "beta$" })
  assert.equal(r.matches.length, 1)
  assert.equal(r.matches[0].line, 2)
  assert.equal(r.matches[0].text, "beta")
  assert.equal(r.matches[0].text.includes("\r"), false)
})

await check("search: `include` filters before reading anything", async () => {
  const f = new FakeFs()
  f.file("/root/a.ts", "needle")
  f.file("/root/b.md", "needle")
  f.file("/root/src/c.tsx", "needle")

  const ts = await searchFiles(f, ops, { root: "/root", pattern: "needle", include: "*.ts" })
  assert.deepEqual(ts.matches.map((m) => m.path), ["/root/a.ts"])
  assert.equal(ts.scannedFiles, 1)

  const braces = await searchFiles(f, ops, { root: "/root", pattern: "needle", include: "*.{ts,tsx}" })
  assert.deepEqual(braces.matches.map((m) => m.path), ["/root/a.ts", "/root/src/c.tsx"])
  assert.equal(braces.scannedFiles, 2)

  const paths = await searchFiles(f, ops, { root: "/root", pattern: "needle", include: "src/*.tsx" })
  assert.deepEqual(paths.matches.map((m) => m.path), ["/root/src/c.tsx"])
})

await check("search: a NUL byte in the first 8 KiB marks the file binary", async () => {
  const f = new FakeFs()
  f.file("/root/bin.dat", Buffer.from([0x6e, 0x00, 0x65])) // "n\0e"
  f.file("/root/text.txt", "needle")
  const r = await searchFiles(f, ops, { root: "/root", pattern: "ne" })
  assert.deepEqual(r.matches.map((m) => m.path), ["/root/text.txt"])
  assert.equal(r.skippedBinary, 1)
  // `*.dat` is not on the extension blacklist, so the 3 bytes *were* transferred
  // before the NUL was seen: scannedFiles/scannedBytes count real transfers.
  assert.equal(r.scannedFiles, 2)
})

await check("search: a binary extension is skipped without being read", async () => {
  const f = new FakeFs()
  f.file("/root/img.png", "needle") // text content, binary extension
  f.file("/root/a.txt", "needle")
  const r = await searchFiles(f, ops, { root: "/root", pattern: "needle" })
  assert.deepEqual(r.matches.map((m) => m.path), ["/root/a.txt"])
  assert.equal(r.skippedBinary, 1)
  assert.equal(r.scannedFiles, 1)
})

await check("search: files larger than maxFileSize are skipped and counted", async () => {
  const f = new FakeFs()
  f.file("/root/big.txt", "needle needle")
  const r = await searchFiles(f, ops, { root: "/root", pattern: "needle", maxFileSize: 4 })
  assert.deepEqual(r.matches, [])
  assert.equal(r.skippedLarge, 1)
  assert.equal(r.scannedFiles, 0)
  assert.equal(r.truncated, false)
})

await check("search: maxMatches truncates and reports reason `matches`", async () => {
  const f = new FakeFs()
  f.file("/root/many.txt", "x\nx1\nx2\nx3\n")
  const r = await searchFiles(f, ops, { root: "/root", pattern: "x", maxMatches: 2 })
  assert.equal(r.matches.length, 2)
  assert.equal(r.truncated, true)
  assert.equal(r.reason, "matches")
})

await check("search: maxBytes stops before over-reading and reports reason `bytes`", async () => {
  const f = new FakeFs()
  f.file("/root/one.txt", "aaaaaaaa")
  f.file("/root/two.txt", "bbbbbbbb")
  const r = await searchFiles(f, ops, { root: "/root", pattern: "a", maxBytes: 10 })
  assert.equal(r.scannedFiles, 1)
  assert.equal(r.scannedBytes, 8)
  assert.equal(r.truncated, true)
  assert.equal(r.reason, "bytes")
})

await check("search: maxMillis stops the scan and reports reason `time`", async () => {
  const f = new FakeFs()
  f.file("/root/a.txt", "needle")
  f.file("/root/b.txt", "needle")
  f.readDelayMs = 200
  const r = await searchFiles(f, ops, { root: "/root", pattern: "needle", maxMillis: 50 })
  assert.equal(r.truncated, true)
  assert.equal(r.reason, "time")
  assert.equal(r.scannedFiles, 1)
})

await check("search: a truncated walk is surfaced as reason `walk`", async () => {
  const f = new FakeFs()
  f.file("/root/a.txt", "nothing here")
  f.file("/root/b.txt", "nothing here")
  f.file("/root/c.txt", "nothing here")
  const r = await searchFiles(f, ops, {
    root: "/root",
    pattern: "absent",
    walkLimits: { maxEntries: 2 },
  })
  assert.deepEqual(r.matches, [])
  assert.equal(r.truncated, true)
  assert.equal(r.reason, "walk")
})

await check("search: walk truncation is reported even when the read loop finished", async () => {
  // The dangerous shape: candidates exist, they are all read cleanly, and the
  // *listing* was short. `truncated`/`reason` describe the read loop, so without
  // the propagation fields the tool would happily print "No files found".
  const f = new FakeFs()
  f.file("/root/a.txt", "haystack")
  f.file("/root/b.txt", "haystack")
  f.file("/root/c.txt", "needle")
  const r = await searchFiles(f, ops, {
    root: "/root",
    pattern: "needle",
    walkLimits: { maxEntries: 2 },
  })
  assert.equal(r.walkTruncated, true)
  assert.equal(r.walkReason, "entries")
  assert.equal(typeof r.walkEntries, "number")
  assert.ok(r.walkEntries >= 2, `expected >= 2 entries visited, saw ${r.walkEntries}`)
  // The read loop finished cleanly, yet the result must still be flagged: the
  // caller turns `reason === "walk"` into "matches may be missing".
  assert.equal(r.truncated, true)
  assert.equal(r.reason, "walk")
})

await check("search: a clean walk reports walkTruncated=false and no walkReason", async () => {
  const f = new FakeFs()
  f.file("/root/a.txt", "needle")
  const r = await searchFiles(f, ops, { root: "/root", pattern: "needle" })
  assert.equal(r.walkTruncated, false)
  assert.equal(r.walkReason, undefined)
  assert.equal(r.truncated, false)
  assert.equal(r.reason, undefined)
  assert.ok(r.walkEntries > 0)
})

await check("search: an exhausted time budget blames the walk when nothing was read", async () => {
  // Observed on a real remote: one `readdir` costs 0.3–0.8 s, so the walk ate
  // the whole budget and the search reported "time" with 0 files scanned — which
  // reads like "the search was too slow" instead of "we never listed the tree".
  const f = new FakeFs()
  f.file("/root/a.txt", "needle")
  f.dir("/root/sub")
  f.readdirDelayMs = 200
  const r = await searchFiles(f, ops, {
    root: "/root",
    pattern: "needle",
    maxMillis: 50,
    walkLimits: { maxMillis: 50 },
  })
  assert.equal(r.scannedFiles, 0)
  assert.equal(r.truncated, true)
  assert.equal(r.reason, "walk")
  assert.equal(r.walkTruncated, true)
  assert.equal(r.walkReason, "time")
})

await check("search: ignore list is forwarded to the walk", async () => {
  const f = new FakeFs()
  f.file("/root/src/a.ts", "needle")
  f.file("/root/node_modules/x.ts", "needle")
  const r = await searchFiles(f, ops, { root: "/root", pattern: "needle", include: "*.ts" })
  assert.deepEqual(r.matches.map((m) => m.path), ["/root/src/a.ts"])
})

await check("search: reads files concurrently but keeps matches in walk order", async () => {
  const f = new FakeFs()
  for (const name of ["a", "b", "c", "d", "e", "f"]) f.file(`/root/${name}.txt`, "needle\n")
  f.readDelayMs = 5
  const r = await searchFiles(f, ops, {
    root: "/root",
    pattern: "needle",
    walkLimits: { concurrency: 3 },
  })
  assert.deepEqual(
    r.matches.map((m) => m.path),
    ["a", "b", "c", "d", "e", "f"].map((n) => `/root/${n}.txt`)
  )
  assert.equal(r.scannedFiles, 6)
  assert.ok(f.maxConcurrentReads > 1, `expected read-ahead, saw ${f.maxConcurrentReads}`)
  assert.ok(f.maxConcurrentReads <= 3, `window must be bounded, saw ${f.maxConcurrentReads}`)
})

await check("search: concurrency 1 reads strictly one file at a time", async () => {
  const f = new FakeFs()
  for (const name of ["a", "b", "c"]) f.file(`/root/${name}.txt`, "needle\n")
  f.readDelayMs = 3
  const r = await searchFiles(f, ops, {
    root: "/root",
    pattern: "needle",
    walkLimits: { concurrency: 1 },
  })
  assert.equal(r.scannedFiles, 3)
  assert.equal(f.maxConcurrentReads, 1)
})

// ===========================================================================
// compileSearchPattern()
// ===========================================================================
await check("compileSearchPattern: a leading (?i) is lifted into the flag", async () => {
  const re = compileSearchPattern("(?i)foo")
  assert.equal(re.flags.includes("i"), true)
  assert.equal(re.source, "foo")
  assert.equal(re.test("FOO"), true)
  assert.equal(re.test("Foo"), true)
})

await check("compileSearchPattern: leading (?im) and (?-i) are handled", async () => {
  const multi = compileSearchPattern("(?im)^foo$")
  assert.equal(multi.flags.includes("i"), true)
  assert.equal(multi.flags.includes("m"), true)
  assert.equal(multi.test("x\nFOO\ny"), true)

  const off = compileSearchPattern("(?-i)foo")
  assert.equal(off.flags.includes("i"), false)
  assert.equal(off.test("FOO"), false)
})

await check("compileSearchPattern: lookbehind and groups still work", async () => {
  assert.equal(compileSearchPattern("(?<=a)b").test("ab"), true)
  assert.equal(compileSearchPattern("(?:x|y)z").test("yz"), true)
})

await check("compileSearchPattern: invalid regex throws a clear error", async () => {
  assert.throws(() => compileSearchPattern("(unclosed"), /Invalid regular expression/)
  assert.throws(() => compileSearchPattern("a{2,1}"), /Invalid regular expression/)
  assert.throws(() => compileSearchPattern(""), /Empty search pattern/)
  assert.throws(() => compileSearchPattern("(?i)"), /only inline flags/)
})

await check("compileSearchPattern: a non-leading (?i) explains what to do", async () => {
  assert.throws(
    () => compileSearchPattern("foo(?i)bar"),
    /only supported at the very start of the pattern/
  )
})

// ===========================================================================
// createRemoteFs(): SFTP error mapping and path conversion
// ===========================================================================
/**
 * A stub `SFTPWrapper` + `SSHPool`. `createRemoteFs` only needs `withSftp`, so a
 * plain object is enough — this is the cheap way to pin the error mapping
 * without ssh2 or a server.
 */
function makeStub({
  content = Buffer.alloc(0),
  statMissing = false,
  realpathResult = null,
  readdirDenied = false,
} = {}) {
  const record = []
  let closed = false
  const dirAttrs = {
    isDirectory: () => true,
    isFile: () => false,
    isSymbolicLink: () => false,
    size: 0,
    mtime: 1_700_000_000,
  }
  const fileAttrs = {
    isDirectory: () => false,
    isFile: () => true,
    isSymbolicLink: () => false,
    size: content.length,
    mtime: 1_700_000_000,
  }
  const noSuchFile = () => Object.assign(new Error("No such file"), { code: 2 })
  const permissionDenied = () => Object.assign(new Error("Permission denied"), { code: 3 })

  const sftp = {
    stat(p, cb) {
      record.push(["stat", p])
      if (statMissing) cb(noSuchFile())
      else cb(undefined, fileAttrs)
    },
    lstat(p, cb) {
      record.push(["lstat", p])
      if (statMissing) cb(noSuchFile())
      else cb(undefined, fileAttrs)
    },
    readdir(p, cb) {
      record.push(["readdir", p])
      if (readdirDenied) cb(permissionDenied())
      else cb(undefined, [
        { filename: ".", longname: ".", attrs: dirAttrs },
        { filename: "..", longname: "..", attrs: dirAttrs },
        { filename: "a.txt", longname: "a.txt", attrs: fileAttrs },
      ])
    },
    realpath(p, cb) {
      record.push(["realpath", p])
      cb(undefined, realpathResult ?? p)
    },
    open(p, flags, cb) {
      record.push(["open", p, flags])
      cb(undefined, Buffer.from([0x01]))
    },
    read(handle, buf, offset, length, position, cb) {
      record.push(["read", position, length])
      const slice = content.subarray(position, position + length)
      slice.copy(buf, offset)
      cb(undefined, slice.length, buf, position)
    },
    write(handle, buf, offset, length, position, cb) {
      record.push(["write", position, length])
      cb(undefined)
    },
    close(handle, cb) {
      closed = true
      cb(undefined)
    },
    mkdir(p, cb) {
      record.push(["mkdir", p])
      cb(undefined)
    },
    unlink(p, cb) {
      record.push(["unlink", p])
      if (statMissing) cb(noSuchFile())
      else cb(undefined)
    },
    rename(from, to, cb) {
      record.push(["rename", from, to])
      cb(undefined)
    },
  }

  const pool: SSHPool = {
    async exec() { throw new Error("unexpected exec in SFTP-only test") },
    async close() {},
    link: () => ({ state: "up" }),
    async withSftp(fn) {
      return fn(sftp as unknown as SFTPWrapper, new AbortController().signal)
    },
  }
  return { pool, record, wasClosed: () => closed }
}

await check("createRemoteFs: SFTP code 2 (NO_SUCH_FILE) -> stat/lstat return null", async () => {
  const { pool } = makeStub({ statMissing: true })
  const fsApi = createRemoteFs(pool, ops)
  assert.equal(await fsApi.stat("/home/x/missing.txt"), null)
  assert.equal(await fsApi.lstat("/home/x/missing.txt"), null)
})

await check("createRemoteFs: SFTP code 2 on unlink is a silent no-op", async () => {
  const { pool } = makeStub({ statMissing: true })
  const fsApi = createRemoteFs(pool, ops)
  await fsApi.unlink("/home/x/missing.txt") // must resolve
})

await check("createRemoteFs: SFTP code 3 names the path in the error", async () => {
  const { pool } = makeStub({ readdirDenied: true })
  const fsApi = createRemoteFs(pool, ops)
  await assert.rejects(
    () => fsApi.readdir("/home/x/locked"),
    (err) => {
      assert.ok(err instanceof Error)
      assert.match(err.message, /permission denied/)
      assert.match(err.message, /\/home\/x\/locked/)
      return true
    }
  )
})

await check("createRemoteFs: readdir drops `.`/`..` and maps attributes", async () => {
  const { pool } = makeStub({ content: Buffer.from("0123456789") })
  const fsApi = createRemoteFs(pool, ops)
  const list = await fsApi.readdir("/home/x")
  assert.deepEqual(list, [
    { name: "a.txt", dir: false, symlink: false, size: 10, mtime: 1_700_000_000_000 },
  ])
})

await check("createRemoteFs: readPrefix transfers at most N bytes and closes the handle", async () => {
  const stub = makeStub({ content: Buffer.from("0123456789") })
  const fsApi = createRemoteFs(stub.pool, ops)
  const buf = await fsApi.readPrefix("/home/x/a.txt", 4)
  assert.equal(buf.toString("utf8"), "0123")
  assert.equal(stub.wasClosed(), true)
  assert.equal(stub.record.filter((r) => r[0] === "read").length, 1)

  const empty = await fsApi.readPrefix("/home/x/a.txt", 0)
  assert.equal(empty.length, 0)
})

await check("createRemoteFs: readFile reads to EOF in chunks", async () => {
  const content = Buffer.alloc(70_000, 0x41) // 2 chunks + a partial one
  const stub = makeStub({ content })
  const fsApi = createRemoteFs(stub.pool, ops)
  const buf = await fsApi.readFile("/home/x/big.txt")
  assert.equal(buf.length, content.length)
  assert.equal(stub.wasClosed(), true)
})

await check("createRemoteFs: windows paths go out as /C:/… and realpath comes back canonical", async () => {
  const stub = makeStub({ realpathResult: "/C:/Users/x/proj" })
  const fsApi = createRemoteFs(stub.pool, windowsPathOps)

  await fsApi.stat("C:/Users/x/proj/a.ts")
  const statCall = stub.record.find((r) => r[0] === "stat")
  assert.deepEqual(statCall, ["stat", "/C:/Users/x/proj/a.ts"])

  assert.equal(await fsApi.realpath("C:/Users/x/proj"), "C:/Users/x/proj")
})

await check("createRemoteFs: posix paths pass through unchanged", async () => {
  const stub = makeStub({ realpathResult: "/home/x/proj" })
  const fsApi = createRemoteFs(stub.pool, ops)
  assert.equal(await fsApi.realpath("/home/x/proj"), "/home/x/proj")
  const call = stub.record.find((r) => r[0] === "realpath")
  assert.deepEqual(call, ["realpath", "/home/x/proj"])
})

await check("createRemoteFs: mkdirp creates every level in order, windows form first", async () => {
  const stub = makeStub({ statMissing: true })
  const fsApi = createRemoteFs(stub.pool, windowsPathOps)
  await fsApi.mkdirp("C:/Users/test/proj/src")
  const mkdirs = stub.record.filter((r) => r[0] === "mkdir").map((r) => r[1])
  assert.deepEqual(mkdirs, [
    "/C:/Users",
    "/C:/Users/test",
    "/C:/Users/test/proj",
    "/C:/Users/test/proj/src",
  ])
})

await check("createRemoteFs: mkdirp is one round trip when the directory exists", async () => {
  const calls = []
  const stubPool: SSHPool = {
    async exec() { throw new Error("unexpected exec in SFTP-only test") },
    async close() {},
    link: () => ({ state: "up" }),
    async withSftp(fn) {
      return fn({
        stat: (p, cb) => {
          calls.push(["stat", p])
          cb(undefined, {
            isDirectory: () => true,
            isFile: () => false,
            isSymbolicLink: () => false,
            size: 0,
            mtime: 0,
          })
        },
      } as unknown as SFTPWrapper, new AbortController().signal)
    },
  }
  const fsApi = createRemoteFs(stubPool, ops)
  await fsApi.mkdirp("/home/x/proj")
  assert.deepEqual(calls, [["stat", "/home/x/proj"]])
})

await check("createRemoteFs: writeFile streams the buffer in 32 KiB chunks", async () => {
  const stub = makeStub()
  const fsApi = createRemoteFs(stub.pool, ops)
  await fsApi.writeFile("/home/x/blob.bin", Buffer.alloc(70_000, 0x42))
  const writes = stub.record.filter((r) => r[0] === "write")
  assert.equal(writes.length, 3)
  assert.equal(stub.wasClosed(), true)
})

await check("createRemoteFs: readdir reports file-type bits only when the server sends them", async () => {
  const attrs = (mode, kind) => ({
    mode,
    isDirectory: () => kind === "dir",
    isFile: () => kind === "file",
    isSymbolicLink: () => kind === "link",
    size: 3,
    mtime: 1_700_000_000,
  })
  const sftp = {
    readdir(_p, cb) {
      cb(undefined, [
        { filename: "reg", longname: "", attrs: attrs(0o100644, "file") },
        { filename: "fifo", longname: "", attrs: attrs(0o010644, "fifo") },
        { filename: "nomode", longname: "", attrs: attrs(undefined, "none") },
      ])
    },
  }
  const pool = {
    async exec() { throw new Error("unexpected exec") },
    async close() {},
    async withSftp(fn) { return fn(sftp) },
  } as unknown as SSHPool
  const list = await createRemoteFs(pool, ops).readdir("/x")
  assert.equal(list[0].file, true)
  assert.equal(list[1].file, false)
  assert.equal("file" in list[2], false, "no S_IFMT bits must not claim a special file")
})

// ===========================================================================
// H16 / H17: special files, symlinks, root errors
// ===========================================================================
await check("walk: FIFOs/sockets/devices are skipped and counted", async () => {
  const f = new FakeFs()
  f.file("/root/a.txt", "a")
  f.special("/root/pipe")
  const r = await walk(f, ops, "/root")
  assert.deepEqual(rels(r), ["a.txt"])
  assert.equal(r.skippedSpecial, 1)
})

await check("walk: a POSIX symlink to a directory (dir:false) is never traversed", async () => {
  const f = new FakeFs()
  f.file("/root/real/inner.ts", "x")
  f.symlinkTo("/root/loop", "/root")
  const r = await walk(f, ops, "/root")
  assert.deepEqual(rels(r), ["loop", "real/inner.ts"])
  assert.equal(r.files[0].dirent.symlink, true)
  assert.equal(f.readdirPaths.includes("/root/loop"), false)
})

await check("walk: a large tree drains its queue completely (no O(n) shift)", async () => {
  const f = new FakeFs()
  for (let i = 0; i < 300; i++) f.file(`/root/d${i}/f.ts`, "x")
  const r = await walk(f, ops, "/root", { concurrency: 8 })
  assert.equal(r.files.length, 300)
  assert.equal(r.truncated, false)
})

await check("search: a FIFO is never opened", async () => {
  const f = new FakeFs()
  f.file("/root/a.txt", "needle")
  f.special("/root/pipe")
  f.hang.add("/root/pipe")
  const r = await searchFiles(f, ops, { root: "/root", pattern: "needle" })
  assert.equal(r.matches.length, 1)
  assert.equal(r.skippedSpecial, 1)
  assert.equal(f.readPaths.includes("/root/pipe"), false)
})

await check("search: a hung read cannot hold the result past maxMillis (+grace)", async () => {
  const f = new FakeFs()
  f.file("/root/a.txt", "needle")
  f.file("/root/b.txt", "needle")
  f.hang.add("/root/a.txt")
  const started = Date.now()
  const r = await searchFiles(f, ops, { root: "/root", pattern: "needle", maxMillis: 100 })
  const took = Date.now() - started
  assert.ok(took < 4_000, `search took ${took} ms`)
  assert.equal(r.truncated, true)
  assert.equal(r.reason, "time")
})

await check("search: symlinked files are searched in full, not by link-text size", async () => {
  const f = new FakeFs()
  const body = `${"x".repeat(100)}\nneedle at the end\n`
  f.file("/root/real/target.txt", body)
  f.symlinkTo("/root/t", "/root/real/target.txt") // link text: 21 bytes
  const r = await searchFiles(f, ops, { root: "/root", pattern: "needle", include: "t" })
  assert.deepEqual(r.matches, [{ path: "/root/t", line: 2, text: "needle at the end" }])
})

await check("search: dangling, directory and out-of-root symlinks are skipped", async () => {
  const f = new FakeFs()
  f.file("/root/a.txt", "needle")
  f.file("/etc/secret", "needle")
  f.dir("/root/sub")
  f.symlinkTo("/root/outside", "/etc/secret")
  f.symlinkTo("/root/dangling", "/root/nope")
  f.symlinkTo("/root/dirlink", "/root/sub")
  const r = await searchFiles(f, ops, { root: "/root", pattern: "needle" })
  assert.deepEqual(r.matches.map((m) => m.path), ["/root/a.txt"])
  assert.equal(f.readPaths.includes("/etc/secret"), false)
})

await check("search: a single-file root is searched directly", async () => {
  const f = new FakeFs()
  f.file("/root/a.txt", "one\nneedle\n")
  const r = await searchFiles(f, ops, { root: "/root/a.txt", pattern: "needle" })
  assert.deepEqual(r.matches, [{ path: "/root/a.txt", line: 2, text: "needle" }])
  assert.equal(r.truncated, false)
})

await check("search: a missing or unreadable root is an error, not 'no matches'", async () => {
  const f = new FakeFs()
  f.dir("/root/locked")
  f.deny("/root/locked")
  await assert.rejects(searchFiles(f, ops, { root: "/root/missing", pattern: "x" }), /not a directory/)
  await assert.rejects(searchFiles(f, ops, { root: "/root/locked", pattern: "x" }), /permission denied/)
})

await check("search: a special-file root is rejected clearly", async () => {
  const f = new FakeFs()
  f.special("/root/pipe")
  await assert.rejects(searchFiles(f, ops, { root: "/root/pipe", pattern: "x" }), /not a regular file/)
})

// ===========================================================================
// H14: byte-budget refund
// ===========================================================================
await check("search: empty files do not exhaust the byte budget", async () => {
  const f = new FakeFs()
  for (let i = 0; i < 40; i++) f.file(`/root/e${String(i).padStart(2, "0")}/__init__.py`, "")
  f.file("/root/z.py", "needle")
  const r = await searchFiles(f, ops, {
    root: "/root",
    pattern: "needle",
    maxFileSize: 1024 * 1024,
    maxBytes: 4 * 1024 * 1024,
  })
  assert.equal(r.truncated, false, `reason ${r.reason}`)
  assert.deepEqual(r.matches.map((m) => m.path), ["/root/z.py"])
  assert.equal(r.scannedFiles, 41)
})

// ===========================================================================
// C9: regex worker, timeouts, long lines
// ===========================================================================
await check("search: a catastrophic regex is stopped without freezing the main thread", async () => {
  const f = new FakeFs()
  f.file("/root/evil.txt", `${"a".repeat(40)}!\n`)
  let ticks = 0
  const ticker = setInterval(() => { ticks += 1 }, 20)
  const started = Date.now()
  try {
    await assert.rejects(
      searchFiles(f, ops, { root: "/root", pattern: "(a+)+$", regexTimeoutMillis: 300 }),
      (err: Error) => {
        assert.equal(err.name, "RegexTimeoutError")
        assert.match(err.message, /catastrophically/)
        assert.match(err.message, /\/root\/evil\.txt/)
        return true
      }
    )
  } finally {
    clearInterval(ticker)
  }
  const took = Date.now() - started
  assert.ok(took < 3_000, `took ${took} ms`)
  assert.ok(ticks >= 5, `event loop was blocked (only ${ticks} ticks in ${took} ms)`)
})

await check("search: very long lines are scanned on a bounded prefix and counted", async () => {
  const f = new FakeFs()
  const long = `needle${"y".repeat(100_000)}needle2`
  f.file("/root/min.js", `${long}\nshort needle2\n`)
  const r = await searchFiles(f, ops, { root: "/root", pattern: "needle2" })
  assert.deepEqual(r.matches.map((m) => m.line), [2])
  assert.equal(r.longLines, 1)
  const r2 = await searchFiles(f, ops, { root: "/root", pattern: "^needle" })
  assert.equal(r2.matches[0].line, 1)
  assert.ok(r2.matches[0].text.length <= 4096, `text ${r2.matches[0].text.length}`)
})

await check("search: an invalid include glob fails before any I/O", async () => {
  const f = new FakeFs()
  f.file("/root/a.txt", "x")
  await assert.rejects(
    searchFiles(f, ops, { root: "/root", pattern: "x", include: "[z-a]" }),
    /Invalid glob character range/
  )
  assert.deepEqual(f.readdirPaths, [])
})

// ===========================================================================
// M10: multiline flags
// ===========================================================================
await check("compileSearchPattern: (?s) and \\n are rejected (line-by-line matching)", async () => {
  assert.throws(() => compileSearchPattern("(?s)a.b"), /one line at a time/)
  assert.throws(() => compileSearchPattern("foo\\nbar"), /newline/)
  assert.throws(() => compileSearchPattern("foo\nbar"), /newline/)
  // An escaped backslash followed by `n` is a literal, not a newline.
  assert.equal(compileSearchPattern("a\\\\nb").test("a\\nb"), true)
  // (?m) is harmless per line.
  assert.equal(compileSearchPattern("(?m)^x$").test("x"), true)
})

await check("compileSearchPattern: an unknown leading flag gets a clear error", async () => {
  assert.throws(() => compileSearchPattern("(?x)a b"), /Unsupported inline flag \(\?x\)/)
  assert.throws(() => compileSearchPattern("(?U)a"), /Unsupported inline flag/)
})

// ===========================================================================
// M10: ignore list
// ===========================================================================
await check("ignore: walk and tools share one default list", async () => {
  const { DEFAULT_IGNORE } = await import("../dist/limits.js")
  const { DEFAULT_WALK_IGNORE } = await import("../dist/remote/walk.js")
  assert.deepEqual([...DEFAULT_WALK_IGNORE], [...DEFAULT_IGNORE])
  for (const name of [".hg", ".svn", "out", ".cache", ".turbo"]) {
    assert.ok(DEFAULT_WALK_IGNORE.includes(name), `${name} missing`)
  }
})

await check("ignore: `!name` removes a default and `!*` clears them all", async () => {
  const { resolveIgnore } = await import("../dist/limits.js")
  const a = resolveIgnore(["!build", "!dist", "extra"])
  assert.equal(a.includes("build"), false)
  assert.equal(a.includes("dist"), false)
  assert.ok(a.includes("node_modules"))
  assert.ok(a.includes("extra"))
  assert.deepEqual(resolveIgnore(["!*", "only"]), ["only"])
  assert.deepEqual(resolveIgnore(["!*"]), [])
})

// ===========================================================================
// summary
// ===========================================================================
console.log("")
const total = pass + failures.length
console.log(`total: PASS=${pass} FAIL=${failures.length} (${total} checks)`)
if (failures.length > 0) {
  for (const f of failures) console.error(`FAILED ${f.name}: ${f.message}`)
  process.exit(1)
}
process.exit(0)
