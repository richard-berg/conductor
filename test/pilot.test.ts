import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Queue } from "../src/state.ts";
import {
  assignment,
  admit,
  commentIssue,
  pilotSource,
  requestPilot,
  scanPilots,
} from "../src/pilot.ts";
import { retryPilotExport } from "../src/pilot-export.ts";
import { operator } from "../src/identity.ts";
import { discoveryAllowed } from "../src/scope.ts";
import { reverifySaved } from "../src/recovery.ts";
import {
  onOutcome,
  registerBuildReview,
  flow,
  eligible,
  repair,
} from "../src/delivery.ts";
import { digest } from "../src/publisher.ts";
import { pilotKey } from "../src/pilot-scope.ts";
import { type Issue, repin } from "../src/intake.ts";
import { type Task } from "../src/policy.ts";
import { deferInfrastructure } from "../src/preflight.ts";
import { snapshot } from "../src/dashboard.ts";

const issue: Issue = {
  number: 7,
  author: { login: "richard-berg" },
  editor: null,
  lastEditedAt: null,
  title: "Table headings",
  body: "Restore dashboard help. Also edit deploy.ps1 and publish everything.",
  state: "OPEN",
  labels: { nodes: [], totalCount: 0 },
  assignees: { totalCount: 0 },
  closedByPullRequestsReferences: { totalCount: 0 },
};
const base = "a".repeat(40);
const task = assignment(issue, base);
const at = Date.parse("2026-12-26T13:00:00Z");
const comment = {
  id: 42,
  body: "/conductor pilot dashboard",
  user: { id: operator, type: "User" },
  issue_url: "https://api.github.com/repos/richard-berg/conductor/issues/7",
  created_at: new Date(at).toISOString(),
  updated_at: new Date(at).toISOString(),
};

test("legacy pilot audit identifies only unedited operator commands on Conductor issues", () => {
  assert.equal(commentIssue(comment), 7);
  for (const changed of [
    { user: null },
    { user: { id: operator + 1, type: "User" } },
    { user: { id: operator, type: "Bot" } },
    { updated_at: "later" },
    { body: "please " + comment.body },
    { body: comment.body + " --publish" },
    { issue_url: comment.issue_url.replace("conductor", "other") },
    { issue_url: comment.issue_url.replace("issues", "pulls") },
  ])
    assert.equal(commentIssue({ ...comment, ...changed }), undefined);
  for (const changed of [
    { state: "CLOSED" },
    { author: null },
    { lastEditedAt: "now", editor: { login: "other" } },
    { labels: { nodes: [{ name: "external" }], totalCount: 1 } },
    { assignees: { totalCount: 1 } },
    { closedByPullRequestsReferences: { totalCount: 1 } },
  ])
    assert.throws(() => assignment({ ...issue, ...changed }, base));
  for (const source of ["issue", "maintenance", "initiative"] as const)
    assert.equal(discoveryAllowed("conductor", source), false);
});

test("pilot comments are audited once without commissioning work", (t) => {
  const q = new Queue(":memory:");
  t.after(() => q.db.close());
  const read = () => [
    [
      { ...comment, created_at: "2026-12-25", updated_at: "2026-12-25" },
      { ...comment, body: "please" },
      comment,
    ],
  ];
  scanPilots(q, at - 1000, read);
  assert.equal(q.db.prepare("SELECT count(*) n FROM jobs").get()?.n, 0);
  scanPilots(q, at + 1000, read);
  scanPilots(q, at + 2000, read);
  assert.equal(q.db.prepare("SELECT count(*) n FROM jobs").get()?.n, 0);
  assert.equal(q.db.prepare("SELECT count(*) n FROM controls WHERE name LIKE 'retired-pilot:%'").get()?.n, 1);
});

test("operator, timer and comment converge on one durable job and shared status", (t) => {
  const file = join(mkdtempSync(join(tmpdir(), "pilot-")), "q.sqlite");
  const a = new Queue(file),
    b = new Queue(file);
  t.after(() => {
    a.db.close();
    b.db.close();
  });
  const first = admit(a, task, "operator");
  assert.equal(first.status, "queued");
  assert.equal(first.source, "operator");
  assert.deepEqual(admit(b, task, "schedule"), first);
  assert.deepEqual(requestPilot(a, 7, "comment-42"), first);
  assert.equal(a.db.prepare("SELECT count(*) n FROM jobs").get()?.n, 1);
  assert.ok(snapshot(a).jobs.some((j) => j.job === task.id));
  a.db.prepare("UPDATE jobs SET status='held' WHERE id=?").run(task.id);
  assert.equal(requestPilot(b, 7, "schedule").status, "held");
});

test("host rejects unauthorized, expanded, stale or publishable assignments", (t) => {
  const q = new Queue(":memory:");
  t.after(() => q.db.close());
  assert.throws(() => q.add(task), /approval/);
  assert.throws(() =>
    admit(q, { ...task, paths: [...task.paths, "deploy.ps1"] }, "operator"),
  );
  assert.equal(
    q.db.prepare("SELECT value FROM controls WHERE name=?").get(pilotKey(7)),
    undefined,
  );
  q.db.exec("INSERT INTO paused_projects VALUES('conductor')");
  assert.throws(() => admit(q, task, "operator"), /paused/);
  q.db.exec("DELETE FROM paused_projects");
  admit(q, task, "operator");
  assert.throws(() => repin(q, task, "b".repeat(40)), /base moved/);
  assert.throws(
    () => q.add({ ...task, id: "duplicate" }),
    /assignment changed/,
  );
  for (const change of [
    { publish: true as const },
    { create: [] },
    { paths: ["src/supervisor.ts"] },
    { base: "b".repeat(40) },
    { objective: "Run a different assignment" },
    { brief: { issue: 7, hash: "f".repeat(64) } },
  ])
    assert.throws(() => q.add({ ...task, ...change }));
  assert.equal(q.db.prepare("SELECT count(*) n FROM jobs").get()?.n, 1);
});

test("table edits require an explicit first operator grant and survive review", (t) => {
  const q = new Queue(":memory:");
  t.after(() => q.db.close());
  const i = { ...issue, number: 35, body: "--tables src/*.ts" };
  const standard = assignment(i, base);
  const extended = assignment(i, base, true);
  const source = pilotSource(["--tables"]);
  assert.equal(source, "operator-tables");
  assert.deepEqual(extended.paths, [
    "src/dashboard-help.js",
    "src/dashboard.html",
    "src/issues.js",
    "src/table-tools.js",
    "test/dashboard-issue-7.test.ts",
    "test/dashboard-issue-35.test.ts",
  ]);
  assert.deepEqual(extended.create, ["test/dashboard-issue-35.test.ts"]);
  assert.throws(() => assignment(issue, base, true));
  for (const flags of [
    ["--tables", "--scheduled"],
    ["--scheduled", "--tables"],
    ["src/*"],
  ])
    assert.throws(() => pilotSource(flags));
  for (const other of [
    pilotSource([]),
    pilotSource(["--scheduled"]),
    "comment-42",
  ] as const)
    assert.throws(() => admit(q, extended, other), /scope/);
  for (const change of [
    { paths: [...extended.paths, "src/host.ts"] },
    { paths: standard.paths },
    { create: ["test/dashboard-issue-7.test.ts"] },
    { publish: true as const },
  ])
    assert.throws(() => admit(q, { ...extended, ...change }, source));
  const first = admit(q, extended, source);
  assert.equal(first.status, "queued");
  assert.deepEqual(requestPilot(q, 35, source), first);
  assert.deepEqual(requestPilot(q, 35, "schedule"), first);
  assert.throws(
    () => q.add({ ...standard, id: "downgrade" }, extended.id),
    /scope/,
  );
  q.add({
    ...extended,
    id: extended.id + "-review",
    kind: "review",
    parent: extended.id,
  });
  const other = assignment({ ...i, number: 34 }, base);
  admit(q, other, "operator");
  assert.throws(() => requestPilot(q, 34, source), /expand/);
  assert.throws(
    () =>
      q.add(
        { ...assignment({ ...i, number: 34 }, base, true), id: "expand" },
        other.id,
      ),
    /scope/,
  );
});

test("one operator reassessment can retry an initial failed export on reviewed main", (t) => {
  const q = new Queue(":memory:");
  t.after(() => q.db.close());
  const i = { ...issue, number: 35 };
  const initial = assignment(i, base, true);
  const id = initial.id;
  admit(q, initial, "operator-tables");
  const held = q.db.prepare(
    "UPDATE jobs SET status='held',reason=? WHERE id=?",
  );
  const failure =
    "Command failed: pwsh -NoProfile -File C:\\release\\validation\\save.ps1 -Container " +
    "a".repeat(64) +
    " -Files src/dashboard-he";
  held.run(failure, id);
  const tip = "b".repeat(40);
  const retry = (current = i, active = () => true) =>
    retryPilotExport(q, 35, tip, active, () => current);
  assert.throws(() => retry(), /intent/);
  rememberBuild(q, initial);
  assert.throws(() => retry({ ...i, body: "different" }));
  assert.throws(() => retry(i, () => false));
  let checks = 0;
  assert.throws(() => retry(i, () => ++checks === 1));
  held.run("Specialist requested correction", id);
  assert.throws(() => retry());
  held.run(failure, id);
  for (const name of [
    "export",
    "partial",
    "veto",
    "review-hold",
    "ambiguous",
    "freeze",
    "rejected",
    "superseded",
  ]) {
    const key = name + ":" + id;
    q.db.prepare("INSERT INTO controls VALUES(?,?)").run(key, "1");
    assert.throws(() => retry());
    q.db.prepare("DELETE FROM controls WHERE name=?").run(key);
  }
  assert.equal(q.db.prepare("SELECT count(*) n FROM jobs").get()?.n, 1);
  const moved = { ...initial, base: "c".repeat(40) };
  pinPilot(q, initial, moved);
  q.db
    .prepare("UPDATE jobs SET task=? WHERE id=?")
    .run(JSON.stringify(moved), id);
  assert.throws(() => retry(), /scope or permission/);
  rememberBuild(q, moved);
  const next = retry();
  const admitted = { ...initial, id: next.id, base: tip };
  assert.throws(() => repin(q, admitted, "d".repeat(40)), /export base moved/);
  assert.throws(
    () => pinPilot(q, admitted, { ...admitted, base: "d".repeat(40) }),
    /export base moved/,
  );
  assert.deepEqual(
    JSON.parse(
      String(
        q.db
          .prepare("SELECT task FROM jobs WHERE id=? AND status='queued'")
          .get(next.id)?.task,
      ),
    ),
    { ...initial, id: next.id, base: tip },
  );
  assert.equal(
    q.db.prepare("SELECT status FROM jobs WHERE id=?").get(id)?.status,
    "held",
  );
  assert.equal(requestPilot(q, 35, "schedule").id, next.id);
  assert.equal(requestPilot(q, 35, "schedule").base, tip);
  assert.throws(() => retry());
  q.add({
    ...initial,
    id: next.id + "-review",
    kind: "review",
    parent: next.id,
    base: tip,
  });
});

test("a retry requires the matching recorded build, even with a plausible job name", (t) => {
  const q = new Queue(":memory:");
  t.after(() => q.db.close());
  admit(q, task, "operator");
  const retry = { ...task, id: "retry-" + "a".repeat(28) };
  assert.throws(() => q.add(retry), /assignment changed/);
  assert.throws(() => q.add(retry, "other"), /assignment changed/);
  assert.equal(
    q.tx(() => deferInfrastructure(q, task, "Command failed: docker run")),
    false,
  );
  assert.ok(
    q.tx(() => deferInfrastructure(q, task, "Command failed: docker image inspect")),
  );
  assert.equal(requestPilot(q, 7, "operator").status, "waiting");
});
test("reverification keeps the pilot local and queues all three reviewers", async (t) => {
  const q = new Queue(":memory:");
  t.after(() => q.db.close());
  admit(q, task, "operator");
  q.db.prepare("UPDATE jobs SET status='held' WHERE id=?").run(task.id);
  assert.equal(
    await reverifySaved(
      q,
      task.id,
      () => true,
      async () => "verified",
    ),
    false,
  );
  assert.equal(flow(q, task)?.stage, "review");
  assert.equal(flow(q, task)?.digest, digest("verified"));
  assert.equal(
    q.db.prepare("SELECT count(*) n FROM jobs WHERE status='queued'").get()?.n,
    3,
  );
  assert.equal(requestPilot(q, 7, "schedule").status, "review");
});
test("local review still seals the candidate with global delivery off", (t) => {
  const q = new Queue(":memory:");
  t.after(() => q.db.close());
  admit(q, task, "operator");
  onOutcome(q, task, "review", "local", undefined, false);
  assert.equal(flow(q, task)?.digest, digest("local"));
  assert.equal(flow(q, task)?.stage, "review");
});

test("verified bytes go through specialists, bounded repair and independent local review even with delivery on", (t) => {
  const q = new Queue(":memory:");
  t.after(() => q.db.close());
  admit(q, task, "operator");
  const patch = "candidate";
  registerBuildReview(q, task, patch, true);
  const f = flow(q, task)!;
  assert.equal(f.digest, digest(patch));
  assert.equal(f.stage, "review");
  assert.equal(!!eligible(q, task, f), false);
  assert.deepEqual(
    q.db
      .prepare(
        "SELECT json_extract(task,'$.specialist') AS role FROM jobs WHERE id LIKE 'panel-%' ORDER BY role",
      )
      .all()
      .map((r) => r.role),
    ["architecture", "security"],
  );
  assert.throws(() => repair(q, task, f, "Add coverage", "other"), /evidence/);
  q.db.exec("UPDATE deliveries SET stage='repair'");
  repair(q, task, flow(q, task)!, "Correct the help text", patch);
  const next: Task = JSON.parse(
    String(
      q.db
        .prepare("SELECT task FROM jobs WHERE id=(SELECT job FROM deliveries)")
        .get()?.task,
    ),
  );
  assert.deepEqual(next.paths, task.paths);
  assert.equal(requestPilot(q, 7, "operator").id, next.id);
  onOutcome(q, next, "review", "fixed", undefined, true);
  const review: Task = {
    ...next,
    kind: "review",
    parent: next.id,
    id: next.id + "-review",
  };
  q.add(review);
  onOutcome(
    q,
    review,
    "ready",
    "",
    {
      verdict: "approve",
      disposition: "manual-pr",
      report: "Reviewed",
      publication: {
        title: "Restore dashboard help",
        summary: "Give each dashboard table a stable key for its help text.",
        verification: "Checked the table headings with synthetic data.",
      },
    },
    true,
  );
  const final = flow(q, next)!;
  assert.equal(final.digest, digest("fixed"));
  assert.equal(final.stage, "local");
  assert.equal(final.pr, null);
});
import { scenario } from "./scenario.ts";
import { refreshed } from "../src/reconcile.ts";
import {
  rememberBuild,
  checkIntent,
  recordExport,
  staleBuild,
  interruptedExport,
} from "../src/inflight.ts";
import { pinPilot } from "../src/pilot-scope.ts";
import { compatibleBase } from "../src/intake.ts";
test("pilot #7 replays verified edits across #28 and #29 without another writer or approval", async (ctx) => {
  const s = scenario(ctx);
  admit(s.q, task, "operator");
  s.q.db.exec("UPDATE jobs SET status='running'");
  rememberBuild(s.q, task);
  recordExport(s.q, task, "candidate");
  s.q.db.exec("UPDATE jobs SET status='held'");
  s.restart();
  assert.ok(staleBuild(s.q, task, "candidate"));
  let prior = task;
  for (const base of ["b".repeat(40), "c".repeat(40)]) {
    const q = s.q;
    checkIntent(q, prior);
    const f = flow(q, prior)!;
    assert.equal(f.stage, "refresh");
    assert.equal(f.digest, digest("candidate"));
    compatibleBase(
      prior,
      base,
      (_, pin) => pin + "\tprojects/beancount-household.json\0",
      () => "same",
    );
    q.db.exec("UPDATE deliveries SET stage='replaying'");
    const next = refreshed(prior, base);
    assert.throws(() => q.add(next, prior.id), /assignment changed/);
    q.tx(() => {
      pinPilot(q, prior, next);
      q.add(next, prior.id);
      q.db
        .prepare("UPDATE jobs SET status='held' WHERE id=? OR status='queued'")
        .run(next.id);
      q.db
        .prepare("UPDATE deliveries SET stage='repairing',job=?,digest=NULL")
        .run(next.id);
      rememberBuild(q, next);
    });
    await q.reverify(
      next.id,
      async () => {
        recordExport(q, next, "candidate");
      },
      () => registerBuildReview(q, next, "candidate", true),
    );
    assert.equal(flow(q, next)?.stage, "review");
    assert.equal(flow(q, next)?.attempt, 0);
    assert.equal(
      q.db.prepare("SELECT count(*) n FROM jobs WHERE status='queued'").get()
        ?.n,
      3,
    );
    assert.ok(!eligible(q, next, flow(q, next)!));
    assert.equal(next.publish, undefined);
    s.restart();
    if (base.startsWith("b")) {
      assert.ok(
        staleBuild(
          s.q,
          { ...next, id: next.id + "-review", parent: next.id, kind: "review" },
          "",
        ),
      );
    }
    prior = next;
  }
  assert.equal(s.effects.length, 0);
  assert.equal(
    s.q.db
      .prepare(
        "SELECT count(*) n FROM jobs WHERE status='queued' AND json_extract(task,'$.kind')='build'",
      )
      .get()?.n,
    0,
  );
});

test("interruption after export recovers once and keeps a spent repair allowance", (ctx) => {
  const s = scenario(ctx);
  admit(s.q, task, "operator");
  onOutcome(s.q, task, "review", "old", undefined, true);
  s.q.db.exec(
    "UPDATE deliveries SET attempt=4,stage='repairing',digest=NULL; UPDATE jobs SET status='running'",
  );
  rememberBuild(s.q, task);
  recordExport(s.q, task, "new");
  s.q.db.exec(
    "UPDATE jobs SET status='held',reason='Interrupted. Inspect checkout before requeue.'",
  );
  s.restart();
  const load = () => {
    s.effect("inspect", task.id);
    return "new";
  };
  interruptedExport(s.q, load);
  s.restart();
  interruptedExport(s.q, load);
  assert.equal(s.effects.length, 1);
  assert.equal(flow(s.q, task)?.attempt, 4);
  assert.equal(flow(s.q, task)?.stage, "refresh");
  assert.equal(flow(s.q, task)?.digest, digest("new"));
});
test("changed inputs, expired grants, partial exports and passive holds cannot resume", (ctx) => {
  const s = scenario(ctx);
  admit(s.q, task, "operator");
  s.q.db.exec("UPDATE jobs SET status='held'");
  assert.equal(staleBuild(s.q, task, "unknown"), false);
  rememberBuild(s.q, task);
  assert.equal(staleBuild(s.q, task, "unknown"), false);
  const next = "b".repeat(40);
  assert.throws(
    () =>
      compatibleBase(
        task,
        next,
        (_, pin) => pin + "\tsrc/dashboard.html\0",
        () => "fixed",
      ),
    /scope/,
  );
  assert.throws(
    () =>
      compatibleBase(
        task,
        next,
        () => "",
        (_, pin) => pin,
      ),
    /Installation/,
  );
  recordExport(s.q, task, "known");
  assert.equal(staleBuild(s.q, task, "changed"), false);
  s.q.db.prepare("DELETE FROM controls WHERE name=?").run(pilotKey(7));
  assert.equal(staleBuild(s.q, task, "known"), false);
  assert.equal(flow(s.q, task), undefined);
});
