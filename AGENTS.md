# Remote Code — contributor guide

OpenCode V2 plugin (`@opencode/plugin` ^2.2.7) providing SSH-backed tools for
POSIX and Windows remotes. See `README.md` for configuration and usage and
`test/README.md` for the test harness.

## Commands

```sh
pnpm install --frozen-lockfile
pnpm run build
pnpm run lint
pnpm test
npm pack --dry-run
```

`pnpm test` builds before testing: suites import `dist/`. `pnpm run build` cleans stale output
and compiles TypeScript; there are no runtime prompt assets to copy.
Windows integration tests require Windows with PowerShell; `pnpm test` exercises
both dialects there and POSIX on Linux/macOS. Build first when running individual
suites directly. See the test guide for host requirements.

## Architecture and invariants

- `src/index.ts`: plugin setup, tool registration, context hook, cleanup.
- `src/config.ts`: plugin options and the parsed `ssh` string only. Without runtime opt-in, no
  target means dormant with no side effects. Invalid configuration must not crash OpenCode.
  `activateIn` scopes activation to local session directories with boundary-safe matching.
- `src/ssh-config.ts`: pure-JS `~/.ssh/config` resolution (Host/Match/Include); never runs
  `Match exec` or any process. Explicit options, `-o` and flags win over it.
- `src/ssh-options.ts`: maps the whitelisted `-o` options onto ssh2 settings (first value wins).
- `src/known-hosts.ts`: OpenSSH-compatible host-key verifier; strict by default.
- `src/ssh-auth.ts`: key/password/agent precedence, passphrases, IdentitiesOnly agent
  filtering; agent forwarding is never enabled.
- `src/ssh-proxy.ts`: ProxyJump hop chains (each hop verifies its own host key) and
  ProxyCommand sockets.
- `src/ssh-pool.ts`: one multiplexed connection per target with a persistent SFTP session,
  ref-counted sharing across sessions, bounded exec output and timeouts.
- `src/platform/`: all remote path, shell, decoding and detection knowledge.
  Canonical paths are absolute and slash-separated, with drive letters on Windows.
- `src/remote/`: SFTP filesystem (atomic writes), bounded traversal, glob matching and
  search. Grep regexes run in a `worker_threads` worker (`search-worker.ts`) with a per-file
  timeout. File tools read and write directly over SFTP in memory; there is no local mirror.
- `src/tools/`: seven native-name overrides: `shell`, `glob`, `grep`, `read`,
  `write`, `edit`, `patch`. Only `shell` executes remote commands; file tools use
  SFTP. Keep platform assumptions out of tools and `src/remote/`.
  `tools/authorize.ts` asserts OpenCode permissions (canonical-path containment,
  `external_directory`, native action names) for every tool; `tools/locks.ts` holds the
  per-canonical-path read-modify-write lock.
- `src/v2-bridge.ts`: permission requests; edits include diff previews.
- `src/backend.ts`: shared remote transport/tools and keyed instruction context.
- `src/runtime.ts`, `src/runtime-router.ts`: opt-in session-specific RPC routing,
  `/remote` commands, subagent inheritance; failed/restored/forked sessions block local fallback.
- `src/remote-tools.ts`: `remote_subagent`/`remote_connect`/`remote_disconnect`/`remote_status`
  definitions and input checks; never accept passwords, passphrases, ProxyCommand or ssh config paths.
- `src/rpc.ts`: the public `./rpc` `RemoteRuntime` definition and target schema.
- `src/status-rpc.ts`: read-only `RemoteStatus` snapshot for display, registered in both modes. It
  must never report `local` for a session whose next tool call would be blocked.
- `src/tui.tsx`, `src/tui-status.ts`: terminal UI sidebar/footer status. OpenCode compiles the shipped
  `dist/tui.jsx`; keep logic in `tui-status.ts`, which Node can test. The root `tui.js` shim mirrors `index.js`.
- `src/target-arguments.ts`: `/remote connect` and CLI argument parsing (no shell evaluation).
- `src/cli.ts`: caller-agent capture, runtime connection, and local service attachment.
- `launchers/`: stable local session directories, not remote configuration.

Keep the remote dependency-free beyond SSH and its shell. Preserve BOMs and line
endings, the shared per-canonical-path lock around every write/edit/patch
read-modify-write (`src/tools/locks.ts`), atomic remote writes (same-directory
temp file + rename, see `RemoteFs.writeFile`), bounded streaming reads,
traversal budgets and explicit truncation notices.
Never log passwords or private-key paths.

## Compatibility details

- Keep the root `index.js` shim: local plugin discovery needs it.
- Tool registration callbacks are synchronous; tool execution may be async.
  Cleanup must dispose registrations and close SSH pools.
- Windows scripts use UTF-16LE base64 `-EncodedCommand`; oversized scripts go
  over stdin (`StagedScript.stdin`, which callers must pass to `exec()`) to a fixed
  bootstrap that parses the whole payload with `[ScriptBlock]::Create`. Nothing is staged
  on the remote disk. Do not indent user script bodies: PowerShell here-string terminators
  must remain at column zero.
- No global `$ErrorActionPreference = 'Stop'` (it turns native stderr into terminating
  errors on PS 5.1); only `Set-Location` gets `-ErrorAction Stop`.
- POSIX commands run in the login shell (detected from `$SHELL`) unless it is not
  POSIX-compatible, in which case they are wrapped in `/bin/sh -c`; `options.shell` must be
  POSIX-compatible. A failed `cd` exits before the script runs.
- Preserve PowerShell's plain-stderr catch, native exit-code propagation and
  absence of a trailing `exit 0` (which can discard formatted output on PS 5.1).
- SSH channel `close`/`error` handlers belong on the channel, not `stream.stderr`.
- One multiplexed SSH connection per pool carries every exec channel and one
  persistent SFTP session; `withSftp` callers share that `SFTPWrapper`, so they
  must not `end()` it or leave listeners on it.
- Patch delete hunks (`*** Delete File:` and unified `+++ /dev/null`) unlink the
  file like native OpenCode; deleting a missing path fails before anything is
  written.
- Nothing is cached on the local disk: every tool call sees current remote state.
  Locks serialise tool calls within one backend only; other sessions or remote
  processes can still race, which atomic writes keep from truncating files.

## Repository hygiene

Keep user-facing documentation in the READMEs and implementation rationale near
the code. Avoid standalone migration diaries and generated planning reports.
Use `tmp_test_artifacts/` for scratch work; `test/tmp/` is disposable harness data.
The npm `files` allowlist controls the release payload; `prepack` rebuilds it.
