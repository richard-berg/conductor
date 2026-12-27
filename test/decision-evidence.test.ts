import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { decision } from "../src/decision.ts";
import { advance, control, onOutcome, save } from "../src/delivery.ts";
import { finishExtension, requestExtension } from "../src/extension.ts";
import { recordExport, rememberBuild } from "../src/inflight.ts";
import { captureBlocked, inspectPartial } from "../src/partial.ts";
import type { Task } from "../src/policy.ts";
import { digest } from "../src/publisher.ts";
import { schedulePanel } from "../src/quality.ts";
import { WorkerBlocker } from "../src/response.ts";
import { scenario } from "./scenario.ts";

const context = { paused: false, delivery: true, release: "synthetic" };
const lane = "premium-1";
function claim(s: ReturnType<typeof scenario>) {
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
  s.q.connect(lane, meter, s.now);
  const task = s.q.claim(lane, meter, s.now);
  assert.ok(task);
  return { task, meter };
}

for (const outcome of ["empty", "scope", "export", "storage", "partial"])
  test("blocked writer capture records " + outcome, (t) => {
    const s = scenario(t);
    const repo = s.repo();
    const path = "apps/api/src/private-draft.ts";
    s.q.add({
      project: "tactus",
      id: "board-tactus-71",
      issue: 71,
      work: "issue",
      kind: "build",
      objective: "Verify the synthetic design",
      priority: 1,
      base: repo.commit("base"),
      boardDigest: "b".repeat(64),
      paths: [],
    });
    const { task, meter } = claim(s);
    const error = new WorkerBlocker(
      outcome === "empty"
        ? []
        : outcome === "scope"
          ? null
          : [{ path, before: "", after: "" }],
    );
    captureBlocked(s.q, task, "fixture", error, undefined, repo.cwd, () => {
      if (outcome === "export") throw Error("private failure");
      if (outcome === "storage") return;
      mkdirSync(join(repo.cwd, dirname(path)), { recursive: true });
      writeFileSync(join(repo.cwd, path), "export const draft = true;\n");
    });
    s.q.finish(task, lane, "held", error.message, 1, meter, meter, s.now);
    s.restart();
    const key = "partial:" + task.id;
    const record = JSON.parse(control(s.q, key)!);
    assert.equal(record.reason ?? record.state, outcome);
    assert.equal(inspectPartial(s.q, task, repo.cwd).state, record.state);
    const read = () => decision(s.q, task.id, context)!;
    const view = read();
    assert.equal(view.candidate.patch, null);
    assert.equal(view.scheduled, false);
    assert.doesNotMatch(JSON.stringify(view), /private-draft|private failure/);
    assert.equal(view.restrictions.includes("partial"), outcome === "partial");
    if (outcome !== "partial") {
      assert.doesNotMatch(JSON.stringify(view), /inspect partial edits/i);
      assert.ok(view.restrictions.includes("partial-" + record.state));
      assert.match(
        view.operations.find((o) => o.operation === "verify")!.next,
        outcome === "empty" ? /no edits/ : /capture failed/,
      );
      return;
    }
    for (const invalid of [
      "{",
      JSON.stringify({ ...record, assignment: "stale" }),
      JSON.stringify({ ...record, paths: [] }),
      JSON.stringify({ ...record, digest: "bad" }),
    ]) {
      save(s.q, key, invalid);
      assert.ok(read().restrictions.includes("partial-unknown"));
      assert.ok(!read().restrictions.includes("partial"));
    }
  });

const build: Task = {
  id: "assigned-honest-onions-core-expand",
  base: "a".repeat(40),
  project: "honest-onions",
  kind: "build",
  priority: 6,
  objective: "Verify the documented contract with a focused regression test.",
  paths: [
    "packages/engines/src/core/expand.ts",
    "packages/engines/test/contract-core-expand.test.ts",
  ],
  publish: true,
  regression: true,
};
const patch = "private patch";
const hash = digest(patch);

for (const reason of [
  "Offline verification failed or skipped. See tests.log",
  "Offline proposal validation failed. See proposal-checks.log",
  "Expected production code and new tests",
  "Expected both production and regression test edits",
  "Expected a tracked regular test file",
  "Missing regression. See before.log",
  "Missing regression on the original code. See before.log",
  "Verification changed candidate bytes",
  "Tests changed the patch",
])
  test("exported build held after " + reason, (t) => {
    const s = scenario(t);
    const q = s.q;
    q.add(build);
    const { task, meter } = claim(s);
    rememberBuild(q, task);
    q.release(task, lane, s.now);
    recordExport(q, task, patch);
    assert.equal(decision(q, task.id, context)!.failedVerification, false);
    q.finish(task, lane, "held", reason, 1, meter, meter, s.now, () =>
      onOutcome(q, task, "held", "", undefined, false),
    );
    s.restart();
    const view = decision(s.q, task.id, context)!;
    assert.equal(view.candidate.exported, hash);
    assert.equal(view.scheduled, false);
    assert.equal(view.failedVerification, true);
    assert.equal(view.next.owner, "engineering");
    for (const op of ["review", "publishDraft", "ready", "merge"])
      assert.ok(
        view.operations
          .find((o) => o.operation === op)
          ?.reasons.includes("verification"),
      );
    assert.equal(
      view.operations.find((o) => o.operation === "verify")?.status,
      "unknown",
    );
  });

test("a worker note mentioning offline failure is not a verification outcome", (t) => {
  const s = scenario(t);
  s.q.add(build);
  const { task, meter } = claim(s);
  s.q.finish(
    task,
    lane,
    "held",
    "Offline verification failed according to a report",
    1,
    meter,
  );
  assert.equal(decision(s.q, task.id, context)!.failedVerification, false);
});

test("a legacy partial import stays restricted without supplying a complete candidate", (t) => {
  const { q, now } = scenario(t);
  q.add(build);
  q.db.exec("UPDATE jobs SET status='held'");
  q.db
    .prepare(
      "INSERT INTO deliveries(root,project,job,stage,digest,branch,updated) VALUES(?,?,?,'held',?,'branch',?)",
    )
    .run(build.id, build.project, build.id, hash, now);
  save(q, "partial:" + build.id, hash);
  const view = decision(q, build.id, context)!;
  assert.equal(view.candidate.patch, null);
  assert.ok(
    view.operations
      .find((o) => o.operation === "merge")
      ?.reasons.includes("partial-legacy"),
  );
  save(q, "partial:" + build.id, digest("other"));
  assert.ok(
    decision(q, build.id, context)!.restrictions.includes("partial-unknown"),
  );
});

test("review parent and panel subject links count only their own scheduled jobs", (t) => {
  const s = scenario(t);
  s.q.add(build);
  const { task, meter } = claim(s);
  s.q.finish(task, lane, "review", "verified", 1, meter, meter, s.now, () =>
    schedulePanel(s.q, task),
  );
  s.q.add({ ...build, id: "unrelated" });
  const view = decision(s.q, build.id, context)!;
  assert.ok(view.scheduled);
  assert.ok(view.active.some((j) => j.id === build.id + "-review"));
  assert.ok(view.active.some((j) => j.kind === "audit" && j.specialist));
  assert.ok(!view.jobs.some((j) => j.id === "unrelated"));
});

function extension(t: test.TestContext) {
  const s = scenario(t);
  const root = "original-assignment";
  s.q.add(build);
  s.q.db.exec("UPDATE jobs SET status='held'");
  s.q.db
    .prepare(
      "INSERT INTO deliveries(root,project,job,stage,attempt,digest,branch,updated) VALUES(?,?,?,'repair',1,?,'branch',?)",
    )
    .run(root, build.project, build.id, hash, s.now);
  assert.ok(
    requestExtension(
      s.q,
      build,
      "ADJACENT packages/engines/src/lint/index.ts",
      hash,
      patch,
    ),
  );
  const id = String(
    s.q.db.prepare("SELECT id FROM jobs WHERE status='queued'").get()!.id,
  );
  return { s, id, read: () => decision(s.q, root, context)! };
}

test("scope audit stays scheduled from reservation through claim until rejection", (t) => {
  const { s, id, read } = extension(t);
  s.restart();
  const queued = read();
  assert.equal(queued.stage, "scope");
  assert.equal(queued.scheduled, true);
  assert.deepEqual(
    queued.active.map((j) => j.id),
    [id],
  );
  assert.equal(queued.active[0]?.status, "queued");
  assert.ok(
    queued.operations
      .find((o) => o.operation === "edit")
      ?.reasons.includes("in-flight"),
  );
  assert.ok(!JSON.stringify(queued).includes(patch));
  const { task, meter } = claim(s);
  assert.equal(task.id, id);
  assert.equal(read().scheduled, true);
  assert.equal(read().active[0]?.status, "running");
  s.q.finish(task, lane, "complete", "reviewed", 1, meter, meter, s.now, () =>
    finishExtension(s.q, task, "REJECT\nInsufficient evidence."),
  );
  assert.equal(read().stage, "held");
  assert.equal(read().scheduled, false);
  assert.deepEqual(read().active, []);
});

test("scope alone or a stale audit binding cannot establish scheduled work", (t) => {
  const { s, id, read } = extension(t);
  const binding = JSON.parse(control(s.q, id)!);
  for (const value of [
    "{",
    JSON.stringify({ ...binding, digest: "stale" }),
    JSON.stringify({ ...binding, job: "other" }),
  ]) {
    save(s.q, id, value);
    assert.equal(read().scheduled, false);
  }
  save(s.q, id, JSON.stringify(binding));
  assert.equal(read().scheduled, true);
  s.q.db.exec("UPDATE jobs SET status='held'");
  assert.equal(read().scheduled, false);
});

for (const status of ["queued", "running"])
  test(
    "scope timeout preserves the " + status + " audit until it ends",
    (t) => {
      const { s, id, read } = extension(t);
      const running = status === "running" ? claim(s) : undefined;
      s.q.db
        .prepare("UPDATE deliveries SET updated=?")
        .run(Date.now() - 91 * 60000);
      advance(s.q, () => true);
      s.restart();
      const timedOut = read();
      assert.equal(timedOut.stage, "held");
      assert.equal(timedOut.scheduled, true);
      assert.deepEqual(
        timedOut.active.map((j) => [j.id, j.status]),
        [[id, status]],
      );
      assert.ok(timedOut.blockers.some((b) => b.id === "in-flight"));
      s.q.db
        .prepare("UPDATE deliveries SET digest=?")
        .run(digest("other patch"));
      assert.equal(read().scheduled, false);
      s.q.db.prepare("UPDATE deliveries SET digest=?").run(hash);
      const { task, meter } = running ?? claim(s);
      assert.equal(task.id, id);
      assert.equal(read().active[0]?.status, "running");
      s.q.finish(task, lane, "complete", "late", 1, meter, meter, s.now, () =>
        finishExtension(s.q, task, "APPROVE\n" + "late evidence ".repeat(8)),
      );
      assert.equal(control(s.q, "extension:" + build.id), undefined);
      assert.equal(read().stage, "held");
      assert.equal(read().scheduled, false);
    },
  );
