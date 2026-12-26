import test from "node:test";
import assert from "node:assert/strict";
import { Queue } from "../src/state.ts";
import {
  dependencyGraph,
  issueStatus,
  retryReconciliation,
  wakeIntake,
  consumeWakeups,
} from "../src/issues.ts";
import { boardRows } from "../src/projects.ts";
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
