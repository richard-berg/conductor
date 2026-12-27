import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { resolve } from "node:path";
import { scenario } from "./scenario.ts";
import { decision, type DecisionView } from "../src/decision.ts";
import { decisionRecorder } from "../src/decision-recorder.ts";
import { questionWait, replay, type Topic } from "../src/decision-history.ts";
import { dashboard } from "../src/dashboard.ts";
import { decisionResponse } from "../src/decision-api.ts";
import { flow, ingestFeedback, requiresHuman } from "../src/delivery.ts";
import { operator } from "../src/identity.ts";
import { rememberBuild, recordExport } from "../src/inflight.ts";
import { schedulePanel, stopPanel } from "../src/quality.ts";
import { recoveryRestrictions } from "../src/recovery-restrictions.ts";
import { inventory } from "../src/inventory.ts";
import { captureBlocked } from "../src/partial.ts";
import { preview, planKey } from "../src/recovery-preview.ts";
import { WorkerBlocker } from "../src/response.ts";
import {
  previewReplacement,
  requestReplacement,
  pendingReplacement,
} from "../src/replacement.ts";
import type { Task } from "../src/policy.ts";

const token = "c".repeat(48);
const context = { paused: false, delivery: true, release: "synthetic" };
const task: Task = {
  id: "board-tactus-71",
  project: "tactus",
  kind: "build",
  priority: 1,
  issue: 71,
  work: "issue",
  objective: "Use Better Auth",
  boardDigest: "b".repeat(64),
  paths: [],
  base: "a".repeat(40),
};
const dependency = {
  key: "library",
  behavior: "Use Better Auth",
  audience: "API clients",
  assumptions: "Audited adapter writes only",
};
function fixture(t: test.TestContext, build = task, pr: number | null = null) {
  const s = scenario(t);
  const root = build.id;
  s.q.add(build);
  s.q.db.exec(
    "UPDATE jobs SET status='held',reason='Worker reported a blocker. See result.md'",
  );
  s.q.db
    .prepare(
      "INSERT INTO deliveries(root,project,job,stage,attempt,branch,pr,updated) VALUES(?,?,?,'held',1,'fixture',?,?)",
    )
    .run(root, build.project, root, pr, s.now);
  const read = () => decision(s.q, root, context, s.now)!;
  const log = () =>
    decisionRecorder(
      s.q,
      token,
      () => context,
      () => s.now,
    );
  const request = (id: string) => ({
    id,
    root,
    revision: read().revision,
    source: "private fixture",
    rationale: "private reasoning",
  });
  const open = (
    topic: Topic,
    reason:
      | "product-question"
      | "merge-denied"
      | "image-missing" = "product-question",
  ) => log().observe({ ...request(topic.key), reason, topic });
  const answer = (previous: string, id = "answer") => ({
    ...request(id),
    previous,
    outcome: "resolved" as const,
  });
  return { s, root, read, log, request, open, answer };
}

const operation = (v: DecisionView, name: string) =>
  v.operations.find((r) => r.operation === name)!;

test("exported bytes stay unverified and a diagnostic cannot authorize delivery", (t) => {
  const s = scenario(t);
  s.q.add(task);
  s.q.db.exec("UPDATE jobs SET status='running'");
  rememberBuild(s.q, task);
  recordExport(s.q, task, "fixture patch");
  s.q.db.exec(
    "UPDATE jobs SET status='held',reason='Saved commit verification failed'",
  );
  const read = () => decision(s.q, task.id, context)!;
  assert.ok(read().candidate.exported);
  assert.equal(read().candidate.recorded, false);
  assert.equal(operation(read(), "verify").status, "unknown");
  assert.ok(operation(read(), "publishDraft").reasons.includes("verification"));
  s.q.db
    .prepare("INSERT INTO integrations VALUES(?,?,?,'diagnostic')")
    .run(task.id, "previous", "digest");
  assert.ok(operation(read(), "ready").reasons.includes("diagnostic"));
  s.q.db
    .prepare("UPDATE jobs SET task=?")
    .run(JSON.stringify({ ...task, base: "d".repeat(40) }));
  assert.equal(read().candidate.patch, null);
  assert.ok(operation(read(), "verify").reasons.includes("export-mismatch"));
});

test("event replay clips open waits, counts overlap once and ignores technical delays", (t) => {
  const { s, read, open, log, answer, request } = fixture(t);
  const start = s.now;
  open(dependency);
  s.advance(20);
  open({ ...dependency, key: "second" });
  s.advance(10);
  open({ ...dependency, key: "image" }, "image-missing");
  s.advance(10);
  log().answer(token, answer("library"));
  s.restart();
  s.advance(10);
  log().answer(token, answer("second", "other"));
  s.advance(20);
  log().answer(token, {
    ...request("again"),
    previous: "answer",
    outcome: "reopened",
  });
  const events = read().history.map((h) => h.event);
  const wait = (input: typeof events) =>
    questionWait(input, start + 10, start + 90);
  assert.deepEqual(wait(events), { ms: 60, overlap: 20, open: 1 });
  assert.deepEqual(wait([...events.toReversed(), events[0]!]), wait(events));
  assert.equal(wait(events.filter((e) => e.sequence !== 3)), null);
  assert.equal(wait([]), null);
});

test("authenticated historical readiness is scoped to one revision and never waives manual merge", (t) => {
  const { s, root, read } = fixture(t, task, 249);
  const head = "d".repeat(40),
    tree = "e".repeat(40),
    patch = "f".repeat(64);
  s.q.db
    .prepare("UPDATE deliveries SET head=?,tree=?,digest=?")
    .run(head, tree, patch);
  s.q.db
    .prepare("INSERT INTO revisions VALUES(?,?,?,?,?,?,?)")
    .run(root, root, head, task.base, tree, 249, s.now);
  s.q.db
    .prepare("INSERT INTO controls VALUES(?,'required')")
    .run("human:" + root);
  const time = new Date(s.now).toISOString();
  const feedback = (id: number, actor: number, body: string) => {
    const f = flow(s.q, task)!;
    ingestFeedback(
      s.q,
      task,
      f,
      { ...f, base: task.base, draft: true },
      task.base,
      0,
      [
        {
          kind: "issue",
          c: {
            id,
            body,
            created_at: time,
            updated_at: time,
            user: { id: actor, type: "User", login: "richard-berg" },
          },
        },
      ],
      () => true,
    );
  };
  feedback(1, operator + 1, "/conductor approve");
  feedback(2, operator, "private prose approves everything");
  assert.deepEqual(read().receipts, []);
  assert.equal(read().approval, false);
  feedback(3, operator, "/conductor approve");
  assert.equal(read().approval, true);
  assert.equal(read().receipts.length, 1);
  assert.equal(JSON.stringify(read()).includes("private prose"), false);
  assert.ok(operation(read(), "merge").reasons.includes("human-merge"));
  s.q.db.prepare("UPDATE deliveries SET head=?").run("a".repeat(40));
  s.restart();
  assert.equal(read().approval, false);
  assert.equal(read().receipts[0]?.head, head);
  assert.ok(operation(read(), "ready").reasons.includes("approval"));
  assert.equal(read().scheduled, false);
});

test("a bounded board receipt permits reassessment without a scheduled writer", (t) => {
  const { s, root, read } = fixture(t);
  const deps = {
    plan: () => ({ ...task, boardDigest: "e".repeat(64) }),
    current: () => {},
    partial: () => ({ state: "empty" as const }),
    image: () => "needs reviewed validation image",
  };
  const preview = previewReplacement(s.q, root, deps);
  requestReplacement(
    s.q,
    root,
    preview.receipt,
    s.now + 900000,
    false,
    deps,
    s.now,
  );
  s.restart();
  const v = read();
  assert.equal(v.recovery?.receipt, preview.receipt);
  assert.equal(operation(v, "assessRecovery").status, "allowed");
  assert.equal(operation(v, "edit").status, "unknown");
  assert.equal(v.scheduled, false);
  assert.equal(
    pendingReplacement(s.q, () => true, deps, s.now),
    undefined,
  );
  assert.equal(read().recovery?.state, "backoff");
  assert.equal(read().scheduled, false);
  s.advance(300001);
  s.q.db.exec("INSERT INTO controls VALUES('veto:board-tactus-71','held')");
  assert.deepEqual(operation(read(), "assessRecovery").reasons, ["veto"]);
  s.advance(600000);
  assert.equal(read().recovery?.state, "expired");
  assert.equal(read().scheduled, false);
});
test("Tactus #71 settles one question, retains the image wait and never schedules an implementation", (t) => {
  const { s, read, log, open, answer, root } = fixture(t);
  open(dependency);
  assert.equal(read().needsDecision, true);
  const stale = answer("library");
  open({ ...dependency, key: "image" }, "image-missing");
  assert.throws(() => log().answer(token, stale), /Stale/);
  const request = answer("library");
  assert.throws(() => log().answer("wrong", request), /Unauthenticated/);
  assert.throws(() => log().answer(token, answer("image")), /Inconsistent/);
  assert.equal(read().history.length, 2);
  s.advance(100);
  const event = log().answer(token, request);
  s.restart();
  assert.deepEqual(log().answer(token, request), event);
  assert.throws(
    () => log().answer(token, { ...request, rationale: "changed" }),
    /Conflicting/,
  );
  const v = read();
  assert.equal(v.history.length, 3);
  assert.equal(v.history.at(-1)?.event.actor, "operator");
  assert.equal(JSON.stringify(event).includes("private"), false);
  assert.equal(v.needsDecision, false);
  assert.equal(v.next.owner, "image maintainer");
  assert.equal(v.scheduled, false);
  assert.equal(operation(v, "inspect").status, "allowed");
  assert.equal(operation(v, "edit").status, "blocked");
  assert.equal(operation(v, "release").status, "unknown");
  assert.equal(v.repairs.spent, 1);
  assert.deepEqual(s.effects, []);
  s.q.db
    .prepare("INSERT INTO controls VALUES(?,?)")
    .run("veto:" + root, "private veto");
  assert.deepEqual(recoveryRestrictions(s.q.db, "tactus", root, root), [
    "veto",
  ]);
  const held = read();
  assert.equal(held.needsDecision, false);
  assert.deepEqual(
    held.blockers.slice(0, 2).map((r) => r.owner),
    ["operator", "image maintainer"],
  );
  assert.equal(operation(held, "edit").reasons.includes("veto"), true);
  assert.equal(JSON.stringify(held).includes("private veto"), false);
  assert.equal(held.scheduled, false);
});

function boardPreview(
  { s, root }: ReturnType<typeof fixture>,
  {
    revision = task.boardDigest,
    inputs = "no declared wait",
    partial = false,
  } = {},
) {
  const pinned = partial
    ? {
        root,
        artifact: "partial",
        savedTree: undefined,
        replayDigest: undefined,
      }
    : undefined;
  return preview(
    inventory(s.q.db, s.root, task.project, s.now, pinned),
    ([item]) =>
      new Map([
        [
          root,
          {
            state: "no PR",
            requirements: revision === item?.revision ? "same" : "revised",
            revision,
            inputs,
          },
        ],
      ]),
  ).rows[0]!;
}

test("recovery stops asking for recorded intent on the same board hold without authorizing work", (t) => {
  const f = fixture(t);
  const { s, open, log, answer, request } = f;
  const read = () => boardPreview(f);
  assert.equal(read().after, "decision");
  open(dependency);
  assert.equal(read().assessment.needsDecision, true);
  log().answer(token, answer("library"));
  s.restart();
  s.q.db.exec("PRAGMA query_only=ON");
  const row = read();
  assert.equal(row.after, "investigate");
  assert.deepEqual(row.resolvedQuestions?.sequences, [2]);
  assert.equal(row.assessment.needsDecision, false);
  assert.equal(row.assessment.scheduled, false);
  assert.equal(row.assessment.implementation, "no new authority");
  assert.equal(row.assessment.operation, "none");
  assert.equal(planKey(row), false);
  assert.ok(row.assessment.blockers.includes("worker"));
  assert.doesNotMatch(
    JSON.stringify(row),
    /private reasoning|private fixture|Better Auth|API clients|Audited adapter/,
  );
  assert.equal(boardPreview(f, { revision: "e".repeat(64) }).after, "decision");
  assert.equal(
    boardPreview(f, { inputs: "offline image check required" }).owner,
    "image maintainer",
  );
  s.q.db.exec("PRAGMA query_only=OFF");
  log().answer(token, {
    ...request("again"),
    previous: "answer",
    outcome: "reopened",
  });
  assert.equal(read().assessment.needsDecision, true);
  assert.deepEqual(s.effects, []);
});

test("the journal preserves a separate installation wait and invalid evidence cannot settle intent", (t) => {
  const f = fixture(t);
  const { s, open, log, answer } = f;
  s.q.db.exec("DELETE FROM deliveries");
  open(dependency);
  open({ ...dependency, key: "image" }, "image-missing");
  log().answer(token, answer("library"));
  const row = boardPreview(f);
  assert.equal(row.after, "prerequisite");
  assert.equal(row.owner, "image maintainer");
  assert.equal(row.assessment.needsDecision, false);
  assert.equal(planKey(row), false);
  const edited = { ...task, boardDigest: "e".repeat(64) };
  const update = s.q.db.prepare("UPDATE jobs SET task=?");
  update.run(JSON.stringify(edited));
  assert.equal(
    boardPreview(f, { revision: edited.boardDigest }).after,
    "decision",
  );
  update.run(JSON.stringify(task));
  s.q.db.exec(
    "UPDATE decision_events_v1 SET record=json_set(record,'$.event.actor','supervisor') WHERE sequence=3",
  );
  assert.equal(boardPreview(f).after, "decision");
});

test("an empty capture still requires rebuild authorization after a product answer", (t) => {
  const f = fixture(t);
  const { s, open, log, answer } = f;
  s.q.db.exec("UPDATE jobs SET status='running'");
  captureBlocked(
    s.q,
    task,
    "fixture",
    new WorkerBlocker([]),
    undefined,
    s.root,
  );
  s.q.db.prepare("UPDATE jobs SET status='held',ended=?").run(s.now);
  open(dependency);
  log().answer(token, answer("library"));
  const row = boardPreview(f);
  assert.equal(row.artifact, "empty");
  assert.deepEqual(row.resolvedQuestions?.sequences, [2]);
  assert.equal(row.after, "decision");
  assert.match(row.action, /authorize rebuild/);
  assert.equal(row.assessment.needsDecision, true);
  assert.equal(planKey(row), false);
});

function replaceAndHold({ s, root }: ReturnType<typeof fixture>) {
  const next = { ...task, id: "replace-" + "a".repeat(32) };
  s.q.add(next);
  s.q.db.prepare("UPDATE deliveries SET job=?").run(next.id);
  s.q.db
    .prepare("INSERT INTO controls VALUES(?,?)")
    .run("superseded:" + root, next.id);
  s.q.db
    .prepare(
      "UPDATE jobs SET status='held',reason='Worker reported a blocker. See result.md',ended=? WHERE id=?",
    )
    .run(s.now, next.id);
  return next;
}

test("a late answer cannot settle a replacement hold until the question is reopened and answered there", (t) => {
  const f = fixture(t);
  const { s, open, log, answer, request } = f;
  open(dependency);
  // Both attempts can report in the same clock tick.
  const next = replaceAndHold(f);
  s.advance(1);
  assert.equal(log().answer(token, answer("library")).attempt, next.id);
  const read = () => boardPreview(f, { partial: true });
  const row = read();
  assert.equal(row.artifact, "partial");
  assert.equal(row.after, "decision");
  assert.equal(row.assessment.needsDecision, true);
  assert.equal(row.resolvedQuestions, undefined);
  log().answer(token, {
    ...request("again"),
    previous: "answer",
    outcome: "reopened",
  });
  log().answer(token, answer("again", "second"));
  assert.equal(read().after, "investigate");
});

test("an opening before the current hold cannot settle it even on the same attempt", (t) => {
  const f = fixture(t);
  const { s, open, log, answer } = f;
  open(dependency);
  s.advance(1);
  s.q.db.prepare("UPDATE jobs SET ended=?").run(s.now);
  log().answer(token, answer("library"));
  assert.equal(boardPreview(f).assessment.needsDecision, true);
});

test("a replacement worker hold needs its own evidence and all current questions settled", (t) => {
  const f = fixture(t);
  const { s, root, open, log, answer } = f;
  open(dependency);
  log().answer(token, answer("library"));
  replaceAndHold(f);
  const read = () => boardPreview(f);
  assert.equal(read().after, "decision");
  open({ ...dependency, key: "audience", audience: "External users" });
  open({ ...dependency, key: "adapter", assumptions: "New adapter" });
  log().answer(token, answer("audience", "second"));
  assert.equal(read().after, "decision");
  log().answer(token, answer("adapter", "third"));
  assert.equal(read().after, "investigate");
  s.q.db
    .prepare("INSERT INTO controls VALUES(?,?)")
    .run("freeze:" + root, "private pause");
  assert.equal(read().after, "restricted");
  assert.ok(read().assessment.blockers.includes("freeze"));
});

test("a design answer cannot erase specialist findings, pause, human merge or a review veto", (t) => {
  const { s, read, log, open, answer, root } = fixture(t);
  s.q.db
    .exec(`INSERT INTO panel_results VALUES('security','board-tactus-71','security','repair','secret report');
  INSERT INTO controls VALUES('review-hold:board-tactus-71','veto'),('human:board-tactus-71','required'),('freeze:board-tactus-71','held')`);
  open({
    ...dependency,
    key: "design",
    behavior: "Use the approved infrastructure design",
  });
  log().answer(token, answer("design"));
  const v = read();
  assert.equal(v.needsDecision, false);
  assert.equal(v.scheduled, false);
  assert.equal(v.human, requiresHuman(s.q, task, root));
  for (const reason of [
    "findings",
    "freeze",
    "review-hold",
    "human-merge",
    "veto",
  ])
    assert.ok(operation(v, "merge").reasons.includes(reason));
  assert.equal(JSON.stringify(v).includes("secret report"), false);
  assert.equal(
    v.blockers.find((b) => b.id === "findings")?.owner,
    "engineering",
  );
});

test("Cantori #46 keeps independent challenge, internal visibility, denial and veto distinct until retirement", (t) => {
  const build: Task = {
    ...task,
    id: "cantori46",
    project: "cantori-attendance",
    issue: 46,
    paths: ["diagnostic.py"],
    create: [],
    objective: "Keep diagnostic detail",
  };
  const { s, read, log, open, answer, root } = fixture(t, build, 46);
  s.q.db.exec(
    "UPDATE jobs SET status='review'; UPDATE deliveries SET stage='review'",
  );
  schedulePanel(s.q, build);
  assert.equal(read().scheduled, true);
  s.q.db.exec(
    "UPDATE jobs SET status='held', reason='Independent test failed. Inspect challenge.log' WHERE json_extract(task,'$.specialist')='challenge'",
  );
  stopPanel(s.q, root);
  const topic = {
    key: "visibility",
    behavior: "Keep recipient diagnostics",
    audience: "Authorized internal operators",
    assumptions: "No public disclosure",
  };
  open(topic);
  open({ ...topic, key: "denial" }, "merge-denied");
  const v = read();
  assert.equal(v.risk, "R2");
  assert.equal(v.human, false);
  assert.equal(v.scheduled, false);
  assert.equal(v.needsDecision, true);
  assert.ok(
    v.blockers.some(
      (b) => b.owner === "engineering" && /independent test/.test(b.resolution),
    ),
  );
  assert.deepEqual(
    v.blockers.find((b) => b.owner === "external approver")?.affects,
    ["merge"],
  );
  assert.equal(v.repairs.spent, 1);
  s.q.db.exec("INSERT INTO controls VALUES('veto:cantori46','held')");
  log().answer(token, answer("visibility"));
  assert.ok(operation(read(), "merge").reasons.includes("veto"));
  s.q.db.exec("UPDATE deliveries SET stage='closed'");
  s.restart();
  const closed = read();
  assert.deepEqual(
    closed.blockers.map((b) => b.id),
    ["retired"],
  );
  assert.ok(closed.jobs.some((j) => j.failedTest));
  assert.equal(closed.history.length, 3);
  assert.equal(closed.restrictions.includes("rejected"), false);
  assert.equal(
    closed.operations.filter((o) => o.status === "allowed").length,
    1,
  );
  assert.throws(
    () => open({ ...topic, key: "public", audience: "Public" }),
    /Stale/,
  );
  s.q.db.exec(
    "INSERT INTO controls VALUES('ambiguous:cantori46','possible write')",
  );
  assert.deepEqual(
    read().blockers.map((b) => b.id),
    ["reconcile", "retired"],
  );
});

test("history is scoped through replacement and replay rejects gaps, cross-target answers and stale supersession", (t) => {
  const { s, root, read, log, open, answer, request } = fixture(t);
  open(dependency);
  log().answer(token, answer("library"));
  const next = { ...task, id: root + "-resume", base: "d".repeat(40) };
  s.q.add(next);
  s.q.db.prepare("UPDATE deliveries SET job=?,stage='repairing'").run(next.id);
  assert.equal(read().questions[0]?.state, "resolved");
  assert.equal(read().scheduled, true);
  assert.equal(read().active[0]?.id, next.id);
  s.q.db
    .prepare("UPDATE jobs SET task=?,status='held' WHERE id=?")
    .run(JSON.stringify({ ...next, boardDigest: "d".repeat(64) }), next.id);
  s.q.db.exec("UPDATE deliveries SET stage='held'");
  assert.equal(read().questions[0]?.state, "scope changed");
  assert.equal(read().scheduled, false);
  assert.throws(
    () => log().answer(token, answer("library", "wrong")),
    /Inconsistent/,
  );
  log().answer(token, {
    ...request("reopen"),
    previous: "answer",
    outcome: "reopened",
  });
  assert.equal(read().needsDecision, true);
  const history = read().history;
  assert.deepEqual(
    replay([history[2]!, ...history.toReversed()]).history,
    history,
  );
  assert.throws(() => replay(history.slice(1)), /Inconsistent/);
  assert.throws(
    () => replay([...history, { ...history[0]!, rationale: "tampered" }]),
    /Inconsistent/,
  );
  assert.throws(
    () =>
      log().answer(token, { ...answer("reopen"), id: "wrong", root: next.id }),
    /Stale/,
  );
});

test("real CLI and private GET agree, require the dashboard credential and never write", async (t) => {
  const { s, root, open, log, answer } = fixture(t);
  open(dependency);
  open({ ...dependency, key: "image" }, "image-missing");
  log().answer(token, answer("library"));
  s.q.db.exec(
    "INSERT INTO controls VALUES('veto:board-tactus-71','private veto')",
  );
  s.q.db.exec("PRAGMA query_only=ON");
  const server = dashboard(s.q, 0);
  t.after(() => server.close());
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const origin = "http://127.0.0.1:" + addr.port;
  const url = origin + "/api/v1/decisions/" + root;
  const page = await (await fetch(origin)).text();
  const headers = { origin, "x-control": page.match(/nonce="(\w+)"/)![1]! };
  for (const init of [
    {},
    { headers: { ...headers, "x-control": "bad" } },
    { headers: { ...headers, origin: "https://example.com" } },
    { headers, method: "POST" },
  ])
    assert.equal((await fetch(url, init)).status, 403);
  const response = await fetch(url, { headers });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const v = await response.json();
  const cli = await promisify(execFile)(
    process.execPath,
    [
      resolve("src/main.ts"),
      "decision",
      "https://github.com/richard-berg/tactus/issues/71",
      "--port",
      String(addr.port),
    ],
    { cwd: s.root, windowsHide: true },
  );
  assert.deepEqual(JSON.parse(cli.stdout), v);
  assert.equal(v.needsDecision, false);
  assert.equal(v.history[2].rationale, "private reasoning");
  assert.deepEqual(
    v.blockers.slice(0, 2).map((b: { owner: string }) => b.owner),
    ["operator", "image maintainer"],
  );
  assert.equal(v.scheduled, false);
});

test("legacy reads neither initialize history nor choose a sibling assignment", (t) => {
  const { s, root } = fixture(t, task, 46);
  s.q.add({ ...task, id: "another" });
  s.q.db.exec("PRAGMA query_only=ON");
  assert.deepEqual(decisionResponse(s.q, "tactus/issues/71"), {
    status: 409,
    body: { version: 1, choices: ["another", root] },
  });
  assert.equal(decisionResponse(s.q, "cantori-attendance/pull/46").status, 404);
  const v = decisionResponse(s.q, "tactus/pull/46");
  assert.equal(v.status, 200);
  assert.equal("scheduled" in v.body && v.body.scheduled, false);
  assert.equal(
    s.q.db
      .prepare("SELECT 1 FROM sqlite_schema WHERE name='decision_events_v1'")
      .get(),
    undefined,
  );
});
