/**
 * Regex matching for `grep`, off the main thread.
 *
 * The pattern is model-supplied and the JS engine backtracks: `(a+)+$` against a
 * long line can run for minutes, and a synchronous `RegExp#test` on the shared
 * OpenCode process would freeze every session (and let SSH keepalives lapse).
 * Running it here lets `search-matcher.ts` enforce a hard timeout by terminating
 * this worker.
 *
 * Protocol: one {@link MatchJob} per file, answered by exactly one
 * {@link MatchReply} with the same `id`. Decoding happens here too, so the main
 * thread only moves bytes.
 */
import { parentPort, workerData } from "node:worker_threads"

export interface MatchWorkerInit {
  source: string
  flags: string
  /** Lines longer than this are only scanned on their first `maxLineChars` characters. */
  maxLineChars: number
  /** Returned match text is cut to this many characters. */
  maxTextChars: number
}

export interface MatchJob {
  id: number
  data: Uint8Array
  /** Matches to return before reporting `capHit`. */
  limit: number
}

export type MatchReply =
  | {
      id: number
      ok: true
      matches: Array<{ line: number; text: string }>
      /** A further match existed beyond `limit`. */
      capHit: boolean
      /** Lines that were longer than `maxLineChars` and only partly scanned. */
      longLines: number
    }
  | { id: number; ok: false; error: string }

const init = workerData as MatchWorkerInit
const re = new RegExp(init.source, init.flags.replace(/[gy]/g, ""))
const decoder = new TextDecoder("utf-8")

function run(job: MatchJob): MatchReply {
  // Non-fatal UTF-8: invalid sequences become U+FFFD rather than throwing.
  const text = decoder.decode(job.data)
  const matches: Array<{ line: number; text: string }> = []
  let capHit = false
  let longLines = 0
  let start = 0
  let lineNo = 0
  while (start <= text.length) {
    let end = text.indexOf("\n", start)
    if (end === -1) end = text.length
    lineNo += 1
    // CRLF tolerant: the model never wants the `\r`.
    let lineEnd = end
    if (lineEnd > start && text.charCodeAt(lineEnd - 1) === 13) lineEnd -= 1
    let scanEnd = lineEnd
    if (lineEnd - start > init.maxLineChars) {
      scanEnd = start + init.maxLineChars
      longLines += 1
    }
    const line = text.slice(start, scanEnd)
    if (re.test(line)) {
      if (matches.length >= job.limit) {
        capHit = true
        break
      }
      matches.push({
        line: lineNo,
        text: line.length > init.maxTextChars ? line.slice(0, init.maxTextChars) : line,
      })
    }
    if (end === text.length) break
    start = end + 1
  }
  return { id: job.id, ok: true, matches, capHit, longLines }
}

parentPort?.on("message", (job: MatchJob) => {
  let reply: MatchReply
  try {
    reply = run(job)
  } catch (err) {
    reply = { id: job.id, ok: false, error: err instanceof Error ? err.message : String(err) }
  }
  parentPort?.postMessage(reply)
})
