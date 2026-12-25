import test from "node:test";
import assert from "node:assert/strict";
import { checkTask, creates, localOnly, type Task } from "../src/policy.ts";
import { risk, panel } from "../src/risk.ts";
import { schedulePanel, resolvePanel, stopPanel } from "../src/quality.ts";
import { concreteFinding } from "../src/response.ts";
import { onOutcome, flow, repair } from "../src/delivery.ts";
import { restored } from "../src/recovery.ts";
import { assertFixture, checkPythonChanges } from "../src/publisher.ts";
import { Queue } from "../src/state.ts";

const file = "packages/db/src/bootstrap.ts";
const b: Task = {
  id: "db-bootstrap",
  project: "tactus",
  base: "a".repeat(40),
  kind: "build",
  priority: 2,
  objective: "Implement the local database bootstrap",
  paths: [file],
  manual: true,
  create: [file],
  publish: true,
};
test("explicit manifests unlock controlled areas and cannot confer automatic merge authority", () => {
  checkTask(b);
  assert.equal(risk(b), "R3");
  assert.equal(creates(b, file), true);
  assert.deepEqual(panel(b), ["challenge", "architecture", "security"]);
  const { manual, create, ...ordinary } = b;
  assert.throws(() => checkTask(ordinary));
  assert.throws(() => checkTask({ ...ordinary, create: create! }));
  assert.throws(() => checkTask({ ...b, create: ["extra.ts"] }));
  assert.throws(() =>
    checkTask({ ...b, brief: { issue: -1, hash: "a".repeat(64) } }),
  );
  assert.throws(() =>
    checkTask({ ...b, objective: "Require production credentials" }),
  );
  for (const p of [
    "packages/db/src/../oops.ts",
    "packages/db/migrations/001.sql",
    "docs/research/x.md",
    ".github/CODEOWNERS",
    "infra/modules/foo/con.tf",
    "apps/api/src/foo.ts:ads",
    "deploy/compose/.env",
    "scripts/verify.ts",
  ]) {
    assert.throws(() => checkTask({ ...b, paths: [p], create: [p] }), p);
  }
});
test("privileged proposals stay local, including on retry", () => {
  for (const p of [
    "infra/modules/cloudflare-zone/main.tf",
    "deploy/compose/compose.yaml",
    "packages/db/src/roles.test.ts",
    "package.json",
    ".github/workflows/ci.yml",
    "scripts/infra-check.ts",
  ]) {
    const { publish, ...rest } = b;
    const t = { ...rest, paths: [p], create: [] };
    checkTask(t);
    assert.equal(localOnly(t), true);
    assert.equal(risk(t), "R3");
    assert.throws(() => checkTask({ ...t, publish: true }));
  }
});
test("historical approval is bound to its project and cannot rewrite a board issue", () => {
  const { manual, create, publish, ...other } = b;
  const t: Task = {
    ...other,
    id: "pilot",
    paths: ["packages/synthetic/src/validate.ts"],
    kind: "build",
  };
  const g = { id: t.id, project: t.project, hash: "0".repeat(64) };
  assert.equal(restored(t, g).publish, true);
  assert.throws(() => restored(t, { ...g, project: "cantori-attendance" }));
  assert.throws(() =>
    restored(
      { ...t, boardDigest: g.hash },
      { ...g, extension: "change the task" },
    ),
  );
  assert.throws(() => restored(t, { ...g, supersededBy: "other" }));
});
test("only exact legacy test helper replacements qualify", () => {
  const before =
    "    async def run_function(self, name: str, **kwargs) -> None:";
  const change =
    "-" + before + "\n+" + before.replace("None:", "func.HttpResponse | None:");
  assertFixture("response", change);
  assert.throws(() =>
    assertFixture("response", change + "\n-    self.assertTrue(result)"),
  );
  assert.throws(() => assertFixture("cursor", change));
  assert.throws(() => checkPythonChanges("3\t1\ttest_other.py", "cursor"));
  assert.throws(() => checkPythonChanges("3\t2\ttest_end_to_end.py", "cursor"));
});
function setup() {
  const q = new Queue(":memory:");
  q.add(b);
  q.db.prepare("UPDATE jobs SET status='review' WHERE id=?").run(b.id);
  onOutcome(q, b, "review", "patch", undefined, true);
  schedulePanel(q, b);
  q.add({ ...b, id: b.id + "-review", kind: "review", parent: b.id });
  return q;
}
function result(q: Queue, role: string, decision: string) {
  q.db
    .prepare("INSERT INTO panel_results VALUES(?,?,?,?,?)")
    .run(role, b.id, role, decision, "Test the specific rollback path");
  resolvePanel(q, b.id);
}
test("specialists wait for all checks before requesting a scoped repair", () => {
  const q = setup();
  result(q, "architecture", "repair");
  result(q, "challenge", "complete");
  assert.equal(flow(q, b)?.stage, "review");
  result(q, "security", "complete");
  const f = flow(q, b)!;
  assert.equal(f.stage, "repair");
  assert.match(f.feedback!, /rollback/);
  assert.equal(
    q.status().find((x) => x.id === b.id + "-review")?.status,
    "held",
  );
  repair(q, b, f, f.feedback!, "patch");
  const next = JSON.parse(
    String(
      q.db.prepare("SELECT task FROM jobs WHERE id LIKE ?").get("%-fix-%")
        ?.task,
    ),
  );
  assert.equal(next.manual, true);
  assert.deepEqual(next.paths, b.paths);
  assert.equal(flow(q, next)?.attempt, 1);
  q.db.close();
});
test("operator objections and shared budget exhaustion both prevent further repairs", () => {
  for (const veto of [true, false]) {
    const q = setup();
    if (veto) stopPanel(q, b.id);
    else q.db.exec("UPDATE deliveries SET attempt=2");
    result(q, "architecture", "repair");
    result(q, "challenge", "complete");
    result(q, "security", "complete");
    assert.equal(flow(q, b)?.stage, "held");
    q.db.close();
  }
});
test("a failed test or ambiguous finding cannot request automatic repair", () => {
  const t: Task = { ...b, kind: "audit", specialist: "architecture" };
  const a = {
    verdict: "changes",
    disposition: "repair",
    report: "Concrete defect at line 42. Fix the null input and add a test.",
    edits: [],
  };
  assert.equal(concreteFinding(t, a), true);
  assert.equal(concreteFinding({ ...t, specialist: "challenge" }, a), false);
  assert.equal(concreteFinding(t, { ...a, verdict: "blocked" }), false);
  assert.equal(concreteFinding(t, { ...a, disposition: "operator" }), false);
});
