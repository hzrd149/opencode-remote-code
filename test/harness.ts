/** Unit checks for the test harness itself (how run-tests.ts folds suite output into its summary). */
import assert from "node:assert/strict"
import { classifySuite } from "./suite-report.ts"

assert.deepEqual(classifySuite("agent", 0, "PASS config\nSKIP real integration (ssh-agent unavailable)\n"), [
  { name: "agent", status: "pass", detail: "" },
  { name: "agent: real integration (ssh-agent unavailable)", status: "skip", detail: "skipped by the suite" },
])
assert.deepEqual(classifySuite("only", 0, "SKIP requires Windows\n"), [
  { name: "only", status: "skip", detail: "SKIP requires Windows" },
])
assert.deepEqual(classifySuite("ok", 0, "PASS a\nPASS b\ntotal: PASS=2 FAIL=0\n"), [
  { name: "ok", status: "pass", detail: "total: PASS=2 FAIL=0" },
])
assert.equal(classifySuite("bad", 1, "PASS a\nFAIL b: boom\n")[0].status, "fail")
assert.equal(classifySuite("bad", 1, "PASS a\nFAIL b: boom\n")[0].detail, "FAIL b: boom")
assert.equal(classifySuite("crash", 1, "")[0].detail, "exit code 1")
// "PASS=0" totals are not a passing check line.
assert.equal(classifySuite("skipped", 0, "SKIP x\nPASS=0 FAIL=0\n")[0].status, "skip")
console.log("PASS suite summary reports SKIP lines as SKIP, never as PASS")
