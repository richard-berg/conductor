import test from "node:test";
import assert from "node:assert/strict";
import { scenario } from "./scenario.ts";
import { decision } from "../src/decision.ts";
import { decisionResponse } from "../src/decision-api.ts";
import { control, flow, ingestFeedback, readinessPin, save } from "../src/delivery.ts";
import { checkReplay } from "../src/failed-replay.ts";
import { digest } from "../src/publisher.ts";
import { operator } from "../src/identity.ts";
import { deferInfrastructure, wakeRetries } from "../src/preflight.ts";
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

test("a deferred repair stays scheduled through backoff, restart and wake-up", (t) => {
  const s = scenario(t);
  const q = s.q;
  q.add(build);
  q.db
    .prepare(
      "INSERT INTO deliveries(root,job,project,stage,attempt,branch,updated) VALUES(?,?,?,'repairing',1,'retry',?)",
    )
    .run(build.id, build.id, build.project, s.now);
  const lane = "premium-1";
  const meter = {
    owner: lane,
    at: s.now,
    windows: [
      {
        windowDurationMins: 10080,
        usedPercent: 5,
        resetsAt: s.now / 1000 + 157 * 3600,
      },
    ],
  };
  q.connect(lane, meter, s.now);
  assert.equal(q.claim(lane, meter, s.now)?.id, build.id);
  const failure = "Command failed: docker inspect";
  q.finish(build, lane, "held", failure, 0, meter, meter, s.now, () => {
    assert.ok(deferInfrastructure(q, build, failure));
  });
  s.restart();
  const read = () => decision(s.q, build.id, context)!;
  const retry = read();
  assert.notEqual(retry.target.attempt, build.id);
  assert.equal(retry.scheduled, true);
  assert.equal(retry.active[0]?.status, "waiting");
  assert.equal(retry.repairs.spent, 1);
  assert.ok(
    retry.operations
      .find((o) => o.operation === "edit")
      ?.reasons.includes("in-flight"),
  );
  const due = Number(
    s.q.db
      .prepare("SELECT value FROM controls WHERE name=?")
      .get("after:" + retry.target.attempt)?.value,
  );
  wakeRetries(s.q, due - 1);
  assert.equal(read().active[0]?.status, "waiting");
  wakeRetries(s.q, due);
  assert.equal(read().active[0]?.status, "queued");
  assert.equal(read().scheduled, true);
});

test("dispatch leaves queued work scheduled while the validation image is missing", async (t) => {
  const s = scenario(t);
  s.q.add(build);
  const read = () => decision(s.q, build.id, context)!;
  await s.workers(1, () => false);
  assert.deepEqual(s.effects, []);
  s.restart();
  const waiting = read();
  assert.equal(waiting.scheduled, true);
  assert.equal(waiting.active[0]?.status, "queued");
  assert.ok(control(s.q, "blocked:" + build.id));
  assert.equal(waiting.imageWait, true);
  assert.equal(waiting.next.owner, "image maintainer");
  assert.ok(
    waiting.operations
      .find((o) => o.operation === "edit")
      ?.reasons.includes("image"),
  );
  s.reply(build.id, "held");
  await s.workers(1, () => true);
  assert.equal(control(s.q, "blocked:" + build.id), undefined);
  assert.equal(s.effects.length, 1);
  assert.equal(read().scheduled, false);
  assert.equal(read().imageWait, false);
  assert.ok(!read().blockers.some((b) => b.id === "image"));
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

for (const [kind, actor, blocksMerge] of [
  ["issue", operator + 1, false],
  ["inline", operator, true],
  ["review", operator + 1, true],
] as const)
  test(
    "readiness and merge after a new head with " + kind + " feedback",
    (t) => {
      const s = draft(t);
      const { q } = s;
      const f = flow(q, build)!;
      const time = new Date(s.now).toISOString();
      ingestFeedback(
        q,
        build,
        f,
        { ...f, base: build.base, draft: true },
        build.base,
        0,
        [
          {
            kind,
            c: {
              id: 1,
              user: {
                id: actor,
                type: "User",
                login: actor === operator ? "richard-berg" : "reviewer",
              },
              body: "private observation",
              created_at: time,
              updated_at: time,
              commit_id: head,
            },
          },
        ],
        () => true,
      );
      const reasons = (name: string) =>
        decision(s.q, build.id, context)!.operations.find(
          (o) => o.operation === name,
        )!.reasons;
      assert.ok(reasons("ready").includes("approval"));
      assert.ok(reasons("merge").includes("feedback"));
      q.db
        .prepare("INSERT INTO controls VALUES(?,?)")
        .run("approved:" + build.id, [head, build.base, patch].join(":"));
      assert.equal(decision(q, build.id, context)!.approval, false);
      assert.ok(reasons("ready").includes("approval"));
      const approvedAt = new Date(s.now + 1000).toISOString();
      ingestFeedback(
        q,
        build,
        f,
        { ...f, base: build.base, draft: true },
        build.base,
        s.now,
        [
          {
            kind: "issue",
            c: {
              id: 2,
              user: { id: operator, type: "User", login: "richard-berg" },
              body: "/conductor approve",
              created_at: approvedAt,
              updated_at: approvedAt,
            },
          },
        ],
        () => true,
      );
      assert.equal(decision(q, build.id, context)!.approval, false);
      save(q, "approved:" + build.id, readinessPin(q, build, f)!);
      assert.equal(decision(q, build.id, context)!.approval, true);
      assert.ok(!reasons("ready").includes("approval"));
      assert.ok(reasons("merge").includes("feedback"));
      const nextHead = "f".repeat(40);
      q.db.prepare("UPDATE deliveries SET head=?").run(nextHead);
      q.db
        .prepare("INSERT INTO revisions VALUES(?,?,?,?,?,159,?)")
        .run(build.id, build.id, nextHead, build.base, tree, s.now);
      s.restart();
      assert.equal(decision(s.q, build.id, context)!.approval, false);
      assert.ok(!reasons("ready").includes("approval"));
      assert.equal(reasons("merge").includes("feedback"), blocksMerge);
      s.q.db
        .prepare("DELETE FROM controls WHERE name=?")
        .run("feedback:" + build.id);
      assert.equal(reasons("merge").includes("feedback"), blocksMerge);
      assert.ok(
        !JSON.stringify(decision(s.q, build.id, context)).includes(
          "private observation",
        ),
      );
    },
  );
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

for (const outcome of ["pass", "fail"])
  test(
    "issue lookup keeps the failed replay as owner through diagnostic " +
      outcome,
    async (t) => {
      const s = draft(t);
      const q = s.q;
      const replay = refreshed(build, "f".repeat(40));
      const bytes = "synthetic replay";
      const hash = digest(bytes);
      q.add(replay);
      q.db
        .prepare("INSERT INTO integrations VALUES(?,?,?,'replay')")
        .run(replay.id, build.id, hash);
      q.db.prepare("UPDATE deliveries SET job=?,digest=NULL").run(replay.id);
      q.db.prepare("UPDATE jobs SET status='held' WHERE id=?").run(replay.id);
      save(q, "draft:" + build.id, "yes");
      await assert.rejects(
        q.reverify(replay.id, async () => {
          throw Error("synthetic replay failure");
        }),
        /synthetic replay failure/,
      );
      const lookup = () => decisionResponse(s.q, "tactus/issues/71");
      assert.equal(lookup().status, 200);
      let during: ReturnType<typeof lookup> | undefined;
      let id = "";
      const images = {
        id: "sha256:" + "2".repeat(64),
        engine: "sha256:" + "3".repeat(64),
      };
      const key = "image:tactus:" + digest("synthetic inputs");
      const approval = JSON.stringify(images);
      save(q, key, approval);
      const run = checkReplay(
        q,
        replay.id,
        head,
        hash,
        "1".repeat(40),
        () => true,
        {
          read: () => bytes,
          preflight: () => ({ key, approval, images }),
          verify: async (task, patch) => {
            id = task.id;
            during = lookup();
            if (outcome === "fail") throw Error("synthetic check failed");
            return patch;
          },
        },
      );
      if (outcome === "fail")
        await assert.rejects(run, /synthetic check failed/);
      else assert.equal(await run, id);
      s.restart();
      const after = lookup();
      assert.equal(after.status, 200);
      assert.ok(during && "target" in during.body);
      assert.equal(during.body.scheduled, true);
      assert.deepEqual(
        during.body.active.map((j) => [j.id, j.status]),
        [[id, "verifying"]],
      );
      assert.ok("target" in after.body);
      assert.equal(after.body.scheduled, false);
      for (const view of [during.body, after.body]) {
        assert.equal(view.target.root, build.id);
        assert.equal(view.target.attempt, replay.id);
        assert.equal(view.failedVerification, true);
        assert.equal(view.approval, false);
        assert.equal(view.stage, "held");
      }
      const direct = decision(s.q, id, context)!;
      assert.ok(direct.restrictions.includes("diagnostic"));
      assert.ok(
        direct.operations
          .find((o) => o.operation === "merge")
          ?.reasons.includes("diagnostic"),
      );
      assert.equal(direct.failedVerification, outcome === "fail");
      s.q.add({ ...build, id: "diagnostic-unrelated" });
      assert.deepEqual(lookup().body, {
        version: 1,
        choices: [build.id, "diagnostic-unrelated"],
      });
    },
  );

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
