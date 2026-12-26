import { test } from "node:test";
import assert from "node:assert/strict";
import { Queue } from "../src/state.ts";
import { assess, extended, progress } from "../src/repair-budget.ts";
import {
  flow,
  onOutcome,
  revision,
  repair,
  save,
  modelEffort,
} from "../src/delivery.ts";
import { schedulePanel } from "../src/quality.ts";
import { digest } from "../src/publisher.ts";
import type { Task } from "../src/policy.ts";

const path = "packages/synthetic/src/generate.ts";
const build: Task = {
  id: "generate-test",
  kind: "build",
  base: "a".repeat(40),
  project: "tactus",
  priority: 1,
  publish: true,
  paths: [path],
  objective: "Handle duplicate names",
};
const feedback =
  "Reject duplicate names before storing records. Add a regression test.";
const summaries = [
  "Reject duplicate names before storing records. Add a regression test.",
  "Preserve letter case when returning a saved name to avoid data loss.",
  "Check for empty strings before sorting to avoid a crash.",
  "Stop saving on invalid input to avoid a partial change.",
];
function sample(q: Queue, t: Task, i: number, count: number, final = false) {
  const patch =
    "diff --git a/" +
    path +
    " b/" +
    path +
    "\n+++ b/" +
    path +
    "\n@@ -1 +1,4 @@\n+version" +
    i +
    "\n+two\n+three\n+four\n";
  onOutcome(q, t, "review", patch, undefined, true);
  q.db.prepare("UPDATE jobs SET status='review' WHERE id=?").run(t.id);
  q.db
    .prepare("UPDATE deliveries SET head=?,tree=?,pr=7,attempt=?")
    .run(digest("h" + i).slice(0, 40), digest("t" + i).slice(0, 40), i);
  revision(q, t, flow(q, t)!);
  schedulePanel(q, t);
  const findings = JSON.stringify(
    summaries
      .slice(0, count)
      .map((summary, index) => ({ path, line: index + 1, summary })),
  );
  q.db
    .prepare(
      "UPDATE jobs SET status='complete' WHERE json_extract(task,'$.subject')=?",
    )
    .run(t.id);
  for (const row of q.db
    .prepare(
      "SELECT id,json_extract(task,'$.specialist') role FROM jobs WHERE json_extract(task,'$.subject')=?",
    )
    .all(t.id)) {
    const fix = !final && row.role === "architecture";
    q.db
      .prepare("INSERT INTO panel_results VALUES(?,?,?,?,?)")
      .run(row.id!, t.id, row.role!, fix ? "repair" : "complete", feedback);
    if (fix) save(q, "findings:" + row.id, findings);
  }
  if (final) {
    q.add({ ...t, id: t.id + "-review", kind: "review", parent: t.id });
    q.db
      .prepare("UPDATE jobs SET status='held' WHERE id=?")
      .run(t.id + "-review");
    save(q, "findings:" + t.id + "-review", findings);
  }
  return patch;
}
for (const final of [false, true])
  test(
    (final ? "final" : "specialist") +
      " review earns at most two extra checked repairs with progress",
    () => {
      const q = new Queue(":memory:");
      let t = build;
      q.add(t);
      for (let i = 1; i <= 4; i++) {
        const patch = sample(q, t, i, 5 - i, final);
        const granted = assess(q, t.id, feedback, final, () => patch);
        assert.equal(granted, i === 2 || i === 3);
        q.db
          .prepare("UPDATE deliveries SET stage='repair',feedback=?")
          .run(feedback);
        const f = flow(q, t)!;
        assert.equal(extended(q, f, feedback), granted);
        assert.equal(extended(q, { ...f, head: "other" }, feedback), false);
        assert.equal(extended(q, f, "failed CI"), false);
        if (i === 4) save(q, "grant:" + t.id, f.head + ":" + f.digest);
        repair(q, t, f, feedback, patch);
        const next = q.db
          .prepare(
            "SELECT task,stage,attempt FROM deliveries JOIN jobs ON job=id",
          )
          .get()!;
        if (i === 4) {
          assert.equal(next.stage, "held");
          assert.equal(next.attempt, 4);
          break;
        }
        assert.equal(next.stage, "repairing");
        t = JSON.parse(String(next.task));
        assert.equal(modelEffort(q, t), "max");
      }
      q.db.close();
    },
  );
test("missing blind review, protected work and off-diff evidence cannot seed progress", () => {
  for (const reason of [
    "challenge",
    "sensitive",
    "line",
    "pause",
    "no-draft",
  ]) {
    const t =
      reason === "sensitive"
        ? { ...build, objective: "Modify access control" }
        : build;
    const q = new Queue(":memory:");
    q.add(t);
    const patch = sample(q, t, 1, 3);
    if (reason === "challenge")
      q.db.exec("DELETE FROM panel_results WHERE role='challenge'");
    if (reason === "line")
      q.db.exec(
        "UPDATE controls SET value=json_set(value,'$[0].line',200) WHERE name LIKE 'findings:%'",
      );
    if (reason === "pause") save(q, "freeze:" + t.id, "yes");
    if (reason === "no-draft") save(q, "draft:" + t.id, "no");
    assert.equal(
      assess(q, t.id, feedback, false, () => patch),
      false,
    );
    assert.equal(
      q.db.prepare("SELECT 1 FROM controls WHERE name LIKE 'progress:%'").get(),
      undefined,
    );
    q.db.close();
  }
});
test("stalled, recycled, cross-base and oscillating evidence stops recovery", () => {
  const old = {
    source: "architecture",
    base: "a",
    tree: "t",
    patch: "p",
    files: { file: "one" },
    issues: { a: "file", b: "file" },
  };
  const next = {
    ...old,
    tree: "u",
    patch: "q",
    files: { file: "two" },
    issues: { a: "file" },
  };
  assert(progress(next, [old]));
  for (const change of [
    { source: "review" },
    { base: "b" },
    { patch: "p" },
    { tree: "t" },
    { files: old.files },
    { issues: old.issues },
  ])
    assert(!progress({ ...next, ...change }, [old]));
  assert(
    !progress({ ...next, issues: { c: "file" } }, [
      { ...old, issues: { c: "file" } },
      old,
    ]),
  );
});
