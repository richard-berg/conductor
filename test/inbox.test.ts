import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { scenario } from "./scenario.ts";
import { dashboard } from "../src/dashboard.ts";
import { inbox } from "../src/inbox.ts";
import { decision } from "../src/decision.ts";
import { decisionRecorder } from "../src/decision-recorder.ts";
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
  assert.equal(row.unread, 2);
  assert.equal(row.issue, null);
  assert.equal(row.pr, 46);
  assert.match(JSON.stringify(row), /failed independent test/);
  assert.match(JSON.stringify(row), /external approver/);
  assert.doesNotMatch(JSON.stringify(row), /overdue/i);
  log.answer(token, {
    ...request("answer"),
    outcome: "resolved",
    previous: "product-question",
  });
  s.advance(130000);
  s.restart();
  row = (await read())[0]!;
  assert.equal(row.category, "Engineering blocked");
  assert.match(JSON.stringify(row), /overdue/i);
  assert.match(JSON.stringify(row), /resolved/);
  s.q.db
    .prepare("UPDATE pull_status SET state='closed',checked=?,verified=?")
    .run(s.now, s.now);
  assert.equal((await read())[0]!.category, "History");
  assert.match(JSON.stringify(await read()), /Same symptom/);
  s.q.db.exec("INSERT INTO controls VALUES('ambiguous:proposal','unknown')");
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
