/**
 * POSIX sh dialect.
 *
 * We deliberately do NOT wrap the script in `bash -lc`: the remote default shell
 * is already the user's login shell, and forcing `-lc` would rewrite PATH and
 * break exactly the environment the user configured.
 *
 * The command handed to `exec` is
 *
 *     <PATH augmentation>
 *     cd -- '<cwd>' || exit $?
 *     <script, verbatim>
 *
 * Newlines (not `&&`) separate the parts, so a failed `cd` stops everything
 * before the first line of the script runs, a script that starts with a
 * `# comment` or spans several lines keeps working, and `cmd || true` cannot
 * mask the `cd` failure.
 *
 * Non-interactive SSH sessions often lack the sbin directories (`ss`, `ip`,
 * `sysctl`, `iptables` live there), so missing ones are appended to PATH.
 * Appended rather than prepended: they only add commands that were not found
 * before, and never shadow a binary the user's own PATH order selects.
 *
 * Login shells that are not POSIX-compatible (fish, csh/tcsh, nushell, ...)
 * would not parse this, so for them the command is wrapped as
 * `exec /bin/sh -c '...'` and the model is told the shell is `sh`. An explicit
 * `options.shell` that differs from the login shell is honoured the same way.
 */
import { quoteShell } from "../shell-quote.js"
import type { DialectCreateOptions, ExecOptions, RemoteDialect, StagedScript } from "./dialect.js"

/** csh-family shells need a backslash before newlines inside quotes. */
const CSH_SHELLS = new Set(["csh", "tcsh"])

/** Login shells we know cannot parse POSIX syntax; anything else is assumed POSIX-compatible. */
const NON_POSIX_SHELLS = new Set(["fish", "nu", "nushell", "xonsh", "elvish", "pwsh", "powershell", "rc", "es", "ion", ...CSH_SHELLS])

const SBIN_PATH =
  'for __oc_d in /usr/local/sbin /usr/sbin /sbin; do case ":$PATH:" in *":$__oc_d:"*) ;; ' +
  '*) PATH="${PATH:+$PATH:}$__oc_d" ;; esac; done; unset __oc_d; export PATH'

/** "/usr/bin/zsh" -> "zsh", "-bash" -> "bash", "bash.exe" -> "bash". */
export function shellBaseName(shell: string): string {
  const trimmed = shell.trim().split(/\s+/)[0] ?? ""
  const base = trimmed.split(/[\\/]/).pop() ?? ""
  return base.replace(/^-/, "").replace(/\.exe$/i, "")
}

/** Build the POSIX command text (no wrapping). Exported for tests. */
export function buildPosixScript(script: string, cwd?: string): string {
  const lines = [SBIN_PATH]
  if (cwd) lines.push(`cd -- ${quoteShell(cwd)} || exit $?`)
  lines.push(script)
  return lines.join("\n")
}

export function createPosixDialect(opts: DialectCreateOptions = {}): RemoteDialect {
  const login = shellBaseName(opts.loginShell ?? "")
  const requested = (opts.shell ?? "").trim()
  const requestedName = shellBaseName(requested)
  const explicit = requested !== "" && requestedName !== "" && requestedName !== login

  // The interpreter that will run `buildPosixScript()` output, if not the login shell.
  let wrapper: string | undefined
  let shellName: string
  if (explicit) {
    wrapper = requested
    shellName = requestedName
  } else if (login !== "" && NON_POSIX_SHELLS.has(login)) {
    wrapper = "/bin/sh"
    shellName = "sh"
  } else {
    // Unknown login shells are assumed POSIX-compatible, as before detection existed.
    shellName = login !== "" ? login : "sh"
  }

  const loginIsCsh = CSH_SHELLS.has(login)
  const loginIsFish = login === "fish"

  return {
    id: "posix-sh",
    shellName,

    async buildCommand(script: string, execOpts: ExecOptions = {}): Promise<StagedScript> {
      const inner = buildPosixScript(script, execOpts.cwd)
      if (wrapper === undefined) return { command: inner }
      let quoted = quoteShell(inner)
      // fish treats `\\` and `\'` as escapes even inside single quotes, so every
      // backslash must be doubled to reach /bin/sh verbatim.
      if (loginIsFish) quoted = `'${inner.replace(/\\/g, "\\\\").replace(/'/g, "'\"'\"'")}'`
      // csh/tcsh: an unescaped newline inside quotes is an "Unmatched '" error.
      if (loginIsCsh) quoted = quoted.replace(/\n/g, "\\\n")
      return { command: `exec ${quoteShell(wrapper)} -c ${quoted}` }
    },

    decode(buf: Buffer): string {
      return buf.toString("utf-8")
    },

    promptHint(): string {
      return ""
    },
  }
}
