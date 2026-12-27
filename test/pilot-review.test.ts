import test from "node:test";
import assert from "node:assert/strict";
import { Queue } from "../src/state.ts";
import { assignment, admit } from "../src/pilot.ts";
import { pinPilot } from "../src/pilot-scope.ts";
import { refreshed, recordReplayExport } from "../src/reconcile.ts";
import {
  interruptedExport,
  rememberBuild,
  recordExport,
} from "../src/inflight.ts";
import {
  registerBuildReview,
  flow,
  repair as queueRepair,
} from "../src/delivery.ts";
import { stopPanel } from "../src/quality.ts";
import { requestPilotReview, reviewedPilotBase } from "../src/pilot-review.ts";
import { compatibleBase, type Issue } from "../src/intake.ts";
import { digest } from "../src/publisher.ts";

const issue: Issue = {
  number: 34,
  author: { login: "richard-berg" },
  editor: null,
  lastEditedAt: null,
  title: "Dashboard",
  body: "Fix the dashboard",
  state: "OPEN",
  labels: { nodes: [], totalCount: 0 },
  assignees: { totalCount: 0 },
  closedByPullRequestsReferences: { totalCount: 0 },
};
const old = "a".repeat(40),
  base = "b".repeat(40);
const build = assignment(issue, old);
test("a failed pilot fetch before review can request one exact replay without another edit", (ctx) => {
  const q = new Queue(":memory:");
  ctx.after(() => q.db.close());
  admit(q, build, "operator");
  q.db.exec("UPDATE jobs SET status='running'");
  rememberBuild(q, build);
  const patch = "saved",
    hash = digest(patch);
  recordExport(q, build, patch);
  q.db.exec("UPDATE jobs SET status='review'");
  registerBuildReview(q, build, patch, true);
  stopPanel(q, build.id);
  const request = (h = hash, active = () => true) =>
    requestPilotReview(q, build.id, h, base, active, () => {});
  assert.throws(() => request());
  const panel = String(
    q.db
      .prepare(
        "SELECT id FROM jobs WHERE json_extract(task,'$.specialist')='security'",
      )
      .get()?.id,
  );
  q.db
    .prepare("UPDATE jobs SET reason=? WHERE id=?")
    .run(
      "Command failed: git fetch --no-write-fetch-head --depth=1 https://github.com/richard-berg/conductor.git refs/heads/main",
      panel,
    );
  assert.throws(() => request("c".repeat(64)));
  assert.throws(() => request(hash, () => false));
  q.record(panel, "model");
  assert.throws(() => request(), /checkout/);
  q.db.prepare("DELETE FROM history WHERE job=? AND phase='model'").run(panel);
  const hold = "review-hold:" + build.id;
  q.db.prepare("INSERT INTO controls VALUES(?,?)").run(hold, "veto");
  assert.throws(() => request());
  q.db.prepare("DELETE FROM controls WHERE name=?").run(hold);
  assert.equal(flow(q, build)?.stage, "held");
  assert.equal(request().attempt, 0);
  assert.equal(flow(q, build)?.stage, "refresh");
  assert.throws(() => request());
  q.db.exec("UPDATE deliveries SET stage='replaying'");
  assert.throws(() => reviewedPilotBase(q, build, old), /moved/);
  assert.equal(reviewedPilotBase(q, build, base), base);
  assert.equal(flow(q, build)?.digest, hash);
  assert.equal(
    q.db.prepare("SELECT count(*) n FROM jobs WHERE status='queued'").get()?.n,
    0,
  );

  const next = refreshed(build, base);
  pinPilot(q, build, next);
  q.add(next, build.id);
  q.db
    .prepare("UPDATE deliveries SET job=?,stage='repairing',digest=NULL")
    .run(next.id);
  q.db.prepare("UPDATE jobs SET status='running' WHERE id=?").run(next.id);
  rememberBuild(q, next);
  assert.throws(
    () => recordReplayExport(q, next, "different", patch),
    /patch changed/,
  );
  assert.equal(
    q.db
      .prepare("SELECT value FROM controls WHERE name=?")
      .get("export:" + next.id),
    undefined,
  );
  recordReplayExport(q, next, patch, patch);
  q.db
    .prepare(
      "UPDATE jobs SET status='held',reason='Interrupted. Inspect checkout before requeue.' WHERE id=?",
    )
    .run(next.id);
  interruptedExport(q, () => patch);
  assert.equal(flow(q, next)?.stage, "refresh");
  const moved = "d".repeat(40);
  assert.throws(() => reviewedPilotBase(q, next, moved), /moved/);
  assert.throws(() => pinPilot(q, next, refreshed(next, moved)), /moved/);
  assert.equal(reviewedPilotBase(q, next, base), undefined);
});

test("a repaired pilot replay uses its actual predecessor and keeps its repair charge", (ctx) => {
  const q = new Queue(":memory:");
  ctx.after(() => q.db.close());
  admit(q, build, "operator");
  q.db.exec("UPDATE jobs SET status='review'");
  registerBuildReview(q, build, "original", true);
  stopPanel(q, build.id);
  const repair = { ...build, id: build.id + "-fix-1" };
  q.add(repair, build.id);
  q.db
    .prepare(
      "UPDATE deliveries SET job=?,attempt=1,stage='repairing',digest=NULL",
    )
    .run(repair.id);
  q.db.prepare("UPDATE jobs SET status='running' WHERE id=?").run(repair.id);
  rememberBuild(q, repair);
  const hash = digest("corrected");
  recordExport(q, repair, "corrected");
  const replay = refreshed(repair, base);
  pinPilot(q, repair, replay);
  q.add(replay, repair.id);
  q.db
    .prepare("INSERT INTO integrations VALUES(?,?,?,?)")
    .run(replay.id, repair.id, hash, "replay");
  q.db.prepare("UPDATE deliveries SET job=?").run(replay.id);
  q.db.prepare("UPDATE jobs SET status='held' WHERE id=?").run(repair.id);
  q.db.prepare("UPDATE jobs SET status='running' WHERE id=?").run(replay.id);
  rememberBuild(q, replay);
  recordReplayExport(q, replay, "corrected", "corrected");
  q.db.prepare("UPDATE jobs SET status='review' WHERE id=?").run(replay.id);
  registerBuildReview(q, replay, "corrected", true);
  stopPanel(q, replay.id);
  q.db
    .prepare(
      "UPDATE jobs SET reason=? WHERE json_extract(task,'$.subject')=? AND json_extract(task,'$.specialist')='security'",
    )
    .run(
      "Command failed: git fetch --no-write-fetch-head --depth=1 https://github.com/richard-berg/conductor.git refs/heads/main",
      replay.id,
    );
  const candidate = "c".repeat(40);
  assert.equal(
    requestPilotReview(
      q,
      replay.id,
      hash,
      candidate,
      () => true,
      () => {},
    ).attempt,
    1,
  );
  assert.equal(flow(q, replay)?.stage, "refresh");
  assert.equal(flow(q, replay)?.attempt, 1);
});

test("a repair after replay retains the replayed predecessor, not the older root", (ctx) => {
  const q = new Queue(":memory:");
  ctx.after(() => q.db.close());
  admit(q, build, "operator");
  q.db.exec("UPDATE jobs SET status='review'");
  registerBuildReview(q, build, "original", true);
  stopPanel(q, build.id);
  const replay = refreshed(build, base);
  pinPilot(q, build, replay);
  q.add(replay, build.id);
  q.db
    .prepare("INSERT INTO integrations VALUES(?,?,?,?)")
    .run(replay.id, build.id, digest("original"), "replay");
  q.db.prepare("UPDATE deliveries SET job=?,stage='repair'").run(replay.id);
  q.db.prepare("UPDATE jobs SET status='held' WHERE id=?").run(replay.id);
  queueRepair(q, replay, flow(q, replay)!, "Correct the table", "original");
  const next = JSON.parse(
    String(
      q.db
        .prepare("SELECT task FROM jobs WHERE id=(SELECT job FROM deliveries)")
        .get()?.task,
    ),
  );
  q.db.prepare("UPDATE jobs SET status='running' WHERE id=?").run(next.id);
  rememberBuild(q, next);
  recordExport(q, next, "corrected");
  q.db.prepare("UPDATE jobs SET status='review' WHERE id=?").run(next.id);
  registerBuildReview(q, next, "corrected", true);
  stopPanel(q, next.id);
  q.db
    .prepare(
      "UPDATE jobs SET reason=? WHERE json_extract(task,'$.subject')=? AND json_extract(task,'$.specialist')='security'",
    )
    .run(
      "Command failed: git fetch --no-write-fetch-head --depth=1 https://github.com/richard-berg/conductor.git refs/heads/main",
      next.id,
    );
  const request = () =>
    requestPilotReview(
      q,
      next.id,
      digest("corrected"),
      "c".repeat(40),
      () => true,
      () => {},
    );
  const key = "pilot-repair-parent:" + next.id;
  assert.equal(
    q.db.prepare("SELECT value FROM controls WHERE name=?").get(key)?.value,
    replay.id,
  );
  q.db.prepare("UPDATE controls SET value=? WHERE name=?").run(build.id, key);
  assert.throws(request, /assignment changed/);
  q.db.prepare("UPDATE controls SET value=? WHERE name=?").run(replay.id, key);
  assert.equal(request().attempt, 1);
  assert.equal(flow(q, next)?.stage, "refresh");
});

test("the exact review pin accepts only unrelated supervisor TypeScript churn", () => {
  const check = (path: string, pin?: string) =>
    compatibleBase(
      build,
      base,
      (_, sha) => sha + "\t" + path,
      () => "same",
      pin,
    );
  assert.throws(() => check("src/main.ts"));
  assert.throws(() => check("src/main.ts", old));
  check("src/main.ts", base);
  for (const file of [
    ...build.paths,
    "validation/save.ps1",
    "src/issues.js",
    "projects/conductor.json",
    "AGENTS.md",
    "tsconfig.json",
  ])
    assert.throws(() => check(file, base));
});
