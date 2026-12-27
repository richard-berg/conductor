import test from "node:test";
import assert from "node:assert/strict";
import { scenario } from "./scenario.ts";
import { decision } from "../src/decision.ts";
import { decisionResponse } from "../src/decision-api.ts";
import { refreshed } from "../src/reconcile.ts";
import { schedulePanel, stopPanel, holdReview } from "../src/quality.ts";
import type { Task } from "../src/policy.ts";

const context = { paused: false, delivery: true, release: "synthetic" };
const build: Task = {
  project: "tactus",
  id: "board-tactus-71",
  issue: 71,
  work: "issue",
  kind: "build",
  objective: "Verify the synthetic design",
  priority: 1,
  base: "a".repeat(40),
  boardDigest: "b".repeat(64),
  paths: [],
};
const head = "c".repeat(40),
  tree = "d".repeat(40),
  patch = "e".repeat(64);
const blocked = "Worker reported a blocker. See result.md";

test("unpublished repairs belong to one root even without revision rows", (t) => {
  const s = scenario(t);
  const q = s.q;
  q.add(build);
  let prior = build.id;
  for (let i = 1; i <= 8; i++) {
    const id = "repair-" + i;
    q.add({ ...build, id });
    q.event(id, "Bounded repair of " + prior);
    prior = id;
  }
  q.db.exec(
    "UPDATE jobs SET status='held',reason='Specialist requested correction'",
  );
  q.db
    .prepare(
      "INSERT INTO deliveries(root,job,project,stage,attempt,branch,digest,updated) VALUES(?,?,?,'held',8,'private',?,?)",
    )
    .run(build.id, prior, build.project, patch, s.now);
  q.db
    .prepare(
      "INSERT INTO panel_results VALUES('specialist',?,'security','repair','private')",
    )
    .run(prior);
  const lookup = () => decisionResponse(q, "tactus/issues/71");
  const result = lookup();
  assert.ok(result.status === 200 && "target" in result.body);
  assert.equal(result.body.target.attempt, prior);
  assert.equal(result.body.scheduled, false);
  assert.equal(result.body.repairs.spent, 8);
  assert.ok(result.body.blockers.some((b) => b.id === "ceiling"));
  assert.equal(result.body.next.owner, "engineering");
  assert.equal(decision(q, "repair-1", context), undefined);
  q.add({ ...build, id: "sibling" });
  q.event(prior, "Bounded repair of sibling");
  q.add({ ...build, id: "unrelated", issue: 72 });
  q.event("unrelated", "Bounded repair of sibling");
  assert.deepEqual(lookup().body, {
    version: 1,
    choices: [build.id, "sibling"],
  });
});

test("a reserved infrastructure successor replaces only its linked attempt", (t) => {
  const { q } = scenario(t);
  q.add(build);
  q.db.exec("UPDATE jobs SET status='held'");
  q.add({ ...build, id: "retry" });
  q.event(
    build.id,
    "Infrastructure retry retry reserved without another repair",
  );
  const result = decisionResponse(q, "tactus/issues/71");
  assert.ok("target" in result.body);
  assert.equal(result.body.target.attempt, "retry");
  assert.equal(result.body.scheduled, true);
});

test("Tactus #71 writer hold has no evidence of a product answer or a reviewer veto", (t) => {
  const { q } = scenario(t);
  q.add(build);
  q.db.prepare("UPDATE jobs SET status='held',reason=?").run(blocked);
  q.db.exec("PRAGMA query_only=ON");
  const v = decision(q, build.id, context)!;
  assert.equal(v.questionStatus, "unrecorded");
  assert.equal(v.needsDecision, false);
  assert.equal(v.next.owner, "supervisor");
  assert.equal(v.reviewerBlocked, false);
  assert.ok(!v.restrictions.includes("veto"));
  assert.equal(v.scheduled, false);
  assert.equal(v.candidate.patch, null);
});

test("legacy specialist blockers and explicit review holds preserve vetoes separately from failures", (t) => {
  const s = scenario(t);
  const task = { ...build, paths: ["apps/api/src/example.ts"], create: [] };
  s.q.add(task);
  s.q.db.exec("UPDATE jobs SET status='review'");
  schedulePanel(s.q, task);
  s.q.db
    .prepare(
      "UPDATE jobs SET status='held',reason=? WHERE json_extract(task,'$.specialist')='security'",
    )
    .run(blocked);
  s.q.db.exec(
    "UPDATE jobs SET status='held',reason='Independent test failed. Inspect challenge.log' WHERE json_extract(task,'$.specialist')='challenge'",
  );
  stopPanel(s.q, task.id);
  s.restart();
  const read = () => decision(s.q, task.id, context)!;
  const v = read();
  assert.equal(v.next.owner, "operator");
  assert.equal(v.needsDecision, false);
  assert.equal(v.scheduled, false);
  assert.ok(
    v.blockers.some(
      (b) =>
        b.owner === "engineering" &&
        b.resolution.includes("failed independent test"),
    ),
  );
  assert.ok(
    v.operations.find((o) => o.operation === "edit")?.reasons.includes("veto"),
  );
  s.q.db.exec(
    "UPDATE jobs SET reason='Specialist interrupted' WHERE json_extract(task,'$.specialist')='security'",
  );
  assert.equal(read().restrictions.includes("veto"), false);
  holdReview(s.q, task.id, "Explicit reviewer veto");
  assert.ok(read().restrictions.includes("veto"));
});

function draft(t: test.TestContext) {
  const s = scenario(t);
  s.q.add(build);
  s.q.db.exec("UPDATE jobs SET status='held'");
  s.q.db
    .prepare(
      "INSERT INTO deliveries(root,job,project,stage,pr,branch,head,tree,digest,updated) VALUES(?,?,?,'held',159,'draft',?,?,?,?)",
    )
    .run(build.id, build.id, build.project, head, tree, patch, s.now);
  s.q.db
    .prepare("INSERT INTO revisions VALUES(?,?,?,?,?,159,?)")
    .run(build.id, build.id, head, build.base, tree, s.now);
  return s;
}
test("Tactus #159 failed replay keeps the prior draft distinct from the unverified attempt", (t) => {
  const s = draft(t);
  const next = refreshed(build, "f".repeat(40));
  s.q.add(next);
  s.q.db
    .prepare("INSERT INTO integrations VALUES(?,?,?,'replay')")
    .run(next.id, build.id, patch);
  s.q.db.prepare("UPDATE deliveries SET job=?,digest=NULL").run(next.id);
  s.q.db
    .prepare(
      "UPDATE jobs SET status='held',reason='Saved patch verification failed' WHERE id=?",
    )
    .run(next.id);
  const read = () => decision(s.q, build.id, context)!;
  const v = read();
  assert.equal(v.next.owner, "engineering");
  assert.equal(v.failedVerification, true);
  assert.equal(v.scheduled, false);
  assert.deepEqual(v.replaySource, {
    attempt: build.id,
    base: build.base,
    head,
    tree,
    patch,
  });
  assert.equal(v.candidate.base, next.base);
  assert.equal(v.candidate.patch, null);
  assert.equal(v.candidate.head, null);
  assert.equal(v.candidate.tree, null);
  assert.equal(v.approval, false);
  s.q.db.prepare("UPDATE deliveries SET head=?").run("0".repeat(40));
  assert.equal(read().replaySource, null);
  const unbound = read();
  s.q.db.prepare("UPDATE deliveries SET head=?").run("1".repeat(40));
  assert.equal(read().candidate.head, null);
  assert.notEqual(read().revision, unbound.revision);
});

test("a held delivery with a verified closure retains evidence without recommending repairs", (t) => {
  const s = draft(t);
  const q = s.q;
  q.db
    .prepare("INSERT INTO controls VALUES(?,?)")
    .run("feedback:" + build.id, head);
  q.db
    .prepare(
      "INSERT INTO panel_results VALUES('specialist',?,'security','repair','private')",
    )
    .run(build.id);
  const read = () => decision(q, build.id, context, s.now)!;
  assert.equal(read().next.owner, "operator");
  q.db
    .prepare("INSERT INTO pull_status VALUES(?,?,'closed',?)")
    .run(build.id, s.now, s.now);
  const v = read();
  assert.equal(v.retired, true);
  assert.equal(v.stage, "held");
  assert.equal(v.unresolvedFindings, true);
  assert.deepEqual(
    v.blockers.map((b) => b.id),
    ["retired"],
  );
  q.db
    .prepare("INSERT INTO controls VALUES(?,'unknown')")
    .run("ambiguous:" + build.id);
  assert.deepEqual(
    read().blockers.map((b) => b.id),
    ["reconcile", "retired"],
  );
  q.db.exec("UPDATE deliveries SET updated=updated+1");
  assert.equal(read().retired, false);
  q.db.exec(
    "UPDATE deliveries SET updated=updated-1; UPDATE pull_status SET verified=NULL",
  );
  assert.equal(read().retired, false);
  q.db.exec(
    "UPDATE pull_status SET verified=checked; UPDATE deliveries SET tree=NULL",
  );
  assert.equal(read().retired, false);
});
