import assert from "node:assert/strict";
import { pilotKey } from "../src/pilot-scope.ts";
import test, { type TestContext } from "node:test";
import { Queue } from "../src/state.ts";
import { assignmentPreview } from "../src/assignment-control.ts";
import {
  commandTransition,
  compareAssignment,
  type BoundaryInput,
} from "../src/command-transition.ts";
import { operator } from "../src/identity.ts";
import { assignment, admit } from "../src/pilot.ts";
import { save } from "../src/delivery.ts";
import { digest } from "../src/publisher.ts";
import { observeUpgrade } from "../src/upgrade.ts";
import { spec } from "../src/registry.ts";
import { scenario } from "./scenario.ts";
import type { Task } from "../src/policy.ts";

const context = { paused: false, delivery: true, release: "shadow-test" };
const head = "d".repeat(40),
  base = "a".repeat(40),
  tree = "b".repeat(40);
const root = "board-tactus-71";
const task: Task = {
  id: root,
  project: "tactus",
  kind: "build",
  priority: 1,
  issue: 71,
  work: "issue",
  objective: "secret-objective",
  boardDigest: "b".repeat(64),
  paths: ["src/header.ts", "test/header.test.ts"],
  create: [],
  base,
};
const at = Date.parse("2026-12-26T13:00:00Z");
const time = new Date(at).toISOString();
const boundary = (inputs: BoundaryInput[]) => ({
  since: at - 1,
  through: at + 1,
  complete: true,
  inputs,
});
function input(id: number, verb: string): BoundaryInput {
  return {
    surface: "pull",
    repository: spec("tactus").repository,
    number: 22,
    head,
    activity: {
      kind: "issue",
      c: {
        id,
        user: { id: operator, login: "richard-berg", type: "User" },
        created_at: time,
        updated_at: time,
        body: "/conductor " + verb,
      },
    },
  };
}
function memory(t: TestContext) {
  const q = new Queue(":memory:");
  t.after(() => q.db.close());
  return q;
}
function managed(t: TestContext) {
  const q = memory(t);
  q.add(task);
  q.recordLocal(task, "tested");
  q.db.exec("UPDATE jobs SET status='ready'");
  q.db
    .prepare(
      "INSERT INTO deliveries(root,project,job,branch,stage,pr,head,tree,digest,updated) VALUES(?,?,?,'topic','held',22,?,?,?,1)",
    )
    .run(root, task.project, root, head, tree, digest("private-patch"));
  q.db
    .prepare("INSERT INTO revisions VALUES(?,?,?,?,?,?,?)")
    .run(root, root, head, base, tree, 22, 1);
  save(q, "draft:" + root, "yes");
  return q;
}
function lock(q: Queue) {
  q.db.exec("PRAGMA query_only=ON");
}
function changes(q: Queue) {
  return q.db.prepare("SELECT total_changes() AS n").get()?.n;
}

test("qualification refuses writable or file-backed queues and consumes the private upgrade observation without recording progress", (t) => {
  const s = scenario(t);
  const q = managed(t);
  assert.throws(() => commandTransition(q, "tactus", context), /query-only/);
  lock(s.q);
  assert.throws(() => commandTransition(s.q, "tactus", context), /in-memory/);
  s.q.db.exec("PRAGMA query_only=OFF");
  // Populate a disposable observation using the existing offline upgrade seam.
  observeUpgrade(
    q,
    s.root,
    context.release,
    () => true,
    (items) =>
      new Map(
        items.map((i) => [i.root, { state: "closed", pr: 22, at, sha: head }]),
      ),
  );
  lock(q);
  const before = changes(q);
  const run = () => commandTransition(q, "tactus", context);
  const result = run();
  assert.deepEqual(run(), result);
  assert.equal(result.coverage.observation, "available");
  assert.equal(result.coverage.matched, 1);
  assert.equal(result.boundary, "unknown");
  assert.equal(result.counts.assignments, 1);
  assert.equal(result.counts.unauthorizedEscalation, 0);
  assert.equal(changes(q), before);
  assert.equal(q.db.isTransaction, false);
  assert.equal(
    q.db.prepare("SELECT stage FROM deliveries").get()?.stage,
    "held",
  );
  assert.equal(s.effects.length, 0);
});

test("production PR grammar and actual shared offers expose differences without executing a request", (t) => {
  const q = managed(t);
  const verbs = [
    "review",
    "retry",
    "repair",
    "repair +1",
    "hold",
    "resume",
    "approve",
  ];
  const inputs = verbs.map((verb, i) => input(i + 1, verb));
  lock(q);
  const before = changes(q);
  const report = commandTransition(q, "tactus", context, boundary(inputs));
  const actual = assignmentPreview(q, "tactus/pull/22", context).choices[0]!;
  assert.deepEqual(
    report.rows[0]!.offered,
    actual.options.map((o) => o.action),
  );
  assert.deepEqual(report.rows[0]!.offered, [
    "retry",
    "changes",
    "pause",
    "cancel",
  ]);
  assert.deepEqual(
    report.pending.map((p) => [p.legacy, p.local, p.difference]),
    [
      ["review", null, "read-evidence-only"],
      ["retry", "retry", "fresh-selection-required"],
      ["repair", "changes", "explicit-feedback-required"],
      ["repair +1", "extra", "not-offered"],
      ["hold", "pause", "assignment-pause-only"],
      ["resume", "resume", "not-offered"],
      ["approve", "approve", "not-offered"],
    ],
  );
  assert.equal(report.differences["not-offered"], 3);
  assert.equal(report.counts.pending, 7);
  assert.equal(report.counts.pendingUnknown, 0);
  assert.equal(report.counts.unauthorizedEscalation, 0);
  assert.equal(changes(q), before);
  assert.equal(
    q.db
      .prepare("SELECT count(*) n FROM controls WHERE name GLOB 'assignment-*'")
      .get()?.n,
    0,
  );
  assert.doesNotMatch(
    JSON.stringify(report),
    /secret-objective|private-patch|header\.ts|richard-berg|\/conductor|board-tactus-71/,
  );
});

test("every exact legacy hold survives, and a local resume cannot release a freeze or confer authority", (t) => {
  for (const name of [
    "freeze",
    "veto",
    "review-hold",
    "single",
    "rejected",
    "ambiguous",
  ]) {
    const q = managed(t);
    save(q, name + ":" + root, "private-hold-value");
    lock(q);
    const result = commandTransition(
      q,
      "tactus",
      context,
      boundary([input(1, "resume"), input(2, "repair +1")]),
    );
    assert.equal(result.categories[name]?.assignments, 1, name);
    assert.deepEqual(result.rows[0]!.offered, ["pause", "cancel"], name);
    assert.equal(result.differences["not-offered"], 2);
    assert.equal(result.counts.unauthorizedEscalation, 0);
    assert.equal(
      q.db
        .prepare("SELECT value FROM controls WHERE name=?")
        .get(name + ":" + root)?.value,
      "private-hold-value",
    );
    assert.doesNotMatch(JSON.stringify(result), /private-hold-value/);
  }
  const q = managed(t);
  save(q, "freeze:" + root, "operator");
  save(q, "assignment-pause:" + root, "saved-pause");
  save(q, "human:" + root, "required");
  lock(q);
  const result = commandTransition(
    q,
    "tactus",
    context,
    boundary([input(1, "resume")]),
  );
  assert.deepEqual(result.rows[0]!.offered, ["resume", "cancel"]);
  assert.equal(result.categories.freeze?.assignments, 1);
  assert.equal(result.categories["human-merge"]?.assignments, 1);
  assert.equal(result.pending[0]?.difference, "assignment-pause-only");
  assert.equal(result.counts.unauthorizedEscalation, 0);
  assert.equal(
    q.db
      .prepare(
        "SELECT count(*) n FROM controls WHERE name IN ('freeze:board-tactus-71','assignment-pause:board-tactus-71','human:board-tactus-71')",
      )
      .get()?.n,
    3,
  );
});

test("uncertain writes fence continuation, retired work stays inert and injected unsafe offers are counted", (t) => {
  for (const stage of ["publishing", "merging", "sync"]) {
    const q = managed(t);
    q.db.prepare("UPDATE deliveries SET stage=?").run(stage);
    save(q, "assignment-pause:" + root, "saved");
    lock(q);
    const result = commandTransition(q, "tactus", context);
    assert.deepEqual(result.rows[0]!.offered, ["cancel"]);
    assert.equal(result.categories.uncertain?.assignments, 1);
    const item = assignmentPreview(q, root, context).choices[0]!;
    const unsafe = compareAssignment({
      ...item,
      options: [
        ...item.options,
        { action: "resume", effect: "unsafe" },
        { action: "extra", effect: "unsafe" },
        { action: "approve", effect: "unsafe" },
      ],
    });
    assert.deepEqual(unsafe.unauthorized, ["resume", "extra", "approve"]);
    assert.equal(
      q.db.prepare("SELECT stage FROM deliveries").get()?.stage,
      stage,
    );
  }
  const q = managed(t);
  q.db.exec("UPDATE deliveries SET stage='closed'");
  save(q, "ambiguous:" + root, "pending");
  lock(q);
  const report = commandTransition(q, "tactus", context);
  assert.deepEqual(report.rows[0]!.offered, []);
  assert.equal(report.categories.retired?.assignments, 1);
  assert.equal(report.categories.uncertain?.assignments, 1);
});

test("only authenticated legacy outcomes count, and historical bodies and boundary duplicates never become fresh actions", (t) => {
  const q = managed(t);
  const insert = q.db.prepare("INSERT INTO discussion VALUES(?,?,?,?,?,?,?,?)");
  insert.run(
    root,
    head,
    "issue",
    1,
    operator,
    "old",
    "/conductor repair +1",
    "paused",
  );
  insert.run(
    root,
    base,
    "issue",
    2,
    operator,
    "old",
    "secret-body",
    "approval recorded",
  );
  insert.run(
    root,
    head,
    "issue",
    3,
    operator + 1,
    "old",
    "/conductor approve",
    "approval recorded",
  );
  insert.run(
    root,
    head,
    "review",
    4,
    operator,
    "old",
    "/conductor resume",
    "resumed",
  );
  insert.run(
    root,
    head,
    "issue",
    5,
    operator,
    "old",
    "/conductor retry",
    "unknown",
  );
  const edited = input(6, "approve");
  edited.activity.c.updated_at = "later";
  const bot = input(7, "repair");
  bot.activity.c.user.type = "Bot";
  const quoted = input(8, "hold");
  quoted.activity.c.body = "> /conductor hold";
  const stale = input(9, "approve");
  if (stale.surface === "pull") stale.head = base;
  const old = input(10, "retry");
  old.activity.c.created_at = old.activity.c.updated_at = "2020-01-01";
  const review = input(11, "resume");
  review.activity.kind = "review";
  const inputs = [
    input(1, "approve"),
    input(5, "retry"),
    edited,
    bot,
    quoted,
    stale,
    old,
    review,
    input(12, "repair"),
    input(12, "approve"),
    input(13, "unknown secret-input"),
  ];
  lock(q);
  const before = changes(q);
  const report = commandTransition(q, "tactus", context, boundary(inputs));
  assert.equal(report.counts.legacyReceipts, 2);
  assert.deepEqual(report.receiptOutcomes, {
    paused: 1,
    "approval recorded": 1,
  });
  assert.deepEqual(
    report.rows[0]!.receipts.map((r) => r.head),
    ["same", "different"],
  );
  assert.equal(report.ignored.recorded, 2);
  assert.equal(report.ignored["untrusted-or-edited"], 2);
  assert.equal(report.ignored.ordinary, 1);
  assert.equal(report.ignored["outside-interval"], 1);
  assert.equal(report.ignored.duplicate, 1);
  assert.equal(report.counts.pendingUnknown, 2);
  assert.equal(report.differences["unbound-or-stale"], 1);
  assert.equal(report.counts.pending, 3);
  assert.doesNotMatch(
    JSON.stringify(report),
    /secret-body|secret-input|\/conductor/,
  );
  assert.equal(changes(q), before);
});

test("pilot admission is distinct from assignment actions and proposed issue retry remains unsupported", (t) => {
  const q = memory(t);
  const issue = {
    number: 7,
    state: "OPEN",
    author: { login: "richard-berg" },
    editor: null,
    lastEditedAt: null,
    title: "Headings",
    body: "Private pilot requirements",
    labels: { nodes: [], totalCount: 0 },
    assignees: { totalCount: 0 },
    closedByPullRequestsReferences: { totalCount: 0 },
  };
  assert.throws(
    () => admit(q, assignment(issue, base), "comment-40"),
    /Retired/,
  );
  admit(q, assignment(issue, base), "operator");
  // Simulate an admission persisted by the previous release.
  q.db
    .prepare(
      "UPDATE controls SET value=json_set(value,'$.source','comment-40') WHERE name=?",
    )
    .run(pilotKey(7));
  const incoming = (id: number, verb: string, n = 7): BoundaryInput => ({
    surface: "issue",
    repository: spec("conductor").repository,
    number: n,
    issue_url:
      "https://api.github.com/repos/richard-berg/conductor/issues/" + n,
    activity: input(id, verb).activity,
  });
  lock(q);
  const before = changes(q);
  const report = commandTransition(
    q,
    "conductor",
    context,
    boundary([
      incoming(40, "pilot dashboard"),
      incoming(41, "pilot dashboard"),
      incoming(42, "retry"),
      incoming(43, "pilot dashboard", 35),
    ]),
  );
  assert.equal(report.categories["private-7"]?.assignments, 1);
  assert.equal(report.ignored.recorded, 1);
  assert.equal(report.inbound["pilot dashboard"], 2);
  assert.equal(report.differences["pilot-already-admitted"], 1);
  assert.equal(report.differences["pilot-preview-missing"], 1);
  assert.equal(report.differences["unsupported-issue-input"], 1);
  const other = commandTransition(
    q,
    "conductor",
    context,
    boundary([incoming(40, "pilot dashboard", 35)]),
  );
  assert.equal(other.ignored.recorded, undefined);
  assert.equal(other.differences["pilot-preview-missing"], 1);
  assert.ok(report.pending.every((r) => r.local === null));
  assert.equal(report.counts.unauthorizedEscalation, 0);
  assert.equal(q.db.prepare("SELECT count(*) n FROM jobs").get()?.n, 1);
  assert.equal(changes(q), before);
});

test("an outside capture cannot consume an in-window ID in either order", (t) => {
  const q = managed(t);
  lock(q);
  const before = changes(q);
  const outside = input(42, "approve");
  outside.activity.c.created_at = outside.activity.c.updated_at = new Date(
    at - 2,
  ).toISOString();
  const inside = input(42, "retry");
  const run = (inputs: BoundaryInput[]) =>
    commandTransition(q, "tactus", context, boundary(inputs));
  const report = run([outside, inside]);
  assert.deepEqual(run([inside, outside]), report);
  assert.equal(report.ignored["outside-interval"], 1);
  assert.equal(report.counts.pending, 1);
  assert.equal(report.counts.pendingUnknown, 1);
  assert.equal(report.pending[0]?.difference, "duplicate-or-conflicting-input");
  assert.equal(report.pending[0]?.local, null);
  assert.equal(run([outside, outside]).counts.pending, 0);
  assert.equal(changes(q), before);
});

test("unrelated JSON sources cannot suppress an unprocessed PR retry", (t) => {
  const q = managed(t);
  save(q, "unrelated", JSON.stringify({ source: "comment-42" }));
  lock(q);
  const before = changes(q);
  const report = commandTransition(
    q,
    "tactus",
    context,
    boundary([input(42, "retry")]),
  );
  assert.equal(report.ignored.recorded, undefined);
  assert.equal(report.counts.pending, 1);
  assert.equal(report.pending[0]?.legacy, "retry");
  assert.equal(report.pending[0]?.difference, "fresh-selection-required");
  assert.equal(changes(q), before);
});
