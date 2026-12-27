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
