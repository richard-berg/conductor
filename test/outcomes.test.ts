import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { scenario } from "./scenario.ts";
import { Queue } from "../src/state.ts";
import { lanes, type Task } from "../src/policy.ts";
import { jobLimit } from "../src/risk.ts";
import { dashboardScope, pilotKey } from "../src/pilot-scope.ts";
import {
  capacityWait,
  measure,
  measureAsync,
  measureModel,
  observeContention,
  observeExpiry,
  timer,
  recordOutcome,
  type Fact,
} from "../src/outcomes.ts";
import { objectiveReport } from "../src/objective-report.ts";
import {
  decisionRecorder,
  observeDecision,
  outcomeRecorder,
} from "../src/decision-recorder.ts";
import { decisionCli } from "../src/decision-cli.ts";
import { dashboard } from "../src/dashboard.ts";
import { once } from "node:events";
import { observeOperatorAction, reference } from "../src/outcomes.ts";
import { dispatch } from "../src/dispatch.ts";
import { decision } from "../src/decision.ts";
import {
  assertCheckoutIdentity,
  checkoutCoordinates,
} from "../src/projects.ts";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { performance } from "node:perf_hooks";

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
  const s = scenario(t);
  t.mock.timers.enable({ apis: ["Date"], now: 60 });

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
    const s = scenario(t);
    t.mock.timers.enable({ apis: ["Date"], now: origin });
    const at = (n: number) => t.mock.timers.setTime(origin + n * unit);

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
      s.q.db.prepare("INSERT INTO controls VALUES(?,?)").run(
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
    // Recover the same baseline from the following window without
    // copying its individual records into the comparison.
    const baseline = () =>
      report(s.q.db, task.project, {
        from: origin + 200 * unit,
        until: origin + 400 * unit,
      }).previous!;
    assert.deepEqual(baseline().pipeline, result.pipeline);
    assert.deepEqual(baseline().totals, result.totals);
    assert.ok(!("records" in baseline()));
    assert.doesNotMatch(
      JSON.stringify(baseline()),
      /unsent|private-job|private-branch|bbbbbbbbbbbbbbbb/,
    );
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
      const path = bucket.reviewCriticalPath;
      assert.equal(path.samples, 1);
      assert.equal(path.totalMs, 37 * unit);
      assert.equal(path.toJoin.totalMs, 22 * unit);
      assert.equal(path.lastBranchWait.totalMs, 2 * unit);
      assert.equal(path.lastBranchRun.totalMs, 20 * unit);
      assert.equal(path.handoff.totalMs, 5 * unit);
      assert.equal(path.final.totalMs, 10 * unit);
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
  assert.equal(result.totals.interventions, 0);
  assert.equal(result.totals.objectivesWithIntervention, 0);
  assert.doesNotMatch(
    JSON.stringify(result),
    /private-job|initial-proof|fresh-proof|regression|shared-goal/,
  );
});

test("cancellation closes only linked request waits and a prior answer makes an automatic retry assisted", (t) => {
  const s = scenario(t);
  t.mock.timers.enable({ apis: ["Date"], now: 60 });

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
  const s = scenario(t);
  t.mock.timers.enable({ apis: ["Date"], now: 110 });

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
  assert.deepEqual(second.previous!.pipeline, first.pipeline);
  assert.equal(second.previous!.pipeline[0]!.durations.workerTurn!.p50Ms, null);
  assert.equal(report(s.q.db, project, { from: 0, until: 1 }).previous, null);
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
  const s = scenario(t);
  t.mock.timers.enable({ apis: ["Date"], now: 70 });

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

test("local evidence CLI authenticates, pins history and classifies a gate without granting work", async (t) => {
  const q = new Queue(":memory:");
  let release: string | undefined = "selected-test-release";
  const server = dashboard(q, 0, () => release);
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
    q.db.close();
  });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const port = String(address.port);
  const origin = "http://127.0.0.1:" + port;
  const selector = project + "/" + build.id;
  const url = origin + "/api/v1/outcomes/" + selector;
  q.add(build);
  status(q, build.id, "running");
  status(q, build.id, "ready");
  delivery(q, build, "merged");
  recordOutcome(q.db, build.id, {
    kind: "gate",
    code: "merge",
    candidate: patch,
  });
  const read = () => report(q.db, project, { from: 0, until: Date.now() + 1 });
  const gate = read().records[0]!.history.at(-1)!.id;
  const invoke = (args: string[], confirm = async (_prompt: string) => true) =>
    decisionCli([selector, "--outcome", ...args, "--port", port], confirm);
  assert.equal((await fetch(url)).status, 403);
  assert.equal(
    (
      await fetch(url, {
        method: "POST",
        headers: { origin, "x-control": "a".repeat(48) },
      })
    ).status,
    403,
  );
  const page = await (await fetch(origin)).text();
  const token = /nonce="([a-f0-9]{48})"/.exec(page)![1]!;
  const headers = { origin, "x-control": token };
  const preview = await (await fetch(url, { headers })).json();
  assert.equal(preview.previous, gate);
  assert.equal(preview.escalations[0].id, gate);
  assert.doesNotMatch(
    JSON.stringify(preview),
    /private-job|unsent-private|bbbbbbbbbbbbbbbb/,
  );
  assert.equal((await fetch(url, { method: "POST", headers })).status, 400);
  assert.equal(
    await invoke(["verified", patch, "1".repeat(64)], async () => false),
    0,
  );
  assert.equal(read().totals.completions, 0);
  assert.equal(
    await invoke(["verified", patch, "1".repeat(64)], async () => {
      recordOutcome(q.db, build.id, {
        kind: "evidence",
        code: "review-passed",
      });
      return true;
    }),
    1,
  );
  assert.equal(read().totals.completions, 0);
  assert.equal(await invoke(["verified", patch, "1".repeat(64)]), 0);
  assert.equal(await invoke(["avoidable", gate, "2".repeat(64)]), 0);
  assert.equal(await invoke(["necessary", gate, "3".repeat(64)]), 1);
  assert.equal(await invoke(["reopened", patch, "4".repeat(64)]), 0);
  assert.equal(await invoke(["verified", patch, "5".repeat(64)]), 0);
  assert.equal(await invoke(["rejected", patch, "6".repeat(64)]), 1);
  assert.equal(
    await invoke(["reopened", patch, "7".repeat(64)], async () => {
      release = "replacement-release";
      return true;
    }),
    1,
  );
  const result = read();
  assert.equal(result.totals.completions, 2);
  assert.equal(result.totals.repeatCompletions, 1);
  assert.equal(result.totals.reopenings, 1);
  assert.equal(result.totals.escalations, 1);
  assert.equal(result.totals.classified, 1);
  assert.equal(result.totals.avoidable, 1);
  assert.equal(result.totals.interventions, 0);
  assert.equal(result.totals.openWaits, 1);
  assert.equal(
    q.db.prepare("SELECT status FROM jobs WHERE id=?").get(build.id)?.status,
    "ready",
  );
  assert.equal(
    q.db.prepare("SELECT stage FROM deliveries").get()?.stage,
    "merged",
  );
  assert.equal(q.hasTable("decision_events_v1"), false);
  assert.equal(q.db.prepare("SELECT count(*) n FROM controls").get()?.n, 0);
  release = undefined;
  assert.equal((await fetch(url, { method: "POST", headers })).status, 403);
});

test("maintenance rejection and retrospective assessments are bound to an exact attempt and stream", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 110 });
  const q = new Queue(":memory:");
  t.after(() => q.db.close());
  const token = "a".repeat(48);
  const recorder = outcomeRecorder(q, token);
  const finding = "finding-" + "f".repeat(30);
  q.db
    .prepare("INSERT INTO proposals VALUES(?,?,?,?,?,?)")
    .run(finding, project, build.base, secret, "filed", 110);
  const task = {
    ...build,
    id: "maint-evidence",
    finding,
    work: "maintenance" as const,
  };
  q.add(task);
  status(q, task.id, "running");
  status(q, task.id, "held");
  q.db
    .prepare("INSERT INTO controls VALUES(?,?)")
    .run("export:" + task.id, JSON.stringify({ patch }));
  recordOutcome(q.db, task.id, { kind: "open", code: "human", link: secret });
  const view = () => recorder.preview(token, project, task.id);
  const target = view().escalations[0]!.id;
  const assess = {
    project,
    job: task.id,
    previous: view().previous,
    id: "proof-one",
    target,
    code: "necessary" as const,
  };
  assert.throws(() => recorder.attest("bad", assess));
  assert.throws(() =>
    recorder.attest(token, { ...assess, target: "0".repeat(32) }),
  );
  assert.throws(() => recorder.attest(token, assess, () => false));
  recorder.attest(token, assess);
  assert.throws(() =>
    recorder.attest(token, {
      ...assess,
      previous: view().previous,
      id: "another-proof",
    }),
  );
  recorder.attest(token, {
    project,
    job: task.id,
    previous: view().previous,
    id: "rejection-proof",
    candidate: patch,
    code: "rejected",
  });
  const { totals } = report(q.db);
  assert.equal(totals.rejectedAfter, 1);
  assert.equal(totals.classified, 1);
  assert.equal(totals.avoidable, 0);
  assert.equal(totals.interventions, 0);
  assert.equal(totals.openWaits, 1);
  assert.equal(
    q.db.prepare("SELECT state FROM proposals").get()?.state,
    "filed",
  );
  assert.equal(q.db.prepare("SELECT status FROM jobs").get()?.status, "held");
});

test("operator observation rolls back with the reservation and does not count a failed command", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 110 });
  const q = new Queue(":memory:");
  t.after(() => q.db.close());
  q.add(build);
  q.add({ ...build, id: "other" });
  status(q, build.id, "running");
  status(q, build.id, "held");
  observeOperatorAction(q.db, build.id, "reverify");
  status(q, "other", "running");
  status(q, "other", "held");
  status(q, "other", "verifying");
  assert.throws(() =>
    q.tx(() => {
      status(q, build.id, "verifying");
      throw Error("registration failed");
    }),
  );
  assert.equal(report(q.db).totals.interventions, 0);
  q.tx(() => status(q, build.id, "verifying"));
  status(q, build.id, "held");
  status(q, build.id, "verifying");
  const result = report(q.db);
  assert.equal(result.totals.interventions, 1);
  assert.equal(result.totals.objectivesWithIntervention, 1);
  const fact = result.records
    .flatMap((r) => r.history)
    .find((e) => e.kind === "intervention")!;
  assert.equal(fact.actor, "operator");
  assert.equal(fact.code, "reverify");
  assert.equal(fact.job, reference(build.id));
});

test("startup and model failures retain the original error and exactly one boundary", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 101 });
  const q = new Queue(":memory:");
  t.after(() => q.db.close());
  q.add(build);
  status(q, build.id, "running");
  const at = (n: number) => t.mock.timers.setTime(n);
  const error = Error(secret);
  let late: (() => void) | undefined;
  await assert.rejects(
    measureModel(q.db, build.id, async (start) => {
      late = start;
      at(105);
      throw error;
    }),
    (e) => e === error,
  );
  late?.();
  await assert.rejects(
    measureModel(q.db, build.id, async (start) => {
      at(108);
      start();
      at(109);
      start();
      at(120);
      throw error;
    }),
    (e) => e === error,
  );
  assert.equal(
    await measureModel(q.db, build.id, async () => {
      at(125);
      return 7;
    }),
    7,
  );
  const end = timer(q.db, build.id, "provisioning");
  at(128);
  end(false);
  end(true);
  status(q, build.id, "held");
  const result = report(q.db);
  const d = result.pipeline[0]!.durations;
  assert.equal(d.startup!.samples, 2);
  assert.equal(d.startup!.totalMs, 7);
  assert.equal(d.startup!.failures, 1);
  assert.equal(d.model!.samples, 1);
  assert.equal(d.model!.totalMs, 12);
  assert.equal(d.model!.failures, 1);
  assert.equal(d.unsplitModel!.totalMs, 5);
  assert.equal(d.provisioning!.failures, 1);
  assert.equal(d.workerTurn!.failures, 1);
  assert.doesNotMatch(JSON.stringify(result), /unsent|private-job/);
  const unavailable = new DatabaseSync(":memory:");
  unavailable.close();
  let calls = 0;
  assert.equal(
    measure(unavailable, build.id, "checkout", () => ++calls),
    1,
  );
  await assert.rejects(
    measureAsync(unavailable, build.id, "offline", async () => {
      calls++;
      throw error;
    }),
    (e) => e === error,
  );
  assert.equal(calls, 2);
});

test("CI splits at observed serialization and dependency changes across restart", (t) => {
  const s = scenario(t);
  t.mock.timers.enable({ apis: ["Date"], now: 101 });
  const at = (n: number) => t.mock.timers.setTime(n);
  s.q.add(build);
  status(s.q, build.id, "running");
  status(s.q, build.id, "ready");
  at(110);
  delivery(s.q, build, "ci");
  const f = {
    job: build.id,
    root: build.id,
    stage: "ci",
    updated: 110,
    head: "c".repeat(40),
    digest: patch,
    pr: 7,
  };
  at(115);
  observeContention(s.q.db, { ...f, updated: 109 }, "serialization");
  observeContention(s.q.db, { ...f, head: "d".repeat(40) }, "serialization");
  at(120);
  observeContention(s.q.db, f, "serialization");
  s.restart();
  at(130);
  observeContention(s.q.db, f, "serialization");
  const open = report(s.q.db, project, { from: 125, until: 135 });
  assert.equal(open.totals.causeMs.ci, 0);
  assert.equal(open.totals.causeMs.integration, 10);
  assert.equal(open.pipeline[0]!.durations.serialization!.samples, 0);
  assert.equal(open.pipeline[0]!.openPhases.serialization, 1);
  assert.equal(open.pipeline[0]!.coveredMs, 10);
  at(140);
  observeContention(s.q.db, f, "dependency");
  at(150);
  observeContention(s.q.db, f, "clear");
  at(155);
  observeContention(s.q.db, f, "clear");
  at(160);
  s.q.db.exec("UPDATE deliveries SET stage='merging'");
  at(165);
  observeContention(s.q.db, f, "serialization");
  at(170);
  s.q.db.exec("UPDATE deliveries SET stage='merged'");
  const result = report(s.q.db);
  const d = result.pipeline[0]!.durations;
  assert.equal(d.ci!.samples, 2);
  assert.equal(d.ci!.totalMs, 20);
  assert.equal(d.serialization!.totalMs, 20);
  assert.equal(d.dependency!.totalMs, 10);
  assert.equal(d.integration!.totalMs, 10);
  assert.equal(result.totals.causeMs.integration, 30);
  assert.equal(result.totals.causeMs.ci, 20);
  assert.equal(result.totals.causeMs.dependency, 10);
  assert.equal(result.totals.blockedMs, 60);
  assert.equal(
    result.records[0]!.history.filter((e) => e.kind === "contention").length,
    3,
  );
  assert.equal(result.totals.completedObjectives, 0);
  s.restart();
  assert.deepEqual(report(s.q.db), result);
  assert.deepEqual(report(s.q.db, project, { from: 125, until: 135 }), open);
});

test("expiry follows a real stale reservation, never a fresh heartbeat or mere age", (t) => {
  const q = new Queue(":memory:");
  t.after(() => q.db.close());
  t.mock.timers.enable({ apis: ["Date"], now: 101 });
  q.add(build);
  q.db
    .prepare("UPDATE jobs SET status='running',started=? WHERE id=?")
    .run(101, build.id);
  const now = 101 + 91 * 60000;
  t.mock.timers.setTime(now);
  q.db
    .prepare("INSERT INTO pulses VALUES(?,?,?,?)")
    .run(build.id, now, "model", 1);
  q.recover(now);
  const read = () => report(q.db, project, { from: 100, until: now + 100000 });
  assert.equal(read().pipeline[0]!.expiries.heartbeat, 0);
  t.mock.timers.setTime(now + 90001);
  q.recover(now + 90001);
  q.recover(now + 90001);
  const held = read().pipeline[0]!;
  assert.equal(held.outcome, "held");
  assert.equal(held.expiries.heartbeat, 1);
  assert.equal(held.durations.workerTurn!.failures, 1);
  observeExpiry(q.db, build.id, "ci", now + 100000);
  assert.equal(read().pipeline[0]!.expiries.ci, 0);
});

test("unfinished specialist evidence cannot create a critical path", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 101 });
  const q = new Queue(":memory:");
  t.after(() => q.db.close());
  q.add(build);
  status(q, build.id, "running");
  status(q, build.id, "verifying");
  status(q, build.id, "review");
  const { issue, boardDigest, ...scope } = build;
  q.add({
    ...scope,
    kind: "audit",
    id: "security",
    subject: build.id,
    specialist: "security",
  });
  const final = {
    ...build,
    kind: "review" as const,
    id: build.id + "-review",
    parent: build.id,
  };
  q.add(final);
  status(q, "security", "running");
  // Replay deliberately incomplete history without asking the router to claim it.
  status(q, final.id, "running");
  status(q, final.id, "held");
  const bucket = report(q.db).pipeline[0]!;
  assert.equal(bucket.reviewCriticalPath.samples, 0);
  assert.equal(bucket.durations.reviewHandoff!.samples, 0);
  assert.equal(bucket.durations.final!.failures, 1);
});

for (const change of ["requeue", "rerun", "admission"] as const)
  test(
    "specialist " +
      change +
      " invalidates an in-flight final review path across restart",
    (t) => {
      const s = scenario(t);
      t.mock.timers.enable({ apis: ["Date"], now: 101 });
      const at = (n: number) => t.mock.timers.setTime(n);
      const set = (id: string, state: string) => status(s.q, id, state);
      s.q.add(build);
      set(build.id, "running");
      set(build.id, "verifying");
      at(110);
      set(build.id, "review");
      const { issue, boardDigest, ...scope } = build;
      const addBranch = (specialist: "security" | "architecture") =>
        s.q.add({
          ...scope,
          kind: "audit",
          id: specialist,
          subject: build.id,
          specialist,
        });
      addBranch("security");
      const final = build.id + "-review";
      s.q.add({ ...build, kind: "review", id: final, parent: build.id });
      at(115);
      set("security", "running");
      at(120);
      set("security", "complete");
      at(125);
      set(final, "running");
      at(130);
      if (change === "admission") addBranch("architecture");
      else set("security", "queued");
      if (change === "rerun") {
        set("security", "running");
        at(135);
        set("security", "complete");
      }
      s.restart();
      at(140);
      set(final, "held");
      const bucket = () => report(s.q.db).pipeline[0]!;
      const invalidated = bucket();
      assert.equal(invalidated.reviewCriticalPath.samples, 0);
      assert.equal(invalidated.reviewCriticalPath.totalMs, null);
      assert.equal(invalidated.durations.final!.failures, 1);
      assert.equal(invalidated.durations.final!.totalMs, 15);
      assert.equal(invalidated.durations.reviewHandoff!.totalMs, 5);
      if (change !== "rerun") {
        const branch = change === "admission" ? "architecture" : "security";
        at(145);
        set(branch, "running");
        at(150);
        set(branch, "complete");
      }
      at(155);
      set(final, "queued");
      at(160);
      set(final, "running");
      at(170);
      set(final, "ready");
      const fresh = bucket().reviewCriticalPath;
      assert.equal(fresh.samples, 1);
      assert.equal(fresh.failures, 0);
      assert.equal(fresh.totalMs, 60);
      assert.equal(fresh.handoff.totalMs, change === "rerun" ? 25 : 10);
      s.restart();
      assert.deepEqual(bucket().reviewCriticalPath, fresh);
    },
  );

test("checkout batches read-only coordinates and rejects changed or ambiguous inputs on every invocation", () => {
  const cwd = resolve("work", "fixture");
  const dir = resolve("repos", "fixture.git");
  let head = build.base,
    common = dir,
    top = cwd,
    branch = "",
    suffix = "";
  const calls: string[][] = [];
  const read = (where: string, ...args: string[]) => {
    assert.equal(where, cwd);
    calls.push(args);
    if (args[0] === "branch") return branch;
    return [common, top, head].join("\r\n") + suffix;
  };
  const check = () => assertCheckoutIdentity(cwd, dir, build.base, read);
  check();
  assert.deepEqual(calls, [
    [
      "rev-parse",
      "--path-format=absolute",
      "--git-common-dir",
      "--show-toplevel",
      "HEAD",
    ],
    ["branch", "--show-current"],
  ]);
  head = "e".repeat(40);
  assert.throws(check, /Unexpected checkout/);
  head = build.base;
  branch = "topic";
  assert.throws(check, /Unexpected checkout/);
  branch = "";
  common = resolve("elsewhere");
  assert.throws(check, /Unexpected checkout/);
  common = dir;
  top = resolve("other-worktree");
  assert.throws(check, /Unexpected checkout/);
  top = cwd;
  suffix = "\nextra";
  assert.throws(check, /Unexpected checkout/);
  suffix = "";
  check();
  assert.equal(calls.filter(([op]) => op === "rev-parse").length, 7);
  assert.throws(
    () =>
      checkoutCoordinates(cwd, () => {
        throw Error("read failed");
      }),
    /read failed/,
  );
});

test("a queued image blocker ends a prior capacity wait without a claim", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 110 });
  const q = new Queue(":memory:");
  t.after(() => q.db.close());
  q.add(build);
  capacityWait(q.db, build.id, true);
  t.mock.timers.setTime(130);
  await dispatch(q, {
    stopped: () => false,
    deadline: 190,
    limit: 1,
    imageReady: () => false,
    read: async () => {
      throw Error("unexpected probe");
    },
    execute: async () => {
      throw Error("unexpected claim");
    },
  });
  const result = report(q.db);
  assert.equal(result.totals.causeMs.worker, 20);
  assert.equal(result.totals.causeMs.dependency, 70);
  assert.equal(result.totals.attempts, 0);
  assert.equal(q.db.prepare("SELECT status FROM jobs").get()?.status, "queued");
});

test("claiming the last worker slot preserves the competing capacity wait", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 110 });
  const q = new Queue(":memory:", false);
  t.after(() => q.db.close());
  const other = { ...build, id: "second-job", issue: 72 };
  for (const task of [build, other]) {
    q.add(task);
    capacityWait(q.db, task.id, true);
  }
  const occupied = q.db.prepare(
    "INSERT INTO deliveries(root,project,job,stage,branch,updated) VALUES(?,?,?,'replaying',?,?)",
  );
  for (let i = 1; i < jobLimit; i++) {
    const id = "occupied-" + i;
    occupied.run(id, id, id, id, Date.now());
  }
  t.mock.timers.setTime(130);
  const lane = lanes[0]!;
  const m = {
    owner: "a".repeat(64),
    at: Date.now(),
    windows: ([10080] as const).map((windowDurationMins) => ({
      windowDurationMins,
      usedPercent: 0,
      resetsAt: Math.floor(Date.now() / 1000) + windowDurationMins * 60,
    })),
  };
  q.connect(lane, m);
  const claim = q.route([{ lane, m }]);
  assert.ok(claim);
  const waiting = claim.task.id === build.id ? other.id : build.id;
  assert.equal(
    q.db.prepare("SELECT status FROM jobs WHERE id=?").get(waiting)?.status,
    "queued",
  );
  assert.deepEqual(
    q.db
      .prepare("SELECT job FROM outcome_capacity_v1")
      .all()
      .map((r) => r.job),
    [reference(waiting)],
  );
  const result = report(q.db);
  const waits = result.records
    .flatMap((r) => r.waits)
    .filter((x) => x.cause === "worker");
  assert.equal(waits.length, 2);
  assert.equal(
    waits.find((x) => x.attempt === reference(claim.task.id))?.end,
    130,
  );
  const open = waits.find((x) => x.attempt === reference(waiting));
  assert.equal(open?.end, null);
  assert.equal(open?.ageMs, 90);
  assert.equal(result.totals.causeMs.worker, 110);
  assert.equal(result.totals.attempts, 1);
});

for (const classification of ["avoidable", "necessary"] as const)
  test(
    "historical and answer assessments replay together · " + classification,
    (t) => {
      const s = scenario(t);
      t.mock.timers.enable({ apis: ["Date"], now: 110 });
      const token = "a".repeat(48);
      const context = { paused: false, delivery: true, release: secret };
      const log = () => decisionRecorder(s.q, token, () => context);
      const evidence = () => outcomeRecorder(s.q, token);
      const view = () => evidence().preview(token, project, build.id);
      const request = (id: string) => ({
        id,
        root: build.id,
        revision: decision(s.q, build.id, context)!.revision,
        source: secret,
        rationale: secret,
      });
      s.q.add(build);
      const observation = {
        ...request("question"),
        topic: {
          key: "question",
          behavior: secret,
          audience: secret,
          assumptions: secret,
        },
        reason: "product-question" as const,
      };
      const opened = observeDecision(s.q, context, observation);
      assert.deepEqual(log().observe(observation), opened);
      assert.equal(view().escalations.length, 1);
      assert.equal("answer" in evidence(), false);
      const target = view().escalations[0]!.id;
      const base = { project, job: build.id };
      evidence().attest(token, {
        ...base,
        previous: view().previous,
        id: "assessment",
        target,
        code: "avoidable",
      });
      s.restart();
      t.mock.timers.setTime(120);
      const answer = {
        ...request("answer"),
        previous: "question",
        outcome: "resolved" as const,
        classification,
      };
      log().answer(token, answer);
      log().answer(token, answer);
      const conflict = classification === "necessary";
      const escalation = view().escalations[0]!;
      assert.equal(escalation.classified, !conflict);
      assert.equal(escalation.conflicted ?? false, conflict);
      assert.throws(() =>
        evidence().attest(token, {
          ...base,
          previous: view().previous,
          id: "third-assessment",
          target,
          code: "necessary",
        }),
      );
      status(s.q, build.id, "running");
      status(s.q, build.id, "ready");
      delivery(s.q, build, "merged");
      for (const code of ["verified", "reopened"] as const)
        evidence().attest(token, {
          ...base,
          previous: view().previous,
          id: code + "-proof",
          candidate: patch,
          code,
        });
      const result = report(s.q.db);
      const { totals } = result;
      assert.equal(totals.unknown, 0);
      assert.equal(totals.escalations, 1);
      assert.equal(totals.classified, Number(!conflict));
      assert.equal(totals.avoidable, Number(!conflict));
      assert.equal(totals.classificationConflicts, Number(conflict));
      assert.equal(totals.unclassified, Number(conflict));
      assert.equal(totals.interventions, 1);
      assert.equal(totals.causeMs.human, 10);
      assert.equal(totals.completions, 1);
      assert.equal(totals.reopenings, 1);
      assert.equal(
        result.records[0]!.history.filter((e) => e.kind === "classification")
          .length,
        2,
      );
      assert.doesNotMatch(
        JSON.stringify(result),
        /unsent-private|third-assessment|verified-proof/,
      );
      s.restart();
      assert.deepEqual(report(s.q.db), result);
      assert.deepEqual(view().escalations[0], escalation);
    },
  );

test("all-project trends agree with individual project windows across restart", (t) => {
  const s = scenario(t);
  t.mock.timers.enable({ apis: ["Date"], now: 70 });
  const finding = "finding-" + "e".repeat(30);
  s.q.db
    .prepare("INSERT INTO proposals VALUES(?,?,?,?,?,?)")
    .run(finding, "conductor", build.base, secret, "pending", 70);
  s.q.add(build);
  t.mock.timers.setTime(120);
  status(s.q, build.id, "running");
  s.q.db
    .prepare("UPDATE proposals SET state='discarded' WHERE id=?")
    .run(finding);
  const read = () => objectiveReport(s.q.db, w).projects;
  const rows = read();
  const a = rows.find((r) => r.project === project)!.outcomes!;
  const b = rows.find((r) => r.project === "conductor")!.outcomes!;
  assert.deepEqual(a, report(s.q.db));
  assert.deepEqual(b, report(s.q.db, "conductor"));
  assert.equal(a.previous!.totals.admissions, 1);
  assert.equal(a.totals.admissions, 0);
  assert.equal(a.totals.attempts, 1);
  assert.equal(a.totals.rejectedBefore, 0);
  assert.equal(b.previous!.totals.proposals, 1);
  assert.equal(b.previous!.totals.rejectedBefore, 0);
  assert.equal(b.totals.rejectedBefore, 1);
  assert.equal(b.totals.attempts, 0);
  assert.doesNotMatch(
    JSON.stringify(rows),
    /unsent-private|private-job|finding-eeee/,
  );
  s.restart();
  assert.deepEqual(read(), rows);
});

test("a stop during image preflight prevents probing and claiming work", async (t) => {
  const q = new Queue(":memory:");
  t.after(() => q.db.close());
  q.add(build);
  let stopped = false;
  const result = await dispatch(q, {
    stopped: () => stopped,
    imageReady: () => {
      stopped = true;
      return true;
    },
    read: async () => {
      throw Error("unexpected probe");
    },
    execute: async () => {
      throw Error("unexpected launch");
    },
    clock: () => 101,
    deadline: 200,
    limit: 1,
  });
  assert.equal(result, "paused");
  assert.equal(
    q.db.prepare("SELECT status FROM jobs WHERE id=?").get(build.id)?.status,
    "queued",
  );
});

// Explicit opt-in. Read only the supervisor's checkout metadata. Exercise
// real process startup and SQLite writes without starting an assignment.
test(
  "local timing microbenchmark",
  { skip: process.env.CONDUCTOR_TIMING_BENCH !== "1" },
  async (t) => {
    const cwd = resolve(import.meta.dirname, "..");
    const read = (where: string, ...args: string[]) =>
      execFileSync("git", args, {
        cwd: where,
        encoding: "utf8",
        windowsHide: true,
        timeout: 15000,
        stdio: ["ignore", "pipe", "pipe"],
      }).trim();
    const baseline = () => ({
      head: read(cwd, "rev-parse", "HEAD"),
      common: read(
        cwd,
        "rev-parse",
        "--path-format=absolute",
        "--git-common-dir",
      ),
      top: read(cwd, "rev-parse", "--show-toplevel"),
    });
    const batched = () => checkoutCoordinates(cwd, read);
    const expected = baseline();
    assert.deepEqual(batched(), expected);
    const summarize = (values: number[]) => {
      values.sort((a, b) => a - b);
      return {
        samples: values.length,
        p50Ms: values[Math.ceil(values.length / 2) - 1],
        p95Ms: values[Math.ceil(values.length * 0.95) - 1],
        totalMs: values.reduce((n, v) => n + v, 0),
      };
    };
    const compare = async (
      name: string,
      before: () => void,
      after: () => void,
    ) => {
      const samples = { before: [] as number[], after: [] as number[] };
      const latency = { before: [] as number[], after: [] as number[] };
      for (let i = 0; i < 20; i++) {
        const order =
          i % 2
            ? (["after", "before"] as const)
            : (["before", "after"] as const);
        for (const key of order) {
          const started = performance.now();
          const responsive = new Promise<number>((done) =>
            setImmediate(() => done(performance.now() - started)),
          );
          (key === "before" ? before : after)();
          samples[key].push(performance.now() - started);
          latency[key].push(await responsive);
        }
      }
      t.diagnostic(
        JSON.stringify({
          name,
          before: summarize(samples.before),
          after: summarize(samples.after),
          callbackBefore: summarize(latency.before),
          callbackAfter: summarize(latency.after),
        }),
      );
    };
    await compare(
      "checkout coordinates",
      () => assert.deepEqual(baseline(), expected),
      () => assert.deepEqual(batched(), expected),
    );
    const s = scenario(t);
    s.q.add(build);
    const operations = 10;
    let calls = 0;
    const effect = () => ++calls;
    const plain = () => {
      for (let i = 0; i < operations; i++) effect();
    };
    const measured = () => {
      for (let i = 0; i < operations; i++)
        measure(s.q.db, build.id, "checkout", effect);
    };
    plain();
    measured();
    await compare("ten effects versus ten journaled effects", plain, measured);
    assert.equal(calls, 42 * operations);
    assert.equal(
      s.q.db
        .prepare(
          "SELECT count(*) n FROM outcome_events_v1 WHERE kind='passed' AND code='checkout'",
        )
        .get()?.n,
      21 * operations,
    );
  },
);
