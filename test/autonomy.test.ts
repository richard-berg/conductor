import test from "node:test";
import { assertBootstrapRoots } from "../src/projects.ts";
import assert from "node:assert/strict";
import { Queue } from "../src/state.ts";
import { projects, checkTask, type Task, type Project } from "../src/policy.ts";
import { sample, summary, kind } from "../src/report.ts";
import { deferInfrastructure, wakeRetries } from "../src/preflight.ts";
import {
  requestExtension,
  finishExtension,
  expanded,
} from "../src/extension.ts";
import {
  acceptReserve,
  portfolio,
  contract,
  backlog,
  target,
} from "../src/reserve.ts";
const base = "a".repeat(40);
const acceptance =
  "Verify that a specific documented and previously untested input produces the expected output through the public API.";
const project = "honest-onions";
const area = portfolio(project).find((a) => a.key === "core-expand")!;
const t = contract(project, base, area, "fix", acceptance);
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
test("all catalog paths are checked, with no additions to privileged scope", () => {
  for (const p of Object.keys(projects) as Project[])
    for (const a of portfolio(p)) {
      checkTask(contract(p, base, a, "test", acceptance));
      if (a.coverageOnly)
        assert.throws(() => contract(p, base, a, "fix", acceptance));
      else checkTask(contract(p, base, a, "fix", acceptance));
    }
  assert.throws(() =>
    contract(project, base, area, "fix", acceptance + " credentials"),
  );
  assert.throws(() =>
    checkTask({
      ...t,
      project: "tactus",
      issue: -1,

      paths: [
        "packages/synthetic/src/calendar.ts",
        "packages/synthetic/src/calendar-boundary.test.ts",
      ],
    }),
  );
});
test("planner cannot smuggle paths, duplicate an area, schedule dependencies or overfill the reserve", () => {
  const q = db(),
    p: Task = {
      ...t,
      kind: "audit",
      planning: true,
      id: "reserve-plan",
      paths: [],
    };
  const choices = portfolio(project);
  q.db
    .prepare("INSERT INTO controls VALUES(?,?)")
    .run("menu:" + p.id, JSON.stringify(choices.map((a) => a.key)));
  const item = {
    key: "core-graph",
    mode: "test",
    dependsOn: null,
    decision: null,
    acceptance,
    paths: [".github/workflows/change.yml"],
  };
  assert.equal(
    acceptReserve(
      q,
      p,
      JSON.stringify([
        item,
        item,
        { ...item, key: "core-order", dependsOn: "x" },
        { ...item, key: "core-expand" },
        { ...item, key: "core-merge", decision: "operator" },
        { ...item, key: "auth" },
      ]),
    ),
    1,
  );
  assert.doesNotMatch(
    JSON.stringify(q.db.prepare("SELECT task FROM jobs").all()),
    /workflows/,
  );
  for (let i = 0; i < target - 3; i++) q.add({ ...t, id: "queued-" + i });
  assert.equal(
    acceptReserve(
      q,
      p,
      JSON.stringify(choices.slice(-3).map((x) => ({ ...item, key: x.key }))),
    ),
    1,
  );
  assert.equal(backlog(q), target);
  q.db.close();
});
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
test("prelaunch equipment failures retry with fresh worktrees and no extra repair charge", () => {
  const q = db();
  attach(q, "repairing");
  let job = t;
  for (let i = 0; i < 2; i++) {
    q.db.exec("UPDATE jobs SET status='held'");
    assert.equal(
      deferInfrastructure(
        q,
        job,
        "Command failed: pwsh -File C:\\folder\\validation\\start.ps1",
      ),
      true,
    );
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
