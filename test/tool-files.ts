/**
 * test/tool-files.ts — direct in-memory SFTP file tools (no local mirror).
 *
 * Runs the real `createRemoteFs()` against an in-memory fake SFTP session
 * (`FakeSftp`, below) and the real `read`/`write`/`edit`/`patch` tools on top
 * of it, so no SSH server is needed.
 *
 * Coverage:
 *   locks   PathLocks serialises same-key work, releases keys (the map does not
 *           grow), multi-key acquisition cannot deadlock, concurrent `edit`s of
 *           one file both land
 *   write   atomic replace: temp file + rename, failure mid-write leaves the
 *           original intact and removes the temp file, posix-rename when
 *           advertised, backup/restore fallback without it, mode copy,
 *           symlinks written through, special files refused, size cap
 *   read    streaming window stops early (bounded transfer), BOM/CRLF kept,
 *           binary sniff, FIFO refused
 *   paths   `~` expansion and Windows drive-relative rejection through tools
 *   fs      mkdirp from the deepest existing ancestor, rename overwrite
 *
 *   pnpm run build && NODE_OPTIONS=--no-webstorage npx tsx test/tool-files.ts
 */

import assert from "node:assert/strict"

import { posixPathOps, windowsPathOps } from "../dist/platform/path.js"
import { createRemoteFs } from "../dist/remote/fs.js"
import { PathLocks, lockKey } from "../dist/tools/locks.js"
import { createReadTool } from "../dist/tools/read.js"
import { createWriteTool } from "../dist/tools/write.js"
import { createEditTool } from "../dist/tools/edit.js"
import { createPatchTool } from "../dist/tools/patch.js"
import { createShellTool } from "../dist/tools/shell.js"
import { MAX_EDIT_FILE_BYTES } from "../dist/tools/file-io.js"
import { DEFAULT_TOOL_LIMITS } from "../dist/limits.js"
import { trimDiff } from "../dist/diff-utils.js"

const CALL = { sessionID: "ses_test", messageID: "msg_test", id: "call_test", agent: "build" }

let pass = 0
const failures: { name: string; message: string }[] = []

async function check(name: string, fn: () => Promise<void> | void) {
  try {
    await fn()
    pass++
    console.log(`PASS ${name}`)
  } catch (err) {
    const message = (err as Error)?.stack ?? String(err)
    failures.push({ name, message })
    console.log(`FAIL ${name}`)
    console.error(`     ${message.split("\n").join("\n     ")}`)
  }
}

const tick = () => new Promise((r) => setTimeout(r, 1))

/* -------------------------------------------------------------------------- */
/* in-memory SFTP session                                                     */
/* -------------------------------------------------------------------------- */

type FNode =
  | { type: "dir"; mode: number }
  | { type: "file"; data: Buffer; mode: number; uid: number; gid: number }
  | { type: "link"; target: string }
  | { type: "fifo" }

const S_IFDIR = 0o040000
const S_IFREG = 0o100000
const S_IFLNK = 0o120000
const S_IFIFO = 0o010000

interface FakeOptions {
  /** Advertise posix-rename@openssh.com. */
  posixRename?: boolean
  /** Plain RENAME refuses an existing destination (OpenSSH SFTP v3). */
  strictRename?: boolean
  /** Fail any write once this many bytes have been written to a temp file. */
  failTempWriteAfter?: number
  /** Our uid/gid for newly created files. */
  uid?: number
  /** Applied to the create mode. */
  umask?: number
}

class FakeSftp {
  nodes = new Map<string, FNode>()
  handles = new Map<number, { path: string; pos: number; written: number }>()
  nextHandle = 1
  calls: string[] = []
  bytesRead = 0
  ext_openssh_rename?: (a: string, b: string, cb: (err?: Error) => void) => void

  constructor(readonly opts: FakeOptions = {}) {
    this.nodes.set("/", { type: "dir", mode: 0o755 })
    if (opts.posixRename) {
      this.ext_openssh_rename = (a, b, cb) => {
        this.calls.push(`posix-rename ${a} ${b}`)
        const node = this.nodes.get(a)
        if (!node) return cb(err(2, "no such file"))
        this.nodes.set(b, node)
        this.nodes.delete(a)
        cb()
      }
    }
  }

  // --- helpers -------------------------------------------------------------
  dir(p: string) {
    const parts = p.split("/").filter(Boolean)
    let cur = ""
    for (const part of parts) {
      cur += `/${part}`
      if (!this.nodes.has(cur)) this.nodes.set(cur, { type: "dir", mode: 0o755 })
    }
  }
  file(p: string, text: string | Buffer, mode = 0o644, uid = this.opts.uid ?? 1000) {
    this.dir(p.slice(0, p.lastIndexOf("/")) || "/")
    this.nodes.set(p, { type: "file", data: Buffer.from(text), mode, uid, gid: uid })
  }
  text(p: string): string | undefined {
    const n = this.nodes.get(p)
    return n && n.type === "file" ? n.data.toString("utf8") : undefined
  }
  resolve(p: string, depth = 0): string | null {
    if (depth > 10) return null
    const n = this.nodes.get(p)
    if (!n) return null
    if (n.type === "link") return this.resolve(n.target, depth + 1)
    return p
  }
  stats(n: FNode) {
    const mode =
      n.type === "dir" ? S_IFDIR | n.mode : n.type === "file" ? S_IFREG | n.mode : n.type === "link" ? S_IFLNK | 0o777 : S_IFIFO | 0o644
    return {
      mode,
      uid: n.type === "file" ? n.uid : 0,
      gid: n.type === "file" ? n.gid : 0,
      size: n.type === "file" ? n.data.length : 0,
      mtime: 1_700_000_000,
      atime: 1_700_000_000,
      isDirectory: () => n.type === "dir",
      isFile: () => n.type === "file",
      isSymbolicLink: () => n.type === "link",
    }
  }
  tempFiles(): string[] {
    return [...this.nodes.keys()].filter((k) => /\.(tmp|bak|mv)$/.test(k))
  }

  // --- SFTPWrapper surface used by createRemoteFs ---------------------------
  stat(p: string, cb: any) {
    this.calls.push(`stat ${p}`)
    const r = this.resolve(p)
    if (!r) return cb(err(2, "no such file"))
    cb(undefined, this.stats(this.nodes.get(r)!))
  }
  lstat(p: string, cb: any) {
    this.calls.push(`lstat ${p}`)
    const n = this.nodes.get(p)
    if (!n) return cb(err(2, "no such file"))
    cb(undefined, this.stats(n))
  }
  realpath(p: string, cb: any) {
    const r = this.resolve(p)
    if (!r) return cb(err(2, "no such file"))
    cb(undefined, r)
  }
  open(p: string, flags: string, attrsOrCb: any, maybeCb?: any) {
    const cb = typeof attrsOrCb === "function" ? attrsOrCb : maybeCb
    const attrs = typeof attrsOrCb === "function" ? undefined : attrsOrCb
    this.calls.push(`open ${p} ${flags}`)
    let target = this.resolve(p) ?? p
    const existing = this.nodes.get(target)
    if (flags === "r") {
      if (!existing || existing.type !== "file") return cb(err(2, "no such file"))
    } else {
      if (flags === "wx" && existing) return cb(err(4, "file exists"))
      const parent = target.slice(0, target.lastIndexOf("/")) || "/"
      if (!this.nodes.has(parent)) return cb(err(2, "no such directory"))
      const mode = ((attrs?.mode ?? 0o666) & ~(this.opts.umask ?? 0o022)) & 0o7777
      const uid = this.opts.uid ?? 1000
      if (existing && existing.type === "file") existing.data = Buffer.alloc(0)
      else this.nodes.set(target, { type: "file", data: Buffer.alloc(0), mode, uid, gid: uid })
    }
    const id = this.nextHandle++
    this.handles.set(id, { path: target, pos: 0, written: 0 })
    const h = Buffer.alloc(4)
    h.writeUInt32BE(id)
    cb(undefined, h)
  }
  private handle(h: Buffer) {
    return this.handles.get(h.readUInt32BE(0))
  }
  read(h: Buffer, buf: Buffer, off: number, len: number, pos: number, cb: any) {
    const st = this.handle(h)!
    const n = this.nodes.get(st.path) as { data: Buffer }
    const slice = n.data.subarray(pos, pos + len)
    slice.copy(buf, off)
    this.bytesRead += slice.length
    setImmediate(() => cb(undefined, slice.length, buf, pos))
  }
  write(h: Buffer, data: Buffer, off: number, len: number, pos: number, cb: any) {
    const st = this.handle(h)!
    const limit = this.opts.failTempWriteAfter
    if (limit !== undefined && /\.tmp$/.test(st.path) && st.written + len > limit) {
      return setImmediate(() => cb(Object.assign(new Error("connection lost"), { code: "ECONNRESET" })))
    }
    const n = this.nodes.get(st.path) as { data: Buffer }
    const chunk = data.subarray(off, off + len)
    const next = Buffer.alloc(Math.max(n.data.length, pos + len))
    n.data.copy(next)
    chunk.copy(next, pos)
    n.data = next
    st.written += len
    setImmediate(() => cb())
  }
  fstat(h: Buffer, cb: any) {
    cb(undefined, this.stats(this.nodes.get(this.handle(h)!.path)!))
  }
  fsetstat(h: Buffer, attrs: any, cb: any) {
    const n = this.nodes.get(this.handle(h)!.path) as any
    if (attrs.uid !== undefined && attrs.uid !== (this.opts.uid ?? 1000) && (this.opts.uid ?? 1000) !== 0) {
      return cb(err(3, "permission denied"))
    }
    if (attrs.mode !== undefined) n.mode = attrs.mode & 0o7777
    if (attrs.uid !== undefined) n.uid = attrs.uid
    if (attrs.gid !== undefined) n.gid = attrs.gid
    cb()
  }
  close(h: Buffer, cb: any) {
    this.handles.delete(h.readUInt32BE(0))
    cb()
  }
  rename(a: string, b: string, cb: any) {
    this.calls.push(`rename ${a} ${b}`)
    const node = this.nodes.get(a)
    if (!node) return cb(err(2, "no such file"))
    if (this.opts.strictRename && this.nodes.has(b)) return cb(err(4, "failure"))
    this.nodes.set(b, node)
    this.nodes.delete(a)
    cb()
  }
  unlink(p: string, cb: any) {
    this.calls.push(`unlink ${p}`)
    if (!this.nodes.delete(p)) return cb(err(2, "no such file"))
    cb()
  }
  mkdir(p: string, cb: any) {
    this.calls.push(`mkdir ${p}`)
    if (this.nodes.has(p)) return cb(err(4, "failure"))
    this.nodes.set(p, { type: "dir", mode: 0o755 })
    cb()
  }
  readdir(p: string, cb: any) {
    const prefix = p === "/" ? "/" : `${p}/`
    const list = [...this.nodes.entries()]
      .filter(([k]) => k !== p && k.startsWith(prefix) && !k.slice(prefix.length).includes("/"))
      .map(([k, n]) => ({ filename: k.slice(prefix.length), longname: "", attrs: this.stats(n) }))
    cb(undefined, list)
  }
}

function err(code: number, message: string) {
  return Object.assign(new Error(message), { code })
}

function poolFor(sftp: FakeSftp) {
  return {
    async exec() {
      throw new Error("unexpected exec")
    },
    async close() {},
    async withSftp(fn: (s: any) => Promise<unknown>) {
      return fn(sftp)
    },
  } as any
}

function toolCtx(sftp: FakeSftp, ops = posixPathOps, root = "/proj", home = "/home/u") {
  const fs = createRemoteFs(poolFor(sftp), ops)
  const asserts: any[] = []
  const ctx = {
    ops,
    remoteRoot: root,
    home,
    fs,
    locks: new PathLocks(),
    permission: async (_call: unknown, req: any) => {
      asserts.push(req)
    },
    limits: { ...DEFAULT_TOOL_LIMITS },
    ignore: [],
    log: () => {},
    pool: poolFor(sftp),
    dialect: { shellName: "bash", decode: (b: Buffer) => b.toString("utf8") },
  }
  return {
    ctx,
    asserts,
    fs,
    read: createReadTool(ctx as any),
    write: createWriteTool(ctx as any),
    edit: createEditTool(ctx as any),
    patch: createPatchTool(ctx as any),
  }
}

/* -------------------------------------------------------------------------- */
/* PathLocks                                                                  */
/* -------------------------------------------------------------------------- */

await check("locks: same-key work is serialised in arrival order and the map empties", async () => {
  const locks = new PathLocks()
  const log: string[] = []
  const job = (name: string) => async () => {
    log.push(`${name}:start`)
    await tick()
    await tick()
    log.push(`${name}:end`)
    return name
  }
  const results = await Promise.all([locks.run(["/a"], job("1")), locks.run(["/a"], job("2")), locks.run(["/a"], job("3"))])
  assert.deepEqual(results, ["1", "2", "3"])
  assert.deepEqual(log, ["1:start", "1:end", "2:start", "2:end", "3:start", "3:end"])
  assert.equal(locks.size, 0, "released keys must be removed")
})

await check("locks: a rejected holder releases the key", async () => {
  const locks = new PathLocks()
  await assert.rejects(locks.run(["/a"], async () => { throw new Error("boom") }), /boom/)
  assert.equal(await locks.run(["/a"], async () => "next"), "next")
  assert.equal(locks.size, 0)
})

await check("locks: different keys run concurrently; overlapping multi-key sets cannot deadlock", async () => {
  const locks = new PathLocks()
  let concurrent = 0
  let peak = 0
  const job = async () => {
    concurrent++
    peak = Math.max(peak, concurrent)
    await tick()
    concurrent--
  }
  await Promise.all([locks.run(["/a"], job), locks.run(["/b"], job)])
  assert.equal(peak, 2)
  await Promise.all([locks.run(["/a", "/b"], job), locks.run(["/b", "/a"], job), locks.run(["/b"], job)])
  assert.equal(locks.size, 0)
})

await check("locks: Windows keys fold case", async () => {
  assert.equal(lockKey(windowsPathOps, "C:/Users/X/A.ts"), lockKey(windowsPathOps, "c:/users/x/a.ts"))
  assert.notEqual(lockKey(posixPathOps, "/A"), lockKey(posixPathOps, "/a"))
})

await check("edit: concurrent edits of one file both land (shared RMW lock)", async () => {
  const sftp = new FakeSftp()
  sftp.file("/proj/a.ts", "one\ntwo\nthree\n")
  const t = toolCtx(sftp)
  await Promise.all([
    t.edit.execute({ filePath: "a.ts", oldString: "one", newString: "ONE" }, CALL),
    t.edit.execute({ filePath: "a.ts", oldString: "three", newString: "THREE" }, CALL),
    t.write.execute({ filePath: "b.ts", content: "b" }, CALL),
  ])
  assert.equal(sftp.text("/proj/a.ts"), "ONE\ntwo\nTHREE\n")
  assert.equal((t.ctx.locks as any).size, 0)
  assert.deepEqual(sftp.tempFiles(), [])
})

await check("edit + patch on the same file serialise (one lock for write/edit/patch)", async () => {
  const sftp = new FakeSftp()
  sftp.file("/proj/a.ts", "a = 1\nb = 1\n")
  const t = toolCtx(sftp)
  const patchText = ["*** Begin Patch", "*** Update File: a.ts", "@@", "-b = 1", "+b = 2", "*** End Patch"].join("\n")
  await Promise.all([
    t.edit.execute({ filePath: "/proj/a.ts", oldString: "a = 1", newString: "a = 2" }, CALL),
    t.patch.execute({ patchText }, CALL),
  ])
  assert.equal(sftp.text("/proj/a.ts"), "a = 2\nb = 2\n")
})

/* -------------------------------------------------------------------------- */
/* atomic writes                                                              */
/* -------------------------------------------------------------------------- */

await check("writeFile: temp file + rename, original mode copied, no temp left", async () => {
  const sftp = new FakeSftp({ posixRename: true })
  sftp.file("/proj/secret.env", "old", 0o600)
  const fs = createRemoteFs(poolFor(sftp), posixPathOps)
  await fs.writeFile("/proj/secret.env", Buffer.from("new"))
  assert.equal(sftp.text("/proj/secret.env"), "new")
  const node = sftp.nodes.get("/proj/secret.env") as any
  assert.equal(node.mode, 0o600)
  assert.ok(sftp.calls.some((c) => /^open \/proj\/\.secret\.env\.[0-9a-f]+\.tmp wx$/.test(c)), sftp.calls.join("\n"))
  assert.ok(sftp.calls.some((c) => c.startsWith("posix-rename ")))
  assert.deepEqual(sftp.tempFiles(), [])
})

await check("writeFile: a failure mid-write leaves the original intact and removes the temp file", async () => {
  const sftp = new FakeSftp({ posixRename: true, failTempWriteAfter: 40_000 })
  const original = "x".repeat(100_000)
  sftp.file("/proj/big.txt", original)
  const fs = createRemoteFs(poolFor(sftp), posixPathOps)
  await assert.rejects(fs.writeFile("/proj/big.txt", Buffer.alloc(90_000, 0x79)), /cannot write \/proj\/big\.txt/)
  assert.equal(sftp.text("/proj/big.txt"), original)
  assert.deepEqual(sftp.tempFiles(), [])
})

await check("writeFile: without posix-rename an existing target is replaced via backup, never lost", async () => {
  const sftp = new FakeSftp({ strictRename: true })
  sftp.file("/proj/a.txt", "old")
  const fs = createRemoteFs(poolFor(sftp), posixPathOps)
  await fs.writeFile("/proj/a.txt", Buffer.from("new"))
  assert.equal(sftp.text("/proj/a.txt"), "new")
  assert.deepEqual(sftp.tempFiles(), [])
  assert.ok(sftp.calls.some((c) => /^rename \/proj\/a\.txt \/proj\/\.a\.txt\.[0-9a-f]+\.bak$/.test(c)))
})

await check("writeFile: a symlink is written through; the link survives", async () => {
  const sftp = new FakeSftp({ posixRename: true })
  sftp.file("/data/real.conf", "old", 0o640)
  sftp.dir("/proj")
  sftp.nodes.set("/proj/link.conf", { type: "link", target: "/data/real.conf" })
  const fs = createRemoteFs(poolFor(sftp), posixPathOps)
  await fs.writeFile("/proj/link.conf", Buffer.from("new"))
  assert.equal(sftp.nodes.get("/proj/link.conf")?.type, "link")
  assert.equal(sftp.text("/data/real.conf"), "new")
  assert.equal((sftp.nodes.get("/data/real.conf") as any).mode, 0o640)
})

await check("writeFile: owner that cannot be preserved falls back to an in-place write", async () => {
  const sftp = new FakeSftp({ posixRename: true, uid: 1000 })
  sftp.file("/proj/shared.txt", "old", 0o664, 2000)
  const fs = createRemoteFs(poolFor(sftp), posixPathOps)
  await fs.writeFile("/proj/shared.txt", Buffer.from("new"))
  const node = sftp.nodes.get("/proj/shared.txt") as any
  assert.equal(node.uid, 2000, "owner must not change")
  assert.equal(sftp.text("/proj/shared.txt"), "new")
  assert.deepEqual(sftp.tempFiles(), [])
})

await check("writeFile / readFile: FIFOs and directories are refused before open", async () => {
  const sftp = new FakeSftp()
  sftp.dir("/proj")
  sftp.nodes.set("/proj/pipe", { type: "fifo" })
  const fs = createRemoteFs(poolFor(sftp), posixPathOps)
  await assert.rejects(fs.readFile("/proj/pipe"), /not a regular file/)
  await assert.rejects(fs.writeFile("/proj/pipe", Buffer.from("x")), /not a regular file/)
  await assert.rejects(fs.readFile("/proj"), /directory/)
  assert.equal(sftp.calls.some((c) => c.startsWith("open /proj/pipe")), false)
})

await check("readFile: maxBytes refuses large files with a clear error", async () => {
  const sftp = new FakeSftp()
  sftp.file("/proj/big.log", Buffer.alloc(5000, 0x61))
  const fs = createRemoteFs(poolFor(sftp), posixPathOps)
  await assert.rejects(fs.readFile("/proj/big.log", { maxBytes: 1000 }), /over the 1000-byte limit/)
  assert.equal(sftp.bytesRead, 0)
  assert.equal((await fs.readFile("/proj/big.log", { maxBytes: 5000 })).length, 5000)
})

await check("rename: overwrites an existing destination (posix-rename or fallback)", async () => {
  for (const opts of [{ posixRename: true }, { strictRename: true }]) {
    const sftp = new FakeSftp(opts)
    sftp.file("/proj/a.ts", "A")
    sftp.file("/proj/b.ts", "B")
    const fs = createRemoteFs(poolFor(sftp), posixPathOps)
    await fs.rename("/proj/a.ts", "/proj/b.ts")
    assert.equal(sftp.text("/proj/b.ts"), "A")
    assert.equal(sftp.nodes.has("/proj/a.ts"), false)
    assert.deepEqual(sftp.tempFiles(), [])
  }
})

await check("mkdirp: walks up to the deepest existing ancestor, then creates", async () => {
  const sftp = new FakeSftp()
  sftp.dir("/a/b")
  const fs = createRemoteFs(poolFor(sftp), posixPathOps)
  await fs.mkdirp("/a/b/c/d")
  assert.deepEqual(sftp.calls, ["stat /a/b/c/d", "stat /a/b/c", "stat /a/b", "mkdir /a/b/c", "mkdir /a/b/c/d"])
})

await check("mkdirp: an unreadable ancestor is assumed to exist", async () => {
  const sftp = new FakeSftp()
  sftp.dir("/srv")
  const origStat = sftp.stat.bind(sftp)
  sftp.stat = (p: string, cb: any) => (p === "/srv" ? cb(err(3, "permission denied")) : origStat(p, cb))
  const fs = createRemoteFs(poolFor(sftp), posixPathOps)
  await fs.mkdirp("/srv/app/x")
  assert.ok(sftp.nodes.has("/srv/app/x"))
})

await check("patch: Move to over an existing file replaces it", async () => {
  const sftp = new FakeSftp({ strictRename: true })
  sftp.file("/proj/a.ts", "export const a = 1\n")
  sftp.file("/proj/b.ts", "old b\n")
  const t = toolCtx(sftp)
  const patchText = [
    "*** Begin Patch",
    "*** Update File: a.ts",
    "*** Move to: b.ts",
    "@@",
    "-export const a = 1",
    "+export const a = 2",
    "*** End Patch",
  ].join("\n")
  await t.patch.execute({ patchText }, CALL)
  assert.equal(sftp.text("/proj/b.ts"), "export const a = 2\n")
  assert.equal(sftp.nodes.has("/proj/a.ts"), false)
})

await check("patch: a hunk that does not apply leaves every file untouched", async () => {
  const sftp = new FakeSftp()
  sftp.file("/proj/one.ts", "one\n")
  sftp.file("/proj/two.ts", "two\n")
  const t = toolCtx(sftp)
  const patchText = [
    "*** Begin Patch",
    "*** Update File: one.ts",
    "@@",
    "-one",
    "+ONE",
    "*** Update File: two.ts",
    "@@",
    "-missing line",
    "+x",
    "*** End Patch",
  ].join("\n")
  await assert.rejects(t.patch.execute({ patchText }, CALL))
  assert.equal(sftp.text("/proj/one.ts"), "one\n")
  assert.equal(sftp.text("/proj/two.ts"), "two\n")
})

await check("edit/write: BOM and CRLF are preserved; a too-large file is refused", async () => {
  const sftp = new FakeSftp({ posixRename: true })
  sftp.file("/proj/w.txt", "\uFEFFa\r\nb\r\n")
  const t = toolCtx(sftp)
  await t.edit.execute({ filePath: "w.txt", oldString: "a\nb", newString: "a\nB" }, CALL)
  assert.equal(sftp.text("/proj/w.txt"), "\uFEFFa\r\nB\r\n")
  await t.write.execute({ filePath: "w.txt", content: "x\ny\n" }, CALL)
  assert.equal(sftp.text("/proj/w.txt"), "\uFEFFx\r\ny\r\n")

  sftp.file("/proj/huge.txt", Buffer.alloc(MAX_EDIT_FILE_BYTES + 1, 0x61))
  await assert.rejects(
    t.edit.execute({ filePath: "huge.txt", oldString: "a", newString: "b" }, CALL),
    /over the \d+-byte limit/
  )
})

/* -------------------------------------------------------------------------- */
/* streaming read                                                             */
/* -------------------------------------------------------------------------- */

await check("read: offset/limit stops the transfer early (no whole-file download)", async () => {
  const sftp = new FakeSftp()
  const line = "x".repeat(99) + "\n"
  sftp.file("/proj/huge.log", Buffer.from(line.repeat(100_000))) // ~10 MB
  const t = toolCtx(sftp)
  const res = await t.read.execute({ filePath: "huge.log", offset: 1, limit: 50 }, CALL)
  const text = String(res.content)
  assert.match(text, /^1: x{99}$/m)
  assert.match(text, /^50: x{99}$/m)
  assert.doesNotMatch(text, /^51: /m)
  assert.match(text, /Showing lines 1-50\. Use offset=51/)
  assert.ok(sftp.bytesRead <= 64 * 1024, `transferred ${sftp.bytesRead} bytes`)
})

await check("read: output byte cap stops the transfer too", async () => {
  const sftp = new FakeSftp()
  sftp.file("/proj/wide.log", Buffer.from(("y".repeat(1999) + "\n").repeat(5000)))
  const t = toolCtx(sftp)
  const res = await t.read.execute({ filePath: "wide.log" }, CALL)
  assert.match(String(res.content), /Output capped at 50 KB/)
  assert.ok(sftp.bytesRead <= 128 * 1024, `transferred ${sftp.bytesRead} bytes`)
})

await check("read: whole small file keeps the line total, BOM and CR", async () => {
  const sftp = new FakeSftp()
  sftp.file("/proj/c.txt", "\uFEFFalpha\r\nbeta\r\n")
  const t = toolCtx(sftp)
  const text = String((await t.read.execute({ filePath: "c.txt" }, CALL)).content)
  assert.ok(text.includes("1: \uFEFFalpha\r"), JSON.stringify(text))
  assert.match(text, /End of file - total 3 lines/)
})

await check("read: a multi-byte character split across chunks decodes intact", async () => {
  const sftp = new FakeSftp()
  const body = "a".repeat(32 * 1024 - 1) + "\u00e9\n" + "z\n"
  sftp.file("/proj/u.txt", body)
  const t = toolCtx(sftp)
  const text = String((await t.read.execute({ filePath: "u.txt", offset: 1, limit: 1 }, CALL)).content)
  assert.ok(text.includes("\u00e9") || text.includes("line truncated"), "no replacement char")
  assert.equal(text.includes("\uFFFD"), false)
})

await check("read: very long single line is never accumulated whole", async () => {
  const sftp = new FakeSftp()
  sftp.file("/proj/min.js", Buffer.alloc(3 * 1024 * 1024, 0x61))
  const t = toolCtx(sftp)
  const text = String((await t.read.execute({ filePath: "min.js" }, CALL)).content)
  assert.match(text, /line truncated/)
})

await check("read: NUL in the first chunk is reported as binary; FIFOs are refused", async () => {
  const sftp = new FakeSftp()
  sftp.file("/proj/bin.dat2", Buffer.from([0x61, 0x00, 0x62]))
  sftp.nodes.set("/proj/pipe", { type: "fifo" })
  const t = toolCtx(sftp)
  await assert.rejects(t.read.execute({ filePath: "bin.dat2" }, CALL), /Cannot read binary file/)
  await assert.rejects(t.read.execute({ filePath: "pipe" }, CALL), /not a regular file/)
})

await check("read: offset past the end is an error naming the line count", async () => {
  const sftp = new FakeSftp()
  sftp.file("/proj/s.txt", "a\nb")
  const t = toolCtx(sftp)
  await assert.rejects(t.read.execute({ filePath: "s.txt", offset: 10 }, CALL), /out of range \(file has 2 lines\)/)
})

/* -------------------------------------------------------------------------- */
/* path resolution through the tools                                          */
/* -------------------------------------------------------------------------- */

await check("paths: ~ and ~/x expand to the login home", async () => {
  const sftp = new FakeSftp()
  sftp.file("/home/u/notes.txt", "hello\n")
  const t = toolCtx(sftp)
  const text = String((await t.read.execute({ filePath: "~/notes.txt" }, CALL)).content)
  assert.match(text, /<path>\/home\/u\/notes\.txt<\/path>/)
  await t.write.execute({ filePath: "~/new.txt", content: "n" }, CALL)
  assert.equal(sftp.text("/home/u/new.txt"), "n")
  assert.equal(sftp.nodes.has("/proj/~"), false, "no literal ~ directory")
})

await check("paths: Windows drive-relative and drive-less paths are rejected before any I/O", async () => {
  const sftp = new FakeSftp()
  const t = toolCtx(sftp, windowsPathOps, "C:/Users/u/proj", "C:/Users/u")
  for (const bad of ["C:foo.txt", "C:", "/Users/u/x.txt"]) {
    await assert.rejects(t.read.execute({ filePath: bad }, CALL), /not usable on a Windows remote/, bad)
  }
  assert.deepEqual(sftp.calls, [])
})

await check("paths: Windows relative and ~ paths resolve against root and home", async () => {
  const sftp = new FakeSftp()
  // The fake stores Windows wire paths (`/C:/…`) verbatim.
  sftp.dir("/C:/Users/u/proj")
  const t = toolCtx(sftp, windowsPathOps, "C:/Users/u/proj", "C:/Users/u")
  await t.write.execute({ filePath: "src/a.ts", content: "a" }, CALL)
  await t.write.execute({ filePath: "~/h.txt", content: "h" }, CALL)
  assert.equal(sftp.text("/C:/Users/u/proj/src/a.ts"), "a")
  assert.equal(sftp.text("/C:/Users/u/h.txt"), "h")
})

await check("trimDiff: content lines starting with -- / ++ are trimmed like any other", async () => {
  const diff = [
    "--- a/x.sh",
    "+++ b/x.sh",
    "@@ -1,2 +1,2 @@",
    "-    --flag",
    "+    ++i",
    "     keep",
  ].join("\n")
  assert.equal(
    trimDiff(diff),
    ["--- a/x.sh", "+++ b/x.sh", "@@ -1,2 +1,2 @@", "---flag", "+++i", " keep"].join("\n")
  )
})

/* -------------------------------------------------------------------------- */
/* shell result mapping                                                       */
/* -------------------------------------------------------------------------- */

function shellCtx(exec: (command: string, opts: any) => Promise<any>, stdin?: string) {
  const sftp = new FakeSftp()
  sftp.dir("/proj")
  const t = toolCtx(sftp)
  const decodes: string[] = []
  const ctx = {
    ...t.ctx,
    pool: { exec },
    dialect: {
      shellName: "bash",
      async buildCommand(command: string) {
        return { command, ...(stdin !== undefined ? { stdin } : {}) }
      },
      decode(buf: Buffer, stream?: string) {
        decodes.push(stream ?? "?")
        return buf.toString("utf8")
      },
    },
  }
  return { shell: createShellTool(ctx as any), decodes }
}

/** What the pool would return: text produced by the caller-supplied `decode`. */
const enc = (opts: any, text: string) => (opts.decode ? opts.decode(Buffer.from(text, "utf8")) : text)

await check("shell: passes call.signal and dialect stdin; decodes per stream; reports truncation", async () => {
  let seen: any
  const { shell, decodes } = shellCtx(async (_command, opts) => {
    seen = opts
    return {
      stdout: enc(opts, "h\u00e9ad"),
      stderr: enc(opts, "warn"),
      exitCode: 0,
      truncated: true,
      stdoutTruncated: true,
      stderrTruncated: false,
    }
  }, "piped script")
  const controller = new AbortController()
  const res: any = await shell.execute({ command: "cat big", description: "x" }, { ...CALL, signal: controller.signal })
  assert.equal(seen.signal, controller.signal)
  assert.equal(seen.stdin, "piped script")
  assert.deepEqual(decodes.sort(), ["stderr", "stdout"])
  assert.equal(res.output.truncated, true)
  assert.equal(res.metadata.stdoutTruncated, true)
  assert.match(res.content, /h\u00e9ad/)
  assert.match(res.content, /Output truncated: stdout exceeded/)
})

await check("shell: a signal death is a failure naming the signal", async () => {
  const { shell } = shellCtx(async (_c, opts) => ({ stdout: enc(opts, ""), stderr: enc(opts, ""), exitCode: 137, signal: "SIGKILL" }))
  await assert.rejects(shell.execute({ command: "x", description: "x" }, CALL), /killed by signal SIGKILL \(exit code 137\)/)
})

await check("shell: abort keeps partial output; transport errors say the outcome is unknown", async () => {
  const aborted = shellCtx(async (_c, opts) => {
    const e: any = new Error("Remote Code: remote command aborted")
    e.name = "AbortError"
    e.stdout = enc(opts, "partial line")
    e.stderr = ""
    throw e
  })
  await assert.rejects(aborted.shell.execute({ command: "sleep 9", description: "x" }, CALL), (err: any) => {
    assert.equal(err.name, "AbortError")
    assert.match(err.message, /Command aborted/)
    assert.match(err.message, /partial line/)
    return true
  })
  const dropped = shellCtx(async () => {
    throw Object.assign(new Error("SSH channel closed without an exit status"), { transport: true, name: "SSHTransportError" })
  })
  await assert.rejects(
    dropped.shell.execute({ command: "make", description: "x" }, CALL),
    /connection failed while running the command .*may or may not have completed/s
  )
})

/* -------------------------------------------------------------------------- */
/* summary                                                                    */
/* -------------------------------------------------------------------------- */

console.log("")
console.log(`${pass} passed, ${failures.length} failed`)
process.exit(failures.length > 0 ? 1 : 0)
