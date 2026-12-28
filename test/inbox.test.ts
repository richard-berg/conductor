import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { scenario } from "./scenario.ts";
import { dashboard } from "../src/dashboard.ts";
import { dependencyTimes, inbox, inboxReader } from "../src/inbox.ts";
import { decision } from "../src/decision.ts";
import { boardImpact } from "../src/issues.ts";
import { inboxPage } from "../src/inbox-cli.ts";
import { decisionRecorder } from "../src/decision-recorder.ts";
import { interruptedExport } from "../src/inflight.ts";
import { finishExtension } from "../src/extension.ts";
import { observe } from "../src/main-health.ts";
import { targetFor } from "../src/watch-main.ts";
import type { Task } from "../src/policy.ts";

const context = { release: "fixture", paused: false, delivery: true };
const build: Task = {
  id: "proposal",
  project: "cantori-attendance",
  kind: "build",
  work: "maintenance",
  priority: 1,
  base: "a".repeat(40),
  objective: "Retain the diagnostic",
  paths: [],
};

test("filing stays with its project until reconciliation, independently of notice state", async (t) => {
  const s = scenario(t);
  s.q.db
    .prepare("INSERT INTO proposals VALUES(?,?,?,?,?,?)")
    .run(
      "finding-lost",
      build.project,
      build.base,
      JSON.stringify({ item: { title: "Possible lost reply" } }),
      "filing",
      s.now,
    );
  s.q.notice("finding-lost", "Uncertain issue creation");
  const read = async () => (await inbox(s.q, context, s.now))[0]!;
  assert.equal((await read()).category, "Investigate");
  s.q.db.exec("UPDATE notices SET seen=1");
  s.restart();
  const pending = await read();
  assert.equal(pending.project, build.project);
  assert.equal(pending.category, "Investigate");
  assert.match(pending.next.action, /reconcil/i);
  s.q.db.exec("UPDATE proposals SET state='filed'");
  assert.equal((await read()).category, "History");
  assert.equal((await read()).project, build.project);
});

const planningAudit: Task = {
  id: "audit",
  project: build.project,
  kind: "audit",
  base: build.base,
  priority: 1,
  paths: [],
  planning: true,
  objective: "Check coverage",
};

test("standalone held jobs survive acknowledgement and include silent policy holds", async (t) => {
  const { q, now } = scenario(t);
  for (const id of ["audit", "policy"]) q.add({ ...planningAudit, id });
  q.db.exec("UPDATE jobs SET status='held',reason='Policy hold'");
  q.notice("audit", "Audit interrupted");
  const read = async () =>
    (await inbox(q, context, now))
      .filter((r) => r.category === "Investigate")
      .map((r) => r.id)
      .sort();
  assert.deepEqual(await read(), ["audit", "policy"]);
  q.db.exec("UPDATE notices SET seen=1");
  assert.deepEqual(await read(), ["audit", "policy"]);
  q.db.exec("UPDATE jobs SET status='complete'");
  assert.deepEqual(await read(), []);
});

test("an unread stale heartbeat stays current while a standalone audit is reserved", async (t) => {
  const { q, now } = scenario(t);
  q.add(planningAudit);
  q.db
    .prepare("INSERT INTO pulses VALUES('audit',?,'working',123)")
    .run(now - 180001);
  q.notice(
    "audit",
    "Heartbeat is stale. Worker remains reserved until recovery.",
  );
  const read = async (status: string) => {
    q.db.prepare("UPDATE jobs SET status=? WHERE id='audit'").run(status);
    const [row] = await inbox(q, context, now);
    assert.ok(row);
    assert.equal(row.unread, 1);
    assert.equal(row.stage, status);
    return row.category;
  };
  assert.equal(await read("running"), "Investigate");
  assert.equal(await read("verifying"), "Investigate");
  assert.equal(await read("complete"), "History");
});

test("a failed scope audit belongs only to the delivery with the matching patch", async (t) => {
  const { q, now } = scenario(t);
  q.add(build);
  const audit = { ...planningAudit, id: "scope-check", priority: 0 };
  q.add(audit);
  const digest = "d".repeat(64);
  q.db
    .prepare(
      "INSERT INTO deliveries(root,project,job,stage,branch,digest,updated) VALUES(?,?,?,'scope','fixture',?,?)",
    )
    .run(build.id, build.project, build.id, digest, now);
  q.db
    .prepare("INSERT INTO controls VALUES(?,?)")
    .run(
      audit.id,
      JSON.stringify({ job: build.id, digest, file: "sibling.ts" }),
    );
  q.db.exec(`UPDATE jobs SET status='ready' WHERE id='proposal';
    UPDATE jobs SET status='held',reason='Command declined' WHERE id='scope-check'`);
  q.notice(audit.id, "Earlier audit warning");
  finishExtension(q, audit, "");
  const rows = await inbox(q, context, now);
  assert.deepEqual(
    rows.map((r) => r.id),
    [build.id],
  );
  assert.equal(rows[0]!.stage, "held");
  assert.notEqual(rows[0]!.category, "History");
  assert.equal(rows[0]!.unread, 2);
  assert.match(JSON.stringify(rows[0]!.history), /Command declined/);
  assert.match(JSON.stringify(rows[0]!.history), /Earlier audit warning/);
  q.db.exec(
    "UPDATE deliveries SET digest='different'; UPDATE notices SET seen=1",
  );
  const separate = await inbox(q, context, now);
  assert.equal(
    separate.find((r) => r.id === audit.id)?.category,
    "Investigate",
  );
});

test("abandoned replays and their notices follow the restored delivery through restart", async (t) => {
  const s = scenario(t);
  const { q } = s;
  for (const id of ["sealed", "abandoned", "second"]) q.add({ ...build, id });
  q.db
    .exec(`UPDATE jobs SET status='held',reason='Interrupted. Inspect checkout before requeue.';
   INSERT INTO deliveries(root,project,job,stage,branch,updated) VALUES('sealed','cantori-attendance','abandoned','repairing','fixture',1000);
   INSERT INTO controls VALUES('intent:sealed','fixture');
   INSERT INTO integrations VALUES('abandoned','sealed','first','replay'),('second','sealed','other','replay')`);
  q.notice("abandoned", "Interrupted during replay");
  interruptedExport(q, () => assert.fail("no export"));
  s.restart();
  const rows = await inbox(s.q, context, s.now);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.id, "sealed");
  assert.equal(rows[0]!.stage, "refresh");
  assert.equal(rows[0]!.unread, 1);
  assert.match(JSON.stringify(rows[0]!.history), /Interrupted during replay/);
});

test("an abandoned replay stays with the assignment across a retry and another repair", async (t) => {
  const s = scenario(t);
  const { q } = s;
  for (const id of ["a", "b", "c", "d", "e"]) q.add({ ...build, id });
  q.db.exec(`UPDATE jobs SET status='held' WHERE id!='e';
    INSERT INTO deliveries(root,project,job,stage,branch,updated) VALUES('a','cantori-attendance','e','repairing','fixture',1000);
    INSERT INTO integrations VALUES('c','b','first','replay'),('d','b','retry','replay')`);
  q.event("b", "Bounded repair of a");
  q.event("e", "Bounded repair of d");
  q.notice("c", "Interrupted during replay");
  s.restart();
  const rows = await inbox(s.q, context, s.now);
  assert.deepEqual(
    rows.map((r) => r.id),
    ["a"],
  );
  assert.equal(rows[0]!.unread, 1);
  assert.match(JSON.stringify(rows[0]!.history), /build · c · held/);
  assert.match(JSON.stringify(rows[0]!.history), /Interrupted during replay/);
  assert.match(JSON.stringify(rows[0]!.evidence), /attempt e/);
});

test("exact host notice keys retain registered projects, including target recovery", async (t) => {
  const { q, now } = scenario(t);
  const target = targetFor("tactus")!;
  const record = (status: string, id: number) =>
    observe(
      q,
      target,
      build.base,
      [
        {
          id,
          attempt: 1,
          event: "push",
          sha: build.base,
          workflow: target.workflow,
          jobs: Object.fromEntries(target.jobs.map((job) => [job, status])),
        },
      ],
      now + id,
    );
  record("failure", 1);
  for (const key of [
    "main-tactus",
    "main-tactus-other",
    "conductor",
    "conductor-extra",
    "tactus",
  ])
    q.notice(key, "Inspect main-tactus");
  const read = async () =>
    new Map((await inbox(q, context, now)).map((r) => [r.id, r]));
  const rows = await read();
  assert.equal(rows.get("main-tactus")?.project, "tactus");
  assert.equal(rows.get("conductor")?.project, "conductor");
  for (const key of ["main-tactus-other", "conductor-extra", "tactus"])
    assert.equal(rows.get(key)?.project, "Unassigned");
  q.db.exec("UPDATE notices SET seen=1");
  assert.equal((await read()).get("main-tactus")?.category, "Investigate");
  record("success", 2);
  assert.equal((await read()).get("main-tactus")?.category, "History");
});

test("target evidence survives acknowledgement, overdue checks and recovery without another notice", async (t) => {
  const s = scenario(t);
  const target = targetFor("honest-onions")!;
  const key = "main-" + target.project;
  const record = (id: number, status: string, jobs: string[] = ["test"]) => {
    s.advance(1000);
    const sha = id.toString(16).padStart(40, "0");
    return observe(
      s.q,
      target,
      sha,
      [
        {
          id,
          sha,
          attempt: 1,
          workflow: target.workflow,
          event: "push",
          jobs: Object.fromEntries(
            target.jobs.map((job) => [
              job,
              jobs.includes(job) ? status : "success",
            ]),
          ),
          signals: { test: "PRIVATE" },
        },
      ],
      s.now,
      {
        project: target.project,
        missed: [],
        cursor: id,
        observed: { [id]: 1 },
        unfinished: [],
      },
    );
  };
  const green = record(1, "success");
  s.q.db
    .prepare(
      "INSERT INTO deliveries(root,project,job,stage,branch,pr,updated) VALUES('r',?,'j','ci','topic',636,?)",
    )
    .run(target.project, s.now);
  const first = record(2, "failure");
  record(3, "failure");
  const last = record(4, "failure", ["test", "lint"]);
  const cancelled = record(5, "cancelled");
  s.q.db.exec("UPDATE notices SET seen=1");
  s.restart();
  const read = inboxReader(s.q);
  const item = async (now: number) => {
    const rows = (await read(context, now)).filter((r) => r.id === key);
    assert.equal(rows.length, 1);
    const row = rows[0]!;
    assert.ok("targetHealth" in row && row.targetHealth);
    assert.equal(row.unread, 0);
    assert.doesNotMatch(JSON.stringify(row), /PRIVATE/);
    return row;
  };
  const row = await item(s.now);
  assert.equal(row.category, "Investigate");
  assert.equal(row.since, first.at);
  assert.equal(row.next.owner, "operator");
  assert.match(row.next.action, /in-flight/);
  assert.match(row.observation, /cancelled/);
  assert.match(row.schedule, /due/);
  assert.equal(row.targetHealth.hold, true);
  assert.equal(row.targetHealth.tip, cancelled.tip);
  assert.equal(row.targetHealth.workflow, target.workflow);
  assert.equal(row.targetHealth.next, cancelled.next);
  assert.deepEqual(row.targetHealth.goodEvidence, green.goodEvidence);
  assert.equal(row.targetHealth.open.length, 2);
  assert.deepEqual(row.targetHealth.open[0]?.first, first.evidence);
  assert.deepEqual(row.targetHealth.open[0]?.last, last.evidence);
  assert.deepEqual(row.targetHealth.open[0]?.affectedPRs, [636]);
  const evidence = row.evidence.join(" ");
  for (const text of [
    target.repo + "/main",
    cancelled.tip,
    "test",
    "lint",
    "held",
    "#636",
    first.evidence!.link,
    "runs/3/attempts/1",
    last.evidence!.link,
    green.evidence!.link,
  ])
    assert.ok(evidence.includes(text), text);
  s.advance(120001);
  assert.match((await item(s.now)).schedule, /overdue/);
  const fix = record(6, "success");
  const closed = await item(s.now);
  assert.equal(closed.category, "History");
  assert.equal(closed.targetHealth.hold, false);
  assert.deepEqual(closed.targetHealth.open, []);
  assert.deepEqual(closed.targetHealth.goodEvidence, fix.evidence);
  const history = JSON.stringify(closed.history);
  for (const text of [
    first.evidence!.link,
    last.evidence!.link,
    fix.evidence!.link,
    "#636",
  ])
    assert.ok(history.includes(text), text);
  assert.equal(s.q.db.prepare("SELECT count(*) n FROM notices").get()?.n, 2);
});

test("an initiative's recorded issue supplies the display link and impact only", async (t) => {
  const { q, now } = scenario(t);
  q.add({
    ...build,
    work: "initiative",
    idea: { title: "Example", body: "Fixture", goal: "Objective" },
  });
  q.db.exec(
    "INSERT INTO controls VALUES('idea:proposal','123'); INSERT INTO issue_impact VALUES('cantori-attendance',123,9)",
  );
  const row = (await inbox(q, context, now))[0]!;
  assert.equal(row.issue, 123);
  assert.equal(row.impact, 9);
  assert.equal(decision(q, build.id, context, now)?.target.issue, null);
  assert.ok("assignment" in row && row.assignment);
  assert.equal(row.assignment.issue, null);
});

test("repeat polls reuse only unchanged evidence and expire when observation becomes overdue", async (t) => {
  const { q, now } = scenario(t);
  q.add(build);
  q.db
    .prepare(
      "INSERT INTO deliveries(root,project,job,stage,branch,pr,head,updated) VALUES(?,?,?,'held','fixture',46,?,?)",
    )
    .run(build.id, build.project, build.id, "b".repeat(40), now);
  q.db
    .prepare("INSERT INTO pull_status VALUES(?,?,'draft',?)")
    .run(build.id, now, now);
  const read = inboxReader(q);
  const initial = await read(context, now);
  assert.equal(await read(context, now + 300000), initial);
  const overdue = await read(context, now + 300001);
  assert.match(overdue[0]!.observation, /overdue/);
  const paused = await read({ ...context, paused: true }, now + 300001);
  assert.doesNotMatch(paused[0]!.observation, /overdue/);
  assert.match(JSON.stringify(paused[0]!.evidence), /paused/);
  await read(context, now + 300001);
  q.notice(build.id, "New observation");
  assert.equal((await read(context, now + 300002))[0]!.unread, 1);
  const other = new DatabaseSync(q.db.location()!);
  try {
    other.exec(
      "UPDATE notices SET seen=1; UPDATE deliveries SET stage='closed'",
    );
  } finally {
    other.close();
  }
  const retired = await read(context, now + 300003);
  assert.equal(retired[0]!.category, "History");
  assert.equal(retired[0]!.unread, 0);
});

test("one question, independent failure and denial, then answer and verified closure", async (t) => {
  const s = scenario(t);
  const { q } = s;
  q.add(build);
  q.db
    .prepare(
      "INSERT INTO jobs(id,project,task,priority,status,reason) VALUES(?,?,?,1,'held',?)",
    )
    .run(
      "challenge",
      build.project,
      JSON.stringify({
        ...build,
        id: "challenge",
        kind: "audit",
        subject: build.id,
        specialist: "challenge",
      }),
      "Independent test failed. Inspect challenge.log",
    );
  const head = "b".repeat(40),
    tree = "c".repeat(40);
  q.db
    .prepare(
      "INSERT INTO deliveries(root,project,job,stage,branch,pr,head,tree,updated,digest) VALUES(?,?,?,'held','fixture',46,?,?,?,?)",
    )
    .run(build.id, build.project, build.id, head, tree, s.now, "d".repeat(64));
  q.db
    .prepare("INSERT INTO revisions VALUES(?,?,?,?,?,?,?)")
    .run(build.id, build.id, head, build.base, tree, 46, s.now);
  q.db.exec("UPDATE jobs SET status='held'");
  q.db
    .prepare("INSERT INTO pull_status VALUES(?,?,'draft',?)")
    .run(build.id, s.now, s.now);
  const token = "c".repeat(48);
  const log = decisionRecorder(
    q,
    token,
    () => context,
    () => s.now,
  );
  const request = (id: string) => ({
    root: build.id,
    id,
    source: "private fixture",
    rationale: "Keep private",
    revision: decision(q, build.id, context, s.now)!.revision,
  });
  for (const reason of ["merge-denied", "product-question"] as const)
    log.observe({
      ...request(reason),
      reason,
      topic: {
        key: reason,
        behavior: "Keep diagnostic?",
        audience: "Operators",
        assumptions: "Internal only",
      },
    });
  q.notice("challenge", "Please decide again");
  q.notice(build.id, "Same symptom");
  s.advance(180000);
  const read = () => inbox(s.q, context, s.now);
  assert.equal((await read()).length, 1);
  let row = (await read())[0]!;
  assert.equal(row.category, "Needs my decision");
  assert.equal(row.unread, 3);
  assert.match(JSON.stringify(row.history), /External merge denial/);
  assert.equal(row.issue, null);
  assert.equal(row.pr, 46);
  const prUrl = "https://github.com/richard-berg/cantori-attendance/pull/46";
  assert.equal(
    inboxPage(await read(), ["current", "--search", prUrl], s.now).total,
    1,
  );
  assert.match(JSON.stringify(row), /failed independent test/);
  assert.match(JSON.stringify(row), /external approver/);
  assert.ok("assignment" in row && row.assignment);
  assert.equal(
    row.assignment.revision,
    decision(q, build.id, context, s.now)!.revision,
  );
  const limits = JSON.stringify(row.assignment.limits);
  assert.match(limits, /failed independent test/);
  assert.match(limits, /denied/i);
  assert.match(limits, /scoped product question/);
  assert.doesNotMatch(JSON.stringify(row), /overdue/i);
  log.answer(token, {
    ...request("answer"),
    outcome: "resolved",
    previous: "product-question",
  });
  s.advance(130000);
  s.restart();
  row = (await read())[0]!;
  assert.equal(row.category, "Investigate");
  assert.equal(row.next.owner, "external approver");
  assert.match(JSON.stringify(row), /failed independent test/);
  assert.match(JSON.stringify(row), /overdue/i);
  assert.match(JSON.stringify(row), /resolved/);
  s.q.db
    .prepare("UPDATE pull_status SET state='closed',checked=?,verified=?")
    .run(s.now, s.now);
  const closed = (await read())[0]!;
  assert.equal(closed.category, "History");
  assert.equal(closed.alert, null);
  assert.ok("assignment" in closed && closed.assignment?.inspectOnly);
  assert.match(JSON.stringify(closed.history), /Same symptom/);
  assert.equal(
    inboxPage(await read(), ["current", "--pr", "46"], s.now).total,
    0,
  );
  s.advance(1000);
  s.q.db
    .prepare("UPDATE pull_status SET state='draft',checked=?,verified=?")
    .run(s.now, s.now);
  const reopened = (await read())[0]!;
  assert.equal(reopened.category, "Investigate");
  assert.equal(reopened.next.owner, "external approver");
  assert.ok(!reopened.evidence.some((line) => line.startsWith("Question · ")));
  assert.match(JSON.stringify(reopened.history), /resolved/);
  assert.match(JSON.stringify(reopened.blockers), /failed independent test/);
  s.q.db.exec("UPDATE deliveries SET stage='superseded'");
  const retired = (await read())[0]!;
  assert.equal(retired.category, "History");
  assert.equal(retired.alert, null);
  assert.ok(retired.history.some((h) => h.pr === 46 && h.head === head));
  assert.match(JSON.stringify(retired.history), /resolved/);
  assert.equal(
    inboxPage(await read(), ["current", "--pr", "46"], s.now).total,
    0,
  );
  assert.ok(
    inboxPage(await read(), ["history", "--pr", "46"], s.now).total > 0,
  );
  assert.ok(
    inboxPage(await read(), ["history", "--search", prUrl], s.now).total > 0,
  );
  s.q.db.exec(
    "UPDATE deliveries SET stage='held'; UPDATE pull_status SET state='closed'; INSERT INTO controls VALUES('ambiguous:proposal','unknown')",
  );
  assert.equal((await read())[0]!.category, "Investigate");
  assert.deepEqual(s.effects, []);
});

test("replacement groups prior notices without absorbing a sibling on the same issue", async (t) => {
  const s = scenario(t);
  const { q } = s;
  const task: Task = {
    ...build,
    project: "tactus",
    issue: 71,
    work: "issue",
    boardDigest: "b".repeat(64),
  };
  for (const id of ["original", "replacement", "sibling"])
    q.add({ ...task, id });
  q.db
    .exec(`UPDATE jobs SET status='held',reason='Saved commit verification failed' WHERE id!='sibling';
    INSERT INTO deliveries(root,project,job,stage,branch,updated) VALUES('original','tactus','replacement','held','fixture',1000);
    INSERT INTO controls VALUES('superseded:original','replacement');
    INSERT INTO controls VALUES('local:original','private');
    INSERT INTO issue_impact VALUES('tactus',71,18)`);
  const id = "a".repeat(64);
  q.db.prepare("INSERT INTO controls VALUES(?,?)").run(
    "reverify-receipt:" + id,
    JSON.stringify({
      id,
      protocol: 1,
      action: "reverify",
      root: "original",
      state: "superseded",
      release: "fixture",
      updated: s.now,
      next: "Selection changed",
      commit: "b".repeat(40),
      selection: "do not include",
    }),
  );
  q.notice("original", "Old question");
  q.notice("replacement", "Same failure");
  s.restart();
  const rows = await inbox(s.q, context, s.now);
  assert.equal(rows.length, 2);
  const current = rows.find((r) => r.id === "original")!;
  assert.equal(current.issue, 71);
  assert.equal(current.impact, 18);
  assert.equal(current.unread, 2);
  assert.equal(current.category, "Engineering blocked");
  assert.match(current.schedule, /No job/);
  assert.match(JSON.stringify(current), /private/);
  assert.match(JSON.stringify(current), /Selection changed/);
  assert.doesNotMatch(JSON.stringify(current), /do not include/);
  const sibling = rows.find((r) => r.id === "sibling")!;
  assert.equal(sibling.category, "Agents working");
  assert.match(sibling.schedule, /queued/);
  assert.equal(sibling.unread, 0);
  s.q.db
    .exec(`UPDATE controls SET value=json_set(value,'$.state','reconciling','$.next','Inspect the reservation.')
    WHERE name GLOB 'reverify-receipt:*'`);
  const interrupted = (await inbox(s.q, context, s.now)).find(
    (r) => r.id === "original",
  )!;
  assert.equal(interrupted.category, "Investigate");
  assert.match(interrupted.next.action, /reservation/);
  assert.match(JSON.stringify(interrupted.evidence), /verification/);
});

test("authenticated inbox retains old private evidence across hundreds of failed notifications without changing state", async (t) => {
  const { q, now } = scenario(t);
  q.add(build);
  q.db.exec(
    "UPDATE jobs SET status='held',reason='Saved commit verification failed',ended=1000",
  );
  const add = q.db.prepare(
    "INSERT INTO notices(job,detail,time) VALUES(?,?,?)",
  );
  add.run(build.id, "Old private evidence", 1000);
  for (let i = 0; i < 510; i++)
    add.run("source-" + (i % 125), "Notice " + i, now + i);
  q.db
    .prepare("INSERT INTO proposals VALUES(?,?,?,?,?,?)")
    .run(
      "finding",
      build.project,
      build.base,
      JSON.stringify({ item: { title: "Local finding" } }),
      "operator",
      now,
    );
  q.db.exec("PRAGMA query_only=ON");
  let selected: string | undefined = "fixture";
  const server = dashboard(q, 0, () => selected);
  t.after(() => server.close());
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const origin = "http://127.0.0.1:" + address.port;
  const page = await (await fetch(origin + "/inbox")).text();
  assert.match(page, /inbox\.js/);
  assert.doesNotMatch(page, /Old private evidence/);
  const headers = { origin, "x-control": page.match(/nonce="(\w+)"/)![1]! };
  const url = origin + "/api/v1/inbox";
  for (const init of [
    {},
    { headers: { ...headers, origin: "https://example.com" } },
    { headers, method: "POST" },
    { headers: { ...headers, "x-control": "bad" } },
  ])
    assert.equal((await fetch(url, init)).status, 403);
  selected = undefined;
  assert.equal((await fetch(url, { headers })).status, 503);
  selected = "fixture";
  const response = await fetch(url, { headers });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const { rows } = (await response.json()) as {
    rows: Awaited<ReturnType<typeof inbox>>;
  };
  assert.equal(rows.length, 127);
  const assignment = rows.find((r) => r.id === build.id);
  assert.ok(assignment && "assignment" in assignment && assignment.assignment);
  const previewUrl = origin + "/api/v1/assignments/" + build.id;
  assert.equal((await fetch(previewUrl, { headers })).status, 400);
  const preview = await fetch(previewUrl, {
    headers: { ...headers, "x-protocol": "1" },
    redirect: "error",
  });
  assert.equal(preview.status, 200);
  const view = await preview.json();
  assert.equal(view.protocol, 1);
  assert.equal(view.selector, build.id);
  assert.equal(view.release, selected);
  assert.equal(view.choices.length, 1);
  assert.equal(view.choices[0].root, build.id);
  assert.equal(
    view.choices[0].decision.revision,
    assignment.assignment.revision,
  );
  assert.deepEqual(
    view.choices[0].options.map((o: { action: string }) => o.action),
    ["pause", "cancel"],
  );
  assert.equal(
    rows.reduce((sum, row) => sum + row.unread, 0),
    511,
  );
  assert.match(
    JSON.stringify(rows.find((r) => r.id === build.id)),
    /Old private evidence/,
  );
  assert.equal(
    rows.find((r) => r.title === "Local finding")?.category,
    "Needs my decision",
  );
  assert.equal(
    q.db
      .prepare("SELECT count(*) n FROM notices WHERE notified=0 AND seen=0")
      .get()!.n,
    511,
  );
});

test("persistent unavailable target evidence is visible even before any incident", async (t) => {
  const s = scenario(t);
  const target = targetFor("honest-onions")!;
  const tip = "a".repeat(40);
  observe(s.q, target, tip, null, s.now);
  s.advance(300000);
  observe(s.q, target, tip, null, s.now);
  const items = await inboxReader(s.q)(context, s.now);
  const row = items.find((r) => r.id === "main-" + target.project);
  assert.equal(row?.category, "Investigate");
  assert.match(row?.observation ?? "", /unavailable/);
  assert.equal(s.q.db.prepare("SELECT count(*) n FROM notices").get()?.n, 0);
});

test("resolved product questions cannot classify a continuing worker hold", async (t) => {
  const s = scenario(t);
  const { q } = s;
  q.add(build);
  q.db.exec(
    "UPDATE jobs SET status='held',reason='Worker reported a blocker. See result.md'",
  );
  const token = "a".repeat(48);
  const log = decisionRecorder(
    q,
    token,
    () => context,
    () => s.now,
  );
  const request = (id: string) => ({
    root: build.id,
    id,
    source: "Private source",
    rationale: "Retain diagnostic",
    revision: decision(q, build.id, context, s.now)!.revision,
  });
  log.observe({
    ...request("question"),
    reason: "product-question",
    topic: {
      key: "behavior",
      behavior: "Keep diagnostic?",
      audience: "Operators",
      assumptions: "Internal only",
    },
  });
  const projection = () => decision(s.q, build.id, context, s.now)!;
  const pending = projection();
  assert.equal(pending.needsDecision, true);
  assert.ok(!pending.blockers.some((b) => b.id === "unclassified-worker-hold"));
  log.answer(token, {
    ...request("answer"),
    outcome: "resolved",
    previous: "question",
  });
  q.notice(build.id, "Old private note asking the question again");
  s.restart();
  const held = projection();
  assert.equal(held.workerBlocked, true);
  assert.equal(held.questionStatus, "resolved");
  assert.equal(held.needsDecision, false);
  assert.equal(held.next.owner, "supervisor");
  assert.match(held.next.action, /worker report/);
  assert.ok(
    held.operations
      .find((op) => op.operation === "edit")
      ?.reasons.includes("unclassified-worker-hold"),
  );
  assert.ok(!held.blockers.some((b) => b.id.startsWith("question:")));
  const row = (await inbox(s.q, context, s.now))[0]!;
  assert.equal(row.alert, null);
  assert.equal(row.next.owner, "supervisor");
  assert.match(row.next.action, /worker report/);
  assert.ok(!row.evidence.some((line) => line.startsWith("Question · ")));
  assert.match(JSON.stringify(row.history), /Old private note/);
  assert.match(JSON.stringify(row.history), /resolved/);
  assert.deepEqual(s.effects, []);
});

test("standalone wait observations survive restart, expire on absence and respect read-only scans", async (t) => {
  const s = scenario(t);
  const key = "tactus-project/tactus#71";
  const first = s.now - 3 * 86400000;
  const initial = dependencyTimes(s.q, s.now);
  assert.equal(initial.since(key, first), first);
  assert.equal(initial.since("missing", undefined), null);
  assert.equal(initial.since("future", s.now + 1), null);
  const update = initial.update()!;
  const direct = "richard-berg/cantori-attendance#72";
  const indirect = "richard-berg/honest-onions#73";
  let observed = first;
  // Supply the cross-project graph at the boardImpact boundary. Keep the
  // production source projection, snapshot and conditional SQLite write.
  const scan = () => {
    const graph = boardImpact(s.q, s.now);
    const item = (project: string, issue: number, dependency?: string) => ({
      project,
      issue,
      title: "Fixture",
      closed: false,
      outside: false,
      reference: !dependency,
      decision: "eligible",
      dependencies: dependency
        ? [
            {
              repository: dependency.split("#")[0]!,
              issue: Number(dependency.split("#")[1]),
              closed: false,
            },
          ]
        : [],
    });
    return Object.assign(graph, {
      entries: new Map([
        [key, item("tactus", 71)],
        [direct, item("cantori-attendance", 72, key)],
        [indirect, item("honest-onions", 73, direct)],
      ]),
      actionable: new Set([key]),
      children: new Map([
        [key, new Set([direct])],
        [direct, new Set([indirect])],
      ]),
      descendants: new Map([
        [key, new Set([direct, indirect])],
        [direct, new Set([indirect])],
      ]),
      observed: new Map([
        ["cantori-attendance", { at: observed, next: s.now + 60000 }],
        ["honest-onions", { at: first - 27 * 86400000, next: s.now + 60000 }],
      ]),
    });
  };
  const wait = async () =>
    (await inbox(s.q, context, s.now, scan)).find(
      (row) => row.id === "dependency:" + key,
    );
  observed = s.now + 1;
  assert.equal((await wait())?.since, null);
  observed = first;
  const saved = await wait();
  assert.equal(saved?.since, first);
  assert.ok(saved?.evidence.some((line) => line.includes(indirect)));
  assert.equal(
    s.q.db.prepare("SELECT value FROM controls WHERE name=?").get(update.name)
      ?.value,
    update.value,
  );
  s.restart();
  s.advance(60000);
  observed = s.now;
  assert.equal((await wait())?.since, first);
  const renewed = dependencyTimes(s.q, s.now);
  assert.equal(renewed.since(key, s.now), first);
  assert.equal(renewed.update(), undefined);
  const read = () =>
    s.q.db.prepare("SELECT value FROM controls WHERE name=?").get(update.name)
      ?.value;
  await inboxReader(s.q)(context, s.now);
  assert.equal(read(), update.value);
  s.q.db.exec("PRAGMA query_only=ON");
  await inbox(s.q, context, s.now);
  assert.equal(read(), update.value);
  s.q.db.exec("PRAGMA query_only=OFF");
  await inbox(s.q, context, s.now);
  assert.equal(read(), "[]");
  assert.equal(dependencyTimes(s.q, s.now).since(key, s.now), s.now);
  assert.equal((await wait())?.since, s.now);
  assert.deepEqual(s.effects, []);
});
