# Remote Code

[中文](README.zh-CN.md)

Use OpenCode to work on a remote machine over SSH. The plugin redirects `shell`,
`glob`, `grep`, `read`, `write`, `edit`, and `patch` to the remote target. Commands
run over SSH; file tools use SFTP. No remote agent installation is required.

**Install once in your global OpenCode config, then use `/remote connect` to switch
the current session to SSH.** Other sessions stay local; `/remote disconnect`
switches the session back to local tools.

## Requirements

- OpenCode 2.2.7+ (V2 instruction-source metadata is required); tested with 2.6.
- Node.js 20+ for the `remote-opencode` terminal launcher, and for building and
  testing from source. The plugin itself runs inside OpenCode.
- A remote SSH server with SFTP and a POSIX shell, or OpenSSH for Windows with
  PowerShell 5.1/7. No remote Node.js, Python, Git, or ripgrep is needed.

## Quick start: install globally, connect per session

### 1. Enable the plugin globally

The plugin is published on npm as
[`@hzrd149/opencode-remote-code`](https://www.npmjs.com/package/@hzrd149/opencode-remote-code).
Add this entry to `plugins` in **`~/.config/opencode/opencode.jsonc`** (or
`$XDG_CONFIG_HOME/opencode/opencode.jsonc` when set), keeping your other
configuration entries. OpenCode installs the package itself:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "@hzrd149/opencode-remote-code",
      "options": { "runtime": true }
    }
  ]
}
```

To run an unreleased version instead, build a checkout
(`pnpm install --frozen-lockfile && pnpm run build`) and set `package` to its
absolute path; see [Development](#development).

This makes `/remote` available across projects. Sessions start with local tools;
no SSH connection is opened until you connect. Leave `ssh`, `host`, and `activateIn`
out of this global runtime configuration. OpenCode reloads configuration changes
automatically; use `/reload` if needed.

### 2. Switch the current session to SSH

Open OpenCode in your usual project directory, or use an existing session. Enter:

```text
/remote connect server.example
/remote status
```

Once connected, file and shell tools in **this session** operate on the remote
machine. The username defaults to your local OS user (on the OpenCode service
host), and the working directory defaults to the remote login home, resolved
over SFTP. Other sessions are unaffected. To select a user and project explicitly:

```text
/remote disconnect
/remote connect alice@server.example --workdir /srv/project --key ~/.ssh/id_ed25519
```

Return to local tools with `/remote disconnect`; reopen the last target with
`/remote reconnect`. To change targets, disconnect first. Hosts may be
`~/.ssh/config` aliases (including `ProxyJump`). For a Windows target, use a
workdir such as `C:/Users/alice/project`. Omit `--key` to use an SSH agent
available to the OpenCode service. See
[connection arguments](docs/usage.md#connection-arguments) for all flags.

**The server's host key must already be trusted**: connect once with `ssh`, or
add `ssh-keyscan` output to `~/.ssh/known_hosts` (see
[host-key verification](docs/configuration.md#host-key-verification)).

The terminal UI shows the target, connection state and any error in the sidebar and
next to the prompt; local sessions show nothing. See
[connection status](docs/usage.md#connection-status-in-the-terminal-ui).

## Important behavior

### Connect from the terminal

With the global runtime configuration above, you can also connect before opening
the OpenCode UI. Install the `remote-opencode` launcher from the same package:

```sh
npm install -g @hzrd149/opencode-remote-code
remote-opencode alice@server.example --workdir /srv/project
```

`remote-opencode` captures the terminal's
`SSH_AUTH_SOCK` (on Windows, the OpenSSH agent pipe when unset), creates a stable
local session directory, connects through typed RPC, and attaches to that
session. It accepts the `/remote connect` flags except `--platform`/`--shell`,
plus `--session ID`.

### What to expect

- **Runtime mode switches one session at a time.** For a fixed target instead,
  omit `runtime` and configure `ssh`/`host` in plugin options. In that mode,
  `activateIn` restricts activation to matching local session directories;
  without it, the configured target is active everywhere. See [configuration](docs/configuration.md).
- **Fail closed.** Failed, restored, forked or moved remote sessions block shell
  and file tools until `/remote reconnect` or `/remote disconnect`; they never
  fall back to local tools silently.
- **Secure SSH defaults.** Host keys are verified (`StrictHostKeyChecking=yes`),
  `~/.ssh/config` is read, ProxyJump/ProxyCommand work, and agent forwarding is
  refused. Authentication uses `key` (with optional `passphrase`), then
  `password`, then a local SSH agent and `~/.ssh/config` `IdentityFile` keys. Passwords and passphrases belong in plugin
  options or the [runtime RPC](docs/usage.md#runtime-rpc), never in chat or
  command text.
- **Direct and atomic.** All tools share one multiplexed SSH connection. File
  tools read and write over SFTP without a local copy; writes go to a temporary
  file that is renamed into place. Patch delete hunks remove files.
- **Permissions.** Every tool asks OpenCode's permission system like its native
  counterpart, including `external_directory` for paths outside the remote workspace.
- **Agent tools.** `remote_subagent` runs a read-only (by default) debugging
  subagent on a remote host; `remote_connect` and `remote_disconnect` let the
  model move the session (each behind its own permission action), and
  `remote_status` reports it. Native subagents of a connected session share its
  connection.
- `workdir` is a **remote** path. It defaults to the SSH user's home; relative
  paths and `~` resolve there. Windows absolute paths need a drive letter.
- There is no remote LSP, and SFTP searches can be slower than running ripgrep on
  the server. Remote commands have no terminal: prefer bounded commands such as
  `journalctl --no-pager -n 200`.

## Documentation

### Remote instructions

OpenCode's model prompts, custom agents, skills, Code Mode, MCP guidance and session
instruction entries are preserved. The plugin replaces `core/environment` with remote
OS/shell/workspace details and `core/instructions` with the remote root `AGENTS.md`,
read once at setup and framed as untrusted remote content (`remoteAgentsMd: false`
disables it). This replaces the entire discovered-file source, including local
global/configured instruction files; use custom agent instructions for shared policies.
Nested remote instruction discovery is not automatic. Generate/compaction requests
receive the same edits when they contain these sources; title prompts are untouched.
Stored history is unchanged, so old local instruction updates can remain in the transcript;
the remote context explicitly distinguishes them. No model prompt templates are bundled.

- [Configuration](docs/configuration.md): options, SSH syntax, paths, search limits.
- [Usage and troubleshooting](docs/usage.md): `/remote` commands, agent tools,
  runtime RPC, launchers, tool behavior, and limitations.
- [Test harness](test/README.md): test commands, coverage, and platform requirements.
- [Changelog](CHANGELOG.md): changes since the fork and release notes for npm.

## Development

Use `nvm use` for the default development Node version and the pnpm version in
`package.json`. From the repository root:

```sh
pnpm install --frozen-lockfile
pnpm run build
pnpm run lint
MOCK_SSH_BASH=/bin/bash pnpm test --dialect=posix
```

Tests use Node + `tsx`; Windows integration tests need Windows and PowerShell.
See the [test guide](test/README.md) for platform requirements and runner options.

The repository's `opencode.json` loads the checkout itself (`"package": "./"`), so
running `opencode` in the repository root tests the current build. Run
`pnpm run build` after source changes, then `/reload`.

Run `pnpm dev` to build the plugin and open an interactive OpenCode session with
the local build and runtime connections enabled. OpenCode must be on `PATH` (or
set `OPENCODE_BIN`).
The launcher uses a private server (`--standalone`) and an ignored local session
directory at `tmp_test_artifacts/dev`; your usual providers and credentials remain
available. Inside the session, connect to a remote:

```text
/remote connect alice@server.example --workdir /srv/project
```

Use your terminal's SSH agent, or add `--key ~/.ssh/id_ed25519` to the connection
arguments. Check `/remote status` to confirm the connection. Development launcher
arguments match the `remote-opencode` CLI and connect before opening the TUI:

```sh
pnpm dev alice@server.example --workdir /srv/project --port 2222 --key ~/.ssh/id_ed25519
pnpm dev --help
```

All CLI options, including `--user` and `--session`, are supported. Target-specific
development sessions live beneath `tmp_test_artifacts/dev` and use a private
server that stops when the TUI exits. Use a development session ID with `--session`.
After source changes, exit and rerun `pnpm dev` to load a fresh build.
`pnpm dev:watch` runs only the TypeScript compiler in watch mode.

## Attribution and license

Forked from [vibed-this/opencode-remote-code](https://github.com/vibed-this/opencode-remote-code),
which forked [zz6zz666's original OpenCode V1 plugin](https://github.com/zz6zz666/opencode-remote-code).
Published on npm as `@hzrd149/opencode-remote-code`. License: [MIT](LICENSE).
