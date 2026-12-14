/**
 * OpenSSH-compatible host-key verification for the ssh2 transport.
 *
 * ssh2 accepts every host key unless `hostVerifier` is set, so this module is
 * what stands between the plugin and a silent man-in-the-middle. It reads the
 * same `known_hosts` files OpenSSH does and applies `StrictHostKeyChecking`:
 *
 *   - `yes` (default; `ask` is treated as `yes` because nothing can prompt):
 *     only keys already listed for the host are accepted.
 *   - `accept-new`: an unknown host is trusted on first use and appended to the
 *     first user known-hosts file; a changed key is still refused.
 *   - `no` / `off`: any key is accepted (with a warning) and nothing is written.
 *
 * `@revoked` keys are refused in every mode. `@cert-authority` lines are
 * skipped: ssh2 does not do host certificates, so they can never vouch for a
 * plain host key. Supported entry forms: plain and comma-separated patterns,
 * `*`/`?` wildcards, `!negation`, `[host]:port`, and hashed `|1|salt|hash`
 * (HMAC-SHA1). Pure Node; no dependencies.
 */
import { createHash, createHmac, timingSafeEqual } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

export type StrictHostKeyChecking = "yes" | "accept-new" | "no"

export interface HostKeyPolicy {
  strict: StrictHostKeyChecking
  /** Files OpenSSH calls UserKnownHostsFile; the first is where accept-new writes. */
  userKnownHostsFiles: string[]
  /** System-wide files, read but never written. */
  globalKnownHostsFiles: string[]
}

export type HostKeyStatus = "match" | "revoked" | "mismatch" | "other-type" | "unknown"

export interface KnownHostEntry {
  marker?: "revoked" | "cert-authority"
  /** Raw host field: comma-separated patterns, or one `|1|salt|hash`. */
  hosts: string
  keyType: string
  key: Buffer
  file: string
  line: number
}

/** Map an OpenSSH `StrictHostKeyChecking` value onto the three behaviours. */
export function parseStrictHostKeyChecking(value: string | undefined): StrictHostKeyChecking | undefined {
  switch (value?.trim().toLowerCase()) {
    case "yes":
    case "true":
    case "ask":
      return "yes"
    case "accept-new":
      return "accept-new"
    case "no":
    case "off":
    case "false":
      return "no"
    default:
      return undefined
  }
}

export function defaultUserKnownHostsFiles(home = os.homedir()): string[] {
  return [path.join(home, ".ssh", "known_hosts"), path.join(home, ".ssh", "known_hosts2")]
}

export function defaultGlobalKnownHostsFiles(): string[] {
  if (process.platform === "win32") {
    const base = process.env["ProgramData"] ?? "C:\\ProgramData"
    return [path.join(base, "ssh", "ssh_known_hosts")]
  }
  return ["/etc/ssh/ssh_known_hosts", "/etc/ssh/ssh_known_hosts2"]
}

/**
 * Split an OpenSSH `UserKnownHostsFile` value (whitespace-separated, optionally
 * quoted, `~` expanded). `none` yields an empty list.
 */
export function parseKnownHostsFileList(value: string, home = os.homedir()): string[] {
  const files: string[] = []
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g
  for (let m = re.exec(value); m !== null; m = re.exec(value)) {
    const token = m[1] ?? m[2] ?? m[3] ?? ""
    if (token === "" || token.toLowerCase() === "none") continue
    files.push(token === "~" ? home : token.startsWith("~/") ? path.join(home, token.slice(2)) : token)
  }
  return files
}

/** The name OpenSSH looks up: `host` on port 22, `[host]:port` otherwise. */
export function knownHostsName(host: string, port: number): string {
  const h = host.toLowerCase()
  return port === 22 ? h : `[${h}]:${port}`
}

/** Key type embedded in an SSH public-key blob (`ssh-ed25519`, `ssh-rsa`, …). */
export function keyBlobType(blob: Buffer): string | undefined {
  if (blob.length < 4) return undefined
  const len = blob.readUInt32BE(0)
  if (len <= 0 || len > 64 || 4 + len > blob.length) return undefined
  return blob.subarray(4, 4 + len).toString("latin1")
}

/** `SHA256:…` fingerprint as printed by `ssh-keygen -l`. */
export function fingerprint(blob: Buffer): string {
  return "SHA256:" + createHash("sha256").update(blob).digest("base64").replace(/=+$/, "")
}

export function parseKnownHosts(text: string, file = "known_hosts"): KnownHostEntry[] {
  const entries: KnownHostEntry[] = []
  const lines = text.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const trimmed = (lines[i] ?? "").trim()
    if (trimmed === "" || trimmed.startsWith("#")) continue
    const fields = trimmed.split(/\s+/)
    let marker: KnownHostEntry["marker"]
    if (fields[0]?.startsWith("@")) {
      const name = fields.shift()!.slice(1).toLowerCase()
      if (name === "revoked") marker = "revoked"
      else if (name === "cert-authority") marker = "cert-authority"
      else continue // unknown marker: ignore the line, as OpenSSH does
    }
    const [hosts, keyType, keyB64] = fields
    if (!hosts || !keyType || !keyB64) continue
    // Strict base64 check so a garbled line can never decode to an empty key.
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(keyB64)) continue
    const key = Buffer.from(keyB64, "base64")
    if (key.length === 0) continue
    entries.push({ ...(marker ? { marker } : {}), hosts, keyType, key, file, line: i + 1 })
  }
  return entries
}

/** OpenSSH `match_pattern`: `*` and `?` wildcards, case-insensitive. */
function wildcardMatch(name: string, pattern: string): boolean {
  const re = new RegExp(
    "^" + pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".") + "$",
    "i"
  )
  return re.test(name)
}

function hashedMatch(name: string, field: string): boolean {
  // |1|base64(salt)|base64(HMAC-SHA1(salt, name))
  const parts = field.split("|")
  if (parts.length !== 4 || parts[0] !== "" || parts[1] !== "1") return false
  const salt = Buffer.from(parts[2] ?? "", "base64")
  const expected = Buffer.from(parts[3] ?? "", "base64")
  if (salt.length === 0 || expected.length !== 20) return false
  const actual = createHmac("sha1", salt).update(name).digest()
  return timingSafeEqual(actual, expected)
}

/** Does the host field of a known_hosts line cover `name` (OpenSSH semantics)? */
export function hostFieldMatches(field: string, name: string): boolean {
  if (field.startsWith("|")) return hashedMatch(name, field)
  let matched = false
  for (const raw of field.split(",")) {
    if (raw === "") continue
    const negated = raw.startsWith("!")
    const pattern = negated ? raw.slice(1) : raw
    if (!wildcardMatch(name, pattern)) continue
    if (negated) return false // a negated match vetoes the whole line
    matched = true
  }
  return matched
}

/** Pure lookup of `keyBlob` for `name` among parsed entries. */
export function checkHostKey(
  entries: KnownHostEntry[],
  name: string,
  keyBlob: Buffer
): { status: HostKeyStatus; knownTypes: string[] } {
  const type = keyBlobType(keyBlob)
  let sameTypeDifferent = false
  let matched = false
  const knownTypes = new Set<string>()
  for (const entry of entries) {
    if (entry.marker === "cert-authority") continue
    if (!hostFieldMatches(entry.hosts, name)) continue
    if (entry.marker === "revoked") {
      if (entry.key.equals(keyBlob)) return { status: "revoked", knownTypes: [] }
      continue
    }
    const entryType = keyBlobType(entry.key) ?? entry.keyType
    knownTypes.add(entryType)
    if (entry.key.equals(keyBlob)) matched = true
    else if (entryType === type) sameTypeDifferent = true
  }
  // Revocation is checked across every entry before a match is honoured.
  if (matched) return { status: "match", knownTypes: [...knownTypes] }
  if (sameTypeDifferent) return { status: "mismatch", knownTypes: [...knownTypes] }
  if (knownTypes.size > 0) return { status: "other-type", knownTypes: [...knownTypes] }
  return { status: "unknown", knownTypes: [] }
}

function readEntries(files: string[], problems: string[]): KnownHostEntry[] {
  const entries: KnownHostEntry[] = []
  for (const file of files) {
    let text: string
    try {
      text = fs.readFileSync(file, "utf8")
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code !== "ENOENT" && code !== "ENOTDIR") problems.push(`${file}: ${code ?? (err as Error).message}`)
      continue
    }
    entries.push(...parseKnownHosts(text, file))
  }
  return entries
}

function appendKnownHost(file: string, line: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  let prefix = ""
  try {
    const stat = fs.statSync(file)
    if (stat.size > 0) {
      const fd = fs.openSync(file, "r")
      try {
        const last = Buffer.alloc(1)
        fs.readSync(fd, last, 0, 1, stat.size - 1)
        if (last[0] !== 0x0a) prefix = "\n"
      } finally {
        fs.closeSync(fd)
      }
    }
  } catch {
    /* new file */
  }
  fs.appendFileSync(file, `${prefix}${line}\n`, { mode: 0o600 })
}

export class HostKeyVerificationError extends Error {
  readonly code = "HOST_KEY_VERIFICATION_FAILED"
  constructor(message: string) {
    super(message)
    this.name = "HostKeyVerificationError"
  }
}

const warnedInsecure = new Set<string>()

export interface HostVerifier {
  /** Pass as ssh2 `hostVerifier` (synchronous form). */
  verify: (key: Buffer) => boolean
  /** The detailed reason for the last refusal, to replace ssh2's generic error. */
  failure: () => HostKeyVerificationError | undefined
}

/**
 * Build the ssh2 `hostVerifier` for one connection. Files are re-read on every
 * handshake (they are small) so a key accepted by a parallel connection — or by
 * the user running OpenSSH meanwhile — is seen immediately; reading and
 * appending happen synchronously, so two pooled connections cannot both write
 * a first-use entry.
 */
export function createHostVerifier(
  policy: HostKeyPolicy,
  host: string,
  port: number,
  warn: (message: string) => void = (m) => console.warn(m)
): HostVerifier {
  let lastFailure: HostKeyVerificationError | undefined
  const name = knownHostsName(host, port)

  const refuse = (message: string): false => {
    lastFailure = new HostKeyVerificationError(message)
    return false
  }

  const verify = (key: Buffer): boolean => {
    lastFailure = undefined
    const problems: string[] = []
    const files = [...policy.userKnownHostsFiles, ...policy.globalKnownHostsFiles]
    const entries = readEntries(files, problems)
    const { status, knownTypes } = checkHostKey(entries, name, key)
    const type = keyBlobType(key) ?? "unknown"
    const fp = fingerprint(key)
    const where = policy.userKnownHostsFiles.length > 0 ? policy.userKnownHostsFiles.join(", ") : "(no user known_hosts file)"
    const scanCmd = `ssh-keyscan ${port === 22 ? "" : `-p ${port} `}${host}`
    const howToTrust =
      `Verify the fingerprint out of band, then either connect once with OpenSSH ` +
      `(\`ssh ${port === 22 ? "" : `-p ${port} `}${host}\`) or append the output of \`${scanCmd}\` to ` +
      `${policy.userKnownHostsFiles[0] ?? "~/.ssh/known_hosts"}. To trust unknown hosts on first use ` +
      `instead, add "-o StrictHostKeyChecking=accept-new" to the ssh option.`
    const unreadable = problems.length > 0 ? ` (unreadable: ${problems.join("; ")})` : ""

    if (status === "match") return true
    if (status === "revoked") {
      return refuse(
        `Remote Code: the ${type} host key presented by ${name} (${fp}) is marked @revoked in known_hosts. ` +
          `Refusing to connect.`
      )
    }
    if (status === "mismatch") {
      if (policy.strict === "no") {
        warn(
          `[remote-code] WARNING: host key for ${name} does not match known_hosts (${type} ${fp}); ` +
            `connecting anyway because StrictHostKeyChecking=no.`
        )
        return true
      }
      return refuse(
        `Remote Code: HOST KEY MISMATCH for ${name}: the server presented ${type} ${fp}, which differs ` +
          `from the key recorded in ${where}. Someone could be intercepting the connection ` +
          `(man-in-the-middle), or the host key was legitimately changed. Refusing to connect. ` +
          `If the change is expected, remove the old entry with \`ssh-keygen -R "${name}"\` and verify the new key.`
      )
    }

    // unknown / other-type
    if (policy.strict === "no") {
      if (!warnedInsecure.has(name)) {
        warnedInsecure.add(name)
        warn(
          `[remote-code] WARNING: StrictHostKeyChecking=no — accepting unverified host key for ${name} ` +
            `(${type} ${fp}). The connection is open to man-in-the-middle attacks.`
        )
      }
      return true
    }
    if (status === "other-type") {
      return refuse(
        `Remote Code: host key verification failed for ${name}: known_hosts lists only ${knownTypes.join(", ")} ` +
          `key(s) for this host, but the server offered ${type} ${fp}. Refusing to connect. ${howToTrust}`
      )
    }
    if (policy.strict === "accept-new") {
      const target = policy.userKnownHostsFiles[0]
      if (target === undefined || target === "/dev/null" || /^nul$/i.test(target)) {
        warn(`[remote-code] accept-new: trusting ${name} (${type} ${fp}) for this process only (no writable known_hosts file).`)
        return true
      }
      try {
        appendKnownHost(target, `${name} ${type} ${key.toString("base64")}`)
        warn(`[remote-code] Permanently added ${name} (${type} ${fp}) to ${target}.`)
        return true
      } catch (err) {
        return refuse(
          `Remote Code: could not record the new host key for ${name} in ${target}: ${(err as Error).message}`
        )
      }
    }
    return refuse(
      `Remote Code: host key verification failed — ${name} is not in ${where}${unreadable}. ` +
        `The server offered ${type} ${fp}. ${howToTrust}`
    )
  }

  return { verify, failure: () => lastFailure }
}
