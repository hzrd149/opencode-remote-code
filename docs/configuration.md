# Configuration

[README](../README.md) · [Usage and troubleshooting](usage.md)

Configure the remote through `plugins[].options` in `opencode.jsonc`. Without
`ssh` or `host`, the plugin stays dormant unless `runtime: true` is set. Runtime
mode exposes per-session connection RPC and `/remote` commands; do not configure
a static `ssh`/`host` alongside it. Invalid target configuration is
reported and leaves OpenCode running without the remote tools.

## Options

For per-session connections, set `runtime: true` and use `/remote connect host`.
In runtime mode the other options below are **defaults** for every connection:
values given to `/remote connect` or the RPC replace them, and a target that
chooses an authentication method (`key`, `password` or `agentSocket`) drops the
inherited key, password, passphrase and agent socket. See
[connection arguments](usage.md#connection-arguments) for slash-command and CLI
flags. The `ssh` option syntax below applies to fixed configuration and RPC
targets, not to the shell-style `/remote connect` command.

Use these canonical names. Compatibility aliases are listed in
[`OPTION_KEYS`](../src/config.ts).

| Option | Default | Purpose |
| --- | --- | --- |
| `runtime` | `false` | Enable per-session `/remote` commands, `remote_*` tools and RPC; do not combine with static `ssh`/`host` |
| `ssh` | — | Parsed SSH command string; alternative to `host` |
| `host` | — | Remote hostname, IP, or `~/.ssh/config` `Host` alias |
| `port` | `22` (or ssh config `Port`) | SSH port |
| `user` | ssh config `User`, else local OS username | Remote username |
| `key` | — | Local private-key file; expands `~` |
| `passphrase` | — | Passphrase for an encrypted `key` or ssh config `IdentityFile`; never logged |
| `password` | — | Password authentication; a configured key takes precedence |
| `agentSocket` | `SSH_AUTH_SOCK`; on Windows the OpenSSH agent pipe | Local SSH-agent socket (or `pageant` on Windows); never forwarded |
| `identitiesOnly` | ssh config / `-o IdentitiesOnly` | `true`: offer only agent keys matching the identity files |
| `sshConfig` | `~/.ssh/config` | Another OpenSSH client config file, or `false`/`"none"` to read none |
| `proxyJump` | ssh config `ProxyJump` | Jump hosts, `[user@]host[:port]`, comma-separated; `"none"` disables |
| `proxyCommand` | ssh config `ProxyCommand` | Local command whose stdio carries the SSH connection; `"none"` disables |
| `strictHostKeyChecking` | `"yes"` | `"yes"`, `"accept-new"` or `"no"`; applies to the target and every jump host |
| `knownHostsFile` | `~/.ssh/known_hosts`, `~/.ssh/known_hosts2` | Path or array of paths replacing the user `known_hosts` files |
| `workdir` | Remote login home | Default remote working directory |
| `platform` | `"auto"` | `"auto"`, `"posix"`, or `"windows"` |
| `shell` | Detected | POSIX: the login shell (`$SHELL`), or `/bin/sh` for non-POSIX login shells; Windows: `pwsh.exe` if found, otherwise `powershell.exe` |
| `activateIn` | `[]` (everywhere) | Local directory or array of directories in which to activate |
| `remoteAgentsMd` | `true` | Load the remote workspace's `AGENTS.md` into the prompt; `false` disables it |
| `debug` | `false` | Append diagnostics to `~/.opencode/remote-code-debug.log` (mode 0600) |
| `ignore` | `[]` | Adjust the directory names excluded from traversal (see below) |
| `limits` | See below | Search, traversal, and shell budgets |
| `timeout` | `120000` ms | Default shell timeout; overrides `limits.shellTimeout`; must be positive |
| `pool` | `{ "command": 3, "file": 4 }` | Legacy sizing, see below |

`mirror` (`mirrorRoot`) is ignored with a warning: the local mirror was removed,
file tools work on the remote directly over SFTP, and nothing is cached locally.

On POSIX an explicit `shell` must be a POSIX-compatible shell (`bash`, `zsh`,
`dash`, `sh`, ...): commands run as `exec <shell> -c '<script>'`. Without it the
plugin uses the login shell and only falls back to `/bin/sh` when the login
shell cannot parse POSIX syntax (fish, csh/tcsh, nushell, ...).

All commands and file operations share **one multiplexed SSH connection** per
target with a persistent SFTP session. `pool.command`/`pool.file` no longer size
eager connections: the larger of the two caps extra connections, opened only
when the server refuses more channels (`MaxSessions`). `pool.stagger` is ignored.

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

### Remote AGENTS.md

The remote workspace's root `AGENTS.md` (up to 256 KiB) is read once at connect
time and added to the prompt framed as **untrusted remote content**: project
guidance supplied by that server, which cannot grant permissions, change the host
or tools, or ask for credentials. Set `remoteAgentsMd: false` for servers you do
not trust to describe themselves.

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
| `user@host`, `host`, `user@[::1]` | Target (`host` may be an ssh config alias) |
| `-p 2222`, `-p2222`, `--port=2222` | Port |
| `-i <path>`, `--identity <path>` | Identity file |
| `-l user`, `-luser` | Username |
| `-J [user@]jump[:port][,...]` | Jump hosts |
| `-F <file>`, `-F none` | OpenSSH config file, or none |
| `-o Key=Value` | Supported OpenSSH options (table below) |
| `ssh://user@host:2222` | URL form; embedded passwords are rejected |
| Single/double quotes | Paths containing spaces; unquoted backslashes remain literal |

An optional `ssh` executable name/path is discarded. Port forwarding (`-L`, `-R`,
`-D` and their `-o`/ssh config forms) and PTY requests (`-t`, `RequestTTY`) are
rejected. Agent forwarding (`-A`, `ForwardAgent yes`, `forwardAgent: true`) is
refused with a warning: no credential, not even agent access, reaches the remote.
Operations run with the SSH user's permissions; the removed `sudoPassword` option
does not enable privilege escalation.

### OpenSSH client config

`~/.ssh/config` (of the user running the OpenCode service) is read in pure
JavaScript, so `/remote connect myalias` and `host: "myalias"` use its `HostName`,
`User`, `Port`, `IdentityFile`, `IdentitiesOnly`, `IdentityAgent`, `ProxyJump`,
`ProxyCommand`, `StrictHostKeyChecking`, `UserKnownHostsFile`, `ConnectTimeout`,
`ServerAlive*` and `HostKeyAlgorithms`. Explicit options, `-o` options and ssh
flags always win; within the file the first value wins, as in OpenSSH.

Supported: `Host` patterns (`*`, `?`, `!negation`), `Match` with `all`, `host`,
`originalhost`, `user`, `localuser`, `final` (`Match exec` is never run: it is
treated as not matching, with a warning), `Include` with globs (relative to
`~/.ssh`), and the `%h %p %r %u %d %n %l %%` tokens and `~`. Interactive-only
keywords (forwards, `RequestTTY`, `RemoteCommand`, `LocalCommand`) are ignored.
Use `sshConfig: "/path/to/config"` (or `-F`) for another file and
`sshConfig: false` (or `-F none`) to read none.

### Jump hosts and proxy commands

`proxyJump`, `-J`, `-o ProxyJump=` and ssh config `ProxyJump` accept a
comma-separated chain such as `admin@bastion:2222,inner`. Hops may be ssh config
aliases with their own settings (including nested `ProxyJump`; loops are
rejected). Every hop's host key is verified with the same `known_hosts` policy.
Hops authenticate with the SSH agent and identity files (their ssh config
`IdentityFile`s plus the target's `key`); passwords and passphrases are never
used for hops. Hop connections close with the target connection.

`proxyCommand` (or `ProxyCommand` in `-o`/ssh config) runs through the local
shell with the tokens expanded; its stdin/stdout carry the SSH connection and its
stderr only reaches the debug log. Host and user values containing shell
metacharacters are refused before expansion, because runtime targets can come
from tool input. Only one of `proxyJump` and `proxyCommand` may be set; `"none"`
disables either. `proxyCommand` is accepted from plugin options, `ssh` strings
and ssh config only, not from `/remote connect` flags, the RPC target or tools.

### Authentication

Precedence is explicit key, password, then SSH agent plus ssh config identity
files:

1. **`key` / `-i`**: that key only. If it is encrypted and no `passphrase` is
   configured, an agent holding the same key (matched by its `.pub` file) is used;
   otherwise the error says how to fix it without printing the path.
2. **`password`**: password authentication, plus one keyboard-interactive prompt
   answered with the same password (common PAM setups). Real multi-factor
   prompts (OTP, push) are not supported: the plugin is non-interactive.
3. **Agent**: `agentSocket`, else ssh config `IdentityAgent`, else
   `SSH_AUTH_SOCK`, else (Windows) `\\.\pipe\openssh-ssh-agent`; then each
   `IdentityFile` in order. With `IdentitiesOnly yes` (or `identitiesOnly: true`)
   the agent only offers keys whose `.pub` matches an identity file.

`passphrase` and `password` belong in plugin options or the RPC target, never in
chat or slash-command text. Set `agentSocket` explicitly when the calling
terminal's agent differs from the background service environment. The plugin
never loads keys into the agent.

### Host-key verification

Every connection verifies the server's host key against OpenSSH `known_hosts`
files: `~/.ssh/known_hosts` and `~/.ssh/known_hosts2` (of the user running the
OpenCode service), plus `/etc/ssh/ssh_known_hosts{,2}`. Plain, wildcard,
negated, `[host]:port` and hashed (`|1|…`) entries are understood; `@revoked`
keys are always refused; `@cert-authority` lines are ignored (host certificates
are not supported). The default is OpenSSH's `StrictHostKeyChecking=yes`: an
unknown host or a changed key is refused before any credential is sent.

To trust a new server, verify its fingerprint and either connect once with
OpenSSH (`ssh -p 2222 me@192.0.2.10`) or append `ssh-keyscan -p 2222 192.0.2.10`
output to `~/.ssh/known_hosts`. Alternatively set
`strictHostKeyChecking: "accept-new"` to record unknown hosts on first use.
`strictHostKeyChecking` and `knownHostsFile` apply to the target and every jump
host and win over `-o` options and ssh config.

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
| `HostKeyAlgorithms=<list>` / `+alg` / `-alg` / `^alg` | Replace, append to, remove from or prepend to the accepted host-key algorithms |
| `IdentitiesOnly=yes` | Offer only agent keys matching the identity files |
| `IdentityFile=<path>`, `IdentityAgent=<socket>\|none` | Same as `-i` / `agentSocket`; `none` disables the agent |
| `ProxyJump=<hops>`, `ProxyCommand=<command>` | See [jump hosts](#jump-hosts-and-proxy-commands) |

## Platforms and paths

The plugin detects the remote platform from SFTP's login-home path. Set
`platform` explicitly if a chroot or unusual SFTP server makes detection ambiguous.

| `workdir` | POSIX | Windows |
| --- | --- | --- |
| Omitted | Login home | Login home |
| `proj`, `src/app`, `~`, `~/proj` | Relative to login home | Relative to login home |
| `/home/me/project` | Absolute path | Rejected: no drive letter |
| `C:/Users/me/project` | Not a POSIX absolute path | Absolute path |
| `C:project`, `C:`, `\\server` | Not a POSIX absolute path | Rejected: drive-relative or share-less path |

Use forward slashes in JSON Windows paths to avoid escaping backslashes. Tool
paths follow the same rules, and `~`/`~/x` expand to the remote home.

## Search limits and ignores

Set individual values inside `limits`; unspecified values retain their defaults.
Values must be positive numbers (numeric strings are also accepted).

| Key | Default | Applies to |
| --- | --- | --- |
| `globResults` | `100` | Glob results (the tool's `limit` argument can lower it) |
| `searchMatches` | `100` | Grep matches |
| `searchBytes` | `67108864` (64 MiB) | Total bytes searched |
| `searchFileSize` | `2097152` (2 MiB) | Largest file searched |
| `searchMillis` | `45000` | Search/traversal time in milliseconds |
| `walkDepth` | `12` | Traversal depth |
| `walkEntries` | `20000` | Directory entries visited |
| `shellTimeout` | `120000` | Default shell timeout in milliseconds |

`ignore` adjusts the built-in directory-name exclusions; it does not accept
gitignore rules. A plain name adds an exclusion, `"!name"` removes a default (to
search a real `build/` or `out/` tree), and `"!*"` drops every default (later
plain names are still added). Names match at any depth, case-insensitively only
on Windows remotes. Defaults:

```text
node_modules .git .hg .svn dist build out target .venv venv vendor
__pycache__ .next .cache .turbo $RECYCLE.BIN System Volume Information
Windows.old .pnpm-store .Trash
```

```jsonc
"ignore": ["!build", "coverage"]
```

Results include truncation notices when budgets are reached. Narrow the search
root/pattern before raising limits on large remote trees.
