/**
 * One read-modify-write lock per canonical remote path, shared by `write`,
 * `edit` and `patch` (one instance per backend, on `RemoteToolContext.locks`).
 *
 * Each tool takes the lock *before* it reads the file and releases it after the
 * new content has been written, so two concurrent edits of the same file
 * serialise instead of the second one silently overwriting the first. Keys are
 * the symlink-resolved canonical paths from `locate()`, so two spellings of
 * the same file (a symlink, `C:/X` vs `c:/x` on Windows) share one lock.
 *
 * `run()` registers on every key synchronously before awaiting anything, so a
 * multi-file `patch` cannot deadlock with another multi-file `patch`: waiters
 * are ordered by arrival on every key they share. A key is removed from the
 * map as soon as its last holder releases it, so the map never grows with the
 * number of files ever touched.
 */
import type { RemotePathOps } from "../platform/path.js"

export class PathLocks {
  private readonly tails = new Map<string, Promise<void>>()

  /** Number of keys currently held or waited on (test seam). */
  get size(): number {
    return this.tails.size
  }

  async run<T>(keys: readonly string[], fn: () => Promise<T>): Promise<T> {
    const unique = [...new Set(keys)]
    let release!: () => void
    const done = new Promise<void>((resolve) => {
      release = resolve
    })
    const previous: Promise<void>[] = []
    for (const key of unique) {
      const tail = this.tails.get(key)
      if (tail) previous.push(tail)
      this.tails.set(key, done)
    }
    try {
      // Tails never reject: they are the bare `done` promises of earlier holders.
      await Promise.all(previous)
      return await fn()
    } finally {
      release()
      for (const key of unique) {
        if (this.tails.get(key) === done) this.tails.delete(key)
      }
    }
  }
}

/** Lock key for a canonical remote path (Windows paths compare case-insensitively). */
export function lockKey(ops: RemotePathOps, canonicalPath: string): string {
  const normalized = ops.normalize(canonicalPath)
  return ops.kind === "windows" ? normalized.toLowerCase() : normalized
}
