import type { StatusSnapshot, StatusTarget } from "./status-rpc.js"

/** Presentation and polling for the TUI, free of JSX so it can be tested under Node. */
export type Tone = "success" | "warning" | "error"
export interface StatusView {
  tone: Tone
  title: string
  details: string[]
  /** Shown in the tone's colour, after the details. */
  error?: string
  hint?: string
  footer: string
}

/** One line of display text: errors can carry newlines or control bytes sent by the server. */
function clean(text: string, max: number): string {
  const line = text.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim()
  const characters = Array.from(line)
  return characters.length > max ? characters.slice(0, max - 1).join("") + "…" : line
}

function hostOf(target: StatusTarget) { return target.alias ?? target.host }
function address(target: StatusTarget, port: boolean) {
  const host = hostOf(target)
  return `${target.user}@${host.includes(":") ? `[${host}]` : host}${port ? `:${target.port}` : ""}`
}

/** `undefined` means there is nothing to show: the session is simply local. */
export function describe(snapshot: StatusSnapshot): StatusView | undefined {
  const { phase, target, link } = snapshot
  if (phase === "local") return
  const host = target ? clean(hostOf(target), 32) : "remote"
  const details = target ? [
    clean(address(target, true), 80),
    ...(target.workdir ? [clean(target.workdir, 80)] : []),
    ...(target.platform ? [clean(target.platform, 20)] : []),
  ] : []
  if (snapshot.readOnly) details.push("read-only")
  if (snapshot.sharedWith) details.push("shared with parent session")
  const problem = link?.error ?? snapshot.reason
  const error = problem ? { error: clean(problem, 160) } : {}

  if (phase === "connecting") return { tone: "warning", title: "◌ Connecting…", details, footer: `◌ connecting ${host}` }
  if (phase === "connected") {
    if (link?.state === "reconnecting") {
      const attempt = link.attempt && link.maxAttempts ? ` (attempt ${link.attempt} of ${link.maxAttempts})` : ""
      return { tone: "warning", title: `↻ Reconnecting${attempt}`, details, ...error, footer: `↻ reconnecting ${host}` }
    }
    if (link?.state === "down") return { tone: "error", title: "✗ Connection lost, retrying", details, ...error, footer: `✗ lost ${host}` }
    return { tone: "success", title: "● Connected", details,
      footer: `● ${target ? clean(address(target, target.port !== 22), 40) : host}` }
  }
  if (snapshot.tools === "local") {
    return { tone: "error", title: "✗ Remote setup failed, tools are LOCAL", details, ...error, footer: "✗ remote failed (local tools)" }
  }
  return { tone: "error", title: "✗ Not connected, tools blocked", details, ...error,
    hint: target ? "/remote reconnect or /remote disconnect" : "/remote connect or /remote disconnect", footer: "✗ remote blocked" }
}

const UNAVAILABLE: StatusView = { tone: "warning", title: "? Status unavailable", details: [], footer: "? remote status unavailable" }

type Listener = (view: StatusView | undefined) => void
interface Watch { listeners: Set<Listener>; view?: StatusView; stop(): void }

/**
 * One poll loop per watched session, shared by its subscribers (sidebar and
 * footer) and stopped with the last one. The next poll is scheduled only after
 * the previous one settled or timed out, so slow requests never pile up.
 */
export function createStatusSource(
  load: (sessionID: string, signal: AbortSignal) => Promise<StatusSnapshot>,
  timing = { interval: 2_000, timeout: 4_000 },
) {
  const watches = new Map<string, Watch>()
  /** Sessions last seen as remote: losing contact with those must not look like "local". */
  const remote = new Set<string>()

  async function read(sessionID: string, scope: AbortSignal): Promise<StatusView | undefined> {
    const signal = AbortSignal.any([scope, AbortSignal.timeout(timing.timeout)])
    try {
      const snapshot = await new Promise<StatusSnapshot>((resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true })
        load(sessionID, signal).then(resolve, reject)
      })
      const view = describe(snapshot)
      if (view) remote.add(sessionID)
      else remote.delete(sessionID)
      return view
    } catch {
      // The plugin is dormant, failed to load, or the service is restarting.
      return remote.has(sessionID) ? UNAVAILABLE : undefined
    }
  }

  function start(sessionID: string): Watch {
    const scope = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const watch: Watch = { listeners: new Set(), stop: () => { clearTimeout(timer); scope.abort() } }
    const poll = async () => {
      const view = await read(sessionID, scope.signal)
      if (scope.signal.aborted) return
      watch.view = view
      for (const listener of [...watch.listeners]) listener(view)
      timer = setTimeout(() => void poll(), timing.interval)
    }
    void poll()
    return watch
  }

  return {
    subscribe(sessionID: string, listener: Listener): () => void {
      let watch = watches.get(sessionID)
      if (!watch) watches.set(sessionID, watch = start(sessionID))
      const current = watch
      current.listeners.add(listener)
      listener(current.view)
      return () => {
        if (!current.listeners.delete(listener) || current.listeners.size) return
        current.stop()
        if (watches.get(sessionID) === current) watches.delete(sessionID)
      }
    },
    dispose() {
      for (const watch of watches.values()) watch.stop()
      watches.clear()
    },
  }
}
