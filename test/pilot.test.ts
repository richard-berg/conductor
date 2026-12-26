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
  requestPilot,
  scanPilots,
} from "../src/pilot.ts";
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

test("only the unedited operator command on a Conductor issue can assign the pilot", () => {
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

test("first scan ignores history and only a fresh matching command reaches intake once", (t) => {
  const q = new Queue(":memory:");
  t.after(() => q.db.close());
  let calls = 0;
  const read = () => [
    [
      { ...comment, created_at: "2026-12-25", updated_at: "2026-12-25" },
      { ...comment, body: "please" },
      comment,
    ],
  ];
  const queue = () => {
    calls++;
    return admit(q, task, "comment-42");
  };
  scanPilots(q, at - 1000, read, queue);
  assert.equal(calls, 0);
  scanPilots(q, at + 1000, read, queue);
  scanPilots(q, at + 2000, read, queue);
  assert.equal(calls, 1);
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

test("a retry requires the matching recorded build, even with a plausible job name", (t) => {
  const q = new Queue(":memory:");
  t.after(() => q.db.close());
  admit(q, task, "operator");
  const retry = { ...task, id: "retry-" + "a".repeat(28) };
  assert.throws(() => q.add(retry), /assignment changed/);
  assert.throws(() => q.add(retry, "other"), /assignment changed/);
  assert.ok(
    q.tx(() => deferInfrastructure(q, task, "Command failed: docker run")),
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
