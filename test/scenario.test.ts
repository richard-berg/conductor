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

import { randomUUID as newWorkKey } from "node:crypto";
import {
  InvalidWork,
  pendingWork,
  processWork,
  recordWork,
  workReceipt,
  workLimitMinutes,
} from "../src/new-work.ts";
import { propose, sourceLink, type Facts } from "../src/new-work-plan.ts";
import { newWorkCli } from "../src/new-work-cli.ts";
import { projectNames, spec } from "../src/registry.ts";

import { preview as syntheticBaseline } from "./commissioning-fixture.ts";
import { seal } from "../src/commissioning.ts";
const intakeRelease = () => "synthetic-intake-release";
function intakeFixture(s: ReturnType<typeof scenario>, number = 7) {
  if(!s.q.db.prepare("SELECT 1 FROM controls WHERE name='commissioning:v1'").get()){
    const report=syntheticBaseline();
    seal(s.q,report,report.sha256,()=>true);
  }
  const link = "https://github.com/richard-berg/conductor/issues/" + number;
  const issue: NonNullable<Facts["issue"]> = {
    number,
    title: "Dashboard filter",
    body: "Repair the dashboard issue filter.",
    state: "OPEN",
    author: { login: "richard-berg" },
    editor: null,
    lastEditedAt: null,
    blockedBy: { totalCount: 0, nodes: [] },
    labels: { totalCount: 0, nodes: [] },
    assignees: { totalCount: 0 },
    closedByPullRequestsReferences: { totalCount: 0 },
  };
  const facts: Facts = { base: "a".repeat(40), issue, rows: [], pulls: [] };
  const host = {
    observe: () => facts,
    check: () => "eligible" as const,
    flags: () => ({ paused: false, board: true, delivery: true }),
  };
  const input = {
    action: "preview",
    link,
    outcome: "Keep the filter accessible.",
  };
  const submit = () =>
    recordWork(s.q, intakeRelease, "dashboard", newWorkKey(), input);
  const start = (r: { id: string; version: string }, stop = false) =>
    recordWork(s.q, intakeRelease, "cli", newWorkKey(), {
      action: "start",
      id: r.id,
      version: r.version,
      stop,
    });
  return { link, issue, facts, host, input, submit, start };
}

test("New work requires renewed confirmation when a private delivery restriction clears", (t) => {
  const s = scenario(t),
    f = intakeFixture(s, 637);
  const row = {
    Issue: f.issue.number,
    Title: f.issue.title,
    Priority: "P1",
    Unlocks: 0,
    BlockedBy: "",
    Outside: "",
    Dependencies: [],
  } as Facts["rows"][number];
  f.facts.rows = [row];
  f.issue.labels = { totalCount: 1, nodes: [{ name: "Ready" }] };
  const source = projectNames
    .filter((p) => p !== "conductor" && spec(p).automaticDelivery)
    .map((p) =>
      sourceLink("https://github.com/" + spec(p).repository + "/issues/637"),
    )
    .find(
      (target) =>
        target &&
        propose(s.q, target, f.facts, f.host.flags()).plan.permissions.draft,
    );
  assert.ok(
    source,
    "Expected a registered board project eligible for draft delivery",
  );
  const task = propose(s.q, source, f.facts, f.host.flags()).task!;
  const restriction = "local:" + task.id;
  s.q.db.prepare("INSERT INTO controls VALUES(?,?)").run(restriction, "yes");
  const receipt = recordWork(s.q, intakeRelease, "dashboard", newWorkKey(), {
    ...f.input,
    link: source.link,
  });
  processWork(s.q, intakeRelease, f.host);
  const preview = workReceipt(s.q, receipt.id)!;
  assert.equal(preview.state, "preview");
  assert.equal(preview.plan?.permissions.draft, false);
  f.start(preview);
  s.q.db.prepare("DELETE FROM controls WHERE name=?").run(restriction);
  const checks: boolean[] = [];
  processWork(s.q, intakeRelease, {
    ...f.host,
    check: (_q, _task, live) => {
      checks.push(live);
      return "eligible";
    },
  });
  const changed = workReceipt(s.q, receipt.id)!;
  assert.equal(changed.state, "preview");
  assert.equal(changed.plan?.permissions.draft, true);
  assert.notEqual(changed.plan?.pin, preview.plan?.pin);
  assert.deepEqual(checks, [false]);
  assert.equal(s.q.status().length, 0);
  assert.throws(() => f.start(preview), InvalidWork);
  f.start(changed);
  processWork(s.q, intakeRelease, {
    ...f.host,
    check: () => {
      s.q.db
        .prepare("INSERT INTO controls VALUES(?,?)")
        .run(restriction, "yes");
      return "eligible";
    },
  });
  const narrowed = workReceipt(s.q, receipt.id)!;
  assert.equal(narrowed.state, "preview");
  assert.equal(narrowed.plan?.permissions.draft, false);
  assert.equal(s.q.status().length, 0);
});

test("New work interrupted Start yields to another receipt across restart and expires without replay", (t) => {
  const s = scenario(t),
    a = intakeFixture(s),
    b = intakeFixture(s, 8);
  const first = a.submit();
  processWork(s.q, intakeRelease, a.host);
  const start = a.start(workReceipt(s.q, first.id)!);
  const second = b.submit();
  let active = true;
  let observedDeadline: number | undefined;
  const before = Date.now();
  processWork(s.q, () => (active ? intakeRelease() : undefined), {
    ...a.host,
    observe: () => {
      observedDeadline = workReceipt(s.q, first.id)?.checkingUntil;
      active = false;
      return a.facts;
    },
  });
  assert.ok(
    observedDeadline !== undefined &&
      observedDeadline >= before + workLimitMinutes * 60000,
  );
  s.restart();
  assert.equal(workReceipt(s.q, first.id)?.checkingUntil, observedDeadline);
  assert.equal(pendingWork(s.q)?.id, second.id);
  processWork(s.q, intakeRelease, b.host);
  assert.equal(workReceipt(s.q, second.id)?.state, "preview");
  assert.equal(pendingWork(s.q), undefined);
  const expired = observedDeadline + 1;
  t.mock.method(Date, "now", () => expired);
  let reads = 0;
  processWork(s.q, intakeRelease, {
    ...a.host,
    observe: () => {
      reads++;
      return a.facts;
    },
  });
  const waiting = workReceipt(s.q, first.id)!;
  assert.equal(reads, 0);
  assert.equal(waiting.state, "waiting");
  assert.match(waiting.next, /Edit to refresh/);
  assert.equal(waiting.plan, undefined);
  assert.equal(waiting.checkingUntil, undefined);
  assert.notEqual(waiting.version, start.version);
  assert.equal(pendingWork(s.q), undefined);
  assert.equal(s.q.status().length, 0);
  recordWork(s.q, intakeRelease, "cli", newWorkKey(), {
    action: "edit",
    id: waiting.id,
    version: waiting.version,
    outcome: waiting.outcome,
  });
  processWork(s.q, intakeRelease, a.host);
  assert.equal(workReceipt(s.q, first.id)?.state, "preview");
  assert.equal(s.q.status().length, 0);
});

test("New work rejects a late validation result even before another runner recovers it", (t) => {
  const s = scenario(t),
    f = intakeFixture(s);
  const receipt = f.submit();
  processWork(s.q, intakeRelease, f.host);
  f.start(workReceipt(s.q, receipt.id)!);
  const now = Date.now();
  let clock = now;
  t.mock.method(Date, "now", () => clock);
  processWork(s.q, intakeRelease, {
    ...f.host,
    check: () => {
      clock = now + workLimitMinutes * 60000 + 1;
      return "eligible";
    },
  });
  assert.equal(workReceipt(s.q, receipt.id)?.state, "waiting");
  assert.equal(s.q.status().length, 0);
  assert.equal(pendingWork(s.q), undefined);
});

test("New work rechecks changed issue requirements and honors cancellation during validation", (t) => {
  const s = scenario(t),
    f = intakeFixture(s);
  const receipt = f.submit();
  processWork(s.q, intakeRelease, f.host);
  const preview = workReceipt(s.q, receipt.id)!;
  f.start(preview, true);
  let reads = 0;
  processWork(s.q, intakeRelease, {
    ...f.host,
    observe: () => {
      if (++reads === 2)
        f.issue.body = "Repair the dashboard filter and keyboard navigation.";
      return f.facts;
    },
  });
  const revised = workReceipt(s.q, receipt.id)!;
  assert.equal(reads, 2);
  assert.equal(revised.state, "preview");
  assert.notEqual(revised.plan?.revision, preview.plan?.revision);
  assert.equal(revised.plan?.requirements, f.issue.body);
  assert.equal(s.q.status().length, 0);
  const starting = f.start(revised, true);
  const cancelKey = newWorkKey();
  processWork(s.q, intakeRelease, {
    ...f.host,
    check: () => {
      recordWork(s.q, intakeRelease, "dashboard", cancelKey, {
        action: "cancel",
        id: starting.id,
        version: starting.version,
      });
      return "eligible";
    },
  });
  s.restart();
  assert.equal(workReceipt(s.q, cancelKey)?.state, "cancelled");
  assert.equal(workReceipt(s.q, receipt.id)?.checkingUntil, undefined);
  assert.equal(s.q.status().length, 0);
  assert.equal(pendingWork(s.q), undefined);
  assert.equal(
    s.q.db
      .prepare("SELECT 1 FROM controls WHERE name LIKE 'review-stop:%'")
      .get(),
    undefined,
  );
});

test("New work simultaneous CLI and dashboard intent survives a lost acknowledgement and commissions once", async (t) => {
  const s = scenario(t),
    f = intakeFixture(s);
  const messages: string[] = [];
  let lostKey = "";
  const send: typeof fetch = async (_url, init) => {
    if (init?.method !== "POST")
      return new Response('<script nonce="' + "a".repeat(48) + '"></script>');
    lostKey = new Headers(init.headers).get("x-request")!;
    recordWork(
      s.q,
      intakeRelease,
      "cli",
      lostKey,
      JSON.parse(String(init.body)),
    );
    throw Error("Disconnected after commit");
  };
  const cli = newWorkCli(
    [f.link, f.input.outcome],
    { ask: async () => "", print: (line) => messages.push(line) },
    send,
  );
  const dashboardReceipt = f.submit();
  assert.equal(await cli, 1);
  assert.ok(lostKey && messages.some((line) => line.includes(lostKey)));
  s.restart();
  assert.equal(workReceipt(s.q, lostKey)?.id, dashboardReceipt.id);
  assert.equal(
    recordWork(s.q, intakeRelease, "cli", lostKey, f.input).id,
    dashboardReceipt.id,
  );
  assert.throws(
    () =>
      recordWork(s.q, intakeRelease, "cli", lostKey, {
        ...f.input,
        outcome: "Changed",
      }),
    InvalidWork,
  );
  processWork(s.q, intakeRelease, f.host);
  const preview = workReceipt(s.q, lostKey)!;
  const start = f.start(preview, true);
  assert.throws(() => f.start(preview), InvalidWork);
  s.restart();
  processWork(s.q, intakeRelease, f.host);
  processWork(s.q, intakeRelease, f.host);
  const result = workReceipt(s.q, start.id)!;
  assert.equal(result.state, "commissioned");
  assert.equal(result.stopped, true);
  assert.equal(s.q.status().length, 1);
  assert.ok(
    s.q.db
      .prepare("SELECT 1 FROM controls WHERE name=?")
      .get("local:" + result.root),
  );
  assert.equal(workReceipt(s.q, lostKey)?.root, result.root);
});

test("New work CLI can cancel a reopened pending Start", async (t) => {
  const s = scenario(t),
    f = intakeFixture(s);
  const receipt = f.submit();
  processWork(s.q, intakeRelease, f.host);
  const starting = f.start(workReceipt(s.q, receipt.id)!);
  const send: typeof fetch = async (url, init) => {
    if (String(url).endsWith("/new-work") && init?.method !== "POST")
      return new Response('<script nonce="' + "b".repeat(48) + '"></script>');
    if (init?.method === "POST") {
      const key = new Headers(init.headers).get("x-request")!;
      return Response.json(
        recordWork(
          s.q,
          intakeRelease,
          "cli",
          key,
          JSON.parse(String(init.body)),
        ),
        { status: 202 },
      );
    }
    return Response.json(workReceipt(s.q, starting.id));
  };
  assert.equal(
    await newWorkCli(
      [starting.id],
      { ask: async () => "Cancel proposal", print: () => {} },
      send,
    ),
    0,
  );
  assert.equal(workReceipt(s.q, starting.id)?.state, "cancelled");
  assert.equal(pendingWork(s.q), undefined);
  assert.equal(s.q.status().length, 0);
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
