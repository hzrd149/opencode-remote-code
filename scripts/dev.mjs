import { spawn } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { mkdir, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { once } from "node:events"
import { build } from "./build.mjs"

const root = fileURLToPath(new URL("../", import.meta.url))
const directory = path.join(root, "tmp_test_artifacts", "dev")
const args = process.argv.slice(2)
const help = args.length === 1 && ["--help", "-h"].includes(args[0])

try {
  // Help needs no fresh build when one exists; everything else runs the current sources.
  if (!help || !existsSync(path.join(root, "dist", "cli.js"))) build()
  const cli = await import(pathToFileURL(path.join(root, "dist", "cli.js")).href)
  // Validate before starting a server; use the production CLI's help and parser.
  if (args.length && !cli.parseArguments(args)) {
    process.exitCode = await cli.runCLI(args)
  } else {
    await launch(cli)
  }
} catch (error) {
  console.error(`Development launch failed: ${error?.message ?? error}`)
  process.exitCode = 1
}

async function launch(cli) {
  // A stable, ignored location keeps development sessions separate from source work.
  await mkdir(directory, { recursive: true })
  await writeFile(path.join(directory, "opencode.json"), JSON.stringify({
    $schema: "https://opencode.ai/config.json",
    plugins: [{ package: root, options: { runtime: true } }],
  }, null, 2) + "\n")
  // A globally configured copy of this plugin would load next to the local
  // build; the runtime and its slash command would then be registered twice.
  if (globallyConfigured()) {
    console.error("Warning: your global OpenCode config also loads opencode-remote-code; both copies will load next to this build.")
  }
  if (args.length) await launchRemote(cli)
  else await launchInteractive(cli)
}

async function launchRemote(cli) {
  let server
  let attached = false
  // While the TUI runs, Ctrl+C belongs to it (the CLI ignores SIGINT meanwhile);
  // only interrupts before attaching stop the private server.
  const interrupt = () => { if (!attached) server?.kill("SIGTERM") }
  process.on("SIGINT", interrupt)
  process.on("SIGTERM", interrupt)
  try {
    process.exitCode = await cli.runCLI(args, {
      directory: options => cli.sessionDirectory(options, directory),
      attach: async (...attachArgs) => {
        attached = true
        try { return await cli.attach(...attachArgs) } finally { attached = false }
      },
      ensure: async () => {
        const command = cli.opencodeCommand(["serve", "--hostname", "127.0.0.1", "--port", "0"], process.env)
        server = spawn(command.command, command.args, {
          cwd: directory, env: process.env, stdio: ["ignore", "pipe", "pipe"], shell: false,
          windowsVerbatimArguments: command.verbatim,
          // Own process group on POSIX: a terminal Ctrl+C in the TUI must not reach the server.
          detached: process.platform !== "win32",
        })
        return await new Promise((resolve, reject) => {
          let output = ""
          const fail = message => {
            clearTimeout(timer)
            const tail = output.trim().split(/\r?\n/).slice(-20).join("\n")
            reject(new Error(tail ? `${message}. Server output:\n${tail}` : message))
          }
          const timer = setTimeout(() => fail("Private OpenCode server did not start within 30 seconds"), 30000)
          const collect = data => {
            output = (output + data).slice(-65536)
            const url = output.match(/server listening on (http:\/\/[^\s]+)/)?.[1]
            const password = output.match(/server password ([^\s]+)/)?.[1]
            if (url && password) {
              clearTimeout(timer)
              // Redact the password from any later diagnostics.
              output = output.split(password).join("<redacted>")
              resolve({ url, auth: { type: "basic", username: "opencode", password } })
            }
          }
          server.stdout.on("data", collect)
          server.stderr.on("data", collect)
          server.once("error", error => { clearTimeout(timer); reject(error) })
          server.once("exit", code => fail(`Private OpenCode server exited (${code})`))
        })
      },
    })
  } finally {
    process.removeListener("SIGINT", interrupt)
    process.removeListener("SIGTERM", interrupt)
    if (server?.pid && server.exitCode === null && server.signalCode === null) {
      const exit = once(server, "exit")
      server.kill("SIGTERM")
      const timer = setTimeout(() => server.kill("SIGKILL"), 5000)
      try { await exit } finally { clearTimeout(timer) }
    }
  }
}

async function launchInteractive(cli) {
  console.error("Starting OpenCode with the local build. Connect using /remote connect user@host --workdir /remote/path")
  const command = cli.opencodeCommand([directory, "--standalone"], process.env)
  // The TUI owns Ctrl+C; this wrapper waits for it instead of dying first.
  const ignore = () => {}
  process.on("SIGINT", ignore)
  try {
    const child = spawn(command.command, command.args, {
      cwd: directory,
      env: process.env,
      stdio: "inherit",
      shell: false,
      windowsVerbatimArguments: command.verbatim,
    })
    process.exitCode = await new Promise((resolve, reject) => {
      child.once("error", error => reject(new Error(`Could not launch OpenCode: ${error.message}`)))
      child.once("exit", (code, signal) => resolve(code ?? (signal === "SIGINT" ? 130 : 1)))
    })
  } finally {
    process.removeListener("SIGINT", ignore)
  }
}

/** Best-effort: does the user's global OpenCode config also load this plugin? */
function globallyConfigured() {
  const base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config")
  return ["opencode.json", "opencode.jsonc"].some(name => {
    try { return /opencode-remote-code/.test(readFileSync(path.join(base, "opencode", name), "utf8")) }
    catch { return false }
  })
}
