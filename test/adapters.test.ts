import test from "node:test";
import assert from "node:assert/strict";
import { suite, standardEvidence, receipt } from "../adapters/execution.ts";
import { spec, type Entry } from "../src/registry.ts";
const standard: Entry = {
  repository: "richard-berg/example",
  folder: "example",
  adapter: "typescript",
  verification: "npm-test",
  mode: "observe",
  branch: "main",
  automaticDelivery: false,
  guidance: [],
  watch: [],
  focus: "Verify changes",
  minimumTests: 0,
  checks: [],
  board: 0,
};
test("worker suites use fixed argument arrays and require recorded success", () => {
  assert.deepEqual(suite(standard), ["npm", "run", "test"]);
  assert.deepEqual(suite({ ...standard, verification: "pnpm-verify" }), [
    "pnpm",
    "run",
    "verify",
  ]);
  assert.equal(standardEvidence(standard, "PASS"), undefined);
  assert.ok(standardEvidence(standard, "PASS\n" + receipt(standard)));
  assert.deepEqual(suite(spec("tactus")), ["pnpm", "verify"]);
  assert.deepEqual(suite(spec("honest-onions")), ["pnpm", "verify", "--all"]);
  const py = {
    ...standard,
    adapter: "python",
    verification: "pytest",
    minimumTests: 2,
  } as const;
  assert.deepEqual(suite(py), ["python", "-m", "pytest"]);
  assert.ok(standardEvidence(py, "=== 2 passed in 1s ==="));
  for (const log of [
    "1 passed",
    "2 passed, 1 skipped",
    "3 passed, 1 failed",
    "0 passed",
  ])
    assert.equal(standardEvidence(py, log), undefined);
});
