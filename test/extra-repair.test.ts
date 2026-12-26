import test from "node:test";
import assert from "node:assert/strict";
import { Queue } from "../src/state.ts";
import {
  authorizeRepair,
  extraRepair,
  repairEffort,
} from "../src/extra-repair.ts";
import { repair, flow, buildContext, onOutcome } from "../src/delivery.ts";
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
test("explicit Max follows the one delivery through reconciliation and review without changing defaults", () => {
  const q = new Queue(":memory:");
  const feedback = "architecture review: fix the demonstrated failure";
  q.add(task);
  onOutcome(q, task, "review", "old", undefined, true);
  q.db.exec("UPDATE deliveries SET stage='repair',attempt=2");
  assert.equal(repairEffort(q, task), undefined);
  assert.throws(() => authorizeRepair(q, task.id, digest("old"), () => true));
  q.db
    .prepare("INSERT INTO controls VALUES(?,?)")
    .run(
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
  assert.equal(repairEffort(q, task), undefined);
  assert.equal(repairEffort(q, refreshed), "max");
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
  assert.equal(repairEffort(q, next), "max");
  assert.equal(
    repairEffort(q, { ...next, id: "specialist", subject: next.id }),
    "max",
  );
  assert.equal(
    repairEffort(q, { ...next, id: next.id + "-review", parent: next.id }),
    "max",
  );
  assert.equal(repairEffort(q, { ...next, id: "unrelated" }), undefined);
  q.db
    .prepare("UPDATE deliveries SET stage='repair',digest=?")
    .run(digest("again"));
  repair(q, next, flow(q, next)!, feedback, "again");
  assert.equal(flow(q, next)?.stage, "held");
  q.db.close();
});
test("Astra Max uses the requested effort alongside Fast for an authorized repair", () => {
  for (const kind of ["build", "review", "audit"] as const) {
    const worker = kind === "build" ? "a".repeat(64) : undefined;
    const args = codexArgs(kind, "out", worker, Date.UTC(2026, 11, 26), "max");
    assert.equal(args[args.indexOf("--model") + 1], "gpt-6.3-astra");
    assert.equal(args[args.indexOf("--effort") + 1], "max");
    assert.equal(args[args.indexOf("--service-tier") + 1], "fast");
    assert.ok(!codexArgs(kind, "out", worker, Date.now()).includes("max"));
  }
});
