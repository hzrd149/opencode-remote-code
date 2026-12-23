/** Session routing is independent of OpenCode, SSH and authentication. */
export interface RuntimeConnection {
  close(): Promise<void>
}
export type RuntimePhase = "local" | "connecting" | "connected" | "failed"
interface Entry<T> { phase: RuntimePhase; connection?: T; reason?: string }
/** Persist (`remote: true`) or erase the fail-closed marker; `meta` is non-secret target data. */
export type RuntimeMark = (id: string, remote: boolean, meta?: unknown) => Promise<void>

/**
 * Every target change (connect, disconnect, forget) is serialized per session:
 * while one is in flight the session is blocked (never local) and any other
 * change is rejected. Final transitions only apply when the entry they started
 * from is still current, so a cancelled or superseded transition cannot revert
 * a newer state or leak its connection.
 */
export class RuntimeRouter<T extends RuntimeConnection> {
  private entries = new Map<string, Entry<T>>()
  private active = new Map<string, number>()
  private pending = new Map<string, Promise<unknown>>()
  private closed = false

  constructor(private readonly mark: RuntimeMark = async () => {}) {}

  /** Restart/inheritance marker: the session is blocked until reconnect or explicit disconnect. */
  restore(id: string, reason?: string) { this.entries.set(id, { phase: "failed", ...(reason ? { reason } : {}) }) }
  /** Block a session that is currently local and idle; returns false when it already has a target. */
  block(id: string, reason?: string): boolean {
    if (this.closed || this.entries.has(id) || this.pending.has(id)) return false
    this.restore(id, reason)
    return true
  }
  status(id: string): RuntimePhase { return this.entries.get(id)?.phase ?? "local" }
  reason(id: string): string | undefined { return this.entries.get(id)?.reason }
  /** Record why a connect failed; never replaces the reason of another transition. `reason` must be redacted. */
  explain(id: string, reason: string) {
    const entry = this.entries.get(id)
    if (entry?.phase === "failed" && entry.reason === undefined) entry.reason = reason
  }
  connection(id: string): T | undefined { return this.entries.get(id)?.connection }
  /** A target change is in flight for this session. */
  busy(id: string): boolean { return this.pending.has(id) }
  /** Tool calls are executing for this session right now. */
  running(id: string): boolean { return (this.active.get(id) ?? 0) > 0 }
  snapshot() { return new Map(this.entries) }

  private assertIdle(id: string) {
    if (this.closed) throw new Error("Remote runtime is closed")
    if (this.active.get(id)) throw new Error("Tools are still running; stop them before changing target")
  }

  private async track(id: string, task: Promise<void>): Promise<void> {
    this.pending.set(id, task)
    try { await task } finally { if (this.pending.get(id) === task) this.pending.delete(id) }
  }

  async connect(id: string, open: () => Promise<T>, meta?: unknown): Promise<void> {
    this.assertIdle(id)
    if (this.pending.has(id)) {
      throw new Error(this.status(id) === "connecting"
        ? "Disconnect before selecting another target"
        : "Another target change is still in progress for this session; wait for it to finish")
    }
    if (["connecting", "connected"].includes(this.status(id))) throw new Error("Disconnect before selecting another target")
    const entry: Entry<T> = { phase: "connecting" }
    this.entries.set(id, entry) // block local execution before the first await
    const cancelled = () => this.closed || this.entries.get(id) !== entry
    const task = (async () => {
      try {
        await this.mark(id, true, meta)
        if (cancelled()) throw new Error("Connection cancelled")
        const connection = await open()
        if (cancelled()) {
          await connection.close().catch(() => {})
          throw new Error("Connection cancelled")
        }
        entry.connection = connection
        entry.phase = "connected"
      } catch (error) {
        if (this.entries.get(id) === entry) entry.phase = "failed"
        throw error
      }
    })()
    await this.track(id, task)
  }

  /** Returns true when the session state changed. */
  async disconnect(id: string): Promise<boolean> {
    this.assertIdle(id)
    if (this.pending.has(id)) {
      throw new Error(this.status(id) === "connecting"
        ? "Connection is still pending; wait for it to finish"
        : "A target change is already in progress for this session; wait for it to finish")
    }
    const previous = this.entries.get(id)
    const blocked: Entry<T> = { phase: "failed", reason: "disconnect in progress" }
    this.entries.set(id, blocked)
    const task = (async () => {
      // A failed close must not keep the session half-disconnected; the transport
      // owns its own cleanup. The marker removal is what re-enables local tools,
      // so if it fails the session stays blocked (fail closed).
      await previous?.connection?.close().catch(() => {})
      await this.mark(id, false)
      if (this.entries.get(id) === blocked) this.entries.delete(id)
    })()
    await this.track(id, task)
    return previous !== undefined
  }

  async route<R>(snapshot: ReturnType<RuntimeRouter<T>["snapshot"]>, id: string,
    local: () => Promise<R>, remote: (connection: T) => Promise<R>): Promise<R> {
    if (!id || this.closed) throw new Error("Remote runtime unavailable")
    const entry = this.entries.get(id)
    if (entry && entry.phase !== "local" && entry.phase !== "connected") {
      throw new Error(`Remote target is ${entry.phase}${entry.reason ? ` (${entry.reason})` : ""}; reconnect or explicitly disconnect. Local execution is blocked.`)
    }
    if (snapshot.get(id) !== entry) throw new Error("Target changed since this tool snapshot; retry in a new turn")
    this.active.set(id, (this.active.get(id) ?? 0) + 1)
    try {
      // Deliberately no catch-and-delegate: remote errors can never run locally.
      return entry?.connection ? await remote(entry.connection) : await local()
    } finally {
      const remaining = (this.active.get(id) ?? 1) - 1
      if (remaining) this.active.set(id, remaining)
      else this.active.delete(id)
    }
  }

  async close(): Promise<void> {
    this.closed = true
    // Includes in-flight disconnects and forgets, not only connects.
    while (this.pending.size) await Promise.allSettled([...this.pending.values()])
    await Promise.allSettled([...this.entries.values()].map(entry => entry.connection?.close()))
    this.entries.clear()
  }

  /**
   * Close a session's connection without re-enabling local tools: the marker is
   * kept, so wherever the session is resumed it stays blocked until reconnect.
   */
  async release(id: string, reason: string): Promise<boolean> {
    const previous = this.entries.get(id)
    if (!previous && !this.pending.has(id)) return false
    const blocked: Entry<T> = { phase: "failed", reason }
    this.entries.set(id, blocked) // cancels an in-flight connect
    await this.pending.get(id)?.catch(() => {})
    await previous?.connection?.close().catch(() => {})
    return true
  }

  /** Session deleted: close, erase the marker and drop the entry. Returns true when anything changed. */
  async forget(id: string): Promise<boolean> {
    const previous = this.entries.get(id)
    if (!previous && !this.pending.has(id)) return false
    const blocked: Entry<T> = { phase: "failed", reason: "session deleted" }
    this.entries.set(id, blocked) // cancels an in-flight connect
    await this.pending.get(id)?.catch(() => {})
    await previous?.connection?.close().catch(() => {})
    try { await this.mark(id, false) }
    finally { if (this.entries.get(id) === blocked) this.entries.delete(id) }
    return true
  }
}
