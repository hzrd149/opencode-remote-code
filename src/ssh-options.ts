/**
 * Map the whitelisted OpenSSH `-o` options (`RemoteConfig.extraOptions`, shaped
 * `["-o", "Key=Value", …]` by config.ts) onto ssh2 connection settings.
 *
 * Like OpenSSH, the first occurrence of a keyword wins: config.ts orders the
 * list as structured plugin options, then `-o` options from the ssh string,
 * then values from `~/.ssh/config`. `IdentitiesOnly` is enforced by
 * `ssh-auth.ts` (agent key filtering); `HostKeyAlgorithms` is handled by
 * `buildAlgorithms()`.
 */
import os from "node:os"

import {
  defaultGlobalKnownHostsFiles,
  defaultUserKnownHostsFiles,
  parseKnownHostsFileList,
  parseStrictHostKeyChecking,
  type HostKeyPolicy,
} from "./known-hosts.js"

/** ssh2 defaults used when no -o option overrides them. */
export const DEFAULT_READY_TIMEOUT_MS = 20_000
export const DEFAULT_KEEPALIVE_INTERVAL_MS = 10_000
export const DEFAULT_KEEPALIVE_COUNT_MAX = 3

/** Lowercased keyword → value, first occurrence wins. */
export function parseSshOptions(extraOptions: readonly string[]): Map<string, string> {
  const out = new Map<string, string>()
  for (let i = 0; i < extraOptions.length; i++) {
    let spec = extraOptions[i] ?? ""
    if (spec === "-o") {
      spec = extraOptions[i + 1] ?? ""
      i++
    } else if (spec.startsWith("-o")) {
      spec = spec.slice(2)
    }
    const eq = spec.indexOf("=")
    if (eq <= 0) continue
    const key = spec.slice(0, eq).trim().toLowerCase()
    const value = spec.slice(eq + 1).trim()
    if (key !== "" && !out.has(key)) out.set(key, value)
  }
  return out
}

function nonNegativeInt(value: string | undefined): number | undefined {
  if (value === undefined || !/^\d+$/.test(value)) return undefined
  const n = Number(value)
  return Number.isSafeInteger(n) ? n : undefined
}

export interface ConnectSettings {
  hostKeyPolicy: HostKeyPolicy
  readyTimeout: number
  keepaliveInterval: number
  keepaliveCountMax: number
}

export function resolveConnectSettings(
  extraOptions: readonly string[],
  home: string = os.homedir()
): ConnectSettings {
  const opts = parseSshOptions(extraOptions)

  const strict = parseStrictHostKeyChecking(opts.get("stricthostkeychecking")) ?? "yes"
  const userFilesRaw = opts.get("userknownhostsfile")
  const userKnownHostsFiles =
    userFilesRaw === undefined ? defaultUserKnownHostsFiles(home) : parseKnownHostsFileList(userFilesRaw, home)

  // ConnectTimeout (seconds; 0 = system default) bounds the whole handshake.
  const connectTimeout = nonNegativeInt(opts.get("connecttimeout"))
  const readyTimeout = connectTimeout ? connectTimeout * 1000 : DEFAULT_READY_TIMEOUT_MS

  // ServerAliveInterval (seconds; 0 disables) / ServerAliveCountMax.
  const aliveInterval = nonNegativeInt(opts.get("serveraliveinterval"))
  const keepaliveInterval = aliveInterval === undefined ? DEFAULT_KEEPALIVE_INTERVAL_MS : aliveInterval * 1000
  const aliveCount = nonNegativeInt(opts.get("serveralivecountmax"))
  const keepaliveCountMax = aliveCount === undefined ? DEFAULT_KEEPALIVE_COUNT_MAX : aliveCount

  return {
    hostKeyPolicy: { strict, userKnownHostsFiles, globalKnownHostsFiles: defaultGlobalKnownHostsFiles() },
    readyTimeout,
    keepaliveInterval,
    keepaliveCountMax,
  }
}
