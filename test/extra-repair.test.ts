import test from "node:test";
import assert from "node:assert/strict";
import { Queue } from "../src/state.ts";
import { authorizeRepair, extraRepair } from "../src/extra-repair.ts";
import {
  modelEffort,
  repair,
  flow,
  buildContext,
  onOutcome,
} from "../src/delivery.ts";
import { digest } from "../src/publisher.ts";
import { codexArgs } from "../src/host.ts";
import type { Task } from "../src/policy.ts";

const task: Task = {
  id: "board-example-1",
  base: "a".repeat(40),
  issue: 1,
  boardDigest: "b".repeat(64),
  work: "issue",
  kind: "build",
  project: "beancount-household",
  paths: ["README.md"],
  create: [],
  objective: "Improve example",
  priority: 1,
};
test("explicit Max follows the authorized builder through reconciliation while reviews stay xhigh", () => {
  const q = new Queue(":memory:");
  const feedback = "architecture review: fix the demonstrated failure";
  q.add(task);
  onOutcome(q, task, "review", "old", undefined, true);
  q.db.exec("UPDATE deliveries SET stage='repair',attempt=2");
  assert.equal(modelEffort(q, task), "max");
  assert.throws(() => authorizeRepair(q, task.id, digest("old"), () => true));
  q.db.prepare("INSERT INTO controls VALUES(?,?)").run(
    "extra-repair:" + task.id,
    JSON.stringify({
      job: task.id,
      hash: digest("old"),
      board: task.boardDigest,
      feedback: digest(feedback),
      effort: "max",
    }),
  );
  const refreshed = { ...task, id: "refresh-example", base: "c".repeat(40) };
  q.add(refreshed);
  q.db
    .prepare("UPDATE deliveries SET job=?,feedback=?,digest=?")
    .run(refreshed.id, feedback, digest("fresh"));
  assert.equal(modelEffort(q, task), "medium");
  assert.equal(modelEffort(q, refreshed), "max");
  assert.equal(extraRepair(q, refreshed, task.id, "different findings"), false);
  assert.equal(
    extraRepair(
      q,
      { ...refreshed, boardDigest: "d".repeat(64) },
      task.id,
      feedback,
    ),
    false,
  );
  const f = flow(q, refreshed)!;
  repair(q, refreshed, f, feedback, "fresh");
  const next: Task = JSON.parse(
    String(
      q.db.prepare("SELECT task FROM jobs ORDER BY rowid DESC LIMIT 1").get()!
        .task,
    ),
  );
  assert.equal(flow(q, next)!.attempt, 3);
  assert.match(buildContext(q, next), /demonstrated failure/);
  assert.equal(extraRepair(q, refreshed, task.id, feedback), false);
  assert.equal(modelEffort(q, next), "max");
  assert.equal(
    modelEffort(q, {
      ...next,
      kind: "audit",
      specialist: "architecture",
      id: "specialist",
      subject: next.id,
    }),
    "xhigh",
  );
  assert.equal(
    modelEffort(q, {
      ...next,
      kind: "review",
      id: next.id + "-review",
      parent: next.id,
    }),
    "xhigh",
  );
  assert.equal(modelEffort(q, { ...next, id: "unrelated" }), "medium");
  q.db
    .prepare("UPDATE deliveries SET stage='repair',digest=?")
    .run(digest("again"));
  repair(q, next, flow(q, next)!, feedback, "again");
  assert.equal(flow(q, next)?.stage, "held");
  q.db.close();
});
test("issue builds escalate on substantive corrections only, with Fast independent of effort", () => {
  const q = new Queue(":memory:");
  const launch = (t: Task, expected: string) => {
    const worker = t.kind === "build" ? "a".repeat(64) : undefined;
    const args = codexArgs(
      t.kind,
      "out",
      worker,
      Date.UTC(2026, 11, 26),
      modelEffort(q, t),
    );
    assert.equal(args[args.indexOf("--model") + 1], "gpt-6.3-astra");
    assert.equal(args[args.indexOf("--effort") + 1], expected);
    assert.equal(args[args.indexOf("--service-tier") + 1], "fast");
  };
  const build = { ...task };
  q.add(build);
  launch(build, "medium");
  onOutcome(q, build, "review", "patch", undefined, true);
  launch(build, "medium");
  for (const expected of ["xhigh", "max"]) {
    const f = flow(q, build)!;
    repair(q, build, f, "fix", "patch");
    const next = JSON.parse(
      String(
        q.db.prepare("SELECT task FROM jobs ORDER BY rowid DESC LIMIT 1").get()!
          .task,
      ),
    );
    Object.assign(build, next);
    launch(build, expected);
    launch(
      { ...build, kind: "review", parent: build.id, id: build.id + "-review" },
      "xhigh",
    );
    launch(
      {
        ...build,
        kind: "audit",
        specialist: "challenge",
        subject: build.id,
        id: "specialist",
      },
      "xhigh",
    );
    onOutcome(q, build, "review", "patch", undefined, true);
  }
  const f = flow(q, build)!;
  repair(q, build, f, "fix", "patch");
  assert.equal(flow(q, build)?.stage, "held");
  q.db
    .prepare("INSERT INTO refresh_conflicts VALUES(?,?,?,?)")
    .run(build.id, task.id, build.base, "[]");
  launch(build, "xhigh");
  q.db.prepare("DELETE FROM refresh_conflicts").run();
  launch(build, "max");
  const other: Task = {
    id: "other",
    project: task.project,
    base: task.base,
    priority: 1,
    objective: "Maintenance",
    kind: "build",
    paths: [],
    work: "maintenance",
  };
  launch(other, "xhigh");
  launch({ ...other, kind: "audit" }, "high");
  launch({ ...other, kind: "audit", planning: true }, "xhigh");
  q.db.close();
});
