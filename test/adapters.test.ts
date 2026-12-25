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

import { installPlan } from "../adapters/images.ts";
const entry = (name: string, id = "1", mode = "100644") =>
  mode + " blob " + id.repeat(40) + "\t" + name + "\0";
test("installation uses only regular, reviewed inputs and ignores product edits", () => {
  const base = entry("package.json") + entry("package-lock.json", "2");
  const plan = (tree: string, body = "{}") =>
    installPlan(standard, tree, (sha) =>
      Buffer.from(sha.startsWith("1") ? body : sha),
    );
  const p = plan(base);
  assert.match(p.recipe, /npm ci --ignore-scripts/);
  assert.deepEqual([...p.inputs.keys()], ["package.json", "package-lock.json"]);
  assert.equal(
    plan(base + entry(".npmrc") + entry("Dockerfile") + entry("app.ts")).digest,
    p.digest,
  );
  assert.notEqual(plan(base, '{"version":"2"}').digest, p.digest);
  assert.throws(() =>
    plan(entry("package.json") + entry("package-lock.json", "2", "120000")),
  );
  assert.throws(() => plan(base + entry("pnpm-workspace.yaml")));
  assert.throws(() => plan(entry("package.json")));
  const pnpm = (v: string) =>
    installPlan(
      { ...standard, verification: "pnpm-test" },
      entry("package.json") + entry("pnpm-lock.yaml"),
      () => Buffer.from(JSON.stringify({ packageManager: v })),
    );
  assert.match(pnpm("pnpm@10.1.0").recipe, /--frozen-lockfile/);
  assert.throws(() => pnpm("pnpm@10.1.0 && run"));
  const python = {
    ...standard,
    adapter: "python",
    verification: "unittest",
  } as const;
  assert.equal(installPlan(python, "", () => Buffer.alloc(0)).inputs.size, 0);
  assert.match(
    installPlan(python, "", () => Buffer.alloc(0)).recipe,
    /install -y --no-install-recommends git\b/,
  );
  assert.match(
    installPlan(python, entry("requirements.txt"), () =>
      Buffer.from("example==1"),
    ).recipe,
    /--only-binary=:all:/,
  );
});
