/**
 * test/tool-parity.ts — native OpenCode parity of the file tools.
 *
 * Pure checks of the `edit` matcher and the patch parsers, plus the real tools
 * on the in-memory SFTP fake (`fake-sftp.ts`) for result shapes, line endings,
 * encodings and patch semantics. No SSH server is needed.
 *
 *   pnpm run build && NODE_OPTIONS=--no-webstorage npx tsx test/tool-parity.ts
 */

import assert from "node:assert/strict"

import { applyEdit } from "../dist/tools/edit.js"
import { parsePatch, parseUnifiedPatch, applyUnifiedDiff } from "../dist/tools/patch.js"
import { fileDiff } from "../dist/diff-utils.js"
import { FakeSftp, toolCtx } from "./fake-sftp.ts"

const CALL = { sessionID: "ses_test", messageID: "msg_test", id: "call_test", agent: "build" }

let pass = 0
const failures: { name: string; message: string }[] = []

async function check(name: string, fn: () => Promise<void> | void) {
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

const edit = (content: string, oldString: string, newString: string, replaceAll = false) =>
  applyEdit(content, oldString, newString, replaceAll, "f.ts").content

/* -------------------------------------------------------------------------- */
/* edit matcher                                                               */
/* -------------------------------------------------------------------------- */

await check("matcher: exact unique match is replaced; $ patterns stay literal", () => {
  assert.equal(edit("a = 1\nb = 2\n", "b = 2", "b = '$&'"), "a = 1\nb = '$&'\n")
})

await check("matcher: several matches fail without replaceAll and are all replaced with it", () => {
  assert.throws(() => edit("x\nx\n", "x", "y"), /Found 2 matches for oldString, but expected exactly one/)
  assert.equal(edit("x\nx\n", "x", "y", true), "y\ny\n")
})

await check("matcher: empty or identical strings are rejected like native", () => {
  assert.throws(() => edit("abc", "", "x"), /oldString must not be empty\. Use write to create or overwrite a file\./)
  assert.throws(() => edit("abc", "a", "a"), /No changes to apply: oldString and newString are identical\./)
})

await check("matcher: typographic quote/dash/space variants match", () => {
  const file = "const s = “hello” — it’s done\n"
  assert.equal(edit(file, `const s = "hello" - it's done`, "const s = 1"), "const s = 1\n")
})

await check("matcher: trailing whitespace on each line is ignored", () => {
  assert.equal(edit("if (a) {   \n  go()\t\n}\n", "if (a) {\n  go()\n}", "done()"), "done()\n")
})

await check("matcher: no block-anchor fuzz — a mismatching interior FAILS instead of rewriting the block", () => {
  // The legacy blockAnchorReplacer (threshold 0.0) matched first/last line
  // only and replaced the whole function, silently deleting importantWork().
  const file = [
    "function run() {",
    "  start()",
    "  importantWork()",
    "  moreImportantWork()",
    "  finish()",
    "}",
    "",
  ].join("\n")
  const oldString = ["function run() {", "  somethingElse()", "  finish()", "}"].join("\n")
  assert.throws(() => edit(file, oldString, "function run() {}"), /Could not find oldString in f\.ts/)
})

await check("matcher: no indentation-flexible or whitespace-collapsing fuzz", () => {
  assert.throws(() => edit("  if (x) {\n    y()\n  }\n", "if (x) {\ny()\n}", "z"), /Could not find oldString/)
  assert.throws(() => edit("a   b\n", "a b", "c"), /Could not find oldString/)
})

await check("matcher: CRLF file keeps CRLF for a multi-line replacement (no stray \\r or bare \\n)", () => {
  assert.equal(edit("a\r\nb\r\nc\r\n", "a\nb", "a\nB\nb2"), "a\r\nB\r\nb2\r\nc\r\n")
  assert.equal(edit("x\r\ny\r\n", "y", "y1\ny2"), "x\r\ny1\r\ny2\r\n")
  assert.equal(edit("one\r\ntwo  \r\nthree\r\n", "one\ntwo\n", "1\n2\n"), "1\r\n2\r\nthree\r\n")
})

await check("matcher: mixed endings keep each line's own ending", () => {
  assert.equal(edit("a\r\nb\nc\r\n", "a\nb\nc", "a\nB\nc"), "a\r\nB\nc\r\n")
})

await check("matcher: an edit differing only in \\r changes line endings on the exact bytes", () => {
  assert.equal(edit("a\nb\n", "a\nb\n", "a\r\nb\r\n"), "a\r\nb\r\n")
  assert.throws(() => edit("a\r\nb\r\n", "a\nb", "a\r\nb"), /Could not find oldString/)
})

await check("matcher: an edit that leaves the file unchanged does not report success", () => {
  assert.throws(() => edit("x = 1\r\n", "x = 1  ", "x = 1"), /No changes to apply: the edit leaves f\.ts unchanged/)
})

await check("matcher: a miss whose newString is already present says so", () => {
  assert.throws(
    () => edit("export const value = 42 // answer\n", "export const value = 41", "export const value = 42 // answer"),
    /may already be applied/
  )
})

/* -------------------------------------------------------------------------- */
/* edit / write tools                                                         */
/* -------------------------------------------------------------------------- */

await check("edit: native result shape (output string + metadata.files FileDiff)", async () => {
  const sftp = new FakeSftp()
  sftp.file("/proj/src/a.ts", "export const a = 1\n")
  const t = toolCtx(sftp)
  const res = await t.edit.execute({ path: "src/a.ts", oldString: "a = 1", newString: "a = 2" }, CALL)
  assert.equal(res.output, "Edited src/a.ts (1 replacement)")
  assert.equal(res.content, res.output)
  const [diff] = res.metadata.files
  assert.equal(diff.file, "src/a.ts")
  assert.equal(diff.status, "modified")
  assert.equal(diff.additions, 1)
  assert.equal(diff.deletions, 1)
  assert.match(diff.patch, /-export const a = 1\n\+export const a = 2/)
  assert.deepEqual(t.asserts.at(-1).metadata.files, [diff])
  assert.equal(t.edit.output?.type, "string")
  assert.equal(t.edit.options?.permission, "edit")
})

await check("edit: replaceAll reports the replacement count", async () => {
  const sftp = new FakeSftp()
  sftp.file("/proj/r.txt", "a a a\n")
  const t = toolCtx(sftp)
  const res = await t.edit.execute({ filePath: "r.txt", oldString: "a", newString: "b", replaceAll: true }, CALL)
  assert.equal(res.output, "Edited r.txt (3 replacements)")
  assert.equal(sftp.text("/proj/r.txt"), "b b b\n")
})

await check("edit: a non-UTF-8 file is refused and left byte-for-byte unchanged", async () => {
  const sftp = new FakeSftp()
  const latin1 = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]) // "café\n" in Latin-1
  sftp.file("/proj/l1.txt", latin1)
  const t = toolCtx(sftp)
  await assert.rejects(
    t.edit.execute({ path: "l1.txt", oldString: "caf", newString: "tea" }, CALL),
    /Unable to edit \/proj\/l1\.txt: file is not valid UTF-8/
  )
  assert.deepEqual((sftp.nodes.get("/proj/l1.txt") as any).data, latin1)
  assert.equal(t.asserts.filter((a) => a.action === "edit").length, 0, "no edit prompt for a refused file")
})

await check("edit: CRLF + BOM file round trip keeps both", async () => {
  const sftp = new FakeSftp()
  sftp.file("/proj/w.txt", "﻿one\r\ntwo\r\n")
  const t = toolCtx(sftp)
  await t.edit.execute({ path: "w.txt", oldString: "two\n", newString: "two\nthree\n" }, CALL)
  assert.equal(sftp.text("/proj/w.txt"), "﻿one\r\ntwo\r\nthree\r\n")
  const res = await t.edit.execute({ path: "w.txt", oldString: "one\r\n", newString: "one\n" }, CALL)
  assert.equal(sftp.text("/proj/w.txt"), "﻿one\ntwo\r\nthree\r\n", "an explicit \\r edit changes only that ending")
  assert.equal(res.metadata.files[0].additions, 1, "a line-ending-only diff is not hidden")
})

await check("edit: missing file and empty oldString never create a file", async () => {
  const sftp = new FakeSftp()
  sftp.dir("/proj")
  const t = toolCtx(sftp)
  await assert.rejects(t.edit.execute({ path: "nope.txt", oldString: "", newString: "x" }, CALL), /oldString must not be empty/)
  await assert.rejects(t.edit.execute({ path: "nope.txt", oldString: "a", newString: "x" }, CALL), /File not found: \/proj\/nope\.txt/)
  assert.equal(sftp.nodes.has("/proj/nope.txt"), false)
  await assert.rejects(t.edit.execute({ oldString: "a", newString: "x" }, CALL), /"path" is required/)
})

await check("write: Created/Wrote outputs with the resource path and FileDiff metadata", async () => {
  const sftp = new FakeSftp()
  sftp.dir("/proj")
  const t = toolCtx(sftp)
  const created = await t.write.execute({ path: "n/new.txt", content: "a\nb\n" }, CALL)
  assert.equal(created.output, "Created file successfully: n/new.txt")
  assert.equal(created.metadata.files[0].status, "added")
  assert.equal(created.metadata.files[0].additions, 2)
  const wrote = await t.write.execute({ filePath: "n/new.txt", content: "a\nc\n" }, CALL)
  assert.equal(wrote.output, "Wrote file successfully: n/new.txt")
  assert.equal(wrote.metadata.files[0].status, "modified")
  const outside = await t.write.execute({ path: "/tmp/x.txt", content: "x" }, CALL)
  assert.equal(outside.output, "Created file successfully: /tmp/x.txt")
})

await check("write: an existing non-UTF-8 file can still be replaced", async () => {
  const sftp = new FakeSftp()
  sftp.file("/proj/l1.txt", Buffer.from([0xe9, 0x0a]))
  const t = toolCtx(sftp)
  const res = await t.write.execute({ path: "l1.txt", content: "utf8 now\n" }, CALL)
  assert.match(String(res.output), /^Wrote file successfully/)
  assert.equal(sftp.text("/proj/l1.txt"), "utf8 now\n")
})

await check("fileDiff: added/deleted files use one whole-file hunk like native", () => {
  const added = fileDiff("x", "", "a\nb")
  assert.equal(added.additions, 2)
  assert.match(added.patch, /@@ -0,0 \+1,2 @@\n\+a\n\+b\n\\ No newline at end of file\n$/)
  const deleted = fileDiff("x", "a\n", "", "deleted")
  assert.equal(deleted.deletions, 1)
  assert.match(deleted.patch, /@@ -1,1 \+0,0 @@\n-a\n$/)
})

/* -------------------------------------------------------------------------- */
/* native patch parser                                                        */
/* -------------------------------------------------------------------------- */

const P = (...lines: string[]) => ["*** Begin Patch", ...lines, "*** End Patch"].join("\n")

await check("parser: Add File bodies only accept '+' lines (line number reported)", () => {
  assert.throws(
    () => parsePatch(P("*** Add File: a.txt", "+one", "two")),
    /Invalid hunk at line 4: Invalid Add File line for 'a\.txt': expected a line starting with '\+', got 'two'/
  )
  assert.deepEqual(parsePatch(P("*** Add File: a.txt", "+one", "+")).hunks, [
    { type: "add", path: "a.txt", contents: "one\n\n" },
  ])
})

await check("parser: stray lines in update hunks are rejected with their line number", () => {
  assert.throws(
    () => parsePatch(P("*** Update File: a.txt", "@@", " ctx", "garbage", "+x")),
    /Invalid hunk at line 5: Expected update hunk to start with a @@ context marker, got: 'garbage'/
  )
  assert.throws(() => parsePatch(P("*** Update File: a.txt")), /Update file hunk for path 'a\.txt' is empty/)
})

await check("parser: malformed headers and boundaries are rejected", () => {
  assert.throws(() => parsePatch(P("*** Frobnicate File: a.txt")), /Invalid hunk at line 2: '\*\*\* Frobnicate File: a\.txt' is not a valid hunk header/)
  assert.throws(() => parsePatch("*** Begin Patch\n*** Add File: a\n+x"), /The last line of the patch must be '\*\*\* End Patch'/)
  assert.throws(() => parsePatch("junk\n*** Begin Patch\n*** End Patch"), /The first line of the patch must be '\*\*\* Begin Patch'/)
  assert.throws(() => parsePatch(P("*** Delete File: a.txt", "-x")), /Unexpected line after Delete File 'a\.txt'.*Delete hunks do not contain body lines/)
  assert.throws(() => parsePatch(P("*** Update File: a.txt", "*** Move to:", "@@", "-a", "+b")), /Move destination for 'a\.txt' must not be empty/)
})

await check("parser: an empty line in an update hunk is a blank context line", () => {
  const [hunk] = parsePatch(P("*** Update File: a.txt", "@@", " a", "", "-b", "+B")).hunks as any[]
  assert.deepEqual(hunk.chunks[0].old_lines, ["a", "", "b"])
  assert.deepEqual(hunk.chunks[0].new_lines, ["a", "", "B"])
})

/* -------------------------------------------------------------------------- */
/* unified diff parser                                                        */
/* -------------------------------------------------------------------------- */

await check("unified: '\\ No newline at end of file' is honoured on each side", () => {
  const removeEol = ["--- a/f", "+++ b/f", "@@ -1,2 +1,2 @@", " a", "-b", "+B", "\\ No newline at end of file"].join("\n")
  assert.equal(applyUnifiedDiff("a\nb\n", parseUnifiedPatch(removeEol)[0]!.hunks), "a\nB")
  const addEol = ["--- a/f", "+++ b/f", "@@ -1,2 +1,2 @@", " a", "-b", "\\ No newline at end of file", "+B"].join("\n")
  assert.equal(applyUnifiedDiff("a\nb", parseUnifiedPatch(addEol)[0]!.hunks), "a\nB\n")
  const untouched = ["--- a/f", "+++ b/f", "@@ -1,1 +1,1 @@", "-a", "+A"].join("\n")
  assert.equal(applyUnifiedDiff("a\nb\nc", parseUnifiedPatch(untouched)[0]!.hunks), "A\nb\nc", "no marker: keep the file's own final-newline state")
})

await check("unified: stray lines, malformed @@ and orphan headers are rejected with line numbers", () => {
  assert.throws(
    () => parseUnifiedPatch(["--- a/f", "+++ b/f", "@@ -1,2 +1,2 @@", " a", "oops", "-b", "+B"].join("\n")),
    /line 5: unexpected line inside the hunk started at line 3: 'oops'/
  )
  assert.throws(() => parseUnifiedPatch(["--- a/f", "+++ b/f", "@@ -x +1 @@", "+a"].join("\n")), /line 3: malformed hunk header/)
  assert.throws(() => parseUnifiedPatch(["--- a/f", "@@ -1 +1 @@"].join("\n")), /line 1: '--- ' file header is not followed by '\+\+\+ '/)
})

await check("unified: an empty line inside a hunk is blank context; the patch's final newline is not", () => {
  const text = ["--- a/f", "+++ b/f", "@@ -1,3 +1,3 @@", " a", "", "-b", "+B", ""].join("\n")
  const [file] = parseUnifiedPatch(text)
  assert.deepEqual(file!.hunks[0]!.lines, [" a", " ", "-b", "+B"])
  assert.equal(applyUnifiedDiff("a\n\nb\n", file!.hunks), "a\n\nB\n")
})

/* -------------------------------------------------------------------------- */
/* patch tool                                                                 */
/* -------------------------------------------------------------------------- */

await check("patch: native result shape — output {}, A/M lines, FileDiff per operation", async () => {
  const sftp = new FakeSftp({ posixRename: true })
  sftp.file("/proj/a.ts", "export const a = 1\n")
  sftp.file("/proj/m.ts", "m\n")
  const t = toolCtx(sftp)
  const patchText = P(
    "*** Update File: a.ts",
    "@@",
    "-export const a = 1",
    "+export const a = 2",
    "*** Update File: m.ts",
    "*** Move to: moved/m2.ts",
    "@@",
    "-m",
    "+M",
    "*** Add File: c.ts",
    "+c"
  )
  const res = await t.patch.execute({ patchText }, CALL)
  assert.deepEqual(res.output, {})
  assert.equal(res.content, "Success. Updated the following files:\nM a.ts\nM moved/m2.ts\nA c.ts")
  assert.deepEqual(
    res.metadata.files.map((f: any) => [f.file, f.status, f.additions, f.deletions]),
    [["a.ts", "modified", 1, 1], ["moved/m2.ts", "modified", 1, 1], ["c.ts", "added", 1, 0]]
  )
  assert.equal(sftp.text("/proj/c.ts"), "c\n", "Add File content ends with a newline like native")
  assert.equal(sftp.text("/proj/moved/m2.ts"), "M\n")
  const prompt = t.asserts.find((a) => a.action === "edit")
  assert.deepEqual(prompt.metadata.files, res.metadata.files)
  assert.deepEqual(t.patch.output, { type: "object", additionalProperties: false })
})

await check("patch: a parse error names the line and touches nothing (no prompt)", async () => {
  const sftp = new FakeSftp()
  sftp.file("/proj/a.ts", "a\n")
  const t = toolCtx(sftp)
  await assert.rejects(
    t.patch.execute({ patchText: P("*** Update File: a.ts", "@@", "-a", "+b", "nonsense") }, CALL),
    /patch verification failed: Invalid hunk at line 6/
  )
  assert.equal(sftp.text("/proj/a.ts"), "a\n")
  assert.equal(t.asserts.length, 0)
})

await check("patch: Delete File of a missing path fails and creates nothing", async () => {
  const sftp = new FakeSftp()
  sftp.file("/proj/keep.ts", "k\n")
  const t = toolCtx(sftp)
  await assert.rejects(
    t.patch.execute({ patchText: P("*** Update File: keep.ts", "@@", "-k", "+K", "*** Delete File: ghost.ts") }, CALL),
    /patch verification failed: Failed to delete ghost\.ts: file does not exist/
  )
  assert.equal(sftp.nodes.has("/proj/ghost.ts"), false)
  assert.equal(sftp.text("/proj/keep.ts"), "k\n", "no partial apply")
})

await check("patch: Delete File removes the file (native), with a D line and a deleted FileDiff", async () => {
  const sftp = new FakeSftp()
  sftp.file("/proj/gone.ts", "x\ny\n")
  sftp.file("/proj/l1.bin.txt", Buffer.from([0xe9, 0x0a]))
  const t = toolCtx(sftp)
  const res = await t.patch.execute({ patchText: P("*** Delete File: gone.ts", "*** Delete File: l1.bin.txt") }, CALL)
  assert.equal(sftp.nodes.has("/proj/gone.ts"), false, "deleted, not emptied")
  assert.equal(sftp.nodes.has("/proj/l1.bin.txt"), false, "a non-UTF-8 file can be deleted")
  assert.equal(res.content, "Success. Updated the following files:\nD gone.ts\nD l1.bin.txt")
  assert.deepEqual(
    [res.metadata.files[0].status, res.metadata.files[0].additions, res.metadata.files[0].deletions],
    ["deleted", 0, 2]
  )
  sftp.file("/proj/u.ts", "u\n")
  await t.patch.execute({ patchText: ["--- a/u.ts", "+++ /dev/null", "@@ -1 +0,0 @@", "-u", ""].join("\n") }, CALL)
  assert.equal(sftp.nodes.has("/proj/u.ts"), false, "unified +++ /dev/null deletes too")
})

await check("patch: updating a non-UTF-8 file is refused; CRLF files stay CRLF", async () => {
  const sftp = new FakeSftp()
  sftp.file("/proj/l1.txt", Buffer.from([0x61, 0xe9, 0x0a]))
  sftp.file("/proj/w.txt", "one\r\ntwo\r\n")
  const t = toolCtx(sftp)
  await assert.rejects(
    t.patch.execute({ patchText: P("*** Update File: l1.txt", "@@", "-aé", "+b") }, CALL),
    /not valid UTF-8/
  )
  await t.patch.execute({ patchText: P("*** Update File: w.txt", "@@", " one", "-two", "+2", "+3") }, CALL)
  assert.equal(sftp.text("/proj/w.txt"), "one\r\n2\r\n3\r\n")
})

await check("patch: unified diff rename moves the file", async () => {
  const sftp = new FakeSftp({ posixRename: true })
  sftp.file("/proj/old.ts", "x\n")
  const t = toolCtx(sftp)
  const res = await t.patch.execute(
    { patchText: ["--- a/old.ts", "+++ b/new.ts", "@@ -1 +1 @@", "-x", "+y", ""].join("\n") },
    CALL
  )
  assert.equal(sftp.text("/proj/new.ts"), "y\n")
  assert.equal(sftp.nodes.has("/proj/old.ts"), false)
  assert.equal(res.content, "Success. Updated the following files:\nM new.ts")
})

/* -------------------------------------------------------------------------- */
/* read                                                                       */
/* -------------------------------------------------------------------------- */

await check("read: UTF-16LE with BOM is decoded, not rejected as binary", async () => {
  const sftp = new FakeSftp()
  sftp.file("/proj/u16.txt", Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("héllo\r\nwörld\r\n", "utf16le")]))
  const t = toolCtx(sftp)
  const res = await t.read.execute({ path: "u16.txt" }, CALL)
  assert.equal(res.content, "Read file /proj/u16.txt, lines 1-2\n1: héllo\n2: wörld")
})

await check("read: a PNG is returned as a Tool.FileContent attachment", async () => {
  const sftp = new FakeSftp()
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 1, 2, 3])
  sftp.file("/proj/img.png", png)
  const t = toolCtx(sftp)
  const res = await t.read.execute({ path: "img.png" }, CALL)
  const uri = `data:image/png;base64,${png.toString("base64")}`
  assert.deepEqual(res.content, [
    { type: "text", text: "Image read successfully" },
    { type: "file", uri, mime: "image/png", name: "/proj/img.png" },
  ])
  assert.deepEqual(res.output, { type: "media", mime: "image/png", name: "img.png", uri })
  sftp.file("/proj/doc.pdf", "%PDF-1.7\n...")
  const pdf = await t.read.execute({ path: "doc.pdf" }, CALL)
  assert.equal((pdf.content as any)[0].text, "PDF read successfully")
  sftp.file("/proj/fake.png", "not really an image\n")
  await assert.rejects(t.read.execute({ path: "fake.png" }, CALL), /Cannot read binary file/)
})

await check("read: negative offset reads the tail; limit 0 and skill:// are clear errors", async () => {
  const sftp = new FakeSftp()
  sftp.file("/proj/log.txt", Array.from({ length: 10 }, (_, i) => `l${i + 1}`).join("\n") + "\n")
  const t = toolCtx(sftp)
  const tail = await t.read.execute({ path: "log.txt", offset: -3 }, CALL)
  assert.equal(tail.content, "Read file /proj/log.txt, lines 8-10\n8: l8\n9: l9\n10: l10")
  const page = await t.read.execute({ path: "log.txt", offset: -5, limit: 2 }, CALL)
  assert.equal(page.content, "Read file /proj/log.txt, lines 6-7\n6: l6\n7: l7\n[Output truncated. Continue reading with offset: 8]")
  await assert.rejects(t.read.execute({ path: "log.txt", limit: 0 }, CALL), /Limit must be a positive integer/)
  await assert.rejects(t.read.execute({ path: "skill://x/SKILL.md" }, CALL), /OpenCode skill file/)
  await assert.rejects(t.read.execute({ path: "log.txt", offset: 11 }, CALL), /Offset 11 is out of range \(file has 10 lines\)/)
})

await check("read: directory listing — directories first, native header and output", async () => {
  const sftp = new FakeSftp()
  sftp.file("/proj/b.txt", "b")
  sftp.file("/proj/a.txt", "a")
  sftp.file("/proj/zdir/x", "x")
  sftp.nodes.set("/proj/pipe", { type: "fifo" })
  const t = toolCtx(sftp)
  const res = await t.read.execute({ path: "." }, CALL)
  assert.equal(res.content, "Read directory /proj, entries 1-3\nzdir/\na.txt\nb.txt")
  assert.deepEqual(res.output, { type: "directory", entries: ["zdir/", "a.txt", "b.txt"] })
  const paged = await t.read.execute({ path: ".", limit: 1, offset: 2 }, CALL)
  assert.equal(paged.content, "Read directory /proj, entries 2-2\na.txt\n[Output truncated. Continue reading with offset: 3]")
})

/* -------------------------------------------------------------------------- */
/* glob / grep parameters                                                     */
/* -------------------------------------------------------------------------- */

await check("glob: hidden files are skipped by default; hidden and limit are honoured", async () => {
  const sftp = new FakeSftp()
  sftp.file("/proj/a.ts", "a")
  sftp.file("/proj/.hidden.ts", "h")
  sftp.file("/proj/.cfg/c.ts", "c")
  const t = toolCtx(sftp)
  const plain = await t.glob.execute({ pattern: "**/*.ts" }, CALL)
  assert.deepEqual(plain.output, [{ path: "a.ts", type: "file" }])
  const all = await t.glob.execute({ pattern: "**/*.ts", hidden: true }, CALL)
  assert.deepEqual((all.output as any[]).map((e: any) => e.path).sort(), [".cfg/c.ts", ".hidden.ts", "a.ts"])
  const one = await t.glob.execute({ pattern: "**/*.ts", hidden: true, limit: 1 }, CALL)
  assert.equal((one.output as any[]).length, 1)
  assert.equal(one.metadata.truncated, true)
  await assert.rejects(t.glob.execute({ pattern: "*.ts", limit: 0 }, CALL), /"limit" must be a positive integer/)
})

await check("grep: limit caps the matches", async () => {
  const sftp = new FakeSftp()
  sftp.file("/proj/g.txt", "hit\nhit\nhit\n")
  const t = toolCtx(sftp)
  const res = await t.grep.execute({ pattern: "hit", limit: 2 }, CALL)
  assert.equal(res.metadata.matches, 2)
  assert.equal(res.metadata.truncated, true)
})

await check("schemas: path is the native name, filePath an accepted alias", async () => {
  const t = toolCtx(new FakeSftp())
  for (const tool of [t.read, t.write, t.edit]) {
    const schema = tool.input as any
    assert.ok(schema.properties.path && schema.properties.filePath, tool.name)
    assert.equal(schema.required.includes("filePath"), false, tool.name)
    assert.equal(schema.required.includes("path"), false, tool.name)
  }
  assert.ok((t.glob.input as any).properties.hidden && (t.glob.input as any).properties.limit)
  assert.ok((t.grep.input as any).properties.limit)
  // Without `codemode: false` a plugin tool is only reachable through Code Mode's `execute`.
  for (const tool of [t.read, t.write, t.edit, t.patch, t.glob, t.grep]) assert.equal(tool.options?.codemode, false, tool.name)
})

console.log(`\n${pass} passed, ${failures.length} failed`)
if (failures.length > 0) process.exit(1)
