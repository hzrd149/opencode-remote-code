# Configuration

[README](../README.md) · [Usage and troubleshooting](usage.md)

Configure the remote through `plugins[].options` in `opencode.jsonc`. Without
`ssh` or `host`, the plugin stays dormant unless `runtime: true` is set. Runtime
mode exposes per-session connection RPC and `/remote` commands; do not configure
a static `ssh`/`host` alongside it. Invalid target configuration is
reported and leaves OpenCode running without the remote tools.

## Options

For per-session connections, set `runtime: true` and use `/remote connect host`.
The username defaults to the local OS user on the service host; the remote workdir
defaults to the SFTP login home. See [connection arguments](usage.md#connection-arguments)
for slash-command and CLI flags. The `ssh` option syntax below applies to fixed
configuration and RPC targets, not to the shell-style `/remote connect` command.

Use these canonical names. Compatibility aliases are listed in
[`OPTION_KEYS`](../src/config.ts).

| Option | Default | Purpose |
| --- | --- | --- |
| `runtime` | `false` | Enable per-session `/remote` commands and RPC; do not combine with static `ssh`/`host` |
| `ssh` | — | Parsed SSH command string; alternative to `host` |
| `host` | — | Remote hostname or IP |
| `port` | `22` | SSH port |
| `user` | Local OS username | Remote username |
| `key` | — | Local private-key file; expands `~` |
| `password` | — | Password authentication; a configured key takes precedence |
| `agentSocket` | Service `SSH_AUTH_SOCK` | Local SSH-agent socket when no key/password is configured; never forwarded |
| `workdir` | Remote login home | Default remote working directory |
| `platform` | `"auto"` | `"auto"`, `"posix"`, or `"windows"` |
| `shell` | Auto-selected | `bash` on POSIX; `pwsh.exe` if found, otherwise `powershell.exe` on Windows |
| `activateIn` | `[]` (everywhere) | Local directory or array of directories in which to activate |
| `mirror` | `~/.opencode/mirrors` | Local mirror root |
| `debug` | `false` | Append diagnostics to `~/.opencode/remote-code-debug.log` |
| `ignore` | `[]` | Extra directory names to exclude from traversal |
| `limits` | See below | Search, traversal, and shell budgets |
| `timeout` | `120000` ms | Default shell timeout; overrides `limits.shellTimeout` |
| `pool` | `{ "command": 3, "file": 4, "stagger": 0 }` | Legacy sizing. Commands and file operations share one multiplexed SSH connection; the larger of `command`/`file` caps the extra connections opened only when the server refuses more channels (`MaxSessions`). `stagger` is ignored |

### Activation scope

`activateIn` refers to **local session directories**, not remote paths. It
accepts a string or array, expands `~`, and includes descendants of each directory.
Matching respects directory boundaries and is case-insensitive on Windows hosts.

```jsonc
"activateIn": ["~/.opencode/remote-sessions", "/home/me/remote-work"]
```

Outside the scope, or when the session directory is unavailable, the plugin is
dormant. An absent or empty scope activates it everywhere a target is configured.
Active sessions replace all seven native tools; they do not get a second set of
local file tools.

## SSH connection

Prefer explicit connection and authentication settings:

```jsonc
"options": {
  "host": "192.0.2.10",
  "port": 2222,
  "user": "me",
  "key": "~/.ssh/id_ed25519",
  "workdir": "/home/me/project"
}
```

Alternatively, set `ssh` to `"ssh -p 2222 -i ~/.ssh/id_ed25519 me@192.0.2.10"`.
The string is parsed by the plugin; connections use `ssh2`, not a local `ssh`
process. Conflicting host, port, user, or identity values between the two forms
are rejected.

| Syntax | Meaning |
| --- | --- |
| `user@host`, `host`, `user@[::1]` | Target |
| `-p 2222`, `-p2222`, `--port=2222` | Port |
| `-i <path>`, `--identity <path>` | Identity file |
| `-l user`, `-luser` | Username |
| `ssh://user@host:2222` | URL form; embedded passwords are rejected |
| Single/double quotes | Paths containing spaces; unquoted backslashes remain literal |

An optional `ssh` executable name/path is discarded. `ssh_config` is not read;
`-F` does not load it. Use explicit hosts and credentials rather than relying on
SSH aliases. Authentication precedence is key, password, then SSH agent. Set
`agentSocket` explicitly when the calling terminal's agent differs from the
background service environment. The plugin never loads keys into the agent.

### Host-key verification

Every connection verifies the server's host key against OpenSSH `known_hosts`
files: `~/.ssh/known_hosts` and `~/.ssh/known_hosts2` (of the user running the
OpenCode service), plus `/etc/ssh/ssh_known_hosts{,2}`. Plain, wildcard,
negated, `[host]:port` and hashed (`|1|…`) entries are understood; `@revoked`
keys are always refused; `@cert-authority` lines are ignored (host certificates
are not supported). The default is OpenSSH's `StrictHostKeyChecking=yes`: an
unknown host or a changed key is refused before any credential is sent. To
trust a new server, verify its fingerprint and either connect once with OpenSSH
(`ssh -p 2222 me@192.0.2.10`) or append `ssh-keyscan -p 2222 192.0.2.10` output
to `~/.ssh/known_hosts`. Structured options and `/remote connect` targets use
these defaults; per-target `-o` settings need the `ssh` string form.

The `-o` options below are honoured (keywords are case-insensitive; the first
occurrence wins). Invalid values are ignored with a warning, so a malformed
`StrictHostKeyChecking` keeps strict checking. Unknown `-o` keys produce a
warning and are ignored.

| Option | Effect |
| --- | --- |
| `StrictHostKeyChecking=yes` (default; `ask` means `yes`) | Only keys already in `known_hosts` are accepted |
| `StrictHostKeyChecking=accept-new` | Unknown hosts are trusted on first use and appended (mode 0600) to the first `UserKnownHostsFile`; changed keys are still refused, as are hosts known only with another key type |
| `StrictHostKeyChecking=no` (or `off`) | Any non-revoked key is accepted with a warning; nothing is written. Exposes passwords and commands to man-in-the-middle attacks |
| `UserKnownHostsFile=<files>` | Space-separated list replacing the user files; `~` is expanded, `none` disables them |
| `ConnectTimeout=<s>` | Bounds the TCP connect, handshake and authentication (default 20 s) |
| `ServerAliveInterval=<s>`, `ServerAliveCountMax=<n>` | SSH keepalives that detect dead connections (defaults 10 s and 3; `0` interval disables them) |
| `HostKeyAlgorithms=<list>` / `+<alg>` | Replace or extend the accepted host-key algorithms |
| `IdentitiesOnly` | Accepted but not enforced yet (warning); all agent keys may be offered |

Jump hosts/proxy commands (`-J`, `ProxyJump`, `ProxyCommand`), forwarding
(`-L`, `-R`, `-D`), and PTY requests (`-t`, `RequestTTY`) are rejected. For a
jump host, establish a tunnel separately and connect the plugin to its local port:

```sh
ssh -N -L 2222:target-host:22 jump-user@jump-host
```

Then use `host: "127.0.0.1"` and `port: 2222`. Operations run with the SSH user's
permissions; the removed `sudoPassword` option does not enable privilege escalation.

## Platforms and paths

The plugin detects the remote platform from SFTP's login-home path. Set
`platform` explicitly if a chroot or unusual SFTP server makes detection ambiguous.

| `workdir` | POSIX | Windows |
| --- | --- | --- |
| Omitted | Login home | Login home |
| `proj`, `src/app`, `~`, `~/proj` | Relative to login home | Relative to login home |
| `/home/me/project` | Absolute path | Rejected: no drive letter |
| `C:/Users/me/project` | Not a POSIX absolute path | Absolute path |
| `C:project` | Not a POSIX absolute path | Rejected: drive-relative path |

Use forward slashes in JSON Windows paths to avoid escaping backslashes.
PowerShell is selected automatically on Windows; POSIX defaults to `bash`.

## Search limits and ignores

Set individual values inside `limits`; unspecified values retain their defaults.
Values must be positive numbers (numeric strings are also accepted).

| Key | Default | Applies to |
| --- | --- | --- |
| `globResults` | `100` | Glob results |
| `searchMatches` | `100` | Grep matches |
| `searchBytes` | `67108864` (64 MiB) | Total bytes searched |
| `searchFileSize` | `2097152` (2 MiB) | Largest file searched |
| `searchMillis` | `45000` | Search/traversal time in milliseconds |
| `walkDepth` | `12` | Traversal depth |
| `walkEntries` | `20000` | Directory entries visited |
| `shellTimeout` | `120000` | Shell timeout in milliseconds |

`ignore` **extends** the built-in directory-name exclusions; it does not replace
them or accept gitignore rules. Names match at any depth, case-insensitively only
on Windows remotes. Defaults:

```text
node_modules .git .hg .svn dist build out target .venv venv vendor
__pycache__ .next .cache .turbo $RECYCLE.BIN System Volume Information
Windows.old .pnpm-store .Trash
```

Results include truncation notices when budgets are reached. Narrow the search
root/pattern before raising limits on large remote trees.
