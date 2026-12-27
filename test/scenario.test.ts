import test from "node:test";
import assert from "node:assert/strict";
import { scenario } from "./scenario.ts";
import { reverifySaved } from "../src/recovery.ts";
import { flow } from "../src/delivery.ts";
import { digest } from "../src/publisher.ts";
import { assignment, admit } from "../src/pilot.ts";
import type { Task } from "../src/policy.ts";

test("two project dispatches and Honest Onions #637 pre-publication recovery", async (t) => {
  const s = scenario(t);
  const job: Task = {
    id: "board-honest-onions-637",
    kind: "build",
    issue: 637,
    work: "issue",
    boardDigest: "a".repeat(64),
    project: "honest-onions",
    priority: 1,
    base: "b".repeat(40),
    objective: "Repair the verified draft fixture.",
    paths: ["apps/api/test/draft-concurrent.test.ts"],
    create: [],
  };
  const audit: Task = {
    id: "parallel",
    project: "tactus",
    priority: 1,
    base: "e".repeat(40),
    kind: "audit",
    objective: "Inspect dependency contracts.",
    paths: [],
  };
  s.q.add(job);
  s.q.add(audit);
  s.reply(job.id, "held");
  s.reply(audit.id, "complete");
  await s.workers(2);
  const firstFinish = s.trace.findIndex((line) => line.includes(" finish "));
  assert.ok(firstFinish > s.trace.lastIndexOf("0 !worker"));
  assert.equal(
    new Set(s.effects.map((e) => (e.value as { lane: string }).lane)).size,
    2,
  );
  assert.equal(s.q.status().find((r) => r.id === job.id)?.status, "held");
  s.restart();
  s.reply("verification", "corrected patch", 50);
  s.reply("verification", new Error("prerequisite absent"));
  const retry = () =>
    reverifySaved(
      s.q,
      job.id,
      () => true,
      async () => s.take<string>("verification"),
    );
  await assert.rejects(retry(), /prerequisite absent/);
  assert.equal(flow(s.q, job), undefined);
  s.advance(50);
  assert.equal(await retry(), true);
  s.restart();
  await assert.rejects(retry(), /already tracked/);
  assert.equal(flow(s.q, job)?.stage, "draft");
  assert.equal(flow(s.q, job)?.digest, digest("corrected patch"));
  assert.equal(flow(s.q, job)?.attempt, 0);
  assert.equal(flow(s.q, job)?.pr, null);
  assert.equal(s.effects.length, 2);
});

test("#7 external delivery via #33 never grants a second pilot on a duplicate event", (t) => {
  const s = scenario(t);
  const issue = {
    number: 7,
    title: "Dashboard",
    body: "Repair the issue filter",
    state: "OPEN",
    author: { login: "richard-berg" },
    editor: null,
    lastEditedAt: null,
    labels: { totalCount: 0, nodes: [] },
    assignees: { totalCount: 0 },
    closedByPullRequestsReferences: { totalCount: 0 },
  };
  const job = assignment(issue, "a".repeat(40));
  admit(s.q, job, "operator");
  s.q.db.exec("UPDATE jobs SET status='held'");
  s.q.db.exec("BEGIN IMMEDIATE; UPDATE jobs SET status='queued'");
  s.restart();
  assert.equal(s.q.status()[0]?.status, "held");
  const merged = {
    ...issue,
    state: "CLOSED",
    closedByPullRequestsReferences: { totalCount: 1, nodes: [{ number: 33 }] },
  };
  s.reply("issue", merged);
  s.reply("issue", merged);
  for (let i = 0; i < 2; i++) {
    assert.throws(() => assignment(s.take("issue"), "c".repeat(40)), /open/);
    assert.equal(admit(s.q, job, "schedule").status, "held");
    s.restart();
  }
  assert.equal(s.q.status().length, 1);
  assert.equal(s.effects.length, 0);
});

test("the scenario clock controls durable history across restarts", (t) => {
  const s = scenario(t);
  const start = s.now;
  s.q.record("one", "running");
  s.advance(125);
  s.q.event("one", "verified");
  s.restart();
  s.advance(375);
  s.q.notice("one", "review");
  const last = (sql: string) => s.q.db.prepare(sql).get()?.at;
  assert.equal(last("SELECT at FROM history WHERE job='one'"), start);
  assert.equal(
    last("SELECT time AS at FROM events WHERE detail='verified'"),
    start + 125,
  );
  assert.equal(
    last("SELECT time AS at FROM notices WHERE job='one'"),
    start + 500,
  );
});
