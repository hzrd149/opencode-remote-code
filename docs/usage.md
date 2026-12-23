# Usage and troubleshooting

[README](../README.md) · [Configuration](configuration.md)

## Per-session connections

Enable `"options": { "runtime": true }` in the global plugin entry as shown in
the [README](../README.md). In any session:

```text
/remote connect server.example
/remote status
/remote disconnect
/remote connect alice@server.example --port 2222 --workdir '/srv/my project'
/remote reconnect
```

Only the current session switches to remote tools. Disconnect before changing
targets. Connect and disconnect post a short transition note into the transcript
so the model knows which machine later results describe.

A session whose connection fails, is restored after an OpenCode restart, or was
forked or moved from a remote session is **blocked**: shell and file tools fail
instead of silently running locally. `/remote reconnect` reopens its last target;
`/remote disconnect` explicitly returns it to local tools.

| Command | Effect |
| --- | --- |
| `/remote connect [user@]host [flags]` | Connect this session (flags below) |
| `/remote reconnect [flags]` | Reconnect to the session's last target; flags override parts of it |
| `/remote status` | Show the phase (`local`, `connecting`, `connected`, `failed`) and target |
| `/remote disconnect` | Close the connection and return to local tools |
| `/remote --help` | Show usage |

`/remote reconnect` reuses the stored host, port, user, workdir, platform and
shell (an ssh config alias is kept as typed). Credentials are never stored: the
plugin options apply again, or pass `--key`/`--agent-socket`. `/remote wake` is a
silent no-op the CLI uses to load the plugin.

### Connection status in the terminal UI

The same plugin entry adds a **Remote** section to the session sidebar and a short
indicator next to the prompt, in runtime and fixed-target mode. Both are hidden while
a session simply uses local tools.

| Indicator | Meaning |
| --- | --- |
| `● alice@server` | Connected; tools run on the remote |
| `◌ connecting server` | The first connection is being opened |
| `↻ reconnecting server` | The connection dropped and is being replaced |
| `✗ lost server` | Three attempts failed; another round starts within 30 seconds or with the next tool call |
| `✗ remote blocked` | Not connected; tools are blocked until `/remote reconnect` or `/remote disconnect` |
| `✗ remote failed (local tools)` | A fixed target failed at startup, so tools run **locally** |
| `? remote status unavailable` | The OpenCode service stopped answering for a remote session |

The sidebar adds the workdir, platform and last error. If your configuration hides the
sidebar, only the prompt indicator is visible until you toggle it. A network that goes
silent is noticed once SSH keepalives fail, after about 30-40 seconds by default
(`ServerAliveInterval`, `ServerAliveCountMax`).

### Connection arguments

`/remote connect [user@]host [options]` and `remote-opencode [user@]host [options]`
accept these flags as `--flag VALUE` or `--flag=VALUE`:

| Flag | Default / behavior |
| --- | --- |
| `--user USER` | Plugin option, ssh config `User`, else local OS username; may instead be included in `user@host` |
| `--workdir PATH` | Remote login home, resolved through SFTP; relative paths resolve there |
| `--port PORT` | Plugin option, ssh config `Port`, else `22`; integer from 1 to 65535 |
| `--key PATH` | Local private key; `~` expands locally (in the slash command, relative paths resolve against the session directory) |
| `--agent-socket PATH` | Explicit local SSH-agent socket; cannot be combined with `--key` |
| `--platform auto\|posix\|windows` | Slash command only: skip platform detection |
| `--shell SHELL` | Slash command only: remote shell override |
| `--help`, `-h` | Show usage, without connecting |
| `--session ID` | CLI only: reattach to (or reconnect) a session in the same target directory |

Without an explicit authentication flag, the slash command uses configured service
authentication (key, password, then agent). The CLI uses the calling terminal's
`SSH_AUTH_SOCK` (on Windows, the OpenSSH agent pipe when it is unset);
`--agent-socket` overrides it. If neither an agent nor a key is available, the
CLI fails before opening the UI. Passwords and key passphrases are accepted
through the [runtime RPC](#runtime-rpc) or plugin options, never slash-command
text or CLI flags.

Use a hostname, IPv4 or IPv6 address (`::1` or `alice@[::1]`), or a
`~/.ssh/config` `Host` alias. Specify ports with `--port`, never `host:port`. URLs
and full `ssh` commands are not accepted here. Repeated flags and conflicting
usernames are rejected.

The slash command splits arguments without shell evaluation or variable
expansion. Single quotes keep text literal; double quotes keep text literal
except `\"`. Outside quotes a backslash only escapes a following space or quote,
so Windows paths work unquoted:

```text
/remote connect alice@winbox --key C:\Users\alice\.ssh\id_ed25519 --workdir 'C:/My Project'
/remote connect alice@winbox --agent-socket \\.\pipe\openssh-ssh-agent
```

Quote a path that ends in a backslash when more arguments follow (`'C:\'`). In
terminal commands, your shell processes quoting before the CLI receives
arguments. The legacy JSON form (`/remote connect {"host":"h","port":2222}`)
accepts the string-valued [RPC target](#runtime-rpc) fields and `port`, except
`password` and `passphrase`.

## Agent tools and subagents

Runtime mode adds four model-callable tools. They never accept passwords or
passphrases; authentication comes from the SSH agent, a key path on the OpenCode
host, or plugin options. Each asks OpenCode for permission with its own action
name, so permission rules can allow, ask or deny them like any other tool.

| Tool | Permission action | Effect |
| --- | --- | --- |
| `remote_subagent` | `remote_subagent` | Runs a debugging subagent in a child session connected to a remote target and returns its final report and session ID |
| `remote_connect` | `remote_connect` | Moves the current session onto a remote target, as `/remote connect` does |
| `remote_disconnect` | `remote_disconnect` | Returns the current session to local tools |
| `remote_status` | none | Reports where the session's tools run |

Permission resources are `user@host:port:workdir`; "always allow" saves
`user@host:port:*`. Permission is asked before any local key file or agent
socket is touched. A host chosen by the model never receives the plugin-option
`password` or `passphrase` unless you connected to that same `user@host:port`
yourself in this OpenCode process; key and agent authentication are inherited.
Key files must be regular files of at most 64 KiB.

`remote_subagent` connects the child **before** prompting it, so a child never
runs locally; if the connection fails, the empty child is removed. Omitting
`host` reuses the calling session's own connection. The child is **read-only by
default** (`readOnly: true`): edits are denied, shell commands ask for approval,
the child cannot change its target, and its own subagents inherit the
restriction. Pass `readOnly: false` only for tasks that must change files.
Cancelling the call interrupts the child. After the run the connection closes
and the child session stays blocked; `/remote reconnect` reopens it.

OpenCode's native `subagent` tool also works from a connected session: children
share the parent's connection and run their tools on the same remote. The parent
cannot disconnect while a child has tool calls in flight; otherwise disconnecting
releases the children, which become blocked (never local). Sessions that are
connecting or failed cannot delegate.

## Runtime RPC

`@hzrd149/opencode-remote-code/rpc` exports the typed `RemoteRuntime`
definition for local programs (the `remote-opencode` CLI uses it). Methods:

| Method | Input | Effect |
| --- | --- | --- |
| `connect` | `{ sessionID, target }` | Connect the session to `target` |
| `reconnect` | `{ sessionID, target? }` | Reconnect to the stored target; `target` overrides fields such as auth |
| `status` | `{ sessionID }` | Current phase and target |
| `disconnect` | `{ sessionID }` | Return the session to local tools |

Each returns `{ sessionID, phase, workdir?, platform?, host?, port?, user? }` or an
`operation_failed` error with secrets redacted. Call it with the session's own
location. Target fields (`RuntimeTargetSchema`): `ssh`, `host`, `port`, `user`,
`key`, `password`, `passphrase`, `agentSocket`, `workdir`, `platform`, `shell`,
`proxyJump`, `sshConfig` (path or `false`), `strictHostKeyChecking`
(`yes`/`accept-new`/`no`) and `knownHostsFile` (path or array). Unset fields
come from the plugin options. Paths are local to the OpenCode service, and
`proxyCommand` is deliberately not accepted.

The same module exports `RemoteStatus`, a read-only definition available in both
modes. Its `snapshot({ sessionID })` returns the phase, where tools run
(`local`/`remote`/`blocked`), the target, the link state and the last error.

```ts
import { OpenCode } from "@opencode/client"
import { Service } from "@opencode/client/service"
import { RemoteRuntime } from "@hzrd149/opencode-remote-code/rpc"

const endpoint = await Service.ensure()
const client = OpenCode.make({ baseUrl: endpoint.url, headers: Service.headers(endpoint) })
const location = { directory: "/home/me/remote-work" }
const session = await client.session.create({ location })
const remote = client.rpc(RemoteRuntime)
await remote.connect({ sessionID: session.id,
  target: { host: "server.example", user: "alice", password: process.env.SSH_PASSWORD } }, { location })
console.log(await remote.status({ sessionID: session.id }, { location }))
```

## Stable sessions and launchers

OpenCode associates sessions with the local working directory. Reuse the same
local directory to return to a remote project's sessions.

The runtime CLI connects before opening the UI:

```sh
node /absolute/path/to/opencode-remote-code/dist/cli-main.js server.example
# Installed executable:
remote-opencode alice@server.example --workdir /srv/project
```

It creates a stable directory under `~/.opencode/remote-sessions/` from the host,
port, user and workdir, then creates a session and connects through typed RPC.
The CLI always sends a user (default: local OS user) and port (default: 22), so
ssh config `User`/`Port` do not apply; other ssh config settings do.
Use `--session ID` to reattach to a session already connected to the same target,
or to reconnect a disconnected one. A session the CLI created is removed again if
the first connect fails. Closing the UI does not disconnect; `/remote disconnect`
explicitly returns to local tools. `OPENCODE_BIN` overrides the `opencode`
executable.

The older optional scripts in `launchers/` choose a stable directory under
`~/.opencode/remote-sessions/`, derived from the host and remote workdir:

```sh
bash launchers/remote-opencode.sh --ssh "ssh me@192.0.2.10" --workdir /home/me/project
```

On Windows, use the PowerShell launcher (a `.bat` wrapper is also provided):

```powershell
.\launchers\remote-opencode.ps1 --ssh "ssh me@192.0.2.10" --workdir C:/Users/me/project
```

These arguments **only name the local session directory**. Configure the actual
connection in `opencode.jsonc`; keep the launcher values consistent with it.
Pair launchers with `activateIn: "~/.opencode/remote-sessions"` to keep other
local projects using native tools. Other arguments are forwarded to OpenCode;
`--` explicitly separates forwarded arguments. Legacy `REMOTE_SSH` and
`REMOTE_WORKDIR` environment variables also supply directory-naming values.

## Local installation troubleshooting

If the plugin appears inactive:

1. Build the checkout and use its **absolute path** in `plugins[].package`.
   Keep the root `index.js` shim alongside `dist/`; local discovery uses it.
2. Use an object entry with `package` and `options`. Auto-discovery alone does
   not supply connection options, so the plugin remains dormant.
3. In runtime mode, ensure `runtime: true` is set and run `/remote connect host`.
   For fixed targets, check `activateIn` against the **local** session directory,
   and ensure `ssh` or `host` is configured.
4. Use `/reload` if needed and open a real session. A config
   inspection command alone does not establish that the plugin has loaded.
5. Enable `options.debug` and inspect `~/.opencode/remote-code-debug.log`
   (lines carry the runtime session ID).

A refused host key means the server is not in `known_hosts`, or its key changed;
see [host-key verification](configuration.md#host-key-verification). An
encrypted key needs an agent holding it or the `passphrase` option.

For a stable local install, keep a built checkout near your OpenCode configuration
and reference it explicitly. Avoid also placing it in an auto-discovered plugins
directory, which can result in duplicate loading. If a Windows installation on
another drive fails discovery, try a checkout on the same drive as the config;
cross-drive behavior can depend on the OpenCode version.

## Tool behavior

Only `shell` executes remote commands. All other tools use SFTP directly; nothing
is copied to or cached on the local disk, so every call sees current remote state.

| Tool | Details worth knowing |
| --- | --- |
| `shell` | Runs in the workspace (or `workdir`) with the detected shell. No PTY and stdin is closed. See timeouts and output below. |
| `glob` | Supports `*`, `?`, `**`, braces (at most 256 alternatives), and character classes. Patterns without `/` match basenames; results are newest-first. Hidden entries only with `hidden: true`; `limit` lowers the result cap. |
| `grep` | JavaScript regular expressions, not ripgrep's engine. A leading `(?i)` or `(?m)` is accepted; `(?s)` and `\n` are rejected because matching is line by line. Only the first 64 KiB of a line is matched, and a regex taking more than 5 s on one file fails the search. `include` is a glob. |
| `read` | Lists directories or reads text, up to 2,000 lines and 50 KB (lines over 2,000 characters are cut). A negative `offset` counts from the end. Images and PDFs are returned as attachments; UTF-16LE files with a BOM are decoded; other binary files are refused. |
| `write` | Atomic: a temporary file in the same directory is renamed over the target, keeping its mode (and owner where possible). Symlinks are written through; directories and special files are refused. |
| `edit` | Matches `oldString` exactly, then with typographic quote/dash/space variants, then ignoring trailing whitespace per line; otherwise it fails. Several matches need `replaceAll`. Preserves line endings and BOMs; non-UTF-8 files and files over 10 MiB are refused. |
| `patch` | Native OpenCode patch format (strict) and unified diffs. Every hunk is verified in memory before anything is written, with one permission prompt. `Move to` renames (replacing the destination); delete hunks remove the file. |

Writes, edits and patches to the same file are serialised within one connection;
other sessions or remote processes can still race, but atomic writes keep files
from being truncated. Search limits and ignored directories are configurable in
the [configuration reference](configuration.md#search-limits-and-ignores).

### Shell timeouts and output

The `timeout` argument is in milliseconds and defaults to the `timeout` option
(2 minutes). A timed-out or cancelled command is stopped with `TERM`, then `KILL`
after 2 s, and reported separately from a nonzero exit code. `0` uses the
configured `timeout` option (it no longer disables the timeout), and negative
values are rejected: remote commands are never unbounded. Commands killed by a
signal report `128 + n` and the signal name.

stdout and stderr are each captured up to 10 MiB; beyond that the beginning is
kept and the result says which stream was truncated. Redirect large output to a
remote file and `read` it in parts, or filter it with `head`/`grep`.

### Permissions

Every tool asks OpenCode's permission system like its native counterpart:
`shell` with the command, `read`, `glob` and `grep` (with the pattern), and `edit`
for `write`, `edit` and `patch`. File resources are relative to the remote
workspace root. Targets outside it, including symlinks inside it that point
elsewhere, additionally ask `external_directory` once for `<dir>/*`. Edit
prompts include diffs.

### Debugging servers

Remote commands run without a terminal, so the model is steered to bounded,
non-interactive forms: `journalctl --no-pager -n 200 -u <unit>`,
`systemctl status --no-pager <unit>`, `tail -n 200 <file>`, `top -bn1`, and
`sudo -n` (never a password prompt). Following or paging commands (`tail -f`,
`top`, `less`, editors) would only hang until the timeout. Missing
`/usr/local/sbin`, `/usr/sbin` and `/sbin` are appended to `PATH` on POSIX so
tools such as `ss`, `ip` and `sysctl` are found.

## Limitations

- **No remote LSP:** remote file tools do not supply language-server diagnostics.
- **Transfer/search cost:** every read transfers the file over SFTP; searching
  large trees can be slower than native server-side tools. Use narrow paths.
- **Interactive authentication:** only one keyboard-interactive prompt, answered
  with the configured password, is supported; OTP or push 2FA is not.
- **Local surfaces:** `!` shell commands, `@file` attachments, skills, worktree
  and VCS views stay local in a remote session.
- **Windows output:** mixed UTF-8 and legacy code-page text in one stream may
  decode poorly. UNC paths are best-effort and have not been verified against a
  real SMB-backed OpenSSH server.
- **Server compatibility:** shell results rely on SSH channel exit codes. Older
  servers need validation; no server-version check enforces an OpenSSH 8 floor.
  The current algorithm list includes `ssh-rsa`, contrary to older documentation.

## Local data and remote permissions

Nothing from the remote is stored on the local disk except optional debug logs,
`known_hosts` entries written by `accept-new`, and the non-secret target
(user, host, port, workdir, platform, shell) kept per session for blocking and
`/remote reconnect`.

Commands and file operations use the SSH account's permissions. No remote agent
is installed, but commands can change remote state; oversized PowerShell scripts
are sent over the command's stdin, so nothing is written to the remote disk.
Debug logging omits passwords, passphrases and private-key paths.
