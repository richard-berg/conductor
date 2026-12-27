import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { scenario } from "./scenario.ts";
import { Queue } from "../src/state.ts";
import type { Task } from "../src/policy.ts";
import { dashboardScope, pilotKey } from "../src/pilot-scope.ts";
import {
  capacityWait,
  measure,
  measureAsync,
  recordOutcome,
  type Fact,
} from "../src/outcomes.ts";
import { objectiveReport } from "../src/objective-report.ts";
import { decisionRecorder } from "../src/decision-recorder.ts";
import { decision } from "../src/decision.ts";

const project = "tactus",
  secret = "unsent-private-brief",
  patch = "b".repeat(64);
const build: Task = {
  project,
  id: "private-job",
  work: "issue",
  kind: "build",
  base: "a".repeat(40),
  boardDigest: "d".repeat(64),
  issue: 71,
  objective: secret,
  priority: 1,
  paths: ["src/index.ts"],
  create: [],
};
const w = { from: 100, until: 200 };
const report = (db: DatabaseSync, p = project, window = w) =>
  objectiveReport(db, window, p).projects[0]!.outcomes!;
function status(q: Queue, id: string, state: string) {
  assert.equal(
    q.db.prepare("UPDATE jobs SET status=? WHERE id=?").run(state, id).changes,
    1,
  );
}
function delivery(q: Queue, t: Task, stage: string) {
  q.db
    .prepare(
      "INSERT INTO deliveries(root,project,job,stage,branch,pr,digest,head,updated) VALUES(?,?,?,?,?,7,?,?,?)",
    )
    .run(
      t.id,
      t.project,
      t.id,
      stage,
      "private-branch-" + t.id,
      patch,
      "c".repeat(40),
      Date.now(),
    );
}

test("decision, capacity, image and external waits union across boundaries and restart", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 60 });
  const s = scenario(t);
  const at = (ms: number) => t.mock.timers.setTime(ms);
  const id = build.id;
  s.q.add(build);
  at(70);
  capacityWait(s.q.db, id, true);
  capacityWait(s.q.db, id, true);
  at(80);
  s.q.db
    .prepare("INSERT INTO controls VALUES(?,?)")
    .run("blocked:" + id, secret);
  const context = { paused: false, delivery: true, release: secret };
  const token = "a".repeat(48);
  const log = () => decisionRecorder(s.q, token, () => context);
  const request = (key: string) => ({
    id: key,
    root: id,
    revision: decision(s.q, id, context)!.revision,
    source: secret,
    rationale: secret,
  });
  const ask = (key: string) =>
    log().observe({
      ...request(key),
      topic: { key, behavior: secret, audience: secret, assumptions: secret },
      reason: "product-question",
    });
  at(90);
  ask("first");
  at(105);
  s.q.db.prepare("DELETE FROM controls WHERE name=?").run("blocked:" + id);
  at(110);
  status(s.q, id, "running");
  at(111);
  ask("second");
  s.restart();
  const note = (f: Fact) => recordOutcome(s.q.db, id, f);
  at(114);
  note({ kind: "open", code: "external", link: "denied" });
  at(115);
  log().answer(token, {
    ...request("answer"),
    previous: "first",
    outcome: "resolved",
  });
  at(120);
  const answer = {
    ...request("answer-two"),
    previous: "second",
    outcome: "resolved",
    classification: "avoidable",
  } as const;
  assert.throws(() => log().answer("wrong", answer));
  log().answer(token, answer);
  log().answer(token, answer);
  at(130);
  note({ kind: "close", code: "external", link: "denied" });
  at(134);
  assert.equal(report(s.q.db).totals.avoidable, 1);
  assert.equal(
    s.q.db
      .prepare(
        "SELECT count(*) n FROM outcome_events_v1 WHERE kind='classification'",
      )
      .get()?.n,
    1,
  );
  at(140);
  ask("quick");
  at(141);
  log().answer(token, {
    ...request("answer-three"),
    previous: "quick",
    outcome: "resolved",
  });
  at(160);
  ask("pending");
  at(200);
  log().answer(token, {
    ...request("after"),
    previous: "pending",
    outcome: "resolved",
  });
  const result = report(s.q.db),
    { totals } = result;
  assert.deepEqual(totals.causeMs, {
    human: 61,
    worker: 10,
    dependency: 5,
    external: 16,
    queue: 10,
    repair: 0,
    ci: 0,
    engineering: 0,
    integration: 0,
  });
  assert.equal(totals.blockedMs, 71);
  assert.equal(totals.overlapMs, 31);
  assert.equal(totals.interventions, 3);
  assert.equal(totals.escalations, 3);
  assert.equal(totals.classified, 1);
  assert.equal(totals.avoidable, 1);
  assert.equal(totals.unclassified, 2);
  assert.equal(totals.completedWaits, 7);
  assert.equal(totals.openWaits, 1);
  assert.equal(result.records[0]!.waits.find((v) => v.end === null)?.ageMs, 40);
  assert.equal(result.previous!.totals.causeMs.human, 10);
  assert.equal(result.previous!.totals.admissions, 1);
  assert.equal(report(s.q.db, "conductor").totals.objectives, 0);
  assert.doesNotMatch(
    JSON.stringify(result),
    /unsent|private-|aaaaaaaab|denied|answer-three/,
  );
  s.restart();
  assert.deepEqual(report(s.q.db), result);
});

test("admission rolls back atomically, duplicate and reversed events replay once, gaps and conflicting ids stay unknown", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 101 });
  const q = new Queue(":memory:");
  t.after(() => q.db.close());
  assert.throws(() =>
    q.tx(() => {
      q.add(build);
      throw Error("abort");
    }),
  );
  assert.equal(report(q.db).records.length, 0);
  q.add(build);
  q.add(build);
  const note = (f: Fact) => recordOutcome(q.db, build.id, f);
  const at = (n: number) => t.mock.timers.setTime(n);
  at(102);
  status(q, build.id, "running");
  at(104);
  status(q, build.id, "verifying");
  at(106);
  status(q, build.id, "review");
  at(115);
  status(q, build.id, "ready");
  delivery(q, build, "merged");
  const verify = {
    kind: "objective",
    code: "verified",
    candidate: patch,
    link: "acceptance",
  } as const;
  assert.equal(report(q.db).totals.completedObjectives, 0);
  at(120);
  note({ ...verify, candidate: "wrong" });
  assert.equal(report(q.db).totals.completedObjectives, 0);
  at(123);
  note(verify);
  at(125);
  note(verify);
  at(130);
  note({
    kind: "objective",
    code: "reopened",
    actor: "operator",
    link: "regression",
  });
  at(141);
  note({ ...verify, link: "fresh-proof" });
  note({ kind: "request", code: "duplicate", link: secret });
  note({ kind: "evidence", code: "follow-up", link: secret, candidate: patch });
  const result = report(q.db);
  assert.equal(result.totals.completedObjectives, 1);
  assert.equal(result.totals.completions, 2);
  assert.equal(result.totals.duplicateCompletions, 1);
  assert.equal(result.totals.reopenings, 1);
  assert.equal(result.totals.repeatCompletions, 1);
  assert.equal(result.totals.duplicateSubmissions, 1);
  assert.deepEqual(result.records[0]!.prs, [7]);
  assert.equal(result.records[0]!.followUps.length, 1);
  q.db.exec(`ALTER TABLE outcome_events_v1 RENAME TO original;
    CREATE TABLE outcome_events_v1 AS SELECT * FROM original ORDER BY sequence DESC;
    INSERT INTO outcome_events_v1 SELECT * FROM original;`);
  assert.deepEqual(report(q.db), result);
  q.db.exec("DELETE FROM outcome_events_v1 WHERE sequence=2");
  assert.equal(report(q.db).unknownStreams, 1);
  assert.equal(report(q.db).totals.completedObjectives, 0);
  q.db.exec(
    "INSERT INTO outcome_events_v1 SELECT * FROM original; UPDATE outcome_events_v1 SET code='held' WHERE rowid=2",
  );
  assert.equal(report(q.db).invalidStreams, 1);
  q.db.exec("UPDATE outcome_events_v1 SET code='secret-payload'");
  assert.doesNotMatch(JSON.stringify(report(q.db)), /secret-payload/);
});

test("separate sources, shared goal, pre and post implementation rejection, incident proof", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 110 });
  const q = new Queue(":memory:");
  t.after(() => q.db.close());
  q.add(build);
  q.add({ ...build, id: "sibling" });
  for (const id of ["step-one", "step-two"])
    q.add({ ...build, id, proposal: "one-goal" });
  const finding = "finding-" + "a".repeat(30);
  const proposed = q.db.prepare("INSERT INTO proposals VALUES(?,?,?,?,?,?)");
  proposed.run(
    "finding-" + "c".repeat(30),
    project,
    build.base,
    secret,
    "discarded",
    110,
  );
  proposed.run(finding, project, build.base, secret, "filed", 110);
  q.add({ ...build, id: "maint", finding, work: "maintenance" });
  status(q, "maint", "running");
  status(q, "maint", "held");
  q.db
    .prepare("INSERT INTO controls VALUES(?,?)")
    .run("export:maint", JSON.stringify({ patch }));
  const token = "a".repeat(48);
  const recorder = decisionRecorder(q, token, () => ({
    paused: false,
    delivery: true,
    release: secret,
  }));
  const maintenance = report(q.db).records.find((r) =>
    r.attempts.some((a) => a.work === "maintenance"),
  )!;
  recorder.attest(token, {
    project,
    job: "maint",
    previous: maintenance.history.at(-1)!.id,
    id: secret,
    code: "rejected",
    candidate: patch,
  });
  const incident = { ...build, id: "main-fix-123" };
  q.add(incident);
  status(q, incident.id, "running");
  status(q, incident.id, "ready");
  delivery(q, incident, "merged");
  recordOutcome(q.db, incident.id, {
    kind: "objective",
    code: "verified",
    candidate: patch,
    link: "wrong",
  });
  const before = report(q.db);
  assert.equal(before.totals.objectives, 5);
  assert.equal(before.totals.proposals, 2);
  assert.equal(before.totals.rejectedBefore, 1);
  assert.equal(before.totals.rejectedAfter, 1);
  assert.equal(before.totals.completedObjectives, 0);
  recordOutcome(q.db, incident.id, {
    kind: "objective",
    code: "target-green",
    candidate: "new-tip",
    link: secret,
    actor: "external",
  });
  assert.equal(report(q.db).totals.completedObjectives, 1);
});

// Synthetic clocks isolate each scenario. No checkout, service, model, remote,
// real wait or approval. Exercise the same queue and timer producers as a run.
for (const scenarioName of [
  "dashboard",
  "issue",
  "stale-base",
  "repair",
  "failure",
  "retry",
] as const)
  test("pipeline benchmark · " + scenarioName, async (t) => {
    const unit = scenarioName === "dashboard" ? 1 : 10;
    const origin = 10000;
    t.mock.timers.enable({ apis: ["Date"], now: origin });
    const at = (n: number) => t.mock.timers.setTime(origin + n * unit);
    const s = scenario(t);
    const task: Task =
      scenarioName === "dashboard"
        ? {
            id: "pilot-dashboard-31",
            kind: "build",
            project: "conductor",
            objective: secret,
            manual: true,
            brief: { issue: 31, hash: patch },
            priority: 0,
            base: build.base,
            ...dashboardScope(31),
          }
        : build;
    if (task.brief)
      s.q.db
        .prepare("INSERT INTO controls VALUES(?,?)")
        .run(
          pilotKey(31),
          JSON.stringify({
            id: task.id,
            hash: patch,
            base: task.base,
            objective: secret,
            source: "operator",
          }),
        );
    s.q.add(task);
    const stage = (next: string) =>
      s.q.db.prepare("UPDATE deliveries SET stage=?").run(next);
    const turn = async (id: string, offset: number, fail = false) => {
      at(offset + 5);
      status(s.q, id, "running");
      measure(s.q.db, id, "checkout", () => at(offset + 7));
      measure(s.q.db, id, "provisioning", () => at(offset + 10));
      measure(s.q.db, id, "startup", () => at(offset + 13));
      await measureAsync(s.q.db, id, "model", async () => at(offset + 33));
      status(s.q, id, "verifying");
      at(offset + 34);
      const checks = measureAsync(s.q.db, id, "offline", async () => {
        at(offset + 42);
        if (fail) throw Error(secret);
      });
      if (fail) await assert.rejects(checks);
      else await checks;
      at(offset + 43);
      status(s.q, id, fail ? "held" : "review");
    };
    const again = ["stale-base", "repair", "retry"].includes(scenarioName);
    const failure = scenarioName === "failure";
    await turn(task.id, 0, failure || scenarioName === "retry");
    let next = task;
    if (again) {
      const reason =
        scenarioName === "stale-base"
          ? "refresh"
          : scenarioName === "repair"
            ? "repair"
            : "retry";
      if (reason !== "retry") {
        status(s.q, task.id, "held");
        delivery(s.q, task, reason);
      }
      at(50);
      next = { ...task, id: "successor" };
      s.q.tx(() => {
        s.q.add(next, task.id, { previous: task.id, reason });
        if (reason === "repair")
          recordOutcome(s.q.db, next.id, {
            kind: "evidence",
            code: "charged",
            link: task.id,
            candidate: patch,
          });
        s.q.db
          .prepare("UPDATE deliveries SET stage='repairing',job=?,digest=NULL")
          .run(next.id);
      });
      await turn(next.id, 50);
      if (reason !== "retry")
        s.q.db
          .prepare("UPDATE deliveries SET stage='review',digest=?")
          .run(patch);
    }
    const offset = again ? 50 : 0;
    const tick = (n: number) => at(n + offset);
    if (!failure) {
      if (!again || scenarioName === "retry") delivery(s.q, next, "review");
      const final = {
        ...next,
        kind: "review" as const,
        id: next.id + "-review",
        parent: next.id,
      };
      s.q.add(final);
      for (const specialist of ["architecture", "security"] as const) {
        const { issue, boardDigest, ...scope } = next;
        s.q.add({
          ...scope,
          kind: "audit",
          id: specialist,
          subject: next.id,
          specialist,
        });
      }
      tick(45);
      status(s.q, "architecture", "running");
      tick(48);
      status(s.q, "security", "running");
      s.restart();
      tick(60);
      status(s.q, "security", "complete");
      tick(65);
      status(s.q, "architecture", "complete");
      tick(70);
      status(s.q, final.id, "running");
      tick(80);
      status(s.q, final.id, "ready");
      status(s.q, next.id, "ready");
      stage("ci");
      for (const start of [82, 90]) {
        tick(start);
        measure(s.q.db, next.id, "poll", () => tick(start + 2));
      }
      tick(100);
      stage("merging");
      tick(110);
      stage("merged");
      recordOutcome(s.q.db, next.id, {
        kind: "objective",
        code: "verified",
        link: secret,
        candidate: patch,
      });
    }
    const read = () =>
      report(s.q.db, task.project, {
        from: origin,
        until: origin + 200 * unit,
      });
    const result = read();
    const bucket = result.pipeline.find(
      (r) => r.outcome === (failure ? "held" : "merged"),
    )!;
    assert.ok(bucket);
    const d = bucket.durations;
    assert.equal(d.checkout!.totalMs, 2 * unit);
    assert.equal(d.provisioning!.totalMs, 3 * unit);
    assert.equal(d.startup!.totalMs, 3 * unit);
    assert.equal(d.model!.totalMs, 20 * unit);
    assert.equal(d.offline!.totalMs, 8 * unit);
    assert.equal(d.verification!.totalMs, 10 * unit);
    assert.equal(d.offline!.failures, Number(failure));
    assert.equal(d.offline!.p95Ms, null);
    assert.equal(bucket.elapsed.p50Ms, (failure ? 43 : 110) * unit);
    assert.equal(bucket.workerMs, (failure ? 28 : 70) * unit);
    assert.equal(
      result.totals.workerMs,
      (failure ? 28 : again ? 98 : 70) * unit,
    );
    assert.equal(result.totals.completedObjectives, Number(!failure));
    assert.equal(result.totals.autonomous, Number(again));
    assert.equal(result.totals.repairs, Number(scenarioName === "repair"));
    assert.equal(
      result.totals.superseded,
      Number(scenarioName === "stale-base"),
    );
    assert.equal(result.totals.retries, Number(scenarioName === "retry"));
    assert.equal(result.totals.attempts, again ? 2 : 1);
    if (!failure) {
      assert.equal(d.specialist!.samples, 2);
      assert.equal(d.specialist!.totalMs, 32 * unit);
      assert.equal(bucket.parallelReviewMs, 12 * unit);
      assert.equal(d.final!.totalMs, 10 * unit);
      assert.equal(d.reviewHandoff!.totalMs, 5 * unit);
      assert.equal(d.ci!.totalMs, 20 * unit);
      assert.equal(d.poll!.samples, 2);
      assert.equal(d.poll!.totalMs, 4 * unit);
      assert.equal(d.integration!.totalMs, 10 * unit);
      assert.equal(bucket.coveredMs, 110 * unit);
    }
    assert.doesNotMatch(
      JSON.stringify(result),
      /unsent|private-job|private-branch|bbbbbbbbbbbbbbbbbbbb/,
    );
    s.restart();
    assert.deepEqual(read(), result);
    t.diagnostic(
      JSON.stringify({
        scenarioName,
        elapsedMs: failure ? bucket.elapsed.totalMs : result.totals.elapsedMs,
        workerMs: result.totals.workerMs,
        parallelReviewMs: bucket.parallelReviewMs,
        blockedMs: result.totals.blockedMs,
        completed: result.totals.completedObjectives,
      }),
    );
  });

test("a shared goal needs explicit reopening and current candidate evidence", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 110 });
  const q = new Queue(":memory:");
  t.after(() => q.db.close());
  const token = "a".repeat(48);
  const recorder = decisionRecorder(q, token, () => ({
    paused: false,
    delivery: true,
    release: secret,
  }));
  const first = { ...build, proposal: "shared-goal" };
  const second = { ...first, id: "another-step" };
  const current = () => report(q.db).records[0]!;
  const evidence = (job: string, id: string) => ({
    project,
    job,
    id,
    candidate: patch,
    previous: current().history.at(-1)!.id,
  });
  q.add(first);
  status(q, first.id, "running");
  status(q, first.id, "ready");
  delivery(q, first, "merged");
  const verify = {
    ...evidence(first.id, "initial-proof"),
    code: "verified",
  } as const;
  assert.throws(() => recorder.attest("wrong", verify));
  assert.throws(() =>
    recorder.attest(token, { ...verify, candidate: "d".repeat(64) }),
  );
  assert.throws(() => recorder.attest(token, { ...verify, code: "rejected" }));
  assert.equal(current().counts.completions, 0);
  recorder.attest(token, verify);
  assert.throws(() => recorder.attest(token, verify));
  t.mock.timers.setTime(120);
  q.add(second);
  assert.equal(current().state, "completed");
  status(q, second.id, "running");
  status(q, second.id, "ready");
  q.db
    .prepare("INSERT INTO controls VALUES(?,?)")
    .run("export:" + second.id, JSON.stringify({ patch }));
  recordOutcome(q.db, second.id, {
    kind: "objective",
    code: "verified",
    link: "another-proof",
    candidate: patch,
  });
  assert.equal(current().counts.admissions, 1);
  assert.equal(current().counts.completions, 1);
  assert.equal(current().counts.duplicateCompletions, 1);
  assert.equal(current().counts.reopenings, 0);
  recorder.attest(token, {
    ...evidence(second.id, "regression"),
    code: "reopened",
  });
  assert.equal(current().state, "active");
  assert.throws(() =>
    recorder.attest(token, {
      ...evidence(second.id, "initial-proof"),
      code: "verified",
    }),
  );
  recorder.attest(token, {
    ...evidence(second.id, "fresh-proof"),
    code: "verified",
  });
  const result = report(q.db);
  assert.equal(result.totals.completedObjectives, 1);
  assert.equal(result.totals.completions, 2);
  assert.equal(result.totals.repeatCompletions, 1);
  assert.equal(result.totals.reopenings, 1);
  assert.doesNotMatch(
    JSON.stringify(result),
    /private-job|initial-proof|fresh-proof|regression|shared-goal/,
  );
});

test("cancellation closes only linked request waits and a prior answer makes an automatic retry assisted", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 60 });
  const s = scenario(t);
  const at = (ms: number) => t.mock.timers.setTime(ms);
  s.q.add(build);
  status(s.q, build.id, "running");
  const note = (f: Fact) => recordOutcome(s.q.db, build.id, f);
  at(70);
  note({ kind: "open", code: "human", link: "question" });
  at(75);
  note({ kind: "request", code: "received", link: "recheck" });
  at(80);
  note({ kind: "open", code: "external", link: "recheck" });
  at(85);
  note({ kind: "request", code: "cancelled", link: "recheck" });
  at(90);
  note({ kind: "request", code: "cancelled" });
  const before = report(s.q.db, project, { from: 60, until: 100 });
  assert.equal(before.totals.openWaits, 1);
  assert.equal(before.totals.causeMs.human, 30);
  assert.equal(before.totals.causeMs.external, 5);
  assert.equal(before.records[0]!.waits.find((x) => x.end === null)?.ageMs, 30);
  at(95);
  note({ kind: "close", code: "human", link: "question", actor: "operator" });
  at(98);
  status(s.q, build.id, "held");
  s.restart();
  at(110);
  const next = { ...build, id: "automatic-retry" };
  s.q.add(next, build.id, { previous: build.id, reason: "retry" });
  at(120);
  status(s.q, next.id, "running");
  at(130);
  status(s.q, next.id, "verifying");
  at(140);
  status(s.q, next.id, "review");
  const result = report(s.q.db);
  assert.equal(result.previous!.totals.interventions, 1);
  assert.equal(result.totals.interventions, 0);
  assert.equal(result.totals.recoveries, 1);
  assert.equal(result.totals.assisted, 1);
  assert.equal(result.totals.autonomous, 0);
  assert.equal(result.totals.recoveryUnknown, 0);
  s.restart();
  assert.deepEqual(report(s.q.db), result);
});

test("a separate assignment on the same objective does not assist a recovery", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 110 });
  const q = new Queue(":memory:");
  t.after(() => q.db.close());
  const root = { ...build, proposal: "shared" };
  const sibling = { ...root, id: "sibling" };
  q.add(root);
  q.add(sibling);
  status(q, root.id, "running");
  status(q, root.id, "held");
  recordOutcome(q.db, sibling.id, {
    kind: "open",
    code: "human",
    link: "other-question",
  });
  recordOutcome(q.db, sibling.id, {
    kind: "close",
    code: "human",
    link: "other-question",
    actor: "operator",
  });
  const next = { ...root, id: "automatic-retry" };
  q.add(next, root.id, { previous: root.id, reason: "retry" });
  status(q, next.id, "running");
  status(q, next.id, "verifying");
  status(q, next.id, "review");
  const { totals } = report(q.db);
  assert.equal(totals.interventions, 1);
  assert.equal(totals.autonomous, 1);
  assert.equal(totals.assisted, 0);
});

test("worker occupancy survives an eventless window without inventing a completed sample", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 110 });
  const s = scenario(t);
  s.q.add(build);
  t.mock.timers.setTime(150);
  status(s.q, build.id, "running");
  const first = report(s.q.db);
  assert.equal(first.totals.workerMs, 50);
  assert.equal(first.pipeline[0]!.workerMs, 50);
  assert.equal(first.pipeline[0]!.durations.workerTurn!.samples, 0);
  assert.equal(first.pipeline[0]!.durations.workerTurn!.p50Ms, null);
  s.restart();
  t.mock.timers.setTime(250);
  status(s.q, build.id, "verifying");
  assert.deepEqual(report(s.q.db), first);
  const middle = report(s.q.db, project, { from: 175, until: 225 });
  assert.equal(middle.records.length, 1);
  assert.equal(middle.totals.workerMs, 50);
  assert.equal(middle.pipeline[0]!.coveredMs, 50);
  const second = report(s.q.db, project, { from: 200, until: 300 });
  assert.equal(second.previous!.totals.workerMs, 50);
  assert.equal(second.totals.workerMs, 50);
  assert.equal(second.pipeline[0]!.workerMs, 50);
  assert.equal(second.pipeline[0]!.durations.workerTurn!.samples, 1);
  assert.equal(second.pipeline[0]!.durations.workerTurn!.p50Ms, 100);
  assert.equal(
    report(s.q.db, project, { from: 100, until: 300 }).totals.workerMs,
    100,
  );
});

test("proposal state transitions count rejection once at the observed implementation stage", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 70 });
  const s = scenario(t);
  const ids = ["a", "b", "c"].map((c) => "finding-" + c.repeat(30));
  for (const id of ids)
    s.q.db
      .prepare("INSERT INTO proposals VALUES(?,?,?,?,?,?)")
      .run(id, project, build.base, secret, "pending", 70);
  t.mock.timers.setTime(80);
  s.q.add({
    ...build,
    id: "implemented",
    finding: ids[1]!,
    work: "maintenance",
  });
  s.q.add({ ...build, id: "uncertain", finding: ids[2]!, work: "maintenance" });
  s.q.db
    .prepare("INSERT INTO controls VALUES(?,?)")
    .run("export:implemented", JSON.stringify({ patch }));
  s.restart();
  t.mock.timers.setTime(115);
  const discard = s.q.db.prepare(
    "UPDATE proposals SET state='discarded' WHERE id=?",
  );
  for (const id of ids) {
    discard.run(id);
    discard.run(id);
  }
  const result = report(s.q.db);
  assert.equal(result.previous!.totals.proposals, 3);
  assert.equal(result.previous!.totals.rejectedProposals, 0);
  assert.equal(result.totals.proposals, 0);
  assert.equal(result.totals.rejectedBefore, 1);
  assert.equal(result.totals.rejectedAfter, 1);
  assert.equal(result.totals.rejectionUnknown, 1);
  assert.equal(result.totals.rejectedProposals, 2);
  assert.equal(
    result.records
      .flatMap((r) => r.history)
      .filter((e) => e.kind === "proposed" && e.code === "discarded").length,
    3,
  );
  assert.doesNotMatch(
    JSON.stringify(result),
    /unsent-private-brief|finding-aaaa/,
  );
  s.restart();
  assert.deepEqual(report(s.q.db), result);
});
