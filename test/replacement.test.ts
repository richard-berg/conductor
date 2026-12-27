import { inventory, type Item } from "../src/inventory.ts";
import { preview } from "../src/recovery-preview.ts";
import { migrate } from "../src/upgrade.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import type { Task } from "../src/policy.ts";
import { Queue } from "../src/state.ts";
import { work } from "../src/projects.ts";
import { scenario } from "./scenario.ts";
import * as recovery from "../src/replacement.ts";
import { enqueue, prerequisiteWait } from "../src/intake.ts";

const prior: Task = {
  id: "board-tactus-71-resume",
  project: "tactus",
  issue: 71,
  kind: "build",
  work: "issue",
  base: "a".repeat(40),
  paths: [],
  boardDigest: "b".repeat(64),
  priority: 1,
  objective: "Implement prior approved scope",
};
const next = {
  ...prior,
  id: "board-tactus-71",
  base: "c".repeat(40),
  boardDigest: "d".repeat(64),
  objective: "Revised criteria",
};
function fixture(ctx: test.TestContext) {
  const s = scenario(ctx);
  s.q.add({ ...prior, id: next.id });
  s.q.add(prior);
  s.q.db.exec(
    "UPDATE jobs SET status='held',reason='Worker reported a blocker. See result.md'",
  );
  s.q.db
    .prepare(
      "INSERT INTO deliveries(root,project,job,stage,attempt,branch,updated) VALUES(?,?,?,'held',2,?,?)",
    )
    .run(
      next.id,
      prior.project,
      prior.id,
      "conductor/" + "a".repeat(24),
      s.now,
    );
  return s;
}
test("a second empty worker hold can be replaced once with explicit revised authority", (ctx) => {
  const s = fixture(ctx);
  assert.equal(enqueue(s.q, next), false);
  const plan = recovery.previewReplacement(s.q, prior.id, live);
  assert.equal(plan.action, "rebuild");
  const go = () =>
    recovery.replaceBoard(s.q, prior.id, plan.receipt, () => true, live);
  const id = go();
  s.restart();
  assert.equal(go(), id);
  assert.equal(enqueue(s.q, next), false);
  const delivery = s.q.db.prepare("SELECT * FROM deliveries").get()!;
  assert.equal(delivery.job, id);
  assert.equal(delivery.attempt, 2);
  assert.equal(delivery.root, next.id);
  assert.equal(delivery.stage, "repairing");
  assert.equal(
    s.q.db.prepare("SELECT status FROM jobs WHERE id=?").get(prior.id)?.status,
    "held",
  );
});
const live = {
  plan: () => next,
  image: () => "eligible",
  partial: () => ({ state: "empty" as const }),
  current: () => {},
};
function profiles(q: Queue, now: number) {
  return (["premium-1", "premium-2", "premium-3"] as const).map((lane) => {
    const m = {
      at: now,
      owner: lane,
      windows: [
        {
          windowDurationMins: 10080,
          usedPercent: 3,
          resetsAt: now / 1000 + 500000,
        },
      ],
    };
    q.connect(lane, m, now);
    return { lane, m };
  });
}
test("Tactus #71 and #122 recover and run together across queue connections", (ctx) => {
  const { q, root, now } = fixture(ctx);
  const seed = {
    ...next,
    id: "board-tactus-122",
    issue: 122,
    objective: "Seed CLI",
    boardDigest: "e".repeat(64),
  };
  q.add({ ...seed, base: prior.base });
  q.db
    .prepare(
      "UPDATE jobs SET status='held',reason='Worker reported a blocker. See result.md' WHERE id=?",
    )
    .run(seed.id);
  const authLive = {
    ...live,
    plan: () => ({ ...next, objective: "Authentication" }),
  };
  const seedLive = { ...live, plan: () => seed };
  const other = new Queue(join(root, "queue.sqlite"));
  try {
    const readings = profiles(q, now);
    const a = recovery.previewReplacement(q, prior.id, authLive);
    const b = recovery.previewReplacement(other, seed.id, seedLive);
    const authId = recovery.replaceBoard(
      q,
      prior.id,
      a.receipt,
      () => true,
      authLive,
    );
    const first = q.route(readings, now, authId)!;
    assert.equal(first.task.issue, 71);
    const seedId = recovery.replaceBoard(
      other,
      seed.id,
      b.receipt,
      () => true,
      seedLive,
    );
    assert.notEqual(work(authId), work(seedId));
    assert.equal(other.route(readings, now, seedId, new Set()), undefined);
    assert.equal(
      other.preview(now).find((r) => r.task.id === seedId)?.wait,
      null,
    );
    const second = other.route(readings, now, seedId)!;
    assert.equal(second.task.issue, 122);
    assert.notEqual(first.lane, second.lane);
    assert.equal(q.status().filter((j) => j.status === "running").length, 2);
    const third = { ...next, id: "third", issue: 123 };
    for (let i = 0; i < 18; i++) {
      const t = { ...next, id: "peer-" + i, issue: 200 + i };
      assert.ok(enqueue(other, t));
      assert.equal(other.route(readings, now, t.id)?.task.id, t.id);
    }
    assert.equal(enqueue(other, third), false);
    q.add(third);
    assert.equal(q.preview(now)[0]?.wait, "Project build limit");
    assert.equal(other.route(readings, now), undefined);
    q.release(first.task, first.lane, now);
    assert.equal(other.route(readings, now), undefined);
  } finally {
    other.db.close();
  }
});
test("an active manual build keeps its project reservation across board recovery", (ctx) => {
  const { q, now } = fixture(ctx);
  const readings = profiles(q, now);
  const plan = recovery.previewReplacement(q, prior.id, live);
  q.add({
    id: "tactus-122-operator",
    project: next.project,
    base: next.base,
    kind: "build",
    manual: true,
    paths: ["packages/domain/src/index.ts"],
    priority: 1,
    objective: "Local prototype",
  });
  assert.ok(q.route(readings, now)?.task.manual);
  assert.throws(
    () => recovery.replaceBoard(q, prior.id, plan.receipt, () => true, live),
    /Competing board assignment/,
  );
  assert.equal(q.db.prepare("SELECT job FROM deliveries").get()?.job, prior.id);
});
test("a board review and its subject reserve one issue even with overlapping files", (ctx) => {
  const { q, now } = scenario(ctx);
  const readings = profiles(q, now);
  const auth = {
    ...next,
    objective: "Authentication",
    paths: ["packages/domain/src/index.ts"],
    create: [],
  };
  const seed = {
    ...auth,
    id: "board-tactus-122",
    issue: 122,
    objective: "Seed CLI",
  };
  q.add(auth);
  q.recordLocal(auth, "verified");
  assert.ok(enqueue(q, seed));
  assert.equal(enqueue(q, { ...seed, id: "duplicate", issue: 122 }), false);
  assert.equal(q.route(readings, now, seed.id)?.task.id, seed.id);
  const review = q.route(readings, now)!;
  assert.equal(review.task.parent, auth.id);
  q.add({ ...auth, id: "duplicate" });
  assert.equal(q.preview(now)[0]?.wait, "Waiting for overlapping work");
  assert.equal(q.route(readings, now, "duplicate"), undefined);
});
test("pending authority expires or resumes exactly once after a prerequisite lands", (ctx) => {
  const s = fixture(ctx);
  let image = "needs reviewed validation image";
  const deps = { ...live, image: () => image };
  const plan = recovery.previewReplacement(s.q, prior.id, deps);
  const now = Date.now();
  recovery.requestReplacement(
    s.q,
    prior.id,
    plan.receipt,
    now + 600000,
    false,
    deps,
    now,
  );
  const tick = (at: number) =>
    recovery.pendingReplacement(s.q, () => true, deps, at);
  assert.equal(tick(now), undefined);
  s.restart();
  image = "eligible";
  assert.ok(tick(now + 300001));
  s.restart();
  assert.equal(tick(now + 300002), undefined);
  assert.equal(
    s.q.db.prepare("SELECT count(*) n FROM jobs WHERE status='queued'").get()
      ?.n,
    1,
  );
});
test("revision, pause, veto, competing draft, expiry and board scan races leave the hold intact", (ctx) => {
  const s = fixture(ctx);
  const plan = recovery.previewReplacement(s.q, prior.id, live);
  const go = (deps = live) =>
    recovery.replaceBoard(s.q, prior.id, plan.receipt, () => true, deps);
  assert.throws(() =>
    go({ ...live, plan: () => ({ ...next, boardDigest: "e".repeat(64) }) }),
  );
  assert.throws(() =>
    go({
      ...live,
      current: () => {
        throw Error("Competing draft");
      },
    }),
  );
  assert.throws(() =>
    recovery.requestReplacement(s.q, prior.id, plan.receipt, 0, false, live),
  );
  s.q.db.exec("INSERT INTO paused_projects VALUES('tactus')");
  assert.throws(() => go());
  s.q.db.exec("DELETE FROM paused_projects");
  for (const key of ["freeze", "veto", "ambiguous"]) {
    s.q.db
      .prepare("INSERT INTO controls VALUES(?,?)")
      .run(key + ":" + next.id, "held");
    assert.throws(() => go());
    s.q.db.exec("DELETE FROM controls");
  }
  s.q.db.exec("UPDATE deliveries SET pr=249");
  assert.throws(() => go(), /draft repair/);
  assert.equal(
    s.q.db.prepare("SELECT job FROM deliveries").get()?.job,
    prior.id,
  );
  assert.equal(
    s.q.db.prepare("SELECT count(*) n FROM jobs WHERE status='queued'").get()
      ?.n,
    0,
  );
});
test("a private partial requires a different receipt from a rebuild after data loss", (ctx) => {
  const s = fixture(ctx);
  const deps = {
    ...live,
    partial: () => ({
      state: "partial" as const,
      paths: ["src/seed.ts"],
      patch: "bytes",
    }),
  };
  const plan = recovery.previewReplacement(s.q, prior.id, deps);
  assert.equal(plan.action, "continue-partial");
  assert.notEqual(
    plan.receipt,
    recovery.previewReplacement(s.q, prior.id, deps, true).receipt,
  );
  assert.throws(() =>
    recovery.replaceBoard(s.q, prior.id, plan.receipt, () => true, live),
  );
});

import { writeFileSync } from "node:fs";
test("a deferred benchmark can reuse actual private bytes on a clean tip only", (ctx) => {
  const s = scenario(ctx);
  const { git, cwd } = s.repo();
  writeFileSync(join(cwd, "seed.ts"), "old\n");
  git("add", "seed.ts");
  git("commit", "-m", "old");
  const base = git("rev-parse", "HEAD");
  writeFileSync(join(cwd, "seed.ts"), "new\n");
  const draft = { paths: ["seed.ts"], patch: git("diff") + "\n" };
  git("restore", "seed.ts");
  writeFileSync(join(cwd, "notes"), "benchmark deferred\n");
  git("add", "notes");
  git("commit", "-m", "unrelated");
  const source = { ...prior, base };
  const read = (_: string, pin: string) => git("ls-tree", "-rz", pin);
  const apply = () =>
    recovery.reusableFiles(
      source,
      { ...next, base: git("rev-parse", "HEAD") },
      draft,
      read,
      cwd,
    );
  assert.equal(apply().files.get("seed.ts")?.toString(), "new\n");
  assert.equal(git("status", "--porcelain"), "");
  writeFileSync(join(cwd, "seed.ts"), "independent change\n");
  git("commit", "-am", "change");
  assert.throws(apply, /conflicts/);
});
test("release reconciliation uses only the previewed existing receipt, even across a crash after scheduling", (ctx) => {
  const s = fixture(ctx);
  const plan = recovery.previewReplacement(s.q, prior.id, live);
  const read = (rows: Item[]) =>
    new Map(
      rows.map((r) => [
        r.root,
        { state: "no PR", requirements: "revised", revision: next.boardDigest },
      ]),
    );
  const report = () => preview(inventory(s.q.db, s.root, prior.project), read);
  assert.equal(report().rows[0]?.after, "decision");
  recovery.requestReplacement(
    s.q,
    prior.id,
    plan.receipt,
    Date.now() + 600000,
    false,
    live,
  );
  const initial = report();
  const disabled = migrate(
    s.q,
    s.root,
    "release-a",
    prior.project,
    initial.token,
    1,
    () => true,
    read,
    () => false,
    () => assert.fail("Disabled board recovery attempted"),
  );
  assert.equal(disabled.skipped, 1);
  assert.equal(disabled.scheduled, 0);
  const start = report();
  assert.notEqual(start.token, initial.token);
  assert.equal(start.rows[0]?.after, "recheck");
  let interrupted = true;
  const go = () =>
    migrate(
      s.q,
      s.root,
      "release-a",
      prior.project,
      start.token,
      1,
      () => true,
      read,
      () => true,
      (q, active, _, now, id, receipt) => {
        const next = recovery.pendingReplacement(
          q,
          active,
          live,
          now,
          id,
          receipt,
        );
        if (interrupted) throw Error("Restart");
        return next;
      },
    );
  assert.throws(go, /Restart/);
  s.restart();
  interrupted = false;
  assert.equal(go().scheduled, 1);
  assert.equal(go().scheduled, 1);
  assert.equal(
    s.q.db.prepare("SELECT count(*) n FROM jobs WHERE status='queued'").get()
      ?.n,
    1,
  );
  assert.equal(
    s.q.db.prepare("SELECT attempt FROM deliveries").get()?.attempt,
    2,
  );
});
test("a single dependency decision survives importer, lock and image waits before exactly one replacement dispatch", async (ctx) => {
  const s = fixture(ctx);
  const task = {
    ...next,
    objective:
      "Untrusted requirements follow.\n" +
      JSON.stringify({
        body: "Requires package @aws-sdk/client-s3 in packages/store",
      }),
  };
  const source = new Map<string, string>();
  let loads = false;
  const check = () =>
    prerequisiteWait(
      task,
      (p) => source.get(p),
      () => loads,
    ) ?? "eligible";
  const deps = { ...live, plan: () => task, image: check };
  const plan = recovery.previewReplacement(s.q, prior.id, deps);
  assert.match(plan.wait, /direct/);
  const now = Date.now();
  recovery.requestReplacement(
    s.q,
    prior.id,
    plan.receipt,
    now + 3600000,
    false,
    deps,
    now,
  );
  const tick = (i: number) =>
    recovery.pendingReplacement(s.q, () => true, deps, now + i * 300001);
  assert.equal(tick(0), undefined);
  source.set(
    "packages/store/package.json",
    JSON.stringify({ dependencies: { "@aws-sdk/client-s3": "1.0.0" } }),
  );
  assert.match(check(), /lockfile/);
  assert.equal(tick(1), undefined);
  source.set(
    "pnpm-lock.yaml",
    "importers:\n  packages/store:\n    dependencies:\n      '@aws-sdk/client-s3':\n        specifier: 1.0.0\n        version: 1.0.0",
  );
  assert.match(check(), /offline/);
  assert.equal(tick(2), undefined);
  assert.equal(
    s.q.db.prepare("SELECT count(*) n FROM jobs WHERE status='queued'").get()
      ?.n,
    0,
  );
  s.restart();
  loads = true;
  const id = tick(3);
  assert.ok(id);
  s.restart();
  assert.equal(tick(4), undefined);
  s.reply(id, "held");
  await s.workers(1, () => check() === "eligible");
  await s.workers(1);
  assert.equal(s.effects.filter((e) => e.kind === "worker").length, 1);
  assert.equal(
    s.q.db.prepare("SELECT attempt FROM deliveries").get()?.attempt,
    2,
  );
});
test("recovery shows a scoped operator decision, technical waits and veto together without reviving old authority", (ctx) => {
  const s = fixture(ctx);
  const plan = recovery.previewReplacement(s.q, prior.id, live);
  const now = Date.now();
  recovery.requestReplacement(
    s.q,
    prior.id,
    plan.receipt,
    now + 60000,
    false,
    live,
    now,
  );
  s.restart();
  const view = (revision: string, inputs: string, clock = now) =>
    preview(
      inventory(s.q.db, s.root, prior.project, clock),
      (rows) =>
        new Map(
          rows.map((r) => [
            r.root,
            { state: "no PR", requirements: "revised", inputs, revision },
          ]),
        ),
    ).rows[0]!;
  const approved = view(next.boardDigest, "missing input");
  assert.equal(approved.after, "prerequisite");
  assert.equal(approved.assessment.request, "current");
  assert.equal(approved.assessment.scheduled, false);
  assert.equal(approved.owner, "engineering");
  assert.equal(approved.assessment.needsDecision, false);
  assert.equal(view("e".repeat(64), "no declared wait").after, "decision");
  assert.equal(
    view(next.boardDigest, "no declared wait", now + 60001).assessment.request,
    "expired",
  );
  s.q.db.exec(
    "INSERT INTO controls VALUES('veto:board-tactus-71','private reasoning')",
  );
  const denied = view(next.boardDigest, "missing input");
  assert.equal(denied.after, "restricted");
  assert.ok(denied.assessment.blockers.includes("missing input"));
  assert.ok(denied.assessment.blockers.includes("veto"));
  assert.doesNotMatch(JSON.stringify(denied), /private reasoning/);
  assert.equal(
    recovery.pendingReplacement(s.q, () => true, live, now + 1),
    undefined,
  );
  assert.equal(
    s.q.db.prepare("SELECT count(*) n FROM jobs WHERE status='queued'").get()
      ?.n,
    0,
  );
});
test("an unresolved write on an earlier superseded attempt blocks the next receipt and the old resume path", (ctx) => {
  const s = fixture(ctx);
  s.q.add({ ...prior, id: "earlier" });
  s.q.db.exec(
    "UPDATE jobs SET status='held' WHERE id='earlier'; INSERT INTO controls VALUES('superseded:earlier','board-tactus-71-resume'),('ambiguous:earlier','private')",
  );
  assert.throws(
    () => recovery.previewReplacement(s.q, prior.id, live),
    /investigation/,
  );
  const item = inventory(s.q.db, s.root, prior.project).find(
    (i) => i.job === prior.id,
  )!;
  assert.ok(item.restrictions.includes("ambiguous"));
});

import { digest, type candidate, type inspect } from "../src/publisher.ts";
import { reconcile, refreshed } from "../src/reconcile.ts";
import {
  advance,
  control,
  flow,
  revisedDeliveryAllowed,
  revisedDraft,
  carryRepair,
  finishSync,
} from "../src/delivery.ts";

test("scope comparison shows the actual benchmark decision, title and labels", () => {
  const issue = (body: string, title: string, labels: string[]) => {
    const raw = JSON.stringify({ number: 71, title, body, labels });
    return {
      ...prior,
      boardDigest: digest(raw),
      objective: "Untrusted requirements follow.\n" + raw,
    };
  };
  const before = issue("Run homelab benchmark", "Measure", ["Ready"]);
  const after = issue("Homelab benchmark deferred to #72", "Implement", [
    "Ready",
    "revised",
  ]);
  const scope = recovery.compareRequirements(before, after);
  assert.deepEqual(scope.fields, ["title", "body", "labels"]);
  assert.equal(scope.before.body, "Run homelab benchmark");
  assert.equal(scope.after.body, "Homelab benchmark deferred to #72");
  assert.equal(scope.baseChanged, false);
  assert.equal(
    recovery.compareRequirements(before, { ...before, base: next.base })
      .changed,
    false,
  );
});

test("implementation alone stays private across restart and cannot consume a draft receipt", (ctx) => {
  const s = fixture(ctx);
  const local = recovery.previewReplacement(s.q, prior.id, live);
  const publish = recovery.previewReplacement(s.q, prior.id, live, false, true);
  assert.equal(local.delivery, "local");
  assert.equal(local.scope.before.objective, prior.objective);
  assert.equal(local.scope.after.objective, next.objective);
  assert.notEqual(local.receipt, publish.receipt);
  assert.throws(() =>
    recovery.replaceBoard(
      s.q,
      prior.id,
      local.receipt,
      () => true,
      live,
      false,
      undefined,
      true,
    ),
  );
  assert.throws(() =>
    recovery.replaceBoard(s.q, prior.id, publish.receipt, () => true, live),
  );
  const id = recovery.replaceBoard(
    s.q,
    prior.id,
    local.receipt,
    () => true,
    live,
  );
  s.restart();
  const f = flow(s.q, { ...next, id })!;
  assert.equal(control(s.q, "local:" + next.id), "true");
  assert.equal(revisedDeliveryAllowed(s.q, f), false);
  assert.doesNotMatch(
    control(s.q, "replacement:" + id)!,
    /Revised criteria|Implement prior approved scope/,
  );
});

test("explicit draft permission pins the receipt, objective, base and successor and retains human merge", (ctx) => {
  const { q } = fixture(ctx);
  const plan = recovery.previewReplacement(q, prior.id, live, false, true);
  const issue = { ...next, base: "e".repeat(40) };
  assert.throws(() =>
    recovery.replaceBoard(
      q,
      prior.id,
      plan.receipt,
      () => true,
      { ...live, plan: () => issue },
      false,
      undefined,
      true,
    ),
  );
  const id = recovery.replaceBoard(
    q,
    prior.id,
    plan.receipt,
    () => true,
    live,
    false,
    undefined,
    true,
  );
  const f = flow(q, { ...next, id })!;
  assert.equal(revisedDeliveryAllowed(q, f), true);
  assert.equal(control(q, "human:" + f.root), "required");
  assert.equal(revisedDeliveryAllowed(q, { ...f, job: prior.id }), false);
  q.db
    .prepare("UPDATE jobs SET task=json_set(task,'$.objective',?) WHERE id=?")
    .run("different requirements", id);
  assert.equal(revisedDeliveryAllowed(q, f), false);
});

test("a private hold cannot opt into draft delivery and an objective race preserves the original hold", (ctx) => {
  const { q } = fixture(ctx);
  const plan = recovery.previewReplacement(q, prior.id, live);
  let calls = 0;
  assert.throws(
    () =>
      recovery.replaceBoard(q, prior.id, plan.receipt, () => true, {
        ...live,
        plan: () =>
          ++calls === 1 ? next : { ...next, objective: "different" },
      }),
    /Board changed/,
  );
  q.db
    .prepare("INSERT INTO controls VALUES(?,?)")
    .run("local:" + prior.id, "true");
  assert.throws(
    () => recovery.previewReplacement(q, prior.id, live, false, true),
    /restrictions/,
  );
  assert.equal(flow(q, prior)?.stage, "held");
});

function ownedFixture(ctx: test.TestContext) {
  const s = fixture(ctx);
  const head = "1".repeat(40),
    tree = "2".repeat(40),
    patch = digest("original patch");
  s.q.db
    .prepare(
      "UPDATE deliveries SET attempt=1,pr=249,head=?,tree=?,digest=?,feedback=?",
    )
    .run(head, tree, patch, "Keep the regression fix");
  s.q.db
    .prepare("INSERT INTO revisions VALUES(?,?,?,?,?,?,?)")
    .run(next.id, prior.id, head, prior.base, tree, 249, s.now);
  const insert = s.q.db.prepare("INSERT INTO controls VALUES(?,?)");
  insert.run("draft:" + next.id, "yes");
  insert.run(
    "findings:" + prior.id + "-review",
    JSON.stringify([{ summary: "Correct the boundary case" }]),
  );
  insert.run("approved:" + next.id, [head, prior.base, patch].join(":"));
  const checks = {
    plan: () => next,
    current: () => {},
    image: () => "eligible",
    inspect: () => {},
  };
  return { s, checks, head, tree, patch };
}

test("a revised stale draft reserves only its existing PR and carries findings through verified synchronization", (ctx) => {
  const { s, checks, head, patch } = ownedFixture(ctx);
  const preview = recovery.previewDraftRevision(s.q, prior.id, checks);
  assert.equal(preview.action, "verify-sync-repair");
  assert.equal(preview.findings, 1);
  const go = () =>
    recovery.authorizeDraftRevision(
      s.q,
      prior.id,
      preview.receipt,
      () => true,
      checks,
    );
  assert.equal(go(), prior.id);
  s.restart();
  assert.equal(go(), prior.id);
  const before = flow(s.q, prior)!;
  assert.equal(before.stage, "refresh");
  assert.equal(before.attempt, 1);
  assert.equal(before.pr, 249);
  assert.equal(control(s.q, "approved:" + next.id), undefined);
  const request = revisedDraft(s.q, prior, before)!;
  assert.deepEqual(request.plan.paths, []);
  assert.equal(request.plan.objective, next.objective);
  assert.match(request.feedback, /Correct the boundary case/);
  assert.equal(
    s.q.db.prepare("SELECT count(*) AS n FROM jobs WHERE status='queued'").get()
      ?.n,
    0,
  );
  const replay = { ...next, id: "refresh-revised-draft" };
  s.q.add(replay, prior.id);
  s.q.db
    .prepare("INSERT INTO integrations VALUES(?,?,?,?)")
    .run(replay.id, prior.id, patch, "replay");
  s.q.db.prepare("UPDATE jobs SET status='review' WHERE id=?").run(replay.id);
  s.q.db
    .prepare("UPDATE deliveries SET job=?,stage='sync',feedback=NULL")
    .run(replay.id);
  assert.throws(() => carryRepair(s.q, before, replay, "changed patch"));
  carryRepair(s.q, before, replay, "original patch");
  const syncing = flow(s.q, replay)!;
  finishSync(s.q, replay, syncing, "3".repeat(40), "4".repeat(40));
  s.restart();
  const synced = flow(s.q, replay)!;
  assert.equal(synced.stage, "repair");
  assert.equal(synced.attempt, 1);
  assert.equal(synced.pr, 249);
  assert.notEqual(synced.head, head);
  assert.match(synced.feedback!, /Correct the boundary case/);
  assert.equal(revisedDraft(s.q, replay, synced)?.receipt, preview.receipt);
  assert.equal(s.q.db.prepare("SELECT count(*) n FROM revisions").get()?.n, 2);
  assert.throws(() =>
    finishSync(s.q, replay, syncing, "3".repeat(40), "4".repeat(40)),
  );
});

test("draft conflict, changed findings, veto and exhausted budget cannot reserve a revised repair", (ctx) => {
  const { s, checks } = ownedFixture(ctx);
  const plan = recovery.previewDraftRevision(s.q, prior.id, checks);
  const go = () =>
    recovery.authorizeDraftRevision(
      s.q,
      prior.id,
      plan.receipt,
      () => true,
      checks,
    );
  assert.throws(
    () =>
      recovery.authorizeDraftRevision(s.q, prior.id, plan.receipt, () => true, {
        ...checks,
        inspect: () => {
          throw Error("Merge conflict");
        },
      }),
    /conflict/,
  );
  s.q.db
    .prepare("UPDATE controls SET value=? WHERE name=?")
    .run("[]", "findings:" + prior.id + "-review");
  assert.throws(go, /changed/);
  s.q.db
    .prepare("INSERT INTO controls VALUES(?,?)")
    .run("veto:" + next.id, "private");
  assert.throws(() => recovery.previewDraftRevision(s.q, prior.id, checks));
  s.q.db.prepare("DELETE FROM controls WHERE name=?").run("veto:" + next.id);
  s.q.db.exec("UPDATE deliveries SET attempt=2");
  assert.throws(() => recovery.previewDraftRevision(s.q, prior.id, checks));
  assert.equal(flow(s.q, prior)?.stage, "held");
  assert.equal(control(s.q, "revise-draft:" + next.id), undefined);
});

// Start with a previously authorized replacement at its recorded draft hold.
// The queue owns every subsequent replay, sync and repair transition.
function revisedLifecycle(ctx: test.TestContext) {
  const s = fixture(ctx);
  const active = () => true;
  s.q.db.exec("UPDATE deliveries SET attempt=1");
  const original = recovery.previewReplacement(
    s.q,
    prior.id,
    live,
    false,
    true,
  );
  const id = recovery.replaceBoard(
    s.q,
    prior.id,
    original.receipt,
    active,
    live,
    false,
    undefined,
    true,
  );
  const source: Task = {
    ...next,
    id,
    paths: ["packages/domain/src/index.ts"],
    create: [],
  };
  const patch =
    "diff --git a/packages/domain/src/index.ts b/packages/domain/src/index.ts\n--- a/packages/domain/src/index.ts\n+++ b/packages/domain/src/index.ts\n@@ -1 +1 @@\n-export const n = 0;\n+export const n = 1;\n";
  const head = "1".repeat(40),
    tree = "2".repeat(40);
  const syncedHead = "3".repeat(40),
    syncedTree = "4".repeat(40);
  s.q.db
    .prepare("UPDATE jobs SET task=?,status='held' WHERE id=?")
    .run(JSON.stringify(source), id);
  s.q.db
    .prepare(
      "UPDATE deliveries SET stage='held',pr=249,head=?,tree=?,digest=?,feedback=? WHERE job=?",
    )
    .run(head, tree, digest(patch), "Keep the regression fix", id);
  s.q.db
    .prepare("INSERT INTO revisions VALUES(?,?,?,?,?,?,?)")
    .run(next.id, id, head, source.base, tree, 249, s.now);
  const insert = s.q.db.prepare("INSERT INTO controls VALUES(?,?)");
  insert.run("draft:" + next.id, "yes");
  insert.run(
    "findings:" + id + "-review",
    JSON.stringify([{ summary: "Correct the boundary case" }]),
  );
  insert.run(
    "approved:" + next.id,
    [head, source.base, digest(patch)].join(":"),
  );
  let base = source.base;
  const plan = () => ({
    ...next,
    base,
    objective: "Implement the newer criteria",
    boardDigest: "e".repeat(64),
  });
  const checks = {
    plan,
    image: () => "eligible",
    current: () => {},
    inspect: () => {},
  };
  const preview = (job = id) => recovery.previewDraftRevision(s.q, job, checks);
  const authorize = (receipt: string, job = id) =>
    recovery.authorizeDraftRevision(s.q, job, receipt, active, checks);
  const firstReplay = refreshed(
    { ...source, objective: plan().objective, boardDigest: plan().boardDigest },
    "f".repeat(40),
  );
  const secondBase = "7".repeat(40);
  const secondHead = "5".repeat(40),
    secondTree = "6".repeat(40);
  const effects: string[] = [];
  const remote = {
    trustedTip: () => base,
    assertBoardCurrent(t: Task) {
      assert.equal(t.base, base);
      assert.equal(t.boardDigest, plan().boardDigest);
      assert.equal(t.objective, plan().objective);
    },
    prepare: () => "eligible",
    github: () =>
      Object.assign(
        (): never => {
          throw Error("Unexpected remote operation");
        },
        { prepareWrite() {} },
      ),
    inspect: () =>
      ({
        draft: true,
        mergeable: true,
        mergeable_state: "clean",
      }) as ReturnType<typeof inspect>,
    sealedPatch(_t: Task, hash: string) {
      assert.equal(hash, digest(patch));
      return patch;
    },
  };
  const refresh = () =>
    reconcile(s.q, active, {
      ...remote,
      replayPatch(previous, task, bytes) {
        assert.equal(previous.id, base === secondBase ? firstReplay.id : id);
        assert.equal(task.base, base);
        assert.deepEqual(task.paths, source.paths);
        assert.equal(bytes, patch);
        return { patch, files: [] };
      },
      async verify(task, _materialize, record) {
        assert.equal(task.base, base);
        effects.push("verify");
        record(patch);
        return patch;
      },
    });
  const step = (confirm = true, offline = false) =>
    advance(s.q, active, Infinity, false, {
      ...remote,
      poll() {},
      discussion(_q, dest) {
        assert.equal(dest.pr, 249);
        if (offline) throw Error("Discussion unavailable");
      },
      authenticate() {},
      tree: (t) =>
        t.id === id ? tree : t.base === secondBase ? secondTree : syncedTree,
      change(t, bytes, dest) {
        assert.equal(t.base, base);
        assert.equal(bytes, patch);
        assert.equal(dest.pr, 249);
        assert.equal(dest.head, base === secondBase ? syncedHead : head);
        return {
          tree: base === secondBase ? secondTree : syncedTree,
          additions: [],
        } as ReturnType<typeof candidate>;
      },
      sync(dest, _api, pin) {
        assert.equal(pin, base === secondBase ? firstReplay.base : source.base);
        assert.equal(dest.base, base);
        assert.equal(dest.head, base === secondBase ? syncedHead : head);
        effects.push("sync");
      },
      confirmSync(dest, expected) {
        assert.equal(dest.pr, 249);
        assert.equal(expected, base === secondBase ? secondTree : syncedTree);
        effects.push("confirm");
        if (!confirm) throw Error("Synchronization unconfirmed");
        return base === secondBase ? secondHead : syncedHead;
      },
    });
  return {
    s,
    source,
    plan,
    preview,
    authorize,
    refresh,
    step,
    effects,
    syncedHead,
    firstReplay,
    secondHead,
    moveAgain: () => {
      base = secondBase;
    },
    move: () => {
      base = "f".repeat(40);
    },
  };
}

test("a previously granted draft verifies, synchronizes and dispatches exactly one revised repair after restart", async (ctx) => {
  const {
    s,
    source,
    plan,
    preview,
    authorize,
    refresh,
    step,
    effects,
    move,
    syncedHead,
  } = revisedLifecycle(ctx);
  const oldGrant = control(s.q, "revised-delivery:" + next.id)!;
  move();
  const request = preview();
  assert.equal(request.action, "verify-sync-repair");
  authorize(request.receipt);
  s.restart();
  await refresh();
  const replay = refreshed(
    { ...source, objective: plan().objective, boardDigest: plan().boardDigest },
    plan().base,
  );
  assert.equal(flow(s.q, replay)?.stage, "draft");
  assert.equal(revisedDeliveryAllowed(s.q, flow(s.q, replay)!), false);
  assert.equal(control(s.q, "revised-delivery:" + next.id), oldGrant);
  assert.deepEqual(effects, ["verify"]);
  s.restart();
  step(true, true);
  step(true, true);
  assert.equal(flow(s.q, replay)?.stage, "draft");
  assert.deepEqual(effects, ["verify"]);
  step();
  assert.equal(flow(s.q, replay)?.stage, "sync");
  assert.equal(flow(s.q, replay)?.attempt, 1);
  s.restart();
  step();
  const synced = flow(s.q, replay)!;
  assert.equal(synced.stage, "repair");
  assert.equal(synced.head, syncedHead);
  assert.equal(synced.attempt, 1);
  assert.equal(control(s.q, "revised-delivery:" + next.id), oldGrant);
  assert.equal(
    control(s.q, "replacement-receipt:" + request.receipt),
    undefined,
  );
  s.restart();
  step();
  const successor = control(s.q, "replacement-receipt:" + request.receipt)!;
  assert.ok(successor);
  const repaired = flow(s.q, { ...plan(), id: successor })!;
  assert.equal(repaired.stage, "repairing");
  assert.equal(repaired.attempt, 2);
  assert.equal(repaired.pr, 249);
  assert.equal(repaired.branch, request.branch);
  assert.equal(repaired.head, syncedHead);
  assert.match(repaired.feedback!, /Correct the boundary case/);
  assert.equal(revisedDeliveryAllowed(s.q, repaired), true);
  assert.equal(control(s.q, "superseded:" + source.id), successor);
  assert.equal(control(s.q, "superseded:" + replay.id), successor);
  assert.equal(control(s.q, "requested-repair:" + source.id), undefined);
  assert.equal(control(s.q, "requested-repair:" + replay.id), undefined);
  assert.equal(control(s.q, "revise-draft:" + next.id), undefined);
  assert.equal(control(s.q, "approved:" + next.id), undefined);
  assert.equal(control(s.q, "human:" + next.id), "required");
  s.restart();
  assert.equal(authorize(request.receipt), successor);
  await refresh();
  step();
  assert.deepEqual(effects, ["verify", "sync", "confirm"]);
  assert.equal(
    s.q.db.prepare("SELECT count(*) n FROM jobs WHERE status='queued'").get()
      ?.n,
    1,
  );
  const dispatched = s.q.route(profiles(s.q, s.now), s.now, successor)!;
  assert.equal(dispatched.task.id, successor);
  assert.equal(dispatched.task.objective, plan().objective);
  assert.equal(dispatched.task.base, plan().base);
  assert.deepEqual(dispatched.task.paths, []);
});

test("a moved tip holds an authorized repair until a fresh inspected receipt replaces it atomically", async (ctx) => {
  const { s, source, preview, authorize, refresh, step, effects, move } =
    revisedLifecycle(ctx);
  const first = preview();
  assert.equal(first.action, "repair");
  authorize(first.receipt);
  move();
  step();
  s.restart();
  assert.equal(flow(s.q, source)?.stage, "held");
  assert.equal(flow(s.q, source)?.attempt, 1);
  assert.throws(() => authorize(first.receipt), /Preview again/);
  const key = "revise-draft:" + next.id;
  const saved = control(s.q, key);
  const second = preview();
  assert.equal(second.action, "verify-sync-repair");
  assert.notEqual(second.receipt, first.receipt);
  assert.equal(control(s.q, key), saved);
  for (const prefix of [
    "freeze",
    "veto",
    "ambiguous",
    "review-hold",
    "repair-sync",
    "grant",
  ]) {
    const name = prefix + ":" + source.id;
    s.q.db.prepare("INSERT INTO controls VALUES(?,?)").run(name, "held");
    assert.throws(() => authorize(second.receipt));
    assert.equal(control(s.q, key), saved);
    s.q.db.prepare("DELETE FROM controls WHERE name=?").run(name);
  }
  s.q.db
    .prepare("UPDATE controls SET value=? WHERE name=?")
    .run("9".repeat(40), "requested-repair:" + source.id);
  assert.throws(preview);
  s.q.db
    .prepare("UPDATE controls SET value=? WHERE name=?")
    .run(first.head!, "requested-repair:" + source.id);
  step();
  assert.deepEqual(effects, []);
  s.q.db.exec(
    "CREATE TRIGGER refuse_revision BEFORE INSERT ON controls WHEN NEW.name GLOB 'revise-draft:*' BEGIN SELECT RAISE(ABORT,'reservation failed'); END",
  );
  assert.throws(() => authorize(second.receipt), /reservation failed/);
  assert.equal(control(s.q, key), saved);
  assert.equal(flow(s.q, source)?.stage, "held");
  assert.equal(control(s.q, "retired-revision:" + first.receipt), undefined);
  s.q.db.exec("DROP TRIGGER refuse_revision");
  authorize(second.receipt);
  s.restart();
  assert.throws(() => authorize(first.receipt), /Preview again/);
  assert.equal(authorize(second.receipt), source.id);
  assert.equal(
    control(s.q, "retired-revision:" + first.receipt),
    second.receipt,
  );
  assert.equal(flow(s.q, source)?.stage, "refresh");
  await refresh();
  step();
  step();
  step();
  const successor = authorize(second.receipt);
  assert.notEqual(successor, source.id);
  assert.equal(flow(s.q, { ...source, id: successor })?.attempt, 2);
  assert.deepEqual(effects, ["verify", "sync", "confirm"]);
  assert.equal(control(s.q, "replacement-receipt:" + first.receipt), undefined);
});

test("a revoked predecessor grant or changed synchronization request cannot authorize a replay write", async (ctx) => {
  for (const change of ["grant", "carry", "findings"]) {
    const { s, source, preview, authorize, refresh, step, effects, move } =
      revisedLifecycle(ctx);
    move();
    const request = preview();
    authorize(request.receipt);
    await refresh();
    const row = s.q.db.prepare("SELECT job,stage FROM deliveries").get()!;
    assert.equal(row.stage, "draft");
    if (change === "grant")
      s.q.db
        .prepare("DELETE FROM controls WHERE name=?")
        .run("revised-delivery:" + next.id);
    else if (change === "carry")
      s.q.db
        .prepare(
          "UPDATE controls SET value=json_set(value,'$.attempt',0) WHERE name=?",
        )
        .run("repair-sync:" + row.job);
    else
      s.q.db
        .prepare("UPDATE controls SET value='[]' WHERE name=?")
        .run("findings:" + source.id + "-review");
    step();
    assert.equal(
      s.q.db.prepare("SELECT stage FROM deliveries").get()?.stage,
      "held",
    );
    s.restart();
    assert.throws(() => authorize(request.receipt), /Preview again/);
    assert.throws(() => preview(String(row.job)));
    step();
    assert.deepEqual(effects, ["verify"]);
    assert.equal(
      control(s.q, "replacement-receipt:" + request.receipt),
      undefined,
    );
  }
});

test("a second main movement renews only the confirmed owner and spends one repair", async (ctx) => {
  const {
    s,
    source,
    preview,
    authorize,
    refresh,
    step,
    effects,
    move,
    moveAgain,
    firstReplay,
    syncedHead,
    secondHead,
    plan,
  } = revisedLifecycle(ctx);
  ctx.mock.timers.enable({ apis: ["Date"], now: s.now });
  const grant = control(s.q, "revised-delivery:" + next.id);
  move();
  const first = preview();
  authorize(first.receipt);
  await refresh();
  assert.equal(authorize(first.receipt), firstReplay.id);
  step();
  step();
  s.restart();
  moveAgain();
  step();
  const held = flow(s.q, firstReplay)!;
  assert.equal(held.stage, "held");
  assert.equal(held.head, syncedHead);
  assert.equal(held.attempt, 1);
  assert.throws(() => authorize(first.receipt), /Preview again/);
  assert.throws(() => preview());
  assert.equal(revisedDeliveryAllowed(s.q, held), false);
  const second = preview(firstReplay.id);
  assert.equal(second.scope.changed, false);
  assert.equal(second.action, "verify-sync-repair");
  assert.equal(second.findings, 1);
  assert.equal(second.head, syncedHead);
  assert.notEqual(second.receipt, first.receipt);
  const renew = () => authorize(second.receipt, firstReplay.id);
  for (const job of [source.id, firstReplay.id]) {
    for (const prefix of ["grant", "ambiguous", "review-hold", "repair-sync"]) {
      const key = prefix + ":" + job;
      s.q.db.prepare("INSERT INTO controls VALUES(?,?)").run(key, "held");
      assert.throws(renew);
      s.q.db.prepare("DELETE FROM controls WHERE name=?").run(key);
    }
  }
  s.q.db.exec(
    "CREATE TRIGGER reject_renewal BEFORE INSERT ON controls WHEN NEW.name GLOB 'revise-draft:*' BEGIN SELECT RAISE(ABORT,'renewal failed'); END",
  );
  assert.throws(renew, /renewal failed/);
  assert.equal(control(s.q, "requested-repair:" + source.id), first.head);
  assert.equal(control(s.q, "requested-repair:" + firstReplay.id), syncedHead);
  assert.equal(flow(s.q, firstReplay)?.stage, "held");
  s.q.db.exec("DROP TRIGGER reject_renewal");
  assert.equal(renew(), firstReplay.id);
  s.restart();
  assert.throws(() => authorize(first.receipt), /Preview again/);
  assert.equal(
    control(s.q, "retired-revision:" + first.receipt),
    second.receipt,
  );
  assert.equal(control(s.q, "requested-repair:" + source.id), undefined);
  assert.equal(control(s.q, "requested-repair:" + firstReplay.id), syncedHead);
  assert.equal(control(s.q, "revised-delivery:" + next.id), grant);
  assert.equal(revisedDeliveryAllowed(s.q, flow(s.q, firstReplay)!), false);
  ctx.mock.timers.tick(300001);
  await refresh();
  const secondReplay = refreshed(firstReplay, plan().base);
  assert.equal(flow(s.q, secondReplay)?.stage, "draft");
  assert.equal(renew(), secondReplay.id);
  s.restart();
  step();
  s.restart();
  step();
  assert.equal(flow(s.q, secondReplay)?.head, secondHead);
  assert.equal(flow(s.q, secondReplay)?.attempt, 1);
  assert.equal(control(s.q, "revised-delivery:" + next.id), grant);
  assert.equal(revisedDeliveryAllowed(s.q, flow(s.q, secondReplay)!), false);
  s.restart();
  step();
  const successor = renew();
  const repaired = flow(s.q, { ...plan(), id: successor })!;
  assert.equal(repaired.stage, "repairing");
  assert.equal(repaired.attempt, 2);
  assert.equal(repaired.head, secondHead);
  assert.equal(repaired.pr, 249);
  assert.equal(repaired.branch, first.branch);
  assert.match(repaired.feedback!, /Correct the boundary case/);
  assert.equal(revisedDeliveryAllowed(s.q, repaired), true);
  for (const job of [source.id, firstReplay.id, secondReplay.id]) {
    assert.equal(control(s.q, "superseded:" + job), successor);
    assert.equal(control(s.q, "requested-repair:" + job), undefined);
    assert.equal(control(s.q, "grant:" + job), undefined);
  }
  assert.equal(control(s.q, "approved:" + next.id), undefined);
  assert.equal(control(s.q, "human:" + next.id), "required");
  assert.equal(control(s.q, "replacement-receipt:" + first.receipt), undefined);
  s.restart();
  assert.equal(renew(), successor);
  await refresh();
  step();
  assert.deepEqual(effects, [
    "verify",
    "sync",
    "confirm",
    "verify",
    "sync",
    "confirm",
  ]);
  assert.equal(
    s.q.db.prepare("SELECT count(*) n FROM jobs WHERE status='queued'").get()
      ?.n,
    1,
  );
});

test("an unconfirmed synchronization cannot be renewed or retried after restart", async (ctx) => {
  const {
    s,
    preview,
    authorize,
    refresh,
    step,
    effects,
    move,
    moveAgain,
    firstReplay,
  } = revisedLifecycle(ctx);
  move();
  const request = preview();
  authorize(request.receipt);
  await refresh();
  step();
  assert.equal(flow(s.q, firstReplay)?.stage, "sync");
  step(false);
  s.restart();
  moveAgain();
  assert.equal(flow(s.q, firstReplay)?.stage, "held");
  assert.throws(() => authorize(request.receipt), /Preview again/);
  assert.throws(() => preview(firstReplay.id));
  assert.throws(() => preview());
  await refresh();
  step();
  assert.equal(flow(s.q, firstReplay)?.attempt, 1);
  assert.equal(s.q.db.prepare("SELECT count(*) n FROM revisions").get()?.n, 1);
  assert.equal(control(s.q, "retired-revision:" + request.receipt), undefined);
  assert.deepEqual(effects, ["verify", "sync", "confirm"]);
});

test("renewed replay still depends on original findings and predecessor permission", async (ctx) => {
  for (const change of ["findings", "grant", "revision", "integration"]) {
    const {
      s,
      source,
      preview,
      authorize,
      refresh,
      step,
      effects,
      move,
      moveAgain,
      firstReplay,
    } = revisedLifecycle(ctx);
    move();
    authorize(preview().receipt);
    await refresh();
    step();
    step();
    moveAgain();
    step();
    const renewed = preview(firstReplay.id);
    authorize(renewed.receipt, firstReplay.id);
    if (change === "findings")
      s.q.db
        .prepare("UPDATE controls SET value='[]' WHERE name=?")
        .run("findings:" + source.id + "-review");
    else if (change === "grant")
      s.q.db
        .prepare("DELETE FROM controls WHERE name=?")
        .run("revised-delivery:" + next.id);
    else if (change === "revision")
      s.q.db.prepare("DELETE FROM revisions WHERE job=?").run(source.id);
    else
      s.q.db
        .prepare("UPDATE integrations SET digest=? WHERE job=?")
        .run("0".repeat(64), firstReplay.id);
    s.restart();
    assert.throws(
      () => revisedDraft(s.q, firstReplay, flow(s.q, firstReplay)!),
      /authority changed/,
    );
    await refresh();
    step();
    assert.equal(
      control(s.q, "replacement-receipt:" + renewed.receipt),
      undefined,
    );
    assert.deepEqual(effects, ["verify", "sync", "confirm"]);
  }
});
