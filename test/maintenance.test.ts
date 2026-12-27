import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Queue } from "../src/state.ts";
import { spec, validateConfig, projects } from "../src/registry.ts";
import { acceptReserve, nextReserve } from "../src/reserve.ts";
import { snapshot } from "../src/dashboard.ts";
import { dispatch } from "../src/dispatch.ts";
import { reconcile } from "../src/reconcile.ts";
import { advance, eligible, flow, poll } from "../src/delivery.ts";
import { wakeRetries } from "../src/preflight.ts";
import type { Task } from "../src/policy.ts";

const project = "tactus",
  now = Date.parse("2026-12-26T12:00:00Z");
const original = spec(project);
const scan: Task = {
  id: "reserve-scan",
  project,
  base: "a".repeat(40),
  paths: [],
  objective: "Inspect implementation",
  kind: "audit",
  planning: true,
  priority: 6,
};
const old: Task = {
  id: "maintenance-old",
  project,
  base: scan.base,
  paths: [],
  objective: "Improve test coverage",
  kind: "build",
  work: "maintenance",
  publish: true,
  priority: 0,
};
const approved: Task = {
  id: "board-tactus-42",
  project,
  base: scan.base,
  paths: [],
  issue: 42,
  objective: "Implement approved work",
  kind: "build",
  work: "issue",
  boardDigest: "b".repeat(64),
  priority: 5,
};
const m = {
  owner: "one",
  at: now,
  windows: [
    { windowDurationMins: 10080, usedPercent: 2, resetsAt: now / 1000 + 10000 },
  ],
};
const readings = [{ lane: "premium-1" as const, m }];
const proposal = {
  benefit: {
    behavior: "test-coverage",
    users: "Users of the product",
    workflow: "Inspect the selected data.",
    audience: "intended",
    observed: "The result loses a selected entry.",
    contract: "The specification requires every selected entry.",
    evidence: "Select two entries and inspect the output.",
    gain: "Retain all selected data.",
    loss: null,
    intent: "regression",
    sensitive: false,
    risk: "Incorrect results are possible.",
    alternatives: "Use a different selector.",
    recommendation: "Restore the documented behavior.",
  },
  mode: "test",
  title: "Check event list filter",
  source: "index.ts",
  line: 3,
  dependsOn: null,
  decision: null,
  acceptance:
    "An empty filter must show every permitted event in the original order.",
};
const tree = "100644 blob " + scan.base + "\tindex.ts\0";
test.beforeEach(() => {
  projects[project] = { ...original, maintenance: "off" };
});
test.afterEach(() => {
  projects[project] = original;
});

test("omission denies proactive work on existing registrations without changing approved delivery", () => {
  delete spec(project).maintenance;
  const q = new Queue(":memory:");
  assert.equal(nextReserve(q, project), undefined);
  assert.equal(acceptReserve(q, scan, JSON.stringify([proposal]), tree), 0);
  q.connect("premium-1", m, now);
  for (const id of ["reserve-stale", "strategy-stale"])
    q.add({ ...scan, id, priority: 0 });
  q.add({
    id: "watch-stale",
    kind: "audit",
    project,
    base: scan.base,
    paths: [],
    objective: "Watch",
    priority: 0,
  });
  q.add(old);
  q.add(approved);
  assert.deepEqual(
    q
      .preview(now)
      .filter((r) => !r.wait)
      .map((r) => r.task.id),
    [approved.id],
  );
  assert.equal(q.route(readings, now)?.task.id, approved.id);
  const p = snapshot(q).projects.find((p) => p.name === project)!;
  assert.equal(p.maintenance, "off");
  assert.equal(p.automaticDelivery, original.automaticDelivery);
  q.db.close();
});

test("the six managed combinations separate scanning from approved publication and never build from an unconfirmed proposal", () => {
  for (const maintenance of ["off", "report", "automatic"] as const)
    for (const automaticDelivery of [true, false]) {
      projects[project] = validateConfig(project, {
        ...original,
        maintenance,
        automaticDelivery,
      });
      const q = new Queue(":memory:");
      assert.equal(
        nextReserve(q, project),
        maintenance === "off" ? undefined : 0,
      );
      acceptReserve(q, scan, JSON.stringify([proposal]), tree);
      assert.equal(q.db.prepare("SELECT count(*) n FROM jobs").get()?.n, 0);
      assert.equal(
        q.db
          .prepare(
            "SELECT count(*) n FROM proposals WHERE state='awaiting issue'",
          )
          .get()?.n,
        maintenance === "off" ? 0 : 1,
      );
      q.add(approved);
      q.add(old);
      q.db.exec(
        "INSERT INTO deliveries(root,project,job,stage,branch,updated) SELECT id,project,id,'publish',id,1 FROM jobs",
      );
      assert.equal(
        eligible(q, approved, flow(q, approved)!),
        automaticDelivery,
      );
      assert.equal(eligible(q, old, flow(q, old)!), false);
      q.db.close();
    }
  for (const maintenance of [null, 1, true, "yes", "Automatic", {}])
    assert.throws(() => validateConfig(project, { ...original, maintenance }));
});

test("downgrade on restart holds old builds, reviews, scans and delayed retries once and preserves PR evidence", () => {
  const file = join(
    mkdtempSync(join(tmpdir(), "maintenance-")),
    "queue.sqlite",
  );
  projects[project] = { ...original, maintenance: "automatic" };
  let q = new Queue(file);
  for (const t of [
    old,
    scan,
    { ...old, id: "retry-old" },
    { ...old, id: "review-subject", paths: ["file.ts"], create: [] },
    approved,
  ])
    q.add(t);
  q.recordLocal(
    { ...old, id: "review-subject", paths: ["file.ts"], create: [] },
    "verified",
  );
  q.db.exec(`UPDATE jobs SET status='waiting' WHERE id='retry-old';
    INSERT INTO controls VALUES('after:retry-old','1');
    INSERT INTO deliveries(root,project,job,stage,branch,updated,pr,head,digest)
    VALUES('root','tactus','maintenance-old','ci','keep',1,17,'head','digest');`);
  q.db.close();
  projects[project] = { ...original, maintenance: "off" };
  for (let i = 0; i < 2; i++) {
    q = new Queue(file);
    wakeRetries(q, now);
    q.recover(now);
    assert.deepEqual(
      q
        .status()
        .filter((j) => j.status !== "held")
        .map((j) => j.id),
      [approved.id],
    );
    const f = flow(q, old)!;
    assert.deepEqual(
      [f.stage, f.pr, f.head, f.digest],
      ["held", 17, "head", "digest"],
    );
    assert.equal(
      q.db
        .prepare("SELECT count(*) n FROM history WHERE job=? AND phase='held'")
        .get(old.id)?.n,
      1,
    );
    q.db.close();
  }
});

test("explicit work, required reviews and repairs remain eligible while unsolicited work stays off", () => {
  const q = new Queue(":memory:");
  q.connect("premium-1", m, now);
  const job = { ...approved, paths: ["src/index.ts"], create: [] };
  q.add(job);
  q.recordLocal(job, "verified");
  q.add({ ...approved, id: "repair", priority: 0 });
  q.add({ ...scan, id: "plan-events", proposal: "events" });
  q.add({ ...scan, id: "scope-approved" });
  q.add({ ...old, id: "old-maintenance" });
  q.add({
    id: "contract-tactus-core",
    project,
    base: scan.base,
    kind: "audit",
    paths: [],
    objective: "Old contract",
    priority: 0,
  });
  q.recover(now);
  assert.deepEqual(
    q
      .preview(now)
      .filter((r) => !r.wait)
      .map((r) => r.task.id)
      .sort(),
    [job.id + "-review", "plan-events", "repair", "scope-approved"],
  );
  q.db.close();
});
test("directed, observing and paused projects reject proactive work despite an opt-in", () => {
  for (const condition of ["directed", "observe", "paused"]) {
    projects[project] = { ...original, maintenance: "automatic" };
    const q = new Queue(":memory:");
    q.connect("premium-1", m, now);
    q.add(scan);
    if (condition === "directed") spec(project).autonomy = "directed";
    if (condition === "observe") spec(project).mode = "observe";
    if (condition === "paused")
      q.db.prepare("INSERT INTO paused_projects VALUES(?)").run(project);
    assert.equal(nextReserve(q, project), undefined);
    assert.equal(q.route(readings, now), undefined);
    assert.equal(acceptReserve(q, scan, JSON.stringify([proposal]), tree), 0);
    assert.equal(q.db.prepare("SELECT count(*) n FROM proposals").get()?.n, 0);
    q.db.close();
  }
});

test("a disabled queue spends no worker turns, quota probes or image checks on maintenance", async () => {
  const q = new Queue(":memory:");
  q.connect("premium-1", m, now);
  q.add(scan);
  q.add(old);
  const unexpected = (): never => assert.fail("Unexpected maintenance work");
  await dispatch(q, {
    clock: () => now,
    deadline: now + 1,
    limit: 1,
    stopped: () => false,
    read: unexpected,
    imageReady: unexpected,
    execute: unexpected,
  });
  assert.equal(q.status().filter((r) => r.status === "held").length, 2);
  await assert.rejects(q.reverify(old.id, unexpected), /maintenance/);
  q.db.close();
});

test("policy holds precede integration, refresh, PR polling and repairs without disturbing pending writes", async () => {
  const q = new Queue(":memory:");
  const pending = ["draft", "publish", "ci", "repair", "refresh", "image-wait"];
  const stages = [
    ...pending,
    "merging",
    "publishing",
    "replaying",
    "merged",
    "closed",
    "local",
  ];
  for (const stage of stages) {
    const id = "old-" + stage;
    q.add({ ...old, id });
    q.db.prepare("UPDATE jobs SET status='ready' WHERE id=?").run(id);
    q.db
      .prepare(
        "INSERT INTO deliveries(root,project,job,stage,branch,updated,digest,head,pr) VALUES(?,?,?,?,?,?,'digest','head',44)",
      )
      .run(id, project, id, stage, id, Date.now());
  }
  await reconcile(q, () => true);
  advance(q, () => true, Infinity, true);
  for (const stage of stages) {
    const t = { ...old, id: "old-" + stage };
    const f = flow(q, t)!;
    assert.equal(f.stage, pending.includes(stage) ? "held" : stage);
    if (pending.includes(stage))
      poll(
        q,
        t,
        f,
        () => true,
        () => assert.fail("No external activity"),
      );
  }
  assert.match(
    String(
      snapshot(q).deliveryQueue.find((r) => r.change === "old-ci")?.blocker,
    ),
    /maintenance/,
  );
  q.db.close();
});
