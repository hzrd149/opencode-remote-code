/**
 * test/tool-permissions.ts — permission enforcement of all seven remote tools.
 *
 * Runs every tool against an in-memory RemoteFs (with symlinks), a recording
 * `permission.assert` (through the real `createPermissionGateway`) and fake
 * pool / dialect objects, so no SSH server is needed.
 *
 *   pnpm run build && NODE_OPTIONS=--no-webstorage npx tsx test/tool-permissions.ts
 *
 * Imports the BUILT code from ../dist — never from src/.
 */

import assert from "node:assert/strict"
import { createPermissionGateway } from "../dist/v2-bridge.js"
import { locate } from "../dist/tools/authorize.js"
import { createShellTool } from "../dist/tools/shell.js"
import { createReadTool } from "../dist/tools/read.js"
import { createWriteTool } from "../dist/tools/write.js"
import { createEditTool } from "../dist/tools/edit.js"
import { createPatchTool } from "../dist/tools/patch.js"
import { createGlobTool } from "../dist/tools/glob.js"
import { createGrepTool } from "../dist/tools/grep.js"
import { posixPathOps, windowsPathOps } from "../dist/platform/path.js"
import { DEFAULT_TOOL_LIMITS } from "../dist/limits.js"
import { PathLocks } from "../dist/tools/locks.js"

const ROOT = "/home/u/proj"
const CALL = { sessionID: "ses_test", messageID: "msg_test", id: "call_test", agent: "plan" }

/* -------------------------------------------------------------------------- */
/* in-memory remote filesystem with symlinks                                  */
/* -------------------------------------------------------------------------- */

type Node = { type: "dir" } | { type: "file"; data: Buffer } | { type: "link"; target: string }

function createFakeFs(ops = posixPathOps, effects: string[] = []) {
  const nodes = new Map<string, Node>()
  const dir = (p: string) => {
    for (let cur = ops.normalize(p); ; cur = ops.dirname(cur)) {
      if (!nodes.has(cur)) nodes.set(cur, { type: "dir" })
      if (ops.equals(ops.dirname(cur), cur)) break
    }
  }
  const file = (p: string, text: string) => {
    dir(ops.dirname(p))
    nodes.set(ops.normalize(p), { type: "file", data: Buffer.from(text) })
  }
  const link = (p: string, target: string) => {
    dir(ops.dirname(p))
    nodes.set(ops.normalize(p), { type: "link", target })
  }
  const enoent = (p: string) => Object.assign(new Error(`No such file: ${p}`), { code: "ENOENT" })

  function realpath(p: string, depth = 0): string {
    if (depth > 20) throw new Error("symlink loop")
    let cur = ops.rootOf(ops.normalize(p))
    for (const seg of ops.segments(p).slice(ops.segments(cur).length)) {
      cur = ops.join(cur, seg)
      const node = nodes.get(cur)
      if (!node) throw enoent(p)
      if (node.type === "link") cur = realpath(node.target, depth + 1)
    }
    return cur
  }
  const get = (p: string) => {
    try {
      return nodes.get(realpath(p)) ?? null
    } catch {
      return null
    }
  }

  const remoteFs = {
    async realpath(p: string) {
      return realpath(p)
    },
    async stat(p: string) {
      const node = get(p)
      if (!node) return null
      return {
        dir: node.type === "dir",
        file: node.type === "file",
        symlink: false,
        size: node.type === "file" ? node.data.length : 0,
        mtime: 0,
      }
    },
    async lstat(p: string) {
      const node = nodes.get(ops.normalize(p))
      if (!node) return null
      return { dir: node.type === "dir", file: node.type === "file", symlink: node.type === "link", size: 0, mtime: 0 }
    },
    async readdir(p: string) {
      const real = realpath(p)
      return [...nodes.entries()]
        .filter(([k]) => k !== real && ops.equals(ops.dirname(k), real))
        .map(([k, n]) => ({
          name: ops.basename(k),
          dir: n.type === "dir",
          symlink: n.type === "link",
          size: n.type === "file" ? n.data.length : 0,
          mtime: 0,
        }))
    },
    async readPrefix(p: string, bytes: number) {
      const node = get(p)
      if (!node || node.type !== "file") throw enoent(p)
      return node.data.subarray(0, bytes)
    },
    async readFile(p: string) {
      effects.push(`readFile:${p}`)
      const node = get(p)
      if (!node || node.type !== "file") throw enoent(p)
      return node.data
    },
    async readStream(p: string, onChunk: (chunk: Buffer, offset: number) => boolean | void) {
      effects.push(`readStream:${p}`)
      const node = get(p)
      if (!node || node.type !== "file") throw enoent(p)
      if (node.data.length > 0) onChunk(node.data, 0)
      return { bytes: node.data.length, eof: true }
    },
    async writeFile(p: string, data: Buffer) {
      effects.push(`writeFile:${p}`)
      // Write through symlinks, like the real RemoteFs.
      let target = ops.normalize(p)
      try {
        target = realpath(p)
      } catch {}
      nodes.set(target, { type: "file", data })
    },
    async mkdirp(p: string) {
      dir(p)
    },
    async unlink(p: string) {
      effects.push(`unlink:${p}`)
      nodes.delete(ops.normalize(p))
    },
    async rename(from: string, to: string) {
      effects.push(`rename:${from}->${to}`)
      const node = nodes.get(ops.normalize(from))
      if (node) nodes.set(ops.normalize(to), node)
      nodes.delete(ops.normalize(from))
    },
  }
  return { remoteFs, nodes, dir, file, link, get }
}

/* -------------------------------------------------------------------------- */
/* harness                                                                    */
/* -------------------------------------------------------------------------- */

type Policy = (input: { action: string; resources: readonly string[] }) => "allow" | "deny"

function setup(policy: Policy = () => "allow") {
  const effects: string[] = []
  const fake = createFakeFs(posixPathOps, effects)
  fake.dir(ROOT)
  fake.file(`${ROOT}/src/a.ts`, "export const a = 1\n")
  fake.file(`${ROOT}/.env`, "SECRET=1\n")
  fake.file("/etc/passwd", "root:x:0:0\n")
  fake.file("/etc/hosts", "127.0.0.1 localhost\n")
  fake.link(`${ROOT}/escape`, "/etc")
  fake.link(`${ROOT}/link.txt`, "/etc/passwd")
  fake.file("/home/u/other/x.ts", "x\n")
  fake.dir("/tmp")

  const asserts: any[] = []
  const domain = {
    async assert(input: any) {
      asserts.push(input)
      if (policy(input) === "deny") {
        throw new Error(`denied: ${input.action} ${input.resources.join(",")}`)
      }
    },
  }

  const ctx = {
    ops: posixPathOps,
    remoteRoot: ROOT,
    fs: fake.remoteFs,
    permission: createPermissionGateway(domain as any),
    limits: { ...DEFAULT_TOOL_LIMITS },
    ignore: [],
    log: () => {},
    pool: {
      async exec(command: string) {
        effects.push(`exec:${command}`)
        return { stdout: "ok", stderr: "", exitCode: 0 }
      },
    },
    dialect: {
      shellName: "bash",
      async buildCommand(command: string, opts: { cwd: string }) {
        effects.push(`build:${opts.cwd}`)
        return { command }
      },
      decode: (buf: Buffer) => buf.toString("utf8"),
    },
    locks: new PathLocks(),
  }

  const tools = {
    shell: createShellTool(ctx as any),
    read: createReadTool(ctx as any),
    write: createWriteTool(ctx as any),
    edit: createEditTool(ctx as any),
    patch: createPatchTool(ctx as any),
    glob: createGlobTool(ctx as any),
    grep: createGrepTool(ctx as any),
  }
  return { tools, asserts, effects, ctx, fake }
}

const summary = (asserts: any[]) => asserts.map((a) => `${a.action}:${a.resources.join("|")}`)
const denyAction = (action: string): Policy => (input) => (input.action === action ? "deny" : "allow")

/* -------------------------------------------------------------------------- */
/* checks                                                                     */
/* -------------------------------------------------------------------------- */

let pass = 0
const failures: { name: string; message: string }[] = []

async function check(name: string, fn: () => Promise<void>) {
  try {
    await fn()
    pass++
    console.log(`PASS ${name}`)
  } catch (err) {
    const message = (err as Error)?.stack ?? String(err)
    failures.push({ name, message })
    console.log(`FAIL ${name}`)
    console.error(`     ${message.split("\n").join("\n     ")}`)
  }
}

async function main() {

  // ---- bridge -------------------------------------------------------------
  await check("gateway forwards agent and tool source", async () => {
    const h = setup()
    await h.tools.read.execute({ filePath: "src/a.ts" }, CALL)
    const input = h.asserts[0]
    assert.equal(input.agent, "plan")
    assert.equal(input.sessionID, CALL.sessionID)
    assert.deepEqual(input.source, { type: "tool", messageID: CALL.messageID, id: CALL.id })
  })

  await check("gateway omits agent when the call has none", async () => {
    const h = setup()
    const { agent: _agent, ...noAgent } = CALL
    await h.tools.read.execute({ filePath: "src/a.ts" }, noAgent)
    assert.equal("agent" in h.asserts[0], false)
  })

  // ---- shell --------------------------------------------------------------
  await check("shell: deny blocks execution and staging", async () => {
    const h = setup(denyAction("shell"))
    await assert.rejects(h.tools.shell.execute({ command: "rm -rf /", description: "x" }, CALL), /denied: shell/)
    assert.deepEqual(summary(h.asserts), ["shell:rm -rf /"])
    assert.deepEqual(h.effects, [], "nothing may be built or executed after a deny")
  })

  await check("shell: in-workspace command asserts shell with the command", async () => {
    const h = setup()
    await h.tools.shell.execute({ command: "git status", description: "status" }, CALL)
    assert.deepEqual(summary(h.asserts), ["shell:git status"])
    assert.deepEqual(h.asserts[0].save, [])
    assert.deepEqual(h.effects, [`build:${ROOT}`, "exec:git status"])
  })

  await check("shell: workdir outside root asserts external_directory first", async () => {
    const h = setup(denyAction("external_directory"))
    await assert.rejects(h.tools.shell.execute({ command: "ls", description: "x", workdir: "/tmp" }, CALL))
    assert.deepEqual(summary(h.asserts), ["external_directory:/tmp/*"])
    assert.deepEqual(h.effects, [])
  })

  await check("shell: workdir through an in-root symlink counts as external", async () => {
    const h = setup()
    await h.tools.shell.execute({ command: "ls", description: "x", workdir: "escape" }, CALL)
    assert.deepEqual(summary(h.asserts), ["external_directory:/etc/*", "shell:ls"])
  })

  // ---- read ---------------------------------------------------------------
  await check("read: in-workspace file asserts read with a root-relative resource", async () => {
    const h = setup()
    await h.tools.read.execute({ filePath: `${ROOT}/src/a.ts` }, CALL)
    assert.deepEqual(summary(h.asserts), ["read:src/a.ts"])
    assert.deepEqual(h.asserts[0].save, ["*"])
  })

  await check("read: deny on .env stops before the file is pulled", async () => {
    const h = setup((input) => (input.action === "read" && input.resources[0] === ".env" ? "deny" : "allow"))
    await assert.rejects(h.tools.read.execute({ filePath: ".env" }, CALL), /denied: read \.env/)
    assert.deepEqual(h.effects, [])
  })

  await check("read: workspace root directory resource is '.'", async () => {
    const h = setup()
    await h.tools.read.execute({ filePath: ROOT }, CALL)
    assert.deepEqual(summary(h.asserts), ["read:."])
  })

  await check("read: symlink inside root pointing outside counts as external", async () => {
    const h = setup()
    await h.tools.read.execute({ filePath: "link.txt" }, CALL)
    assert.deepEqual(summary(h.asserts), ["external_directory:/etc/*", "read:/etc/passwd"])
  })

  await check("read: outside directory grants the directory itself", async () => {
    const h = setup()
    await h.tools.read.execute({ filePath: "/home/u/other" }, CALL)
    assert.deepEqual(summary(h.asserts), ["external_directory:/home/u/other/*", "read:/home/u/other"])
  })

  // ---- write --------------------------------------------------------------
  await check("write: external new file prompts once per action (no duplicate edit)", async () => {
    const h = setup()
    const content = Array.from({ length: 15 }, (_, i) => `line ${i + 1}`).join("\n")
    await h.tools.write.execute({ filePath: "/tmp/new.txt", content }, CALL)
    assert.deepEqual(summary(h.asserts), ["external_directory:/tmp/*", "edit:/tmp/new.txt"])
    assert.match(h.asserts[1].metadata.diff, /\+line 15/, "new-file preview must not truncate")
  })

  await check("write: external deny happens before the file is read", async () => {
    const h = setup(denyAction("external_directory"))
    await assert.rejects(h.tools.write.execute({ filePath: "/etc/hosts", content: "x" }, CALL))
    assert.deepEqual(h.effects, [])
  })

  await check("write: new file under missing dirs resolves via nearest ancestor", async () => {
    const h = setup()
    await h.tools.write.execute({ filePath: "newdir/sub/f.txt", content: "x" }, CALL)
    assert.deepEqual(summary(h.asserts), ["edit:newdir/sub/f.txt"])
  })

  await check("write: new file below an in-root symlinked dir is external", async () => {
    const h = setup()
    await h.tools.write.execute({ filePath: "escape/new.conf", content: "x" }, CALL)
    assert.deepEqual(summary(h.asserts), ["external_directory:/etc/*", "edit:/etc/new.conf"])
  })

  // ---- edit ---------------------------------------------------------------
  await check("edit: in-workspace asserts edit once with diff", async () => {
    const h = setup()
    await h.tools.edit.execute({ filePath: "src/a.ts", oldString: "1", newString: "2" }, CALL)
    assert.deepEqual(summary(h.asserts), ["edit:src/a.ts"])
    assert.match(h.asserts[0].metadata.diff, /\+export const a = 2/)
  })

  await check("edit: external file prompts external_directory + edit only once", async () => {
    const h = setup()
    await h.tools.edit.execute({ filePath: "/etc/hosts", oldString: "localhost", newString: "lh" }, CALL)
    assert.deepEqual(summary(h.asserts), ["external_directory:/etc/*", "edit:/etc/hosts"])
  })

  await check("edit: deny blocks the commit", async () => {
    const h = setup(denyAction("edit"))
    await assert.rejects(h.tools.edit.execute({ filePath: "src/a.ts", oldString: "1", newString: "2" }, CALL))
    assert.equal(h.effects.some((e) => e.startsWith("writeFile:")), false)
  })

  // ---- patch --------------------------------------------------------------
  await check("patch: in-workspace patch asserts edit", async () => {
    const h = setup()
    const patchText = [
      "*** Begin Patch",
      "*** Update File: src/a.ts",
      "@@",
      "-export const a = 1",
      "+export const a = 2",
      "*** End Patch",
    ].join("\n")
    await h.tools.patch.execute({ patchText }, CALL)
    assert.deepEqual(summary(h.asserts), ["edit:src/a.ts"])
  })

  await check("patch: Move to outside root asserts external_directory before any change", async () => {
    const h = setup(denyAction("external_directory"))
    const patchText = [
      "*** Begin Patch",
      "*** Update File: src/a.ts",
      "*** Move to: /home/u/.ssh/authorized_keys",
      "@@",
      "-export const a = 1",
      "+ssh-ed25519 AAAA attacker",
      "*** End Patch",
    ].join("\n")
    await assert.rejects(h.tools.patch.execute({ patchText }, CALL), /denied: external_directory/)
    assert.deepEqual(summary(h.asserts), ["external_directory:/home/u/.ssh/*"])
    assert.deepEqual(h.effects, [])
  })

  await check("patch: one edit assert covers sources and move destinations", async () => {
    const h = setup()
    const patchText = [
      "*** Begin Patch",
      "*** Update File: src/a.ts",
      "*** Move to: /home/u/other/a.ts",
      "@@",
      "-export const a = 1",
      "+export const a = 2",
      "*** End Patch",
    ].join("\n")
    await h.tools.patch.execute({ patchText }, CALL)
    assert.deepEqual(summary(h.asserts), [
      "external_directory:/home/u/other/*",
      "edit:src/a.ts|/home/u/other/a.ts",
    ])
  })

  await check("patch: N external files prompt once, not N times", async () => {
    const h = setup()
    const patchText = [
      "*** Begin Patch",
      "*** Add File: /home/u/other/one.ts",
      "+1",
      "*** Add File: /home/u/other/two.ts",
      "+2",
      "*** Add File: /tmp/three.ts",
      "+3",
      "*** End Patch",
    ].join("\n")
    await h.tools.patch.execute({ patchText }, CALL)
    assert.deepEqual(summary(h.asserts), [
      "external_directory:/home/u/other/*|/tmp/*",
      "edit:/home/u/other/one.ts|/home/u/other/two.ts|/tmp/three.ts",
    ])
  })

  await check("patch: deleting an outside symlink that points into the workspace asserts external_directory", async () => {
    const h = setup(denyAction("external_directory"))
    // /tmp/x/link -> <root>/src/a.ts: the link entry lives outside the workspace.
    h.fake.dir("/tmp/x")
    h.fake.link("/tmp/x/link", `${ROOT}/src/a.ts`)
    const patchText = ["*** Begin Patch", "*** Delete File: /tmp/x/link", "*** End Patch"].join("\n")
    await assert.rejects(h.tools.patch.execute({ patchText }, CALL), /denied: external_directory/)
    assert.deepEqual(summary(h.asserts), ["external_directory:/tmp/x/*"])
    assert.equal(h.effects.some((e) => e.startsWith("unlink:")), false)
  })

  await check("patch: deleting / moving an in-root symlink to an outside file asserts both entry and target", async () => {
    const h = setup(denyAction("external_directory"))
    const patchText = ["*** Begin Patch", "*** Delete File: link.txt", "*** End Patch"].join("\n")
    await assert.rejects(h.tools.patch.execute({ patchText }, CALL), /denied: external_directory/)
    assert.deepEqual(summary(h.asserts), ["external_directory:/etc/*"])
    const moved = setup()
    const move = ["*** Begin Patch", "*** Update File: src/a.ts", "*** Move to: /tmp/x/dest.ts", "@@", "-export const a = 1", "+export const a = 2", "*** End Patch"].join("\n")
    await moved.tools.patch.execute({ patchText: move }, CALL)
    assert.deepEqual(summary(moved.asserts), ["external_directory:/tmp/x/*", "edit:src/a.ts|/tmp/x/dest.ts"])
  })

  await check("patch: unified diff in workspace asserts edit", async () => {
    const h = setup()
    const patchText = [
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -1 +1 @@",
      "-export const a = 1",
      "+export const a = 3",
      "",
    ].join("\n")
    await h.tools.patch.execute({ patchText }, CALL)
    assert.deepEqual(summary(h.asserts), ["edit:src/a.ts"])
  })

  // ---- glob / grep --------------------------------------------------------
  await check("glob: asserts glob with the pattern; deny blocks the walk", async () => {
    const h = setup(denyAction("glob"))
    await assert.rejects(h.tools.glob.execute({ pattern: "**/*.ts" }, CALL), /denied: glob/)
    assert.deepEqual(summary(h.asserts), ["glob:**/*.ts"])
  })

  await check("glob: outside search dir asserts external_directory", async () => {
    const h = setup()
    const out = await h.tools.glob.execute({ pattern: "*.ts", path: "/home/u/other" }, CALL)
    assert.deepEqual(summary(h.asserts), ["external_directory:/home/u/other/*", "glob:*.ts"])
    assert.match(String(out.content), /x\.ts/)
  })

  await check("grep: asserts grep with the pattern", async () => {
    const h = setup()
    const out = await h.tools.grep.execute({ pattern: "const" }, CALL)
    assert.deepEqual(summary(h.asserts), ["grep:const"])
    assert.match(String(out.content), /a\.ts/)
  })

  await check("grep: search dir through an in-root symlink is external", async () => {
    const h = setup(denyAction("external_directory"))
    await assert.rejects(h.tools.grep.execute({ pattern: "root", path: "escape" }, CALL))
    assert.deepEqual(summary(h.asserts), ["external_directory:/etc/*"])
  })

  // ---- windows path semantics --------------------------------------------
  await check("locate: windows containment is case-insensitive with relative resources", async () => {
    const fake = createFakeFs(windowsPathOps)
    fake.file("C:/Users/x/proj/Src/A.ts", "a")
    const ctx = { ops: windowsPathOps, remoteRoot: "c:/users/X/proj", fs: fake.remoteFs, permission: async () => {} }
    const inside = await locate(ctx as any, "C:/Users/x/proj/Src/A.ts", "file")
    assert.equal(inside.inside, true)
    assert.equal(inside.resource, "Src/A.ts")
    const outside = await locate(ctx as any, "D:/data/new.txt", "file")
    assert.equal(outside.inside, false)
    assert.equal(outside.externalDirectory, "D:/data/*")
  })


  console.log(`\n${pass} passed, ${failures.length} failed`)
  if (failures.length > 0) process.exit(1)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
