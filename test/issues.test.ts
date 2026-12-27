import test from "node:test";
import assert from "node:assert/strict";
import { Queue } from "../src/state.ts";
import {
  dependencyGraph,
  issueStatus,
  retryReconciliation,
  wakeIntake,
  consumeWakeups,
  assignmentIssues,
} from "../src/issues.ts";
import { boardRows, observedRows } from "../src/projects.ts";
import { guidance, type Handoff } from "../src/operator-queue.ts";
import { recordIntake } from "../src/intake.ts";
import { mergeWindow } from "../src/delivery.ts";
import { snapshot } from "../src/dashboard.ts";
import type { Task } from "../src/policy.ts";
const project = "beancount-household",
  repository = { nameWithOwner: "richard-berg/" + project };
const now = Date.now();
const job: Task = {
  id: "board-beancount-household-36",
  kind: "build",
  issue: 36,
  work: "issue",
  boardDigest: "1".repeat(64),
  priority: 1,
  base: "b".repeat(40),
  paths: [],
  objective: "Implement purchases",
  project,
};
const view = (q: Queue) => issueStatus(q, now, 0, false, true, true, new Map());
const repo = repository.nameWithOwner;
function item(
  number: number,
  status: string,
  parents: number[] = [],
  executor = "Agent",
) {
  return {
    status: { name: status },
    executor: { name: executor },
    content: {
      number,
      title: "Issue " + number,
      state: "OPEN",
      repository,
      blockedBy: {
        totalCount: parents.length,
        nodes: parents.map((number) => ({ number, state: "OPEN", repository })),
      },
    },
  };
}
test("blocked trackers and backlog prerequisites extend impact without expanding approvals", () => {
  const q = new Queue(":memory:");
  const board = [
    item(159, "Ready"),
    item(160, "Backlog", [159]),
    item(161, "Backlog", [159, 160]),
    item(118, "Blocked", [159, 160, 161]),
    item(22, "Ready", [118]),
    item(12, "Ready", [], "Pair"),
    item(13, "Ready", [12]),
    item(14, "Backlog"),
    item(15, "", [], ""),
  ];
  assert.deepEqual(
    boardRows(project, board)
      .map((r) => r.Issue)
      .sort(),
    [13, 159, 22],
  );
  recordIntake(q, project, [], now, observedRows(project, board));
  const all = view(q),
    row = (n: number) => all.find((r) => r.issue === n)!;
  assert.equal(row(159).impact, 4);
  assert.deepEqual(row(159).last, [repo + "#160"]);
  assert.equal(row(118).status, "blocked");
  assert.equal(row(118).manual, false);
  assert.equal(row(118).blocked.length, 3);
  assert.equal(row(12).category, "Decision");
  assert.equal(row(14).manual, false);
  assert.equal(row(160).outside, "Backlog · Agent");
  assert.equal(row(161).impact, 2);
  q.db.close();
});
test("a held patch observed outside intake or with incomplete dependencies cannot retry", () => {
  const q = new Queue(":memory:");
  held(q);
  const incomplete = item(36, "Ready", [35]);
  incomplete.content.blockedBy.totalCount = 2;
  for (const candidate of [item(36, "Backlog"), incomplete]) {
    recordIntake(q, project, [], now, observedRows(project, [candidate]));
    assert.equal(view(q).find((r) => r.issue === 36)?.retry, null);
    assert.equal(retryReconciliation(q, job.id, now), false);
    assert.deepEqual(view(q).find((r) => r.issue === 35)?.last ?? [], []);
  }
  q.db.close();
});
test("manual roots, replay chains and interrupted reviewers share one issue without parsing prompts", () => {
  const q = new Queue(":memory:");
  const add = (id: string, fields: object = {}, p = project) => {
    q.db
      .prepare(
        "INSERT INTO jobs(id,project,task,priority,status) VALUES(?,?,?,1,'held')",
      )
      .run(
        id,
        p,
        JSON.stringify({
          id,
          project: p,
          kind: "build",
          base: job.base,
          manual: true,
          paths: [],
          objective: "See #999",
          ...fields,
        }),
      );
  };
  const root = project + "-159-scope";
  add(root);
  add("replay");
  add("current");
  add("current-review", { kind: "review", parent: "current" });
  add("security", {
    kind: "audit",
    subject: "current",
    specialist: "security",
  });
  add("foreign", { subject: "current" }, "tactus");
  add(project + "-12-unrelated", { manual: false });
  add(project + "-55-explicit", { issue: 56 });
  q.db
    .prepare(
      "INSERT INTO integrations(job,previous) VALUES('replay',?),('current','replay')",
    )
    .run(root);
  q.db
    .prepare(
      "INSERT INTO deliveries(root,project,job,stage,branch,updated) VALUES(?,?,'current','held','branch',?)",
    )
    .run(root, project, now);
  q.db.exec(
    "UPDATE jobs SET reason='Specialist review needs attention' WHERE id='current'",
  );
  const links = assignmentIssues(q);
  assert.equal(links.get("foreign"), undefined);
  assert.equal(links.get(project + "-12-unrelated"), undefined);
  assert.equal(links.get(project + "-55-explicit"), 56);
  const row = view(q).find((r) => r.issue === 159)!;
  assert.equal(row.runs.length, 5);
  assert.equal(row.category, "Engineering");
  assert.deepEqual(
    row.evidence.map((e) => e.id),
    ["current", "security"],
  );
  assert.equal(snapshot(q).deliveryQueue[0]?.issue, 159);
  q.db.close();
});
test("local evidence and handoffs follow the complete set of current jobs, independent of the window", () => {
  const q = new Queue(":memory:");
  record(q);
  const jobs = ["slice-a", "slice-b"];
  for (const id of jobs) {
    q.add({ ...job, id });
    q.db
      .prepare(
        "INSERT INTO deliveries(root,project,job,stage,branch,updated) VALUES(?,?,?,'local',?,?)",
      )
      .run(id, project, id, id, 1);
  }
  q.db.exec("UPDATE jobs SET status='ready'");
  const note: Handoff = {
    jobs,
    stage: "local",
    category: "Engineering",
    action: "Test the stack",
    detail: "Use disposable fixtures.",
  };
  const row = issueStatus(
    q,
    now,
    now - 1000,
    false,
    true,
    true,
    new Map(),
    assignmentIssues(q),
    [note],
    () => true,
  ).find((r) => r.issue === 36)!;
  assert.equal(row.action, note.action);
  assert.equal(row.evidence.length, 2);
  assert.equal(row.retry, null);
  assert.equal(
    guidance("local", "", false, ["slice-a"], [note]).category,
    "Decision",
  );
  assert.notEqual(
    guidance("held", "", false, jobs, [note]).action,
    note.action,
  );
  assert.notEqual(
    guidance("local", "", true, jobs, [note]).action,
    note.action,
  );
  assert.equal(
    guidance(
      "held",
      "Specialist changes required. No authorized repair remains.",
      false,
      [],
      [],
    ).category,
    "Decision",
  );
  assert.equal(
    guidance("ineligible", "existing pull request", false, [], []).category,
    "Investigation",
  );
  q.db.close();
});
test("published conflicts preserve the branch and offer fresh review without requiring a replacement", () => {
  for (const reason of [
    "Merge conflict with main",
    "Published branch conflict",
  ]) {
    const advice = guidance("held", reason, true, ["build"], []);
    assert.equal(advice.category, "Engineering");
    assert.doesNotMatch(advice.detail, /replacement PR/i);
    assert.match(advice.detail, /published branch intact/i);
    assert.match(advice.detail, /Assignment controls/);
  }
});
function record(q: Queue, closed = false) {
  const rows = boardRows(
    project,
    [36, 37]
      .filter((n) => n === 37 || !closed)
      .map((number) => ({
        status: { name: "Ready" },
        executor: { name: "Agent" },
        content: {
          number,
          title: "Issue " + number,
          state: "OPEN",
          repository,
          blockedBy: {
            totalCount: 1,
            nodes: [
              {
                number: number - 1,
                repository,
                title: "Issue " + (number - 1),
                state: closed || number === 36 ? "CLOSED" : "OPEN",
              },
            ],
          },
        },
      })),
  );
  recordIntake(
    q,
    project,
    rows.map((r) => ({
      issue: r.Issue,
      decision: r.BlockedBy ? "blocked by " + r.BlockedBy : "queued",
    })),
    now,
    rows,
    [{ number: 33, title: "Old scope", state: "CLOSED" }],
  );
}
function held(q: Queue) {
  q.add(job);
  q.db.exec(
    "UPDATE jobs SET status='held',reason='Specialist review needs attention'",
  );
  q.db
    .prepare(
      "INSERT INTO deliveries(root,project,job,stage,attempt,branch,digest,updated) VALUES(?,?,?,'held',2,'branch',?,?)",
    )
    .run(job.id, project, job.id, "e".repeat(64), now);
  q.notice(
    job.id,
    "Reconciliation held. Conflict requires review of published branch or exhausted repairs",
  );
}
test("blocked Ready issues stay visible, track a closed dependency and expose a held root across windows", () => {
  const q = new Queue(":memory:");
  held(q);
  record(q);
  const rows = view(q),
    first = rows[0]!;
  assert.equal(first.issue, 36);
  q.db
    .prepare("INSERT INTO controls VALUES(?,?)")
    .run("effort:" + job.id, "medium");
  assert.equal(view(q).find((r) => r.issue === 36)?.runs[0]?.effort, "medium");
  assert.equal(first.impact, 1);
  assert.equal(first.retry, job.id);
  assert.match(first.reason, /conflict after 2/i);
  assert.deepEqual(first.unblocks, [repo + "#37"]);
  assert.equal(rows.find((i) => i.issue === 35)?.status, "closed");
  assert.equal(rows.find((i) => i.issue === 33)?.manual, false);
  assert.deepEqual(rows.find((i) => i.issue === 37)?.blocked, [repo + "#36"]);
  assert.equal(
    snapshot(q, now + 86400000, 60).issues.find((r) => r.issue === 37)?.status,
    "blocked",
  );
  recordIntake(q, project, [{ decision: "unable to confirm board" }], now + 1);
  assert.equal(view(q).find((r) => r.issue === 37)?.stale, true);
  assert.equal(view(q).find((r) => r.issue === 37)?.at, now);
  q.db.close();
});
test("dashboard retry is single use and cannot adopt published work, paused projects or review vetoes", () => {
  const q = new Queue(":memory:");
  held(q);
  record(q);
  const retry = () => retryReconciliation(q, job.id, now);
  assert.equal(
    retryReconciliation(q, job.id, now, () => undefined),
    false,
  );
  assert.equal(
    snapshot(
      q,
      now,
      60,
      { release: "old", paused: false, delivery: true },
      true,
    ).issues.find((r) => r.issue === 36)?.retry,
    null,
  );
  assert.equal(retryReconciliation(q, job.id, now - 1), false);
  q.db.exec("UPDATE deliveries SET pr=42");
  assert.equal(retry(), false);
  q.db.exec(
    "UPDATE deliveries SET pr=NULL; INSERT INTO paused_projects VALUES('beancount-household')",
  );
  assert.equal(retry(), false);
  q.db.exec("DELETE FROM paused_projects; UPDATE deliveries SET digest=NULL");
  assert.equal(retry(), false);
  q.db.prepare("UPDATE deliveries SET digest=?").run("a".repeat(64));
  assert.equal(retry(), true);
  assert.equal(retry(), false);
  assert.equal(view(q)[0]?.status, "refresh");
  q.db.exec("UPDATE deliveries SET stage='held'; DELETE FROM events");
  q.notice(job.id, "Operator review required. Inspect the independent review");
  assert.equal(retry(), false);
  q.db.close();
});
test("a merge wakes intake even during a scan, then clears downstream priority when GitHub closes the blocker", () => {
  const q = new Queue(":memory:");
  held(q);
  record(q);
  q.db.exec("UPDATE deliveries SET stage='review'");
  assert.ok(mergeWindow(q, project, now + 1));
  assert.equal(mergeWindow(q, project, now + 301000), undefined);
  wakeIntake(q, project);
  record(q); // concurrent result from before the merge
  assert.equal(consumeWakeups(q), true);
  assert.equal(view(q)[0]?.next, 0);
  assert.equal(consumeWakeups(q), false);
  q.db.exec("UPDATE deliveries SET stage='merged'");
  record(q, true);
  assert.equal(view(q).find((i) => i.issue === 37)?.blocked.length, 0);
  assert.equal(q.db.prepare("SELECT * FROM issue_impact").get(), undefined);
  q.db.close();
});
test("transitive impact deduplicates diamonds and stops at cycles and closed or unrelated edges", () => {
  const edge = (issue: number, repository = repo, closed = false) => ({
    issue,
    repository,
    closed,
    title: "",
  });
  const item = (issue: number, ...dependencies: ReturnType<typeof edge>[]) => ({
    issue,
    dependencies,
    title: "",
    decision: "",
  });
  const graph = dependencyGraph(
    new Map([
      [
        project,
        {
          at: now,
          items: [
            item(1, edge(4)),
            item(2, edge(1)),
            item(3, edge(1)),
            item(4, edge(2), edge(3)),
            item(5, edge(1, "other/repo")),
            item(6, edge(1, repo, true)),
          ],
        },
      ],
    ]),
  );
  assert.equal(graph.descendants.get(repo + "#1")?.size, 3);
  assert.equal(graph.descendants.get("other/repo#1")?.size, 1);
});
test("dashboard and retry both honor review holds and in-flight integration ownership", () => {
  const q = new Queue(":memory:");
  held(q);
  record(q);
  const retry = () => view(q).find((r) => r.issue === 36)?.retry;
  assert.equal(retry(), job.id);
  q.db
    .prepare("INSERT INTO controls VALUES(?,'veto')")
    .run("review-hold:" + job.id);
  assert.equal(retry(), null);
  assert.equal(retryReconciliation(q, job.id, now), false);
  q.db
    .prepare("DELETE FROM controls WHERE name=?")
    .run("review-hold:" + job.id);
  q.db.exec(
    "CREATE TABLE IF NOT EXISTS merge_entries(project TEXT PRIMARY KEY,job TEXT UNIQUE NOT NULL,payload TEXT NOT NULL)",
  );
  q.db
    .prepare("INSERT INTO merge_entries VALUES(?,?,?)")
    .run(project, job.id, JSON.stringify({ root: job.id }));
  assert.equal(retry(), null);
  assert.equal(retryReconciliation(q, job.id, now), false);
  q.db.close();
});
