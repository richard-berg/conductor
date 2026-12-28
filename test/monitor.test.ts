import { test } from "node:test";
import assert from "node:assert/strict";
import { Queue } from "../src/state.ts";
import { reconcileHandoffs } from "../src/handoffs.ts";
import { pollMeters } from "../src/router.ts";
import { snapshot } from "../src/dashboard.ts";
import { summary } from "../src/report.ts";
import { advance } from "../src/delivery.ts";
import type { Meter, Task } from "../src/policy.ts";

const now = Date.parse("2026-12-24T17:00:00Z");
const then = new Date(now - 10000).toISOString();
const login = "test-bot";
const repo = { full_name: "tactus-project/tactus" };
const branch = "conductor/" + "a".repeat(24);
const head = "b".repeat(40);
const open = {
  number: 99,
  state: "open",
  user: { login },
  base: { ref: "main", repo, sha: "d".repeat(40) },
  head: { ref: branch, repo, sha: head },
  merged: false,
  draft: false,
  mergeable_state: "clean",
  merged_at: null,
  closed_at: null,
  merge_commit_sha: "c".repeat(40),
  body: "Edited during operator review",
  comments: 4,
};
const closed = { ...open, state: "closed", closed_at: then };
const merged = { ...closed, merged: true, merged_at: then };
const task: Task = {
  id: "handoff",
  priority: 1,
  project: "tactus",
  base: "e".repeat(40),
  paths: ["packages/synthetic/src/generate.ts"],
  kind: "build",
  objective: "Inspect a synthetic data issue.",
};
function setup(manual = true) {
  const q = new Queue(":memory:");
  q.add(task);
  q.db.prepare("UPDATE jobs SET status='ready',started=?").run(now - 20000);
  q.db
    .prepare(
      "INSERT INTO deliveries(root,project,job,stage,branch,head,pr,updated) VALUES(?,?,?,'held',?,?,99,?)",
    )
    .run(task.id, task.project, task.id, branch, head, now - 15000);
  if (manual)
    q.notice(
      task.id,
      "Green PR requires operator approval and merge https://github.com/tactus-project/tactus/pull/99",
    );
  else q.notice(task.id, "Interrupted GitHub write. Inspect branch");
  return q;
}
const stage = (q: Queue) =>
  q.db.prepare("SELECT stage FROM deliveries").get()!.stage;
const poll = (
  q: Queue,
  read: NonNullable<Parameters<typeof reconcileHandoffs>[2]>,
  at = now,
) =>
  reconcileHandoffs(
    q,
    () => true,
    read,
    () => at,
    login,
  );

test("a conflicting draft is visible without reactivating it", () => {
  const q = setup(false);
  assert.equal(
    poll(q, () => ({ ...open, draft: true, mergeable_state: "dirty" }))
      .resolved,
    0,
  );
  assert.equal(
    q.db.prepare("SELECT state FROM pull_status").get()?.state,
    "conflict",
  );
  assert.equal(stage(q), "held");
  assert.equal(
    summary(q, now).decisions[0]?.action,
    "Resolve conflict on PR #99",
  );
  q.db.close();
});
test("manual merge uses GitHub time, tolerates metadata edits and clears just the outstanding request", () => {
  const q = setup();
  q.notice(task.id, "Keep another decision visible");
  assert.equal(poll(q, () => open).resolved, 0);
  assert.equal(summary(q, now).decisions[0]?.action, "Review and merge PR #99");
  assert.equal(summary(q, now).decisions[0]?.category, "Decision");
  assert.equal(poll(q, () => merged).resolved, 1);
  assert.equal(stage(q), "merged");
  assert.equal(
    q.db.prepare("SELECT updated FROM deliveries").get()?.updated,
    Date.parse(then),
  );
  assert.equal(summary(q, now).decisions.length, 0);
  assert.equal(snapshot(q, now).merged, 1);
  assert.equal(snapshot(q, now).unread, 1);
  assert.equal(q.db.prepare("SELECT count(*) n FROM notices").get()!.n, 2);
  assert.equal(poll(q, () => merged).checked, 0);
  q.db.close();
});
test("a synthetic merge SHA on a closed PR is not a merge, reopening restores only manual review", () => {
  const q = setup();
  assert.equal(poll(q, () => closed).resolved, 1);
  assert.equal(stage(q), "closed");
  advance(q, () => true);
  assert.equal(stage(q), "closed");
  assert.equal(summary(q, now).decisions.length, 0);
  assert.equal(poll(q, () => open, now + 60000).checked, 0);
  assert.equal(poll(q, () => open, now + 16 * 60000).resolved, 1);
  assert.equal(stage(q), "held");
  assert.equal(poll(q, () => merged, now + 17 * 60000).resolved, 1);
  q.db.close();
});
test("changes to identity, branch or head, malformed results and outages never resolve the handoff", () => {
  const q = setup();
  poll(q, () => open);
  for (const change of [
    { number: 2 },
    { user: { login: "someone" } },
    { base: { ...open.base, ref: "other" } },
    { head: { ...open.head, repo: { full_name: "fork/tactus" } } },
    { head: { ...open.head, ref: "new" } },
    { head: { ...open.head, sha: "f".repeat(40) } },
    { merged_at: null },
    { merge_commit_sha: null },
    { closed_at: null },
    { merged: false },
  ]) {
    assert.equal(
      poll(q, () => ({ ...merged, ...change }), now + 1).resolved,
      0,
    );
    assert.equal(stage(q), "held");
  }
  poll(
    q,
    () => {
      throw Error("sensitive error");
    },
    now + 2,
  );
  const view = snapshot(q, now + 2);
  assert.equal(view.deliveryQueue[0]!.github, "unavailable");
  assert.equal(
    view.deliveryQueue[0]!.lastVerified,
    new Date(now).toISOString(),
  );
  assert(!JSON.stringify(view).includes("sensitive error"));
  assert.equal(
    view.report.decisions[0]?.action,
    "Inspect PR #99 (unavailable)",
  );
  assert.equal(poll(q, () => merged, now + 3).resolved, 1);
  q.db.close();
});
test("private decision notes follow only the exact current held build", () => {
  const q = setup(false);
  const note = {
    category: "Decision",
    stage: "held",
    jobs: [task.id],
    action: "Choose email policy",
    detail: "Review current behavior",
  } as const;
  const item = (jobs: string[]) =>
    summary(q, now, 0, 25, [{ ...note, jobs }]).decisions[0];
  assert.equal(item([task.id])?.category, "Engineering");
  q.db.exec("UPDATE deliveries SET pr=NULL");
  assert.equal(item([task.id])?.action, note.action);
  assert.equal(item([task.id, "another"])?.category, "Engineering");
  q.db.exec("DELETE FROM deliveries");
  q.db.prepare("UPDATE jobs SET status='held', ended=?").run(now);
  assert.equal(item([task.id])?.category, "Decision");
  q.db.close();
});
test("a recorded draft can be externally merged without authorizing any writes", () => {
  for (const hold of ["", "ambiguous:", "freeze:"]) {
    const q = setup(false);
    q.db.prepare("UPDATE deliveries SET tree=?").run("f".repeat(40));
    q.db
      .prepare(
        "INSERT INTO revisions SELECT root,job,head,?,tree,pr,updated FROM deliveries",
      )
      .run(task.base);
    if (hold)
      q.db
        .prepare("INSERT INTO controls VALUES(?,?)")
        .run(hold + task.id, "yes");
    assert.equal(poll(q, () => closed).resolved, 0);
    assert.equal(poll(q, () => merged, now + 360000).resolved, hold ? 0 : 1);
    assert.equal(stage(q), hold ? "held" : "merged");
    q.db.close();
  }
});
test("unrecorded non-approval holds remain isolated even if a remote PR merged", () => {
  const q = setup(false);
  assert.equal(summary(q, now).decisions[0]?.category, "Engineering");
  poll(q, () => merged);
  assert.equal(stage(q), "held");
  assert.equal(snapshot(q, now).deliveryQueue[0]!.github, "merged");
  q.db.close();
});
test("pauses and concurrent delivery updates prevent stale observations", () => {
  const q = setup();
  let called = false;
  const read = () => {
    called = true;
    return merged;
  };
  reconcileHandoffs(
    q,
    () => false,
    read,
    () => now,
    login,
  );
  q.db.exec("INSERT INTO paused_projects VALUES('tactus')");
  poll(q, read);
  assert(!called);
  q.db.exec("DELETE FROM paused_projects");
  poll(q, () => {
    q.db.exec("UPDATE deliveries SET updated=updated+1");
    return merged;
  });
  assert.equal(stage(q), "held");
  assert.equal(q.db.prepare("SELECT count(*) n FROM pull_status").get()!.n, 0);
  q.db.close();
});
const meter = (at: number, usedPercent = 4): Meter => ({
  owner: "private-hash",
  at,
  windows: [
    { windowDurationMins: 10080, usedPercent, resetsAt: now / 1000 + 200000 },
  ],
});
test("periodic telemetry refreshes idle and busy profiles, skips disabled and fresh ones and cannot schedule turns", async () => {
  const q = new Queue(":memory:");
  q.connect("premium-1", meter(now), now);
  q.connect("premium-2", { ...meter(now), owner: "inactive" }, now);
  q.disable("premium-2");
  let at = now + 1000,
    reads = 0;
  const poll = () =>
    pollMeters(
      q,
      async (lane) => {
        reads++;
        assert.equal(lane, "premium-1");
        return meter(at, 9);
      },
      () => at,
    );
  await poll();
  assert.equal(reads, 0);
  at = now + 60000;
  assert.deepEqual(await poll(), { due: 1, verified: 1 });
  assert.equal(snapshot(q, at).accounts[0]!.lastKnown, "91% / 168h");
  assert.equal(snapshot(q, at).accounts[1]!.status, "inactive");
  assert.equal(q.status().length, 0);
  assert.equal(q.db.prepare("SELECT count(*) n FROM usage_turns").get()!.n, 0);
  q.add(task);
  q.claim("premium-1", meter(at, 9), at);
  at += 60000;
  await poll();
  assert.equal(snapshot(q, at).accounts[0]!.status, "busy");
  assert.equal(reads, 2);
  assert.equal(snapshot(q, at + 120001).accounts[0]!.status, "stale");
  assert(!JSON.stringify(snapshot(q, at)).includes("private-hash"));
  q.db.close();
});
test("a failed probe preserves the last verified time and reading, recovers and resists delayed responses", async () => {
  const q = new Queue(":memory:");
  q.connect("premium-1", meter(now), now);
  await pollMeters(
    q,
    async () => ({ ...meter(now + 60000, 88), owner: "unexpected" }),
    () => now + 60000,
  );
  const last = snapshot(q, now + 60000).accounts[0]!;
  assert.equal(last.status, "identity mismatch");
  assert.equal(last.lastKnown, "96% / 168h");
  assert.equal(last.lastVerified, new Date(now).toISOString());
  const current = now + 61000;
  await pollMeters(
    q,
    async () => meter(current, 8),
    () => current,
  );
  assert.equal(q.refresh("premium-1", meter(now, 77)), false);
  q.meterFailure("premium-1", now, "unverified");
  const account = snapshot(q, current).accounts[0]!;
  assert.equal(account.lastKnown, "92% / 168h");
  assert.equal(account.status, "ready");
  assert.equal(account.lastVerified, new Date(current).toISOString());
  q.db.close();
});
