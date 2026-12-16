// Clean build of dist/: package-manager independent so `prepack` works under npm, pnpm, Yarn and Bun.
import { spawnSync } from "node:child_process"
import { chmodSync, rmSync } from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const root = fileURLToPath(new URL("../", import.meta.url))

export function build() {
  rmSync(path.join(root, "dist"), { recursive: true, force: true })
  const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc")
  const result = spawnSync(process.execPath, [tsc, "-p", path.join(root, "tsconfig.json")], { cwd: root, stdio: "inherit" })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`tsc exited with ${result.status ?? result.signal}`)
  // The bin entry must be executable after a fresh build (npm sets it on install,
  // but local links and `node_modules/.bin` from a checkout use the file as-is).
  chmodSync(path.join(root, "dist", "cli-main.js"), 0o755)
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try { build() } catch (error) {
    console.error(`build failed: ${error.message}`)
    process.exitCode = 1
  }
}
