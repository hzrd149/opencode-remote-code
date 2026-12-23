# Changelog

Notable changes to `@hzrd149/opencode-remote-code` since the personal fork of
[vibed-this/opencode-remote-code](https://github.com/vibed-this/opencode-remote-code).
The fork starts after upstream commit
[`1c28420`](https://github.com/hzrd149/opencode-remote-code/commit/1c28420)
(version 3.0.1). Earlier features, including the OpenCode V2 port, Windows support,
and `activateIn`, belong to upstream history.

## Unreleased

## 4.1.0 - 2026-12-23

- The terminal UI shows the remote target, connection state and errors in the sidebar and next to the prompt.

## 4.0.0 - 2026-12-16

The first fork release under a new version number. `3.0.1` on npm was an early
publish of part of these changes under the inherited upstream version; this
section lists everything since the fork.

### Breaking changes

- **Host keys are verified by default** (OpenSSH `StrictHostKeyChecking=yes`).
  Unknown or changed host keys are refused before any credential is sent. Trust a
  server by connecting once with `ssh` or adding `ssh-keyscan` output to
  `~/.ssh/known_hosts`, or set `strictHostKeyChecking: "accept-new"`.
- **`~/.ssh/config` is read.** Its `HostName`, `User`, `Port`, `IdentityFile`,
  `ProxyJump`, `ProxyCommand` and host-key settings now apply where no explicit
  option is given. Use `sshConfig: false` (or `-F none`) for the old behaviour.
- **Patch delete hunks remove the file** instead of truncating it to zero bytes.
- **`edit` is stricter**, matching native OpenCode: exact text, then typographic
  quote/dash/space variants, then trailing-whitespace-insensitive lines; the old
  block-anchor and similarity matchers are gone, so a mismatching block fails
  instead of being rewritten. Empty `oldString`, no-op edits and ambiguous matches
  without `replaceAll` fail; non-UTF-8 files are refused. The patch parser is
  strict as well and reports line-numbered errors.
- **Shell `timeout: 0` no longer disables the timeout**; it uses the configured
  `timeout` option (2 minutes by default). Negative values are rejected. Remote commands are never
  unbounded.
- **The local mirror is removed.** The `mirror`/`mirrorRoot` option is ignored with
  a warning; nothing from the remote is cached on the local disk.

### Security

- Verify host keys against OpenSSH `known_hosts` files (hashed entries,
  `[host]:port`, wildcards, negation, `@revoked`), for the target and every jump
  host; `accept-new` appends 0600 entries.
- Enforce OpenCode permissions in all seven remote tools like their native
  counterparts: `shell`, `read`, `glob`, `grep` and `edit` actions with
  workspace-relative resources, and one `external_directory` prompt for targets
  outside the remote workspace, resolved through SFTP `realpath` so symlinks
  pointing outside count as external.
- Fail closed for forked, child and moved sessions of a remote session; they are
  blocked until reconnect or explicit disconnect, never local.
- Frame the remote `AGENTS.md` as untrusted remote content; `remoteAgentsMd: false`
  disables loading it.
- Refuse agent forwarding loudly (`-A`, `ForwardAgent`, `forwardAgent`), and
  ProxyCommand host/user values containing shell metacharacters.
- Redact passwords, passphrases and key paths from errors, logs and RPC results;
  reject passwords in `ssh://` URLs. The debug log is mode 0600 in a 0700 directory.
- Run grep regexes in a worker thread with a per-file timeout, so a catastrophic
  pattern cannot hang OpenCode; cap glob brace expansion.

### Added

- Optional per-session SSH connections with `runtime: true` and `/remote connect`,
  `/remote status`, `/remote disconnect` and `/remote reconnect` (reuses the
  session's stored non-secret target). Install globally while keeping other
  sessions local. `/remote connect` accepts `--flag=value`, `--platform`,
  `--shell`, UPN user names and ssh config aliases.
- Typed runtime RPC, exported as `@hzrd149/opencode-remote-code/rpc`, with
  `connect`, `status`, `disconnect` and `reconnect`, for programmatic connection
  management and credentials outside command text. Targets accept `passphrase`,
  `proxyJump`, `sshConfig`, `strictHostKeyChecking` and `knownHostsFile`.
- Model-callable `remote_subagent` (read-only by default), `remote_connect`,
  `remote_disconnect` and `remote_status` tools with their own permission actions.
  Native subagents of a connected session share its connection.
- OpenSSH client config support (`Host`, `Match`, `Include`, tokens), ProxyJump
  chains and ProxyCommand, `passphrase` for encrypted keys, `IdentitiesOnly`,
  password-answered keyboard-interactive authentication, and the Windows OpenSSH
  agent pipe when `SSH_AUTH_SOCK` is unset. New options: `sshConfig`, `proxyJump`,
  `proxyCommand`, `passphrase`, `identitiesOnly`, `strictHostKeyChecking`,
  `knownHostsFile`, `remoteAgentsMd`.
- `-o ConnectTimeout`, `ServerAliveInterval`, `ServerAliveCountMax`,
  `UserKnownHostsFile` and `HostKeyAlgorithms` with `+`/`-`/`^` lists.
- The `remote-opencode` CLI to create or attach to local OpenCode sessions backed
  by SSH, using stable local session directories and the caller's SSH agent.
- `ignore` entries `"!name"` and `"!*"` remove default exclusions. All traversals
  share one default list, so `.hg`, `.svn`, `out`, `.cache` and `.turbo` are now
  skipped everywhere.
- `read` returns images and PDFs as attachments, decodes UTF-16LE files with a
  BOM, and accepts negative offsets; `glob` honours `hidden` and `limit`, `grep`
  honours `limit`.
- Server-debugging guidance in the remote environment prompt (non-interactive,
  bounded commands such as `journalctl --no-pager`, `sudo -n`).
- A `pnpm dev` launcher for the local plugin build with a private OpenCode server,
  interactive connection setup, and CLI-compatible target arguments.
- MIT `LICENSE` file and GitHub Actions CI on Ubuntu and Windows.

### Changed

- One multiplexed SSH connection per target carries every command and one
  persistent SFTP session; sessions to the same target share it. The `pool`
  option only caps extra connections opened when the server refuses channels.
- File tools work directly over SFTP. Writes are atomic (same-directory temporary
  file and rename, preserving mode and, where possible, owner); one lock per
  canonical path serialises write/edit/patch. `read` streams only the requested
  window; whole-file edits refuse files over 10 MiB.
- Shell output is capped at 10 MiB per stream with a truncation notice; timeouts
  and cancellation stop the remote command (TERM, then KILL); signal deaths
  report `128 + n`.
- POSIX commands run in the detected login shell (not a hardcoded `bash`), or
  `/bin/sh` for non-POSIX login shells; an explicit `shell` must be
  POSIX-compatible. A failed `cd` stops the script; missing sbin directories are
  appended to `PATH`.
- Windows: no global `$ErrorActionPreference = 'Stop'`; oversized scripts are sent
  over stdin instead of being staged in a remote temp file; output decoding tries
  UTF-8 and then the detected code pages.
- `/remote connect` no longer invents user, port or workdir defaults, so plugin
  options apply; unquoted backslashes stay literal except before a space or
  quote, so Windows paths such as `C:\Users\me\.ssh\id_ed25519` work unquoted.
- Prepare publication as the public scoped package `@hzrd149/opencode-remote-code`,
  with fork-specific repository, issue tracker, and package links.
- Preserve OpenCode's native model prompts, custom agents, skills, Code Mode,
  MCP guidance, and session instructions. Replace only the keyed environment and
  discovered-file instruction sources with remote context and root `AGENTS.md`.
- Require OpenCode 2.2.7+ for instruction-source metadata and align the plugin and
  client dependencies with that API; the CLI and `./rpc` no longer need the
  `@opencode/plugin` peer.
- Migrate development and test tooling to pnpm and TypeScript with `tsx`; default
  development to Node.js 26 while retaining Node.js 20+ support.
- Streamline the English and Chinese READMEs, move configuration and usage
  references into `docs/`, and document global setup and per-session connections.
- Limit npm contents to release assets and rebuild before packing (package-manager
  independent). Include this changelog in the published package.

### Fixed

- Windows: a stale `SSH_AUTH_SOCK` pointing at a missing socket file is skipped
  (named pipes and Pageant are still used unchecked), and key paths are redacted
  from errors whether spelled with `\`, `/` or both.
- `remote-opencode --session` reattaches to a session connected through an
  `~/.ssh/config` alias whose `HostName` differs; the runtime status now reports `alias`.
- Support OpenCode 2.3's shell output schema; remote tools return native output
  shapes (only `grep` drops its codec), so results render like local ones.
- Avoid replacing OpenCode's complete prompt with bundled templates, including
  during generation and compaction; leave title prompts and stored history intact.
- Serialize connect/disconnect per session, survive event-stream errors, and
  validate configuration and authentication before a session is marked remote.
- Connection pool hangs and leaks: waiters, acquire timeouts, retries only when a
  channel never opened, SFTP error handling and keepalive-based dead-peer detection.
- Search: empty files no longer exhaust the byte budget, symlinks resolve inside
  the root only, special files are skipped, and walk errors at the root surface.
- Make the test harness portable across local hosts, including platform-aware
  paths, shell selection, and Windows integration-test requirements.

### Removed

- The local mirror (`src/mirror`, the `mirror` option and the startup mirror wipe).
- Bundled model prompt templates and their build-time copying step.
- Historical migration and design documents superseded by the maintained READMEs
  and implementation comments.

### Tests

- Add coverage for SSH-agent authentication, runtime routing and isolation,
  targeted instruction replacement, and CLI parsing and attachment.
- Add suites for host keys, ssh config, ProxyJump/ProxyCommand, pool exec/SFTP
  reliability and multiplexing, tool permissions, file tools and subagents; the
  POSIX plugin smoke test runs all seven tools.
- Add opt-in real OpenCode host tests for runtime and CLI connections, including
  a local fake model exercising remote tools through the host's tool pipeline.

[Fork commit history](https://github.com/hzrd149/opencode-remote-code/compare/1c28420...master)
