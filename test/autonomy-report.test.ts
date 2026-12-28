import test from "node:test";
import assert from "node:assert/strict";
import { autonomyReport, saveFeedback } from "../src/autonomy-report.ts";
import { recordOutcome } from "../src/outcomes.ts";
import { scenario } from "./scenario.ts";
import type { Task } from "../src/policy.ts";

const project = "tactus",
  week = 7 * 24 * 60 * 60 * 1000;
const build: Task = {
  project,
  id: "private-root",
  work: "issue",
  kind: "build",
  base: "a".repeat(40),
  boardDigest: "b".repeat(64),
  issue: 71,
  proposal: "shared",
  objective: "private-brief",
  priority: 1,
  paths: ["src/item.ts"],
  create: [],
};

test("rolling week counts admitted assignments, clips overlapping engineering waits and discounts retries", (t) => {
  const s = scenario(t);
  const from = s.now + 10,
    until = from + week;
  const { q } = s;
  q.add(build);
  q.db.exec("UPDATE jobs SET status='running'");
  recordOutcome(q.db, build.id, {
    kind: "failed",
    code: "offline",
    started: s.now,
  });
  q.db.exec("UPDATE jobs SET status='held'");
  s.advance(10);
  const sibling = { ...build, id: "second" };
  q.add(sibling);
  recordOutcome(q.db, sibling.id, {
    kind: "request",
    code: "recorded",
    actor: "operator",
    link: "one",
  });
  recordOutcome(q.db, sibling.id, {
    kind: "request",
    code: "duplicate",
    actor: "operator",
    link: "one",
  });
  s.advance(10);
  recordOutcome(q.db, build.id, {
    kind: "open",
    code: "human",
    link: "question",
  });
  recordOutcome(q.db, build.id, {
    kind: "open",
    code: "engineering",
    link: "other",
  });
  s.advance(5);
  recordOutcome(q.db, build.id, {
    kind: "open",
    code: "external",
    link: "denial",
  });
  s.advance(5);
  recordOutcome(q.db, build.id, {
    kind: "close",
    code: "human",
    link: "question",
    actor: "operator",
  });
  s.advance(5);
  recordOutcome(q.db, build.id, {
    kind: "close",
    code: "external",
    link: "denial",
  });
  recordOutcome(q.db, build.id, {
    kind: "close",
    code: "engineering",
    link: "other",
  });
  s.advance(5);
  q.add({ ...build, id: "retry" }, build.id);
  q.db.exec(
    "UPDATE jobs SET status='running' WHERE id='retry'; UPDATE jobs SET status='verifying' WHERE id='retry'; UPDATE jobs SET status='review' WHERE id='retry'",
  );
  recordOutcome(q.db, sibling.id, {
    kind: "intervention",
    code: "once",
    actor: "operator",
    at: until,
  });
  s.restart();
  const result = autonomyReport(s.q.db, until, [project]);
  assert.equal(result.from, from);
  const activity = result.projects[0]!.activity!;
  assert.equal(activity.assignments, 2);
  assert.equal(activity.interventions, 2);
  assert.equal(activity.interventionsPer100Assignments, 100);
  assert.equal(activity.engineeringOnlyMs, 15);
  assert.deepEqual(activity.verificationRecoveries, {
    assignments: 1,
    autonomous: 0,
    assisted: 1,
    unknown: 0,
  });
  assert.equal(activity.conflictRecoveries?.assignments, 0);
  assert.ok(!JSON.stringify(result).includes("private"));
});

test("only successful conflict attempts qualify and an answer before the window rules out autonomy", (t) => {
  const s = scenario(t),
    { q } = s;
  for (const id of ["automatic", "assisted", "failed", "clean"]) {
    q.add({ ...build, id });
    q.db.prepare("UPDATE jobs SET status='running' WHERE id=?").run(id);
    if (id === "clean")
      recordOutcome(q.db, id, {
        kind: "failed",
        code: "offline",
        started: s.now,
      });
    q.db.prepare("UPDATE jobs SET status='held' WHERE id=?").run(id);
    if (id === "assisted")
      recordOutcome(q.db, id, {
        kind: "request",
        code: "recorded",
        actor: "operator",
        link: "before",
      });
  }
  s.advance(5);
  for (const id of ["automatic", "assisted", "failed", "clean"]) {
    let previous = id;
    for (let i = 1; i <= 2; i++) {
      const next = id + "-" + i;
      q.add({ ...build, id: next }, undefined, { previous, reason: "refresh" });
      q.db
        .prepare("INSERT INTO integrations VALUES(?,?,?,?)")
        .run(next, previous, "digest", id === "clean" ? "replay" : "conflict");
      const set = q.db.prepare("UPDATE jobs SET status=? WHERE id=?");
      set.run("running", next);
      set.run("verifying", next);
      set.run(id === "failed" ? "held" : "review", next);
      previous = next;
    }
  }
  const activity = autonomyReport(q.db, s.now + week, [project]).projects[0]!
    .activity!;
  assert.equal(activity.assignments, 4);
  assert.equal(activity.interventions, 0);
  assert.deepEqual(activity.conflictRecoveries, {
    assignments: 2,
    autonomous: 1,
    assisted: 1,
    unknown: 0,
  });
  assert.deepEqual(activity.verificationRecoveries, {
    assignments: 1,
    autonomous: 1,
    assisted: 0,
    unknown: 0,
  });
});

test("applying a prior extra-repair approval counts only the grant and keeps recovery assisted", (t) => {
  const s = scenario(t),
    { q } = s;
  q.add(build);
  q.db.exec("UPDATE jobs SET status='running'");
  recordOutcome(q.db, build.id, {
    kind: "failed",
    code: "offline",
    started: s.now,
  });
  q.db.exec("UPDATE jobs SET status='held'");
  recordOutcome(q.db, build.id, {
    kind: "intervention",
    code: "authorize-repair",
    actor: "operator",
  });
  s.advance(5);
  q.add({ ...build, id: "approved" }, undefined, {
    previous: build.id,
    reason: "repair",
    assisted: true,
  });
  q.db.exec(
    "UPDATE jobs SET status='running' WHERE id='approved'; UPDATE jobs SET status='verifying' WHERE id='approved'; UPDATE jobs SET status='review' WHERE id='approved'",
  );
  const report = (from: number) =>
    autonomyReport(q.db, from + week, [project]).projects[0]!.activity!;
  assert.equal(report(s.now - 5).interventions, 1);
  assert.equal(report(s.now).interventions, 0);
  assert.equal(report(s.now).verificationRecoveries?.assisted, 1);
});

test("missing observations stay unknown and only reported post-merge regressions count", (t) => {
  const s = scenario(t),
    db = s.q.db;
  const measure = () =>
    autonomyReport(db, s.now + week, [project]).projects[0]!;
  assert.equal(measure().activity!.interventionsPer100Assignments, null);
  assert.equal(measure().activity!.engineeringOnlyMs, null);
  assert.equal(measure().activity!.verificationRecoveries, null);
  assert.equal(measure().feedback.escapedDefects, null);
  db.prepare(
    "INSERT INTO deliveries(root,project,job,stage,branch,pr,updated) VALUES(?,?,?,'merged','topic',1,?)",
  ).run(build.id, project, build.id, s.now);
  saveFeedback(db, build.id, ["10", "0"]);
  assert.equal(measure().feedback.escapedDefects, 0);
  assert.equal(measure().feedback.postMergeRegressions, null);
  assert.throws(() => saveFeedback(db, build.id, ["0", "0", "1"]));
  assert.throws(() => saveFeedback(db, "absent", ["0", "1", "1"]));
  assert.throws(() => saveFeedback(db, build.id, ["0", "1", "-1"]));
  saveFeedback(db, build.id, ["12", "3", "1"]);
  assert.deepEqual(measure().feedback, {
    mergedPRs: 1,
    ambiguous: 0,
    defectSamples: 1,
    escapedDefects: 3,
    regressionSamples: 1,
    postMergeRegressions: 1,
  });
  db.prepare(
    "INSERT INTO deliveries(root,project,job,stage,branch,pr,updated) VALUES(?,?,?,'merged','another',1,?)",
  ).run("other", project, "other", s.now);
  assert.equal(measure().feedback.ambiguous, 1);
  assert.equal(measure().feedback.escapedDefects, null);
});
