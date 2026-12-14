/**
 * RemoteFs — the single filesystem primitive the tool layer is allowed to use
 *
 * Everything here goes through SFTP, so the same code works against a Windows
 * and a POSIX remote; nothing in this file (or in `walk`/`glob`/`search`) knows
 * which one it is talking to. Platform knowledge lives exclusively in
 * `RemotePathOps` (`src/platform/path.ts`):
 *
 *   - every input path is a *canonical* remote path (`C:/Users/x/a.ts`,
 *     `/home/x/a.ts`), converted on the way out with `ops.toSftp()`
 *   - every path coming back from the server (realpath, readdir entries) is
 *     converted with `ops.fromSftp()`
 *   - no remote shell is involved: `mkdir -p`, `rm -f`, `dd`, `od`, `file`,
 *     `ls` are all gone (they do not exist on Windows).
 *
 * Deliberate properties:
 *
 *   - **One SFTP session per public call** (`sshPool.withSftp`), because the
 *     pool hands out whole sessions; multi-step operations (open/read/close,
 *     the mkdirp loop, temp-write + rename) run inside a single session.
 *     Read-only calls opt into the pool's one-shot transport retry
 *     (`idempotent: true`).
 *   - **Bounded reads**: `readPrefix` never transfers more than the requested
 *     byte count, `readStream` lets the caller stop early (a 50-line `read` of a
 *     500 MB log transfers a few chunks), and `readFile` accepts a `maxBytes`
 *     cap. Nothing is staged in a local temp file.
 *   - **Special files are refused before `open`**: opening a FIFO, socket or
 *     device over SFTP can block forever, so `readFile`/`readStream`/`writeFile`
 *     stat first and reject anything that is not a regular file.
 *   - **Atomic replace** (`writeFile`): data goes to a same-directory temp file
 *     created exclusively, the original mode (and, best effort, owner) is copied,
 *     and the temp file is renamed over the destination — with
 *     `posix-rename@openssh.com` when the server advertises it. A dropped
 *     connection mid-write therefore never truncates the original. Symlinks are
 *     written *through* (the link target is replaced, the link is kept).
 *   - **`mtime` is milliseconds since the epoch**. SFTP reports seconds, so it is
 *     scaled on the way in.
 */
import { randomBytes } from "node:crypto"

import type { FileEntryWithStats, InputAttributes, SFTPWrapper, Stats } from "ssh2"
import type { RemotePathOps } from "../platform/path.js"
import type { SSHPool } from "../ssh-pool.js"

export interface RemoteStat {
  dir: boolean
  /**
   * Regular file. `false` together with `dir: false` means a FIFO, socket or
   * device (after following symlinks). A server that sends no file-type bits
   * reports every non-directory as a regular file.
   */
  file: boolean
  symlink: boolean
  /** Size in bytes (0 for directories on most servers). */
  size: number
  /** Milliseconds since the Unix epoch. */
  mtime: number
}

export interface RemoteDirent {
  /** Entry name only — never a path, never `.` / `..`. */
  name: string
  /** Directory bit from the *listing* (i.e. lstat semantics: a symlink to a dir is not `dir`). */
  dir: boolean
  symlink: boolean
  /**
   * Regular-file bit from the listing. `false` together with `dir: false` and
   * `symlink: false` means a FIFO, socket or device — opening one over SFTP can
   * block forever, so traversal skips it. `undefined` when the server reported
   * no file-type bits (treated as a regular file).
   */
  file?: boolean
  size: number
  /** Milliseconds since the Unix epoch. */
  mtime: number
}

export interface ReadFileOptions {
  /**
   * Refuse files larger than this many bytes (checked against `stat` before the
   * transfer and enforced while reading, because `/proc`-style files report
   * size 0). The error message names the limit.
   */
  maxBytes?: number
}

export interface WriteFileOptions {
  /**
   * `true` (default): temp file + rename, see `writeFile`. `false`: open the
   * destination with truncate and write in place — only for brand-new,
   * uniquely named files (staged scripts), where there is nothing to protect.
   */
  atomic?: boolean
}

/**
 * Receives consecutive chunks of a file. Return `false` to stop reading.
 *
 * `offset` is the byte position of `chunk`. When a transport failure makes the
 * pool retry the read on a fresh connection, the stream restarts and the
 * consumer sees `offset === 0` again: consumers must reset their state then.
 */
export type ChunkConsumer = (chunk: Buffer, offset: number) => boolean | void

export interface ReadStreamResult {
  /** Bytes handed to the consumer. */
  bytes: number
  /** True when the end of the file was reached (false: the consumer stopped). */
  eof: boolean
}

/** The slice of the filesystem `walk`/`search` need (and test fakes implement). */
export interface RemoteFs {
  /** Canonical path of an existing path (symlinks resolved). Throws when missing. */
  realpath(p: string): Promise<string>
  /** Follows symlinks. `null` when the path does not exist. */
  stat(p: string): Promise<RemoteStat | null>
  /** Does not follow symlinks. `null` when the path does not exist. */
  lstat(p: string): Promise<RemoteStat | null>
  /** Directory listing, `.`/`..` filtered out, otherwise server order. */
  readdir(p: string): Promise<RemoteDirent[]>
  /** First `bytes` bytes; stops at EOF; never transfers more than requested. */
  readPrefix(p: string, bytes: number): Promise<Buffer>
  /** Whole regular file. Rejects directories and special files. */
  readFile(p: string, options?: ReadFileOptions): Promise<Buffer>
  /**
   * Replace (or create) a regular file atomically. Parent directory must
   * exist. See `createRemoteFs().writeFile` for the exact protocol.
   */
  writeFile(p: string, data: Buffer, options?: WriteFileOptions): Promise<void>
  /** Idempotent, recursive. No remote shell involved. */
  mkdirp(p: string): Promise<void>
  /** Removes a file or symlink. A missing path is a no-op. */
  unlink(p: string): Promise<void>
  /** Rename, replacing an existing destination file. */
  rename(from: string, to: string): Promise<void>
}

/** The full file API used by the tools: `RemoteFs` plus streaming reads. */
export interface RemoteFileFs extends RemoteFs {
  /** Stream a regular file chunk by chunk until EOF or until `onChunk` returns `false`. */
  readStream(p: string, onChunk: ChunkConsumer): Promise<ReadStreamResult>
}

// SFTP protocol status codes (draft-ietf-secsh-filexfer). Win32-OpenSSH and
// OpenSSH both use these; ssh2 surfaces them as `err.code` (a number).
const SFTP_NO_SUCH_FILE = 2
const SFTP_PERMISSION_DENIED = 3

/** Chunk size for read/write loops: SFTP max packet is 32 KiB on most servers. */
const SFTP_CHUNK = 32 * 1024

// ---------------------------------------------------------------------------
// Error mapping
// ---------------------------------------------------------------------------

function sftpCode(err: unknown): number | undefined {
  if (typeof err !== "object" || err === null) return undefined
  const code = (err as { code?: unknown }).code
  if (typeof code === "number") return code
  if (typeof code === "string") {
    // Some ssh2 code paths surface fs-style codes.
    switch (code.toUpperCase()) {
      case "ENOENT":
        return SFTP_NO_SUCH_FILE
      case "EACCES":
      case "EPERM":
        return SFTP_PERMISSION_DENIED
      default:
        return undefined
    }
  }
  return undefined
}

function describeError(err: unknown): string {
  if (err instanceof Error) return err.message
  if (typeof err === "string") return err
  try {
    return JSON.stringify(err)
  } catch {
    return String(err)
  }
}

/** Marks errors that already carry an operation + path, so nesting cannot double-wrap them. */
const WRAPPED = Symbol("RemoteFs.wrapped")

/**
 * Uniform failure shape: the message always names the operation and the path,
 * so a tool can put it straight in front of the model ("permission denied" is
 * called out explicitly because it is by far the most common and the most
 * actionable). The SFTP code is preserved on `code` for callers that care.
 */
function fsError(err: unknown, op: string, p: string): Error {
  const code = sftpCode(err)
  const detail = describeError(err)
  const e =
    code === SFTP_PERMISSION_DENIED
      ? new Error(`permission denied: cannot ${op} ${p} (${detail})`)
      : new Error(`cannot ${op} ${p}: ${detail}`)
  return tag(e, code)
}

function tag(e: Error, code?: number): Error {
  const tagged = e as Error & { code?: number; [WRAPPED]?: boolean }
  tagged.code = code
  tagged[WRAPPED] = true
  return e
}

/** A plain message, already naming operation and path. */
function plainError(message: string, code?: number): Error {
  return tag(new Error(message), code)
}

/** Wrap only if the error is not already an `fsError` (avoids "cannot read x: cannot read x: …"). */
function rethrow(err: unknown, op: string, p: string): never {
  if (typeof err === "object" && err !== null && (err as { [WRAPPED]?: boolean })[WRAPPED]) {
    throw err
  }
  throw fsError(err, op, p)
}

function toMillis(seconds: number): number {
  return Math.round(seconds * 1000)
}

/** Only trust `isFile()` when the server actually sent `S_IFMT` bits. */
function hasFileType(mode: unknown): boolean {
  return typeof mode === "number" && (mode & 0o170000) !== 0
}

/** Regular file, or "not a directory" on a server that sends no type bits. */
function isRegular(s: Stats): boolean {
  return hasFileType(s.mode) ? s.isFile() : !s.isDirectory()
}

function toRemoteStat(s: Stats): RemoteStat {
  return {
    dir: s.isDirectory(),
    file: isRegular(s),
    symlink: s.isSymbolicLink(),
    size: s.size,
    mtime: toMillis(s.mtime),
  }
}

function tooLarge(p: string, size: number | undefined, max: number): Error {
  const actual = size === undefined ? "more than" : `${size} bytes,`
  return plainError(
    `cannot read ${p}: the file is ${actual} over the ${max}-byte limit for whole-file operations. ` +
      `Use the shell tool (e.g. sed/head, or Get-Content) for very large files.`
  )
}

// ---------------------------------------------------------------------------
// Promise shims — they reject with the *raw* ssh2 error so `sftpCode()` works.
// ---------------------------------------------------------------------------

function pStat(sftp: SFTPWrapper, wire: string): Promise<Stats | null> {
  return new Promise((resolve, reject) => {
    sftp.stat(wire, (err: Error | undefined, stats: Stats) => {
      if (!err) {
        resolve(stats ?? null)
        return
      }
      if (sftpCode(err) === SFTP_NO_SUCH_FILE) {
        resolve(null)
        return
      }
      reject(err)
    })
  })
}

function pLstat(sftp: SFTPWrapper, wire: string): Promise<Stats | null> {
  return new Promise((resolve, reject) => {
    sftp.lstat(wire, (err: Error | undefined, stats: Stats) => {
      if (!err) {
        resolve(stats ?? null)
        return
      }
      if (sftpCode(err) === SFTP_NO_SUCH_FILE) {
        resolve(null)
        return
      }
      reject(err)
    })
  })
}

function pFstat(sftp: SFTPWrapper, handle: Buffer): Promise<Stats> {
  return new Promise((resolve, reject) => {
    sftp.fstat(handle, (err: Error | undefined, stats: Stats) => {
      if (err) reject(err)
      else resolve(stats)
    })
  })
}

function pFsetstat(sftp: SFTPWrapper, handle: Buffer, attrs: InputAttributes): Promise<void> {
  return new Promise((resolve, reject) => {
    sftp.fsetstat(handle, attrs, (err?: Error | null) => {
      if (err) reject(err)
      else resolve()
    })
  })
}

function pReaddir(sftp: SFTPWrapper, wire: string): Promise<FileEntryWithStats[]> {
  return new Promise((resolve, reject) => {
    sftp.readdir(wire, (err: Error | undefined, list: FileEntryWithStats[]) => {
      if (err) {
        reject(err)
        return
      }
      resolve(list ?? [])
    })
  })
}

function pRealpath(sftp: SFTPWrapper, wire: string): Promise<string> {
  return new Promise((resolve, reject) => {
    sftp.realpath(wire, (err: Error | undefined, absPath: string) => {
      if (err) {
        reject(err)
        return
      }
      resolve(absPath)
    })
  })
}

function pOpen(
  sftp: SFTPWrapper,
  wire: string,
  flags: "r" | "w" | "wx",
  attrs?: InputAttributes
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const cb = (err: Error | undefined, handle: Buffer) => {
      if (err) {
        reject(err)
        return
      }
      resolve(handle)
    }
    if (attrs) sftp.open(wire, flags, attrs, cb)
    else sftp.open(wire, flags, cb)
  })
}

function pClose(sftp: SFTPWrapper, handle: Buffer): Promise<void> {
  return new Promise((resolve) => {
    // A failing close must never mask the real error from the read/write loop.
    sftp.close(handle, () => resolve())
  })
}

/** Close that reports failure: after a write, a failed close can mean lost data. */
function pCloseStrict(sftp: SFTPWrapper, handle: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    sftp.close(handle, (err?: Error | null) => {
      if (err) reject(err)
      else resolve()
    })
  })
}

function pRead(
  sftp: SFTPWrapper,
  handle: Buffer,
  buf: Buffer,
  length: number,
  position: number
): Promise<number> {
  return new Promise((resolve, reject) => {
    sftp.read(handle, buf, 0, length, position, (err: Error | undefined, bytesRead: number) => {
      if (err) {
        reject(err)
        return
      }
      resolve(bytesRead ?? 0)
    })
  })
}

function pWrite(
  sftp: SFTPWrapper,
  handle: Buffer,
  data: Buffer,
  length: number,
  position: number
): Promise<void> {
  return new Promise((resolve, reject) => {
    sftp.write(handle, data, 0, length, position, (err?: Error | null) => {
      if (err) {
        reject(err)
        return
      }
      resolve()
    })
  })
}

function pMkdir(sftp: SFTPWrapper, wire: string): Promise<void> {
  return new Promise((resolve, reject) => {
    sftp.mkdir(wire, (err?: Error | null) => {
      if (err) {
        reject(err)
        return
      }
      resolve()
    })
  })
}

function pUnlink(sftp: SFTPWrapper, wire: string): Promise<void> {
  return new Promise((resolve, reject) => {
    sftp.unlink(wire, (err?: Error | null) => {
      if (err) {
        reject(err)
        return
      }
      resolve()
    })
  })
}

function pRename(sftp: SFTPWrapper, from: string, to: string): Promise<void> {
  return new Promise((resolve, reject) => {
    sftp.rename(from, to, (err?: Error | null) => {
      if (err) {
        reject(err)
        return
      }
      resolve()
    })
  })
}

/**
 * `posix-rename@openssh.com`: rename that atomically replaces an existing
 * destination. Resolves `false` when the server did not advertise the
 * extension (ssh2 throws synchronously in that case).
 */
function pPosixRename(sftp: SFTPWrapper, from: string, to: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const ext = (sftp as { ext_openssh_rename?: SFTPWrapper["ext_openssh_rename"] }).ext_openssh_rename
    if (typeof ext !== "function") {
      resolve(false)
      return
    }
    try {
      ext.call(sftp, from, to, (err?: Error | null) => {
        if (err) reject(err)
        else resolve(true)
      })
    } catch {
      resolve(false)
    }
  })
}

// ---------------------------------------------------------------------------
// Read loops
// ---------------------------------------------------------------------------

/**
 * Reads at most `want` bytes, in 32 KiB chunks, stopping at EOF. Used by both
 * `readPrefix` (bounded) and `readFile` (until EOF / cap) so there is exactly
 * one code path with an off-by-one bug to find.
 */
async function readLoop(
  sftp: SFTPWrapper,
  handle: Buffer,
  want: number,
  p: string,
  op: string
): Promise<Buffer> {
  const chunks: Buffer[] = []
  let got = 0
  while (got < want) {
    const size = Math.min(SFTP_CHUNK, want - got)
    const buf = Buffer.alloc(size)
    let read: number
    try {
      read = await pRead(sftp, handle, buf, size, got)
    } catch (err) {
      throw fsError(err, op, p)
    }
    if (read <= 0) break // EOF
    chunks.push(read === size ? buf : buf.subarray(0, read))
    got += read
  }
  return Buffer.concat(chunks, got)
}

/**
 * Stop mutating once the pool cancelled this `withSftp` call (timeout, abort,
 * lost channel): the caller has already been told it failed and may have
 * released its path lock, so a late chunk or rename would clobber newer work.
 */
function checkCancelled(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) return
  const reason = signal.reason as unknown
  throw reason instanceof Error ? reason : new Error("file operation cancelled")
}

function randomSuffix(): string {
  return randomBytes(6).toString("hex")
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

export function createRemoteFs(sshPool: SSHPool, ops: RemotePathOps): RemoteFileFs {
  /** Read-only SFTP work: retried once on a fresh connection after a transport failure. */
  const readOnly = <T>(fn: (sftp: SFTPWrapper) => Promise<T>): Promise<T> =>
    sshPool.withSftp(fn, { idempotent: true })

  const realpath = async (p: string): Promise<string> => {
    const wire = ops.toSftp(p)
    try {
      const resolved = await readOnly((sftp) => pRealpath(sftp, wire))
      return ops.fromSftp(resolved)
    } catch (err) {
      throw fsError(err, "resolve", p)
    }
  }

  const statInternal = async (p: string, follow: boolean): Promise<RemoteStat | null> => {
    const wire = ops.toSftp(p)
    try {
      const stats = await readOnly((sftp) => (follow ? pStat(sftp, wire) : pLstat(sftp, wire)))
      return stats === null ? null : toRemoteStat(stats)
    } catch (err) {
      throw fsError(err, follow ? "stat" : "lstat", p)
    }
  }

  const stat = (p: string): Promise<RemoteStat | null> => statInternal(p, true)
  const lstat = (p: string): Promise<RemoteStat | null> => statInternal(p, false)

  const readdir = async (p: string): Promise<RemoteDirent[]> => {
    const wire = ops.toSftp(p)
    let list: FileEntryWithStats[]
    try {
      list = await readOnly((sftp) => pReaddir(sftp, wire))
    } catch (err) {
      throw fsError(err, "list", p)
    }
    const out: RemoteDirent[] = []
    for (const entry of list) {
      const name = entry.filename
      // Servers are inconsistent about whether they include these.
      if (name === "." || name === "..") continue
      out.push({
        name,
        // Listing attributes are lstat-like: a symlink to a directory is
        // reported as a symlink, not as a directory. `walk` relies on that.
        dir: entry.attrs.isDirectory(),
        symlink: entry.attrs.isSymbolicLink(),
        ...(hasFileType(entry.attrs.mode) ? { file: entry.attrs.isFile() } : {}),
        size: entry.attrs.size,
        mtime: toMillis(entry.attrs.mtime),
      })
    }
    // `entry.filename` is a name, not a path: no ops.fromSftp() here.
    return out
  }

  const readPrefix = async (p: string, bytes: number): Promise<Buffer> => {
    const want = Math.max(0, Math.floor(bytes))
    if (want === 0) return Buffer.alloc(0)
    const wire = ops.toSftp(p)
    try {
      return await readOnly(async (sftp) => {
        const handle = await pOpen(sftp, wire, "r").catch((err: unknown) => {
          throw fsError(err, "read", p)
        })
        try {
          return await readLoop(sftp, handle, want, p, "read")
        } finally {
          await pClose(sftp, handle)
        }
      })
    } catch (err) {
      rethrow(err, "read", p)
    }
  }

  /** Stat (following links) and refuse anything `open` could hang on or misread. */
  const statRegular = async (sftp: SFTPWrapper, wire: string, p: string): Promise<Stats> => {
    let st: Stats | null
    try {
      st = await pStat(sftp, wire)
    } catch (err) {
      throw fsError(err, "read", p)
    }
    if (st === null) throw plainError(`cannot read ${p}: no such file`, SFTP_NO_SUCH_FILE)
    if (st.isDirectory()) throw plainError(`cannot read ${p}: it is a directory`)
    if (!isRegular(st)) {
      throw plainError(
        `cannot read ${p}: not a regular file (FIFO, socket or device). Use the shell tool to inspect it.`
      )
    }
    return st
  }

  const readFile = async (p: string, options: ReadFileOptions = {}): Promise<Buffer> => {
    const wire = ops.toSftp(p)
    const max =
      options.maxBytes !== undefined && Number.isFinite(options.maxBytes) && options.maxBytes >= 0
        ? Math.floor(options.maxBytes)
        : undefined
    try {
      return await readOnly(async (sftp) => {
        const st = await statRegular(sftp, wire, p)
        if (max !== undefined && st.size > max) throw tooLarge(p, st.size, max)
        const handle = await pOpen(sftp, wire, "r").catch((err: unknown) => {
          throw fsError(err, "read", p)
        })
        try {
          // One byte past the cap tells "exactly max" from "bigger than reported".
          const buf = await readLoop(sftp, handle, max === undefined ? Number.MAX_SAFE_INTEGER : max + 1, p, "read")
          if (max !== undefined && buf.length > max) throw tooLarge(p, undefined, max)
          return buf
        } finally {
          await pClose(sftp, handle)
        }
      })
    } catch (err) {
      rethrow(err, "read", p)
    }
  }

  const readStream = async (p: string, onChunk: ChunkConsumer): Promise<ReadStreamResult> => {
    const wire = ops.toSftp(p)
    try {
      return await readOnly(async (sftp) => {
        await statRegular(sftp, wire, p)
        const handle = await pOpen(sftp, wire, "r").catch((err: unknown) => {
          throw fsError(err, "read", p)
        })
        try {
          let position = 0
          for (;;) {
            const buf = Buffer.alloc(SFTP_CHUNK)
            let read: number
            try {
              read = await pRead(sftp, handle, buf, SFTP_CHUNK, position)
            } catch (err) {
              throw fsError(err, "read", p)
            }
            if (read <= 0) return { bytes: position, eof: true }
            const chunk = read === SFTP_CHUNK ? buf : buf.subarray(0, read)
            const offset = position
            position += read
            if (onChunk(chunk, offset) === false) return { bytes: position, eof: false }
          }
        } finally {
          await pClose(sftp, handle)
        }
      })
    } catch (err) {
      rethrow(err, "read", p)
    }
  }

  /** Truncate + write in place. Not atomic: a mid-write failure leaves a partial file. */
  const writeInPlace = async (
    sftp: SFTPWrapper,
    wire: string,
    data: Buffer,
    p: string,
    signal?: AbortSignal
  ): Promise<void> => {
    checkCancelled(signal)
    const handle = await pOpen(sftp, wire, "w").catch((err: unknown) => {
      throw fsError(err, "write", p)
    })
    try {
      await writeChunks(sftp, handle, data, p, signal)
    } catch (err) {
      await pClose(sftp, handle)
      throw err
    }
    await pCloseStrict(sftp, handle).catch((err: unknown) => {
      throw fsError(err, "write", p)
    })
  }

  const writeChunks = async (
    sftp: SFTPWrapper,
    handle: Buffer,
    data: Buffer,
    p: string,
    signal?: AbortSignal
  ): Promise<void> => {
    let written = 0
    while (written < data.length) {
      checkCancelled(signal)
      const size = Math.min(SFTP_CHUNK, data.length - written)
      try {
        await pWrite(sftp, handle, data.subarray(written, written + size), size, written)
      } catch (err) {
        throw fsError(err, "write", p)
      }
      written += size
    }
  }

  /**
   * Move `fromWire` over `toWire`, replacing an existing destination.
   *
   * With `posix-rename@openssh.com` this is one atomic server-side rename.
   * Without it, SFTP v3 `RENAME` refuses to overwrite on OpenSSH (it uses
   * `link()`+`unlink()`), so when the plain rename fails and the destination
   * exists, the destination is first moved aside to a unique backup name, the
   * source is renamed into place and only then is the backup removed. If the
   * second rename fails the backup is renamed back. The original is therefore
   * never destroyed, but there is a short window in which the destination
   * path does not exist (readers see ENOENT, not a partial file).
   */
  const replaceByRename = async (
    sftp: SFTPWrapper,
    fromWire: string,
    toWire: string,
    to: string,
    signal?: AbortSignal
  ): Promise<void> => {
    checkCancelled(signal)
    if (await pPosixRename(sftp, fromWire, toWire)) return
    let firstError: unknown
    try {
      await pRename(sftp, fromWire, toWire)
      return
    } catch (err) {
      firstError = err
    }
    const existing = await pLstat(sftp, toWire).catch(() => null)
    if (existing === null || existing.isDirectory()) throw firstError
    checkCancelled(signal)
    const backup = ops.join(ops.dirname(to), `.${ops.basename(to)}.${randomSuffix()}.bak`)
    const backupWire = ops.toSftp(backup)
    try {
      await pRename(sftp, toWire, backupWire)
    } catch {
      throw firstError
    }
    try {
      await pRename(sftp, fromWire, toWire)
    } catch (err) {
      await pRename(sftp, backupWire, toWire).catch(() => {})
      throw err
    }
    // A leftover backup is better than a lost file: removal failure is ignored.
    await pUnlink(sftp, backupWire).catch(() => {})
  }

  /**
   * Atomic replace:
   *
   *  1. `lstat` the destination; a symlink is resolved with `realpath` and the
   *     link *target* is replaced (the link itself survives). A dangling link
   *     is written through in place (that creates the target, like a native
   *     write). Directories and special files are refused.
   *  2. Create `.<name>.<random>.tmp` next to the target with exclusive create
   *     (`wx`) and the original's permission bits, so a secret file is never
   *     readable through the temp copy. The exact mode is re-applied after the
   *     server's umask, and the owner/group are copied best effort.
   *  3. Write, close (reporting close errors), rename over the target
   *     (`replaceByRename`). On any failure the temp file is removed and the
   *     original is untouched.
   *
   * Falls back to an in-place write when the directory is not writable but the
   * file is (no temp file can be created there), or when the original owner
   * cannot be preserved (replacing the inode would silently change it). A
   * rename also breaks hard links to the old file; that is the price of never
   * leaving a truncated file behind.
   */
  const writeFile = async (p: string, data: Buffer, options: WriteFileOptions = {}): Promise<void> => {
    const wire = ops.toSftp(p)
    try {
      await sshPool.withSftp(async (sftp, signal) => {
        if (options.atomic === false) {
          await writeInPlace(sftp, wire, data, p, signal)
          return
        }

        let dest = ops.normalize(p)
        let destWire = wire
        let st: Stats | null
        try {
          st = await pLstat(sftp, wire)
          if (st !== null && st.isSymbolicLink()) {
            let real: string | undefined
            try {
              real = await pRealpath(sftp, wire)
            } catch {
              real = undefined
            }
            if (real === undefined) {
              // Dangling link: write through it (creates the link target).
              await writeInPlace(sftp, wire, data, p, signal)
              return
            }
            dest = ops.fromSftp(real)
            destWire = ops.toSftp(dest)
            st = await pStat(sftp, destWire)
          }
        } catch (err) {
          throw fsError(err, "write", p)
        }
        if (st !== null && st.isDirectory()) throw plainError(`cannot write ${p}: it is a directory`)
        if (st !== null && !isRegular(st)) {
          throw plainError(`cannot write ${p}: not a regular file (FIFO, socket or device)`)
        }

        const tmp = ops.join(ops.dirname(dest), `.${ops.basename(dest)}.${randomSuffix()}.tmp`)
        const tmpWire = ops.toSftp(tmp)
        const mode = st !== null && typeof st.mode === "number" ? st.mode & 0o7777 : undefined

        let handle: Buffer
        checkCancelled(signal)
        try {
          handle = await pOpen(sftp, tmpWire, "wx", mode !== undefined ? { mode } : undefined)
        } catch (err) {
          if (st !== null && sftpCode(err) === SFTP_PERMISSION_DENIED) {
            // Directory not writable, file may be: keep the old in-place behaviour.
            await writeInPlace(sftp, destWire, data, p, signal)
            return
          }
          throw fsError(err, "write", p)
        }

        let closed = false
        let renamed = false
        try {
          await writeChunks(sftp, handle, data, p, signal)
          if (mode !== undefined) {
            // The server applied its umask to the create mode; restore it exactly.
            await pFsetstat(sftp, handle, { mode }).catch(() => {})
          }
          if (st !== null && typeof st.uid === "number" && typeof st.gid === "number") {
            const created = await pFstat(sftp, handle).catch(() => null)
            if (created !== null && (created.uid !== st.uid || created.gid !== st.gid)) {
              const chowned = await pFsetstat(sftp, handle, { uid: st.uid, gid: st.gid }).then(
                () => true,
                () => false
              )
              if (!chowned) {
                // Replacing the inode would change the owner: write in place instead.
                await pClose(sftp, handle)
                closed = true
                await pUnlink(sftp, tmpWire).catch(() => {})
                renamed = true // nothing left to clean up
                await writeInPlace(sftp, destWire, data, p, signal)
                return
              }
            }
          }
          checkCancelled(signal)
          closed = true
          await pCloseStrict(sftp, handle).catch((err: unknown) => {
            throw fsError(err, "write", p)
          })
          try {
            await replaceByRename(sftp, tmpWire, destWire, dest, signal)
          } catch (err) {
            throw fsError(err, "write", p)
          }
          renamed = true
        } finally {
          if (!closed) await pClose(sftp, handle)
          if (!renamed) await pUnlink(sftp, tmpWire).catch(() => {})
        }
      })
    } catch (err) {
      rethrow(err, "write", p)
    }
  }

  /**
   * Recursive `mkdir`, without any remote shell (`mkdir -p` is forbidden —
   * every write stays on SFTP).
   *
   * Cost model: walks *up* from the target with `stat` until the deepest
   * existing ancestor, then creates only the missing levels — "already exists"
   * is 1 round trip and `a/b/c` under an existing `a` is 2 stats + 2 mkdirs,
   * instead of a stat+mkdir per level from the root. An ancestor that cannot be
   * stat'ed (permission denied on a restricted parent) is assumed to exist:
   * the following `mkdir` reports the real problem if it does not. SFTP has no
   * "already exists" status code, so a failed `mkdir` (a concurrent creator)
   * is disambiguated with a `stat`.
   */
  const mkdirp = async (p: string): Promise<void> => {
    const canon = ops.normalize(p)
    try {
      await sshPool.withSftp(async (sftp, signal) => {
        const missing: string[] = []
        let current = canon
        for (;;) {
          const parent = ops.dirname(current)
          if (ops.equals(parent, current)) break // the root always exists
          let st: Stats | null
          try {
            st = await pStat(sftp, ops.toSftp(current))
          } catch (err) {
            if (sftpCode(err) === SFTP_PERMISSION_DENIED) break // assume it exists
            throw fsError(err, "create directory", current)
          }
          if (st !== null) {
            if (st.isDirectory()) break
            throw plainError(`cannot create directory ${canon}: ${current} exists and is not a directory`)
          }
          missing.push(current)
          current = parent
        }

        for (const dir of missing.reverse()) {
          const wire = ops.toSftp(dir)
          checkCancelled(signal)
          try {
            await pMkdir(sftp, wire)
          } catch (err) {
            const already = await pStat(sftp, wire).catch(() => null)
            if (already !== null && already.isDirectory()) continue
            throw fsError(err, "create directory", dir)
          }
        }
      })
    } catch (err) {
      rethrow(err, "create directory", canon)
    }
  }

  const unlink = async (p: string): Promise<void> => {
    const wire = ops.toSftp(p)
    try {
      await sshPool.withSftp(async (sftp, signal) => {
        checkCancelled(signal)
        try {
          await pUnlink(sftp, wire)
        } catch (err) {
          if (sftpCode(err) === SFTP_NO_SUCH_FILE) return // already gone
          throw fsError(err, "delete", p)
        }
      })
    } catch (err) {
      rethrow(err, "delete", p)
    }
  }

  /**
   * Rename that replaces an existing destination file (`*** Move to:` over an
   * existing file). Uses `posix-rename@openssh.com` when advertised, else the
   * backup-and-restore sequence of `replaceByRename`. A case-only rename on a
   * case-insensitive remote (`a.ts` -> `A.ts`, where the "existing destination"
   * is the source itself) goes through a unique intermediate name instead.
   */
  const rename = async (from: string, to: string): Promise<void> => {
    const src = ops.normalize(from)
    const dst = ops.normalize(to)
    const fromWire = ops.toSftp(src)
    const toWire = ops.toSftp(dst)
    try {
      await sshPool.withSftp(async (sftp, signal) => {
        checkCancelled(signal)
        if (src === dst) return
        if (ops.equals(src, dst)) {
          const mid = ops.toSftp(ops.join(ops.dirname(src), `.${ops.basename(src)}.${randomSuffix()}.mv`))
          await pRename(sftp, fromWire, mid)
          try {
            checkCancelled(signal)
            await pRename(sftp, mid, toWire)
          } catch (err) {
            await pRename(sftp, mid, fromWire).catch(() => {})
            throw err
          }
          return
        }
        await replaceByRename(sftp, fromWire, toWire, dst, signal)
      })
    } catch (err) {
      throw fsError(err, "rename", `${from} -> ${to}`)
    }
  }

  return {
    realpath,
    stat,
    lstat,
    readdir,
    readPrefix,
    readFile,
    readStream,
    writeFile,
    mkdirp,
    unlink,
    rename,
  }
}
