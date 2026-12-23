/** Fixed-target mode: the status RPC is registered before connecting and survives a failed startup. */
import assert from "node:assert/strict"
import os from "node:os"
import path from "node:path"
import fs from "node:fs/promises"
import { fileURLToPath } from "node:url"
import plugin from "../dist/index.js"
import { mockKnownHostsFile, startMockServer } from "./mock-ssh-server.ts"

type Snapshot = Record<string, any>
function fakeContext(options: Record<string, unknown>, registerFails = false) {
  const tools: string[] = []
  const state = { tools, disposed: 0, snapshot: undefined as undefined | (() => Promise<Snapshot>) }
  const registration = { dispose: async () => {} }
  return { state, ctx: {
    options: { sshConfig: false, ...options }, location: { directory: os.tmpdir() },
    permission: { assert: async () => {} },
    tool: { transform: async (fn: (editor: unknown) => void) => { fn({ add: (tool: { name: string }) => tools.push(tool.name) }); return registration } },
    session: { hook: async () => registration },
    rpc: { register: async (definition: { id: string }, handlers: { snapshot: () => Promise<Snapshot> }) => {
      if (registerFails) throw new Error("rpc refused")
      assert.equal(definition.id, "remote-code.status")
      state.snapshot = handlers.snapshot
      return { dispose: async () => { state.disposed++ } }
    } },
  } }
}
const setup = (fake: ReturnType<typeof fakeContext>) => plugin.setup(fake.ctx as never) as Promise<undefined | (() => Promise<void>)>

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "tmp", "status-fixed")
await fs.mkdir(root, { recursive: true })
const server = await startMockServer({ rootDir: root })
const originalError = console.error
const errors: string[] = []
console.error = (message: string) => { errors.push(message) }
try {
  const options = { host: server.host, port: server.port, user: server.user, password: server.password,
    platform: "posix", workdir: "/", knownHostsFile: mockKnownHostsFile(server.port) }

  const dormant = fakeContext({})
  assert.equal(await setup(dormant), undefined)
  assert.equal(dormant.state.snapshot, undefined, "a dormant plugin registers nothing")

  const good = fakeContext(options)
  const starting = setup(good)
  while (!good.state.snapshot) await new Promise(resolve => setImmediate(resolve))
  assert.equal((await good.state.snapshot()).phase, "connecting")
  const cleanup = await starting
  const live = await good.state.snapshot()
  assert.deepEqual([live.mode, live.phase, live.tools, live.link], ["fixed", "connected", "remote", { state: "up" }], errors.join("\n"))
  assert.equal(good.state.tools.length, 7)
  await cleanup!()
  assert.equal(good.state.disposed, 1)

  const bad = fakeContext({ ...options, password: "wrong-secret" })
  const badCleanup = await setup(bad)
  const failed = await bad.state.snapshot!()
  assert.deepEqual([failed.phase, failed.tools, failed.target.host], ["failed", "local", server.host])
  assert.ok(failed.reason && !failed.reason.includes("wrong-secret"), failed.reason)
  assert.equal(bad.state.tools.length, 0)
  await badCleanup!()
  assert.equal(bad.state.disposed, 1)

  const refused = fakeContext(options, true)
  const refusedCleanup = await setup(refused)
  assert.equal(refused.state.tools.length, 7, "a refused status RPC must not cost the remote tools")
  await refusedCleanup!()
} finally {
  console.error = originalError
  await server.close()
  await fs.rm(root, { recursive: true, force: true })
}
console.log("PASS fixed-target status: connecting, connected, failed with local tools, dormant, refused registration")
process.exit(0)
