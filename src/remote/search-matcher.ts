/**
 * Main-thread side of the `grep` regex worker (`search-worker.ts`).
 *
 * One worker per search, one message per file: spawning costs a few tens of
 * milliseconds once, and per-file batching keeps the message overhead
 * negligible next to an SFTP round trip. Every job runs against a hard
 * deadline; when it passes, the worker is terminated — the only way to stop a
 * backtracking `RegExp` — and the job settles as `{ timedOut: true }`. A
 * terminated matcher cannot be reused.
 */
import { Worker } from "node:worker_threads"
import type { MatchJob, MatchReply, MatchWorkerInit } from "./search-worker.js"

export interface FileMatches {
  timedOut: false
  matches: Array<{ line: number; text: string }>
  capHit: boolean
  longLines: number
}

export type MatchOutcome = FileMatches | { timedOut: true }

/**
 * The compiled worker sits next to this module in `dist/remote/`. When this
 * module is itself loaded from TypeScript sources (tsx), point at the `.ts`.
 */
function workerUrl(): URL {
  const ext = import.meta.url.endsWith(".ts") ? ".ts" : ".js"
  return new URL(`./search-worker${ext}`, import.meta.url)
}

export class RegexMatcher {
  private worker: Worker | null = null
  private nextId = 1
  private pending = new Map<
    number,
    { resolve: (o: MatchOutcome) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }
  >()
  private dead = false

  constructor(private readonly init: MatchWorkerInit) {}

  private ensureWorker(): Worker {
    if (this.worker !== null) return this.worker
    const worker = new Worker(workerUrl(), { workerData: this.init })
    // Never keep the host process alive for a search.
    worker.unref()
    worker.on("message", (reply: MatchReply) => {
      const entry = this.pending.get(reply.id)
      if (entry === undefined) return
      this.pending.delete(reply.id)
      clearTimeout(entry.timer)
      if (reply.ok) {
        entry.resolve({
          timedOut: false,
          matches: reply.matches,
          capHit: reply.capHit,
          longLines: reply.longLines,
        })
      } else {
        entry.reject(new Error(reply.error))
      }
    })
    worker.on("error", (err) => this.failAll(err instanceof Error ? err : new Error(String(err))))
    worker.on("exit", (code) => {
      if (!this.dead) this.failAll(new Error(`regex worker exited unexpectedly (code ${code})`))
    })
    this.worker = worker
    return worker
  }

  private failAll(err: Error): void {
    this.dead = true
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer)
      entry.reject(err)
      this.pending.delete(id)
    }
  }

  /**
   * Match one file's bytes. Resolves `{ timedOut: true }` (and kills the worker)
   * if matching has not finished within `timeoutMs`.
   */
  match(data: Uint8Array, limit: number, timeoutMs: number): Promise<MatchOutcome> {
    if (this.dead) return Promise.reject(new Error("regex worker is no longer running"))
    const worker = this.ensureWorker()
    const id = this.nextId++
    return new Promise<MatchOutcome>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        resolve({ timedOut: true })
        void this.close()
      }, Math.max(0, timeoutMs))
      this.pending.set(id, { resolve, reject, timer })
      // Copy into an exact-size buffer and transfer it: cloning a view would
      // copy its whole backing store (Buffer pools, larger read buffers).
      const copy = new Uint8Array(data)
      const job: MatchJob = { id, data: copy, limit }
      worker.postMessage(job, [copy.buffer])
    })
  }

  /** Terminate the worker. Idempotent. */
  async close(): Promise<void> {
    if (this.dead && this.worker === null) return
    this.dead = true
    const worker = this.worker
    this.worker = null
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer)
      entry.reject(new Error("regex worker closed"))
      this.pending.delete(id)
    }
    if (worker !== null) await worker.terminate().catch(() => undefined)
  }
}
