/**
 * test/fake-sftp.ts — in-memory SFTP session shared by the file-tool suites.
 *
 * `FakeSftp` implements the slice of ssh2's `SFTPWrapper` that
 * `createRemoteFs()` uses, so the real `RemoteFs` and the real tools run on top
 * of it without an SSH server. `toolCtx()` wires the four file tools to it.
 */

import { posixPathOps } from "../dist/platform/path.js"
import { createRemoteFs } from "../dist/remote/fs.js"
import { PathLocks } from "../dist/tools/locks.js"
import { createReadTool } from "../dist/tools/read.js"
import { createWriteTool } from "../dist/tools/write.js"
import { createEditTool } from "../dist/tools/edit.js"
import { createPatchTool } from "../dist/tools/patch.js"
import { createGlobTool } from "../dist/tools/glob.js"
import { createGrepTool } from "../dist/tools/grep.js"
import { DEFAULT_TOOL_LIMITS } from "../dist/limits.js"

/* -------------------------------------------------------------------------- */
/* in-memory SFTP session                                                     */
/* -------------------------------------------------------------------------- */

export type FNode =
  | { type: "dir"; mode: number }
  | { type: "file"; data: Buffer; mode: number; uid: number; gid: number }
  | { type: "link"; target: string }
  | { type: "fifo" }

const S_IFDIR = 0o040000
const S_IFREG = 0o100000
const S_IFLNK = 0o120000
const S_IFIFO = 0o010000

export interface FakeOptions {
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

export class FakeSftp {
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

export function err(code: number, message: string) {
  return Object.assign(new Error(message), { code })
}

export function poolFor(sftp: FakeSftp) {
  return {
    async exec() {
      throw new Error("unexpected exec")
    },
    async close() {},
    link: () => ({ state: "up" }),
    async withSftp(fn: (s: any) => Promise<unknown>) {
      return fn(sftp)
    },
  } as any
}

export function toolCtx(sftp: FakeSftp, ops = posixPathOps, root = "/proj", home = "/home/u") {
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
    glob: createGlobTool(ctx as any),
    grep: createGrepTool(ctx as any),
  }
}
