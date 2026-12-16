/**
 * SSH client authentication for the ssh2 transport.
 *
 * Precedence (unchanged from earlier releases, so explicit choices stay exclusive):
 *
 *   1. an explicit private key (`key` / `-i`): that key only. When it is
 *      passphrase-protected and no `passphrase` is configured, an SSH agent
 *      holding the same key (matched by its `.pub`) is used instead; otherwise
 *      an actionable error (without the path) is raised;
 *   2. an explicit `password`: password, then keyboard-interactive answered
 *      with the same password (common PAM setups). Real multi-factor prompts
 *      (OTP, push) are not supported: the plugin is non-interactive;
 *   3. otherwise the SSH agent (`agentSocket`, ssh config `IdentityAgent`,
 *      `SSH_AUTH_SOCK`, on Windows the OpenSSH pipe) followed by the ssh
 *      config `IdentityFile`s in order. With `IdentitiesOnly yes` the agent only
 *      offers keys whose public half matches one of those identity files.
 *
 * Agent forwarding is never enabled (zero-credential guarantee). Neither
 * passwords, passphrases nor private-key paths appear in any error message.
 */
import { closeSync, constants as fsConstants, existsSync, fstatSync, openSync, readSync, statSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import ssh2, { type AnyAuthMethod, type BaseAgent, type ConnectConfig, type ParsedKey } from "ssh2"

const { BaseAgent: BaseAgentClass, createAgent, utils } = ssh2

/** Shared by plugin configuration and runtime connection callers. */
export interface SSHAuthOptions {
  identity?: string
  /** Further identity files (ssh config `IdentityFile`), tried in order. */
  identityFiles?: string[]
  /** `IdentitiesOnly yes`: only agent keys matching the identity files. */
  identitiesOnly?: boolean
  password?: string
  /** Passphrase for encrypted private keys (plugin options / RPC only). */
  passphrase?: string
  agentSocket?: string
  /** `IdentityAgent none`. */
  agentDisabled?: boolean
  /** The connecting user (needed for authHandler entries). */
  user?: string
}

export type SSHAuthConfig = Pick<ConnectConfig, "privateKey" | "passphrase" | "password" | "agent" | "agentForward" | "authHandler" | "tryKeyboard">

/** The Windows OpenSSH agent's named pipe (used when SSH_AUTH_SOCK is unset). */
export const WINDOWS_OPENSSH_AGENT_PIPE = "\\\\.\\pipe\\openssh-ssh-agent"

const AGENT_HELP = "Set agentSocket to a live local SSH-agent socket accessible to the OpenCode background service, " +
  "or supply key/password. SSH_AUTH_SOCK is read from the service environment, not the calling terminal."

const ENCRYPTED_HELP =
  "Load it into your SSH agent (`ssh-add <key>`) and let the plugin use the agent (keep the key's .pub file next to it, " +
  "or drop the key option), or set the plugin option \"passphrase\" (plugin options or the RPC target only — never in chat)."

/** Default identity files OpenSSH would try (used to filter the agent under IdentitiesOnly). */
function defaultIdentityFiles(home = os.homedir()): string[] {
  return ["id_rsa", "id_ecdsa", "id_ecdsa_sk", "id_ed25519", "id_ed25519_sk", "id_dsa"].map((n) => path.join(home, ".ssh", n))
}

function isEncryptedKeyError(err: Error): boolean {
  return /encrypted .*no passphrase given/i.test(err.message)
}

function isBadPassphraseError(err: Error): boolean {
  return /bad passphrase|bad decrypt|integrity check failed|unable to decrypt|failed to decrypt/i.test(err.message)
}

type LoadedKey =
  | { kind: "ok"; data: Buffer; publicBlob: Buffer | undefined }
  | { kind: "encrypted"; publicBlob: Buffer | undefined }
  | { kind: "missing"; code: string }
  | { kind: "invalid"; reason: string }

/** Private keys (even RSA-16384 with comments) are far below this; anything larger is not a key. */
export const MAX_KEY_FILE_BYTES = 64 * 1024

/** A key path that exists but is not something we will read (FIFO, device, directory, oversized). */
class UnreadableKeyError extends Error {
  constructor(readonly reason: string) {
    super(reason)
  }
}

/**
 * Read a key file without trusting the path: opened non-blocking (a FIFO
 * cannot hang the event loop), `fstat`ed on the open descriptor (no
 * check-then-open race) and refused unless it is a regular file of at most
 * `MAX_KEY_FILE_BYTES` (`/dev/zero` cannot trigger a huge synchronous read).
 */
export function readKeyFile(file: string): Buffer {
  const fd = openSync(file, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0))
  try {
    const st = fstatSync(fd)
    if (!st.isFile()) throw new UnreadableKeyError("it is not a regular file")
    if (st.size > MAX_KEY_FILE_BYTES) throw new UnreadableKeyError("it is too large to be a private key")
    const buf = Buffer.alloc(st.size)
    let got = 0
    while (got < buf.length) {
      const n = readSync(fd, buf, got, buf.length - got, got)
      if (n === 0) break
      got += n
    }
    return buf.subarray(0, got)
  } finally {
    closeSync(fd)
  }
}

function readPublicBlob(file: string): Buffer | undefined {
  try {
    const parsed = utils.parseKey(readKeyFile(`${file}.pub`))
    const key = Array.isArray(parsed) ? parsed[0] : parsed
    if (!key || key instanceof Error) return undefined
    return key.getPublicSSH()
  } catch {
    return undefined
  }
}

function loadKey(file: string, passphrase: string | undefined): LoadedKey {
  let data: Buffer
  try {
    data = readKeyFile(file)
  } catch (err) {
    if (err instanceof UnreadableKeyError) return { kind: "invalid", reason: err.reason }
    return { kind: "missing", code: (err as NodeJS.ErrnoException).code ?? "unreadable" }
  }
  const parsed = utils.parseKey(data, passphrase)
  if (parsed instanceof Error) {
    if (isEncryptedKeyError(parsed)) return { kind: "encrypted", publicBlob: readPublicBlob(file) }
    if (passphrase !== undefined && isBadPassphraseError(parsed)) return { kind: "invalid", reason: "the configured passphrase does not decrypt it" }
    return { kind: "invalid", reason: "it is not a supported private key" }
  }
  const key = Array.isArray(parsed) ? parsed[0] : parsed
  if (!key || !key.isPrivateKey()) return { kind: "invalid", reason: "it does not contain a private key" }
  return { kind: "ok", data, publicBlob: key.getPublicSSH() }
}

/**
 * An agent that only exposes the keys in `allowed` (OpenSSH `IdentitiesOnly`),
 * so a crowded agent cannot exhaust the server's `MaxAuthTries`.
 */
export class FilteredAgent extends BaseAgentClass {
  constructor(private readonly inner: BaseAgent, private readonly allowed: readonly Buffer[]) {
    super()
  }

  getIdentities(cb: (err: Error | undefined, keys?: ParsedKey[]) => void): void {
    this.inner.getIdentities((err, keys) => {
      if (err) return cb(err)
      const list = (keys ?? []) as unknown[]
      cb(undefined, list.filter((key) => {
        const blob = publicBlobOf(key)
        return blob !== undefined && this.allowed.some((a) => a.equals(blob))
      }) as ParsedKey[])
    })
  }

  sign(pubKey: unknown, data: Buffer, options: unknown, cb?: unknown): void {
    ;(this.inner.sign as (...args: unknown[]) => void)(pubKey, data, options, cb)
  }
}

function publicBlobOf(key: unknown): Buffer | undefined {
  if (Buffer.isBuffer(key)) return key
  if (key && typeof (key as ParsedKey).getPublicSSH === "function") return (key as ParsedKey).getPublicSSH()
  if (typeof key === "string") {
    const parsed = utils.parseKey(key)
    if (!(parsed instanceof Error)) return (Array.isArray(parsed) ? parsed[0] : parsed)?.getPublicSSH()
  }
  return undefined
}

interface AgentChoice {
  endpoint: string
  explicit: boolean
}

function agentEndpoint(options: SSHAuthOptions, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): AgentChoice | undefined {
  if (options.agentDisabled) return undefined
  if (options.agentSocket !== undefined) return { endpoint: options.agentSocket, explicit: true }
  const fromEnv = env["SSH_AUTH_SOCK"]
  if (typeof fromEnv === "string" && fromEnv.trim() !== "") return { endpoint: fromEnv, explicit: false }
  if (platform === "win32") return { endpoint: WINDOWS_OPENSSH_AGENT_PIPE, explicit: false }
  return undefined
}

/** Throws an actionable error if `endpoint` cannot be an agent. */
function checkAgentEndpoint(endpoint: string, platform: NodeJS.Platform): void {
  if (!endpoint.trim() || endpoint.includes("\0")) {
    throw new Error(`Remote Code: no SSH-agent socket available. ${AGENT_HELP}`)
  }
  // Named pipes and Pageant on Windows are not filesystem entries; any other
  // Windows endpoint (an AF_UNIX socket file) must at least exist. On POSIX
  // this gives an actionable error before opening SSH connections (including
  // stale sockets).
  if (platform === "win32") {
    if (endpoint.toLowerCase() === "pageant" || /^[\\/]{2}[.?][\\/]pipe[\\/]/i.test(endpoint)) return
    if (!existsSync(endpoint)) throw new Error(`Remote Code: SSH-agent socket is unavailable. ${AGENT_HELP}`)
    return
  }
  try {
    if (!statSync(endpoint).isSocket()) throw new Error("not a socket")
  } catch {
    throw new Error(`Remote Code: SSH-agent socket is unavailable or is not a socket. ${AGENT_HELP}`)
  }
}

/** keyboard-interactive answered once with the configured password; later rounds (2FA) fail. */
function keyboardWithPassword(username: string, password: string): AnyAuthMethod {
  let answered = false
  return {
    type: "keyboard-interactive",
    username,
    prompt: (_name, _instructions, _lang, prompts, finish) => {
      if (answered || prompts.length !== 1 || prompts[0]?.echo === true) {
        // A second round, several prompts or a visible prompt: a one-time code
        // or similar that the non-interactive plugin cannot answer.
        finish([])
        return
      }
      answered = true
      finish([password])
    },
  }
}

/**
 * Resolve at connection time. Synchronous so callers can use it as a preflight
 * (missing key, missing agent) before any socket is opened.
 */
export function resolveSSHAuth(
  options: SSHAuthOptions,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): SSHAuthConfig {
  const username = options.user ?? ""
  const passphrase = options.passphrase === "" ? undefined : options.passphrase

  // 1. Explicit key.
  if (options.identity) {
    const loaded = loadKey(options.identity, passphrase)
    if (loaded.kind === "ok") {
      return { privateKey: loaded.data, ...(passphrase !== undefined ? { passphrase } : {}), agentForward: false }
    }
    if (loaded.kind === "missing") {
      throw new Error(`Remote Code: cannot read the private key file given by the "key" option (${loaded.code}).`)
    }
    if (loaded.kind === "invalid") {
      throw new Error(`Remote Code: cannot use the private key file given by the "key" option: ${loaded.reason}.`)
    }
    // Encrypted without a passphrase: an agent holding the same key still works.
    const agent = agentEndpoint(options, env, platform)
    if (agent && loaded.publicBlob) {
      checkAgentEndpoint(agent.endpoint, platform)
      const filtered = new FilteredAgent(createAgent(agent.endpoint), [loaded.publicBlob])
      const method: AnyAuthMethod = { type: "agent", username, agent: filtered }
      return { agent: filtered, authHandler: [method], agentForward: false }
    }
    throw new Error(`Remote Code: the private key file given by the "key" option is passphrase-protected (encrypted). ${ENCRYPTED_HELP}`)
  }

  // 2. Explicit password (+ keyboard-interactive with the same password).
  if (options.password) {
    return {
      password: options.password,
      tryKeyboard: true,
      authHandler: [
        { type: "password", username, password: options.password },
        keyboardWithPassword(username, options.password),
      ],
      agentForward: false,
    }
  }

  // 3. Agent + identity files.
  const files = options.identityFiles ?? []
  const keys: AnyAuthMethod[] = []
  const pubs: Buffer[] = []
  let encrypted = 0
  let invalid: string | undefined
  for (const file of files) {
    const loaded = loadKey(file, passphrase)
    if (loaded.kind === "ok") {
      keys.push({ type: "publickey", username, key: loaded.data, ...(passphrase !== undefined ? { passphrase } : {}) })
      if (loaded.publicBlob) pubs.push(loaded.publicBlob)
    } else if (loaded.kind === "encrypted") {
      encrypted++
      if (loaded.publicBlob) pubs.push(loaded.publicBlob)
    } else if (loaded.kind === "invalid") {
      invalid ??= loaded.reason
    } else {
      // Missing ssh-config identity files are skipped, as OpenSSH does — but
      // their .pub still lets IdentitiesOnly pick the agent copy.
      const blob = readPublicBlob(file)
      if (blob) pubs.push(blob)
    }
  }

  const methods: AnyAuthMethod[] = []
  let agentValue: SSHAuthConfig["agent"]
  const agent = agentEndpoint(options, env, platform)
  if (agent) {
    let usable = true
    try {
      checkAgentEndpoint(agent.endpoint, platform)
    } catch (err) {
      // An explicit socket must work; a stale SSH_AUTH_SOCK is fatal only
      // when nothing else can authenticate.
      if (agent.explicit || keys.length === 0) {
        if (encrypted > 0 && !agent.explicit) throw encryptedIdentityError()
        throw err
      }
      usable = false
    }
    if (usable) {
      let allowed: Buffer[] | undefined
      if (options.identitiesOnly) {
        allowed = files.length > 0 ? pubs : defaultIdentityFiles().map(readPublicBlob).filter((b): b is Buffer => b !== undefined)
      }
      const instance: BaseAgent | string = allowed ? new FilteredAgent(createAgent(agent.endpoint), allowed) : agent.endpoint
      agentValue = instance
      methods.push({ type: "agent", username, agent: instance })
    }
  }
  methods.push(...keys)

  if (methods.length === 0) {
    if (encrypted > 0) throw encryptedIdentityError()
    if (invalid) throw new Error(`Remote Code: cannot use the IdentityFile from ssh config: ${invalid}.`)
    throw new Error(`Remote Code: no SSH-agent socket available. ${AGENT_HELP}`)
  }
  return {
    ...(agentValue !== undefined ? { agent: agentValue } : {}),
    authHandler: methods,
    agentForward: false,
  }
}

function encryptedIdentityError(): Error {
  return new Error(`Remote Code: the IdentityFile from ssh config is passphrase-protected (encrypted) and no SSH agent is available. ${ENCRYPTED_HELP}`)
}

export function agentAuthenticationError(error: Error): Error {
  return new Error(`Remote Code: SSH-agent authentication failed: ${error.message}. ` +
    `Check that the agent is reachable, has an unlocked key, and that the server authorizes that key. ${AGENT_HELP}`,
    { cause: error })
}
