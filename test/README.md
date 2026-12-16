# Test harness

The harness starts a local `ssh2.Server` with password (and, when a test passes
`authorizedKey`, public-key) authentication and real SFTP operations. No external SSH target is needed. `pnpm test` builds first:
suites import the compiled plugin from `dist/`.

```sh
pnpm test                    # POSIX on Linux/macOS; both dialects on Windows
pnpm test --dialect=posix     # explicitly select POSIX
pnpm test --dialect=both      # requires Windows + PowerShell
```

## Runner options

The default suite includes SSH-agent authentication, runtime routing and CLI unit
checks. CLI checks cover caller-agent propagation (including the Windows OpenSSH agent
pipe default), connect-before-attach ordering, reattaching to a session already
connected to the same target, cleanup of sessions created by a failed connect,
service/session selection, Windows `.cmd` shim spawning, and child-process
arguments, SIGINT handling and exit status. Runtime routing includes stale calls after reconnecting.
Optional real OpenCode V2 host tests use isolated configuration, a local
SSH/SFTP server and temporary agents, without external model calls:

```sh
pnpm exec tsx test/runtime-host.ts
pnpm exec tsx test/cli-host.ts
```

Build first; these require `opencode` on PATH (or `OPENCODE_BIN`) and POSIX
OpenSSH tools; `MOCK_SSH_BASH` overrides the mock's shell. The CLI test verifies
the caller agent overrides a stale service agent, the plugin wake leaves nothing
in the session transcript, and failed connections cannot fall back to local file
execution. Agent sockets live in the OS temporary directory because Unix socket
paths are length-limited; other scratch data goes under `test/tmp/`.
The runtime host test also uses a deterministic local chat endpoint to exercise
all seven remote tools through Core's model/tool execution and output validation,
plus native local delegation. This catches failures that direct `tool.execute()`
probes bypass, including inherited output schemas and non-JSON result metadata.
The runtime host test also exercises `/remote connect` with host-only defaults
(local OS username and SFTP login home), quoted workdirs, and legacy JSON input.

| Option | Effect |
| --- | --- |
| `--dialect=posix\|windows\|both` | Remote dialect matrix; default `both` on Windows, `posix` elsewhere |
| `--skip-slow` | Skip SSH pool lifecycle checks (~25 seconds) |
| `--skip-plugin` | Run unit and mock-server checks without plugin smoke tests |
| `--verbose` | Print SSH/SFTP requests and full child-suite output |

Unit suites run once; each requested dialect gets a fresh mock server and test
directory, server conformance checks, and its plugin smoke suite. The runner
prints PASS/FAIL/SKIP totals and exits nonzero on failure. A unit suite that
exits 0 but prints `SKIP ...` lines contributes SKIP checks (and counts as SKIP,
not PASS, when it skipped everything). Three POSIX-specific
server checks are skipped for Windows (stderr redirection, exit syntax and root
path semantics).

The mock defaults to Git for Windows Bash on Windows and `/bin/bash` elsewhere;
set `MOCK_SSH_BASH` to override it. Windows remote path and encoding unit tests
run on every host; real Windows long-path round trips require a Windows host.

Suites can also run individually, for example `pnpm exec tsx test/dialect.ts`.
Suites that build configurations pass `sshConfig: false` (or `-F none`), so a
developer's `~/.ssh/config` cannot change their targets.

The TypeScript harness runs through the development-only
`tsx` runner on Node 20 and newer; native Node TypeScript support is not required.
`pnpm run lint` checks both `src/` and the harness (`tsconfig.tools.json`). The
harness uses relaxed compiler settings for its dynamic protocol/plugin fakes,
with typed public options, transport results and filesystem fixtures; production
source keeps its strict settings. Build first because the tests exercise `dist/`.

The root `index.js` remains JavaScript for OpenCode's directory discovery.
Published runtime code remains compiled JavaScript in `dist/`; neither tests nor
the TypeScript runner are shipped as runtime dependencies.

## Coverage

| Suites | Coverage |
| --- | --- |
| `cli` | Argument parsing, session directories, caller agent, reattach/cleanup, spawning the TUI |
| `runtime-router` | Session routing phases, stale calls after reconnecting |
| `runtime-session` | Fail-closed forks/children/moved sessions, validation before markers, redaction, `/remote` argument parsing and target merging |
| `runtime-subagent` | `remote_subagent`/`remote_connect`/`remote_disconnect`/`remote_status`, read-only children, subagent inheritance, `/remote reconnect`, RPC target fields |
| `ssh-agent-auth` | Agent configuration; real `ssh-agent` integration (including `IdentitiesOnly`) when OpenSSH tools exist |
| `known-hosts` | `known_hosts` parsing, `StrictHostKeyChecking` policies, `-o` mapping, host-key checks against the mock |
| `ssh-config` | `~/.ssh/config` resolution, tokens, ProxyJump/ProxyCommand options, passphrase and auth precedence |
| `ssh-proxy` | ProxyJump chains through mock servers, per-hop host keys, ProxyCommand sockets |
| `detect` | Platform, login-shell and PowerShell probes, workdir resolution |
| `harness` | How the runner folds suite output (PASS/FAIL/SKIP) into its summary |
| `system-prompt` | V2 source metadata, custom agents, skills/Code Mode preservation, remote POSIX/Windows context, idempotence and conflicting hooks |
| `remote-path` | POSIX/Windows paths, containment |
| `tool-files` | Direct SFTP file tools: RMW locks, atomic writes, streaming `read`, `~`/Windows path resolution |
| `tool-permissions` | Permission actions, resources and `external_directory` for all seven tools |
| `tool-parity` | Native `edit` matcher, strict patch parsing, result shapes, line endings and encodings |
| `dialect` | Command encoding, stdin form for oversized scripts, output decoding |
| `glob-matcher`, `remote-walk` | Patterns, traversal/search budgets, SFTP errors |
| `config-activate`, `plugin-entry` | Activation scope, defaults, entry resolution |
| `ssh-pool-lifecycle` | Failed connections, queued waiters, cleanup and timers |
| `ssh-pool-exec` | Exec stdin/signals/timeouts/caps, mid-command drops, SFTP failures |
| `ssh-pool-mux` | One connection per pool, SFTP session reuse, `MaxSessions` fallback, shared pools |
| `verify-mock-server` | Authentication, exec, SFTP round trips, path containment |
| `plugin-smoke`, `plugin-smoke-windows` | Plugin registration; every remote tool executed end-to-end with permission assertions |
| `spike-windows` | Standalone Windows transport checks; outside the runner |
| `cli-host`, `runtime-host` | Opt-in real OpenCode V2 host tests; outside the runner |

## Mock filesystem and limitations

- `test/tmp/remote/` is the remote project; `local/` holds client data (`mirror/`
  is still created but unused since the plugin no longer mirrors files).
  The runner deletes and recreates these fixtures. `test/.hostkey` caches the mock
  host key. Both locations are gitignored.
- Windows SFTP maps `/C:/Users/test/proj` into `test/tmp/remote/`; other drive
  paths go into `test/tmp/drive/`. The mock writes the PowerShell scripts it
  executes to `test/tmp/exec-stage/` (the plugin itself stages nothing remotely).
- Windows exec runs real PowerShell. `virtualExecPaths: true` rewrites virtual
  project paths in the mock's execution copy to local fixture paths.
- Exec is not sandboxed: absolute shell paths access the host filesystem.
  SFTP paths, in contrast, are mapped into the fixtures.
- Authentication is by password (`testuser` / `testpass` by default) or, when
  `authorizedKey` is given, by that public key (used with real `ssh-agent`s).
- Permissions and ownership are simulated; filesystem case sensitivity depends
  on the host. SFTP implements a subset, without symlink creation or file locking.
  `posix-rename@openssh.com` is handled, but ssh2 servers never advertise
  extensions, so clients only send it when told the server supports it.
- POSIX plugin smoke tests can report SKIP if the plugin cannot be imported;
  inspect skip reasons. Windows plugin smoke tests fail on missing builds.

Keep the native-exit-code regression assertion: channel event handlers must not
accidentally attach to `stream.stderr`, which loses the command's exit status.
