import test from "node:test";
import { assertBootstrapRoots } from "../src/projects.ts";
import assert from "node:assert/strict";
import { Queue } from "../src/state.ts";
import { projects, checkTask, type Task, type Project } from "../src/policy.ts";
import { sample, summary, kind } from "../src/report.ts";
import { deferInfrastructure, wakeRetries } from "../src/preflight.ts";
import { guestUnavailable } from "../src/linux.ts";
import {
  requestExtension,
  finishExtension,
  expanded,
} from "../src/extension.ts";
import { backlog } from "../src/reserve.ts";
const base = "a".repeat(40);
const acceptance =
  "Verify that a specific documented and previously untested input produces the expected output through the public API.";
const project = "honest-onions";
const t: Task = {
  id: "assigned-honest-onions-core-expand",
  base,
  project,
  kind: "build",
  priority: 6,
  objective: acceptance,
  paths: [
    "packages/engines/src/core/expand.ts",
    "packages/engines/test/contract-core-expand.test.ts",
  ],
  publish: true,
  regression: true,
};
function db() {
  const q = new Queue(":memory:");
  q.add(t);
  return q;
}
function attach(q: Queue, stage: string) {
  q.db
    .prepare(
      "INSERT INTO deliveries(root,project,job,stage,attempt,digest,branch,updated) VALUES(?,?,?,?,1,?,?,?)",
    )
    .run(
      t.id,
      project,
      t.id,
      stage,
      stage === "repair" ? "digest" : null,
      "branch",
      Date.now(),
    );
}
test("independent scope decision is digest-bound and only permits one ordinary sibling", () => {
  const q = db();
  attach(q, "repair");
  const file = "packages/engines/src/lint/index.ts";
  assert.throws(() => expanded(t, "apps/api/src/routes/cooks.ts"));
  assert.throws(() =>
    expanded(expanded(t, file), "packages/engines/src/scale/index.ts"),
  );
  assert.throws(() => expanded({ ...t, manual: true }, file));
  assert.equal(
    requestExtension(
      q,
      t,
      "architecture review: ADJACENT " + file + "\n" + acceptance,
      "digest",
      "patch",
    ),
    true,
  );
  const plan = JSON.parse(
    String(
      q.db.prepare("SELECT task FROM jobs WHERE id LIKE 'scope-%'").get()!.task,
    ),
  );
  assert.equal(
    q.db.prepare("SELECT stage FROM deliveries").get()!.stage,
    "scope",
  );
  finishExtension(q, plan, "APPROVE\n" + acceptance);
  assert.equal(
    q.db.prepare("SELECT stage FROM deliveries").get()!.stage,
    "repair",
  );
  assert.equal(
    JSON.parse(
      String(
        q.db
          .prepare("SELECT value FROM controls WHERE name=?")
          .get("extension:" + t.id)!.value,
      ),
    ).file,
    file,
  );
  q.db.close();
});
test("scope assessment never overrides a changed delivery", () => {
  const q = db();
  attach(q, "repair");
  requestExtension(
    q,
    t,
    "ADJACENT packages/engines/src/lint/index.ts",
    "digest",
    "patch",
  );
  const plan = JSON.parse(
    String(
      q.db.prepare("SELECT task FROM jobs WHERE id LIKE 'scope-%'").get()!.task,
    ),
  );
  q.db.exec("UPDATE deliveries SET digest='changed'");
  finishExtension(q, plan, "APPROVE\n" + acceptance);
  assert.equal(
    q.db.prepare("SELECT 1 FROM controls WHERE name LIKE 'extension:%'").get(),
    undefined,
  );
  q.db.close();
});
test("old contract refreshes and their scope reviews cannot inherit new maintenance permission", () => {
  const q = new Queue(":memory:");
  const refresh = {
    ...t,
    id: "refresh-old",
    lineage: "contract-honest-onions-core-expand",
  };
  q.add(refresh);
  q.db
    .prepare(
      "INSERT INTO deliveries(root,project,job,stage,branch,updated) VALUES(?,?,?,'scope','branch',1)",
    )
    .run(refresh.lineage, project, refresh.id);
  q.db
    .prepare("INSERT INTO controls VALUES('scope-old',?)")
    .run(JSON.stringify({ job: refresh.id }));
  q.add({
    id: "scope-old",
    project,
    base,
    kind: "audit",
    planning: true,
    objective: "Check scope",
    paths: [],
    priority: 0,
  });
  q.recover(Date.now());
  assert.deepEqual(
    q.status().map((r) => r.status),
    ["held", "held"],
  );
  assert.equal(
    q.db.prepare("SELECT stage FROM deliveries").get()?.stage,
    "held",
  );
  q.db.close();
});

test("prelaunch equipment failures retry with fresh worktrees and no extra repair charge", () => {
  const q = db();
  attach(q, "repairing");
  let job = t;
  for (let i = 0; i < 2; i++) {
    q.db
      .prepare("UPDATE jobs SET status='held',reason=? WHERE id=?")
      .run(guestUnavailable, job.id);
    assert.equal(deferInfrastructure(q, job, guestUnavailable), true);
    assert.equal(backlog(q), 0);
    wakeRetries(q, Date.now() + 600000);
    assert.equal(backlog(q), 1);
    const next = JSON.parse(
      String(
        q.db.prepare("SELECT task FROM jobs WHERE status='queued'").get()!.task,
      ),
    );
    assert.notEqual(job.id, next.id);
    job = next;
    assert.equal(
      q.db.prepare("SELECT attempt FROM deliveries").get()!.attempt,
      1,
    );
  }
  assert.equal(
    deferInfrastructure(q, job, "Command failed: docker info"),
    false,
  );
  assert.equal(
    q.db.prepare("SELECT attempt FROM deliveries").get()!.attempt,
    0,
  );
  q.db.close();
});
test("idle alert deduplicates across polls and reports separate test and product outcomes", () => {
  const q = new Queue(":memory:"),
    now = Date.now();
  for (const m of [0, 14, 15, 30]) sample(q, now + m * 60000);
  assert.equal(q.db.prepare("SELECT count(*) n FROM notices").get()!.n, 1);
  assert.equal(summary(q, now + 1800000).idleMinutes, 30);
  q.add(t);
  q.db.exec("UPDATE jobs SET status='running'");
  sample(q, now + 1860000);
  assert.equal(summary(q, now + 1860000).idleMinutes, 0);
  assert.equal(kind(["test_example.py"]), "tests");
  assert.equal(kind(["test_example.py", "product.py"]), "product");
  assert.equal(kind(["docs/x.md"]), "docs");
  q.db.close();
});
test("issue 49 exact root assertion is expanded only for the required command", () => {
  const before =
    "expect(found.sort()).toEqual(['instrument.ts', 'main.ts', 'worker.ts']);";
  const after = before.replace("[", "['bin/db-bootstrap.ts', ");
  assertBootstrapRoots(before, after);
  assertBootstrapRoots(
    before,
    after.replace("[", "[\n   ").replace("]", ",\n]"),
  );
  assert.throws(() => assertBootstrapRoots(before, before));
  assert.throws(() =>
    assertBootstrapRoots(before, after.replace("worker.ts", "other.ts")),
  );
  assert.throws(() => assertBootstrapRoots(before, after + "\n// ignore"));
});
test("the morning report preserves repeated claims and rejects duplicate CI counting", () => {
  const q = db();
  for (const phase of ["running", "held", "queued", "running", "model"])
    q.record(t.id, phase);
  q.event(t.id, "CI green");
  q.event(t.id, "Merged reviewed patch abc");
  const s = summary(q);
  assert.equal(s.buildClaims, 2);
  assert.equal(s.modelStarts, 1);
  assert.equal(s.ciGreen, 1);
  assert.equal(s.ciResolved, 1);
  q.db.close();
});
