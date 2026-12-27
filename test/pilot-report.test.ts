import { test } from "node:test";
import assert from "node:assert/strict";
import { scenario } from "./scenario.ts";
import { pilotReport } from "../src/pilot-report.ts";
import { assignment, admit } from "../src/pilot.ts";

import { deferInfrastructure } from "../src/preflight.ts";
import { onOutcome } from "../src/delivery.ts";
import { digest } from "../src/publisher.ts";

const task = assignment(
  {
    number: 7,
    state: "OPEN",
    author: { login: "richard-berg" },
    editor: null,
    lastEditedAt: null,
    title: "display",
    body: "private issue text",
    labels: { nodes: [], totalCount: 0 },
    assignees: { totalCount: 0 },
    closedByPullRequestsReferences: { totalCount: 0 },
  },
  "a".repeat(40),
);
test("a preflight retry can own the approved delivery without resetting the pilot clock", (ctx) => {
  const s = scenario(ctx),
    q = s.q;
  admit(q, task, "operator");
  const start = s.now;
  q.db.prepare("UPDATE history SET at=?").run(start);
  q.db.exec("UPDATE jobs SET status='held'");
  assert.ok(deferInfrastructure(q, task, "Command failed: docker inspect"));
  const retry = JSON.parse(
    String(
      q.db.prepare("SELECT task FROM jobs WHERE status='waiting'").get()!.task,
    ),
  );
  assert.notEqual(retry.id, task.id);
  q.db
    .prepare("UPDATE history SET at=? WHERE job=?")
    .run(start + 100, retry.id);
  q.db
    .prepare("INSERT INTO history VALUES(?,?,?)")
    .run(retry.id, "review", start + 300);
  onOutcome(q, retry, "review", "verified", undefined, true);
  q.db.exec("UPDATE deliveries SET stage='local'");
  const pin = {
    root: retry.id,
    job: retry.id,
    base: task.base,
    patch: digest("verified"),
    attempt: 0,
    head: null,
  };
  const add = q.db.prepare("INSERT INTO controls VALUES(?,?)");
  add.run(
    "review-round:" + retry.id + ":" + retry.id + ":review",
    JSON.stringify({
      phase: "review",
      at: start + 400,
      pin,
      decision: { action: "final-review" },
    }),
  );
  add.run("review-follow-up:" + retry.id + ":advice", "{}");
  s.restart();
  const result = pilotReport(s.q.db, 7)!;
  assert.equal(result.admittedAt, start);
  assert.equal(result.firstVerifiedMs, 300);
  assert.equal(result.finalReviewMs, 400);
  assert.equal(result.currentApproval, true);
  assert.equal(result.repairs, 0);
  assert.equal(result.followUps, 1);
  assert.equal(result.stage, "local");
});

test("pilot clock starts once, separates saved replay from work, and keeps legacy holds", (ctx) => {
  const s = scenario(ctx);
  const root = task.id;
  assert.equal(pilotReport(s.q.db, 7), null);
  admit(s.q, task, "operator");
  assert.equal(pilotReport(s.q.db, 7)?.repairs, null);
  const start = s.now;
  s.q.db.prepare("UPDATE history SET at=?").run(start);
  const event = s.q.db.prepare("INSERT INTO history VALUES(?,?,?)");
  event.run(root, "model", start + 100);
  event.run(root, "model", start + 100);
  event.run(root, "review", start + 121410);
  event.run(root, "review", start + 121410);
  const next = { ...task, id: "refresh-1", base: "b".repeat(40) };
  s.q.db
    .prepare(
      "INSERT INTO jobs(id,project,task,priority,status) VALUES(?,?,?,?,?)",
    )
    .run(next.id, next.project, JSON.stringify(next), 1, "held");
  event.run(next.id, "review", start + 5800000);
  s.q.db
    .prepare(
      "INSERT INTO deliveries(root,project,job,stage,attempt,branch,updated) VALUES(?,?,?,?,?,?,?)",
    )
    .run(root, task.project, next.id, "held", 8, "private", start + 7200000);
  s.restart();
  const report = pilotReport(s.q.db, 7)!;
  assert.equal(report.firstVerifiedMs, 121410);
  assert.equal(report.writerJobs, 1);
  assert.equal(report.verifiedBuilds, 2);
  assert.equal(report.distinctBases, 2);
  assert.equal(report.repairs, 8);
  assert.equal(report.stage, "held");
  assert.equal(report.finalReviewMs, null);
  assert.equal(report.followUps, null);
  assert.equal(report.adjudications, null);
  assert.equal(report.currentApproval, false);
  assert.doesNotMatch(JSON.stringify(report), /private/);
  assert.deepEqual(pilotReport(s.q.db, 7), report);
  assert.throws(() => pilotReport(s.q.db, 0));
  assert.equal(report.buildTiming.coveredMs, null);
  // Two overlapping builds, a saved replay, a failed verification and
  // a duplicate marker. Insert in reverse order and replay after restart.
  const timingDb = s.q.db;
  timingDb.exec("DELETE FROM history");
  const insert = timingDb.prepare("INSERT INTO history VALUES(?,?,?)");
  for (const [id, phase, offset] of [
    [root, "held", 80],
    [root, "verifying", 60],
    [root, "model", 30],
    [root, "model", 30],
    [root, "running", 10],
    [root, "queued", 0],
    [next.id, "review", 100],
    [next.id, "verifying", 70],
    [next.id, "queued", 50],
    [next.id, "queued", 150],
  ] as const)
    insert.run(id, phase, start + offset);
  const measured = pilotReport(timingDb, 7)!.buildTiming;
  assert.equal(measured.coveredMs, 100);
  assert.equal(measured.overlapMs, 30);
  assert.equal(measured.incomplete, 1);
  assert.deepEqual(measured.durations.modelToVerification, {
    samples: 1,
    p50Ms: 30,
    p95Ms: 30,
    totalMs: 30,
  });
  assert.equal(measured.durations.verificationToReview!.totalMs, 30);
  assert.equal(measured.durations.verificationToHold!.totalMs, 20);
  assert.equal(measured.durations.savedQueueToVerification!.totalMs, 20);
  s.restart();
  assert.deepEqual(pilotReport(s.q.db, 7)!.buildTiming, measured);
});
