import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test, { type TestContext } from "node:test";
import { decision } from "../src/decision.ts";
import {
  advance,
  control,
  flow,
  holdConflict,
  onOutcome,
  queueNotice,
  repair,
  revision,
  save,
} from "../src/delivery.ts";
import { exportedPatch, reconcileHandoffs } from "../src/handoffs.ts";
import { operator } from "../src/identity.ts";
import { inbox } from "../src/inbox.ts";
import { recordExport, rememberBuild } from "../src/inflight.ts";
import type { Task } from "../src/policy.ts";
import { digest } from "../src/publisher.ts";
import { refreshed } from "../src/reconcile.ts";
import { summary } from "../src/report.ts";
import { scenario } from "./scenario.ts";

const context = { release: "test", paused: false, delivery: true };
const root = "original",
  job = "repair",
  project = "honest-onions",
  pr = 678;
const task: Task = {
  id: job,
  project,
  base: "d".repeat(40),
  kind: "build",
  priority: 1,
  objective: "Check a held delivery",
  paths: ["packages/engines/src/lint/index.ts"],
};
const repo = { full_name: "richard-berg/honest-onions", id: 1414638260 };
const url = " https://github.com/" + repo.full_name + "/pull/" + pr;
const request = "Green PR requires operator approval and merge" + url;
const login = "publisher[bot]",
  branch = "conductor/" + "1".repeat(24);
const original = "a".repeat(40),
  revised = "b".repeat(40);
const tree = "e".repeat(40),
  edits = "first edit\nsecond edit\nthird edit",
  patch = digest(edits);
const mergedAt = "2026-12-25T23:59:59Z";
const merged = {
  number: pr,
  state: "closed",
  merged: true,
  draft: false,
  user: { login, type: "Bot", id: 123 },
  head: { ref: branch, repo, sha: revised },
  base: { ref: "main", repo },
  merged_at: mergedAt,
  closed_at: mergedAt,
  merge_commit_sha: "c".repeat(40),
  mergeable_state: "unknown",
};
const closed = { ...merged, merged: false, merged_at: null };
const open = { ...closed, state: "open", closed_at: null };
type Read = NonNullable<Parameters<typeof reconcileHandoffs>[2]>;

function fixture(t: TestContext) {
  const s = scenario(t);
  const { q } = s;
  q.add(task);
  q.db.exec("UPDATE jobs SET status='held'");
  q.db
    .prepare(
      `INSERT INTO deliveries(root,job,project,stage,branch,pr,head,tree,digest,updated)
    VALUES(?,?,?,'held',?,?,?,?,?,?)`,
    )
    .run(root, job, project, branch, pr, original, tree, patch, s.now - 60000);
  q.db
    .prepare("INSERT INTO revisions VALUES(?,?,?,?,?,?,?)")
    .run(root, job, original, task.base, tree, pr, s.now - 120000);
  save(q, "draft:" + root, "yes");
  const poll = (read: Read = () => merged, active = () => true) =>
    reconcileHandoffs(s.q, active, read, () => s.now, login);
  const delivery = () => s.q.db.prepare("SELECT * FROM deliveries").get()!;
  const pending = () =>
    s.q.db
      .prepare("SELECT detail FROM pending_notices ORDER BY id")
      .all()
      .map((n) => n.detail);
  return { s, q, poll, delivery, pending };
}

test("a prior changed observation retires on a confirmed external merge without crediting either head", async (t) => {
  const { s, q, poll, delivery, pending } = fixture(t);
  q.notice(job, request);
  q.notice(
    job,
    "Review passed. Waiting for operator approval of this draft" + url,
  );
  q.notice(job, "Keep this safety alert" + url);
  q.notice(job, request + "0");
  q.notice("another", request);
  queueNotice(q, root, "approve");
  save(q, "approved:" + root, [original, task.base, patch].join(":"));
  q.db
    .prepare(
      "INSERT INTO discussion VALUES(?,?,'review',1,1,'hash','history','feedback')",
    )
    .run(root, original);
  const history = () =>
    ["jobs", "revisions", "discussion"].map((table) =>
      s.q.db.prepare("SELECT * FROM " + table).all(),
    );
  const before = delivery(),
    prior = history();
  assert.deepEqual(
    poll(() => open),
    { checked: 1, resolved: 0 },
  );
  assert.equal(delivery().stage, "held");
  assert.equal(
    q.db.prepare("SELECT state FROM pull_status").get()?.state,
    "changed",
  );
  assert.equal(pending().length, 6);
  s.advance(300001);
  assert.deepEqual(poll(), { checked: 1, resolved: 1 });
  assert.deepEqual(
    { ...delivery() },
    { ...before, stage: "superseded", updated: Date.parse(mergedAt) },
  );
  assert.equal(control(q, "pr-action:" + root), undefined);
  assert.equal(
    control(q, "approved:" + root),
    [original, task.base, patch].join(":"),
  );
  assert.deepEqual(pending(), [
    "Keep this safety alert" + url,
    request + "0",
    request,
  ]);
  assert.equal(q.db.prepare("SELECT count(*) n FROM notices").get()?.n, 6);
  const report = summary(q, s.now);
  assert.equal(report.decisions.length, 0);
  assert.equal(report.results[0]?.status, "superseded");
  s.restart();
  const view = decision(s.q, root, context, s.now)!;
  assert.ok(view.retired && !view.scheduled);
  assert.equal(view.candidate.head, original);
  assert.equal(view.pull?.verified, null);
  assert.deepEqual(
    { ...view.externalMerge },
    {
      repository: repo.full_name,
      target: "main",
      head: revised,
      sha: merged.merge_commit_sha,
      at: Date.parse(mergedAt),
    },
  );
  assert.equal(
    (await inbox(s.q, context, s.now)).find((r) => r.id === root)?.category,
    "History",
  );
  const changes = s.q.db.prepare("SELECT total_changes() n");
  const count = changes.get()?.n;
  assert.deepEqual(poll(), { checked: 0, resolved: 0 });
  advance(s.q, () => true);
  assert.equal(changes.get()?.n, count);
  assert.deepEqual(history(), prior);
});

test("only a complete merged result for the same pinned repository, PR, refs and author can supersede", (t) => {
  const { s, q, poll, delivery } = fixture(t);
  const { base, head, user } = merged;
  for (const result of [
    closed,
    open,
    { ...merged, state: "open" },
    { ...merged, draft: true },
    { ...merged, number: pr + 1 },
    { ...merged, user: { ...user, login: "other[bot]" } },
    { ...merged, user: { ...user, type: "User" } },
    { ...merged, base: { ...base, ref: "release" } },
    { ...merged, head: { ...head, ref: branch + "0" } },
    { ...merged, base: { ...base, repo: { ...repo, id: 1 } } },
    { ...merged, head: { ...head, repo: { ...repo, id: 2 } } },
    { ...merged, head: { ...head, repo: { full_name: repo.full_name } } },
    {
      ...merged,
      base: { ...base, repo: { ...repo, full_name: "other/honest-onions" } },
    },
    {
      ...merged,
      head: { ...head, repo: { ...repo, full_name: "fork/honest-onions" } },
    },
    { ...merged, head: { ...head, sha: "invalid" } },
    { ...merged, merged_at: null },
    { ...merged, closed_at: "invalid" },
    { ...merged, merged_at: "2026-02-30T00:00:00Z" },
    { ...merged, merged_at: "2030-01-01T00:00:00Z" },
    { ...merged, merge_commit_sha: null },
    { ...merged, merge_commit_sha: "0".repeat(40) },
  ]) {
    assert.deepEqual(
      poll(() => result),
      { checked: 1, resolved: 0 },
    );
    assert.equal(delivery().stage, "held");
    s.advance(300001);
  }
  assert.deepEqual(
    poll(() => {
      throw Error("outage");
    }),
    { checked: 1, resolved: 0 },
  );
  assert.equal(
    q.db.prepare("SELECT state FROM pull_status").get()?.state,
    "unavailable",
  );
  assert.equal(q.db.prepare("SELECT * FROM external_merges").get(), undefined);
  assert.equal(delivery().stage, "held");
});

test("unrecorded holds require a manual handoff and legacy ownership must match the operator", (t) => {
  const { q, poll, delivery, pending } = fixture(t);
  q.db.exec("DELETE FROM revisions");
  assert.equal(poll().resolved, 0);
  q.notice(job, request);
  save(
    q,
    "legacy-owner:" + root,
    JSON.stringify([project, pr, branch, operator]),
  );
  const user = { login: "richard-berg", type: "User", id: operator };
  assert.equal(poll().resolved, 0);
  assert.equal(
    poll(() => ({ ...merged, user: { ...user, id: 1 } })).resolved,
    0,
  );
  assert.equal(poll(() => ({ ...merged, user })).resolved, 1);
  assert.equal(delivery().stage, "superseded");
  assert.deepEqual(pending(), []);
});

test("the original head still follows the manual closure and exact merge path", (t) => {
  const { s, q, poll, delivery } = fixture(t);
  const head = { ...merged.head, sha: original };
  q.notice(job, request);
  assert.equal(poll(() => ({ ...closed, head })).resolved, 1);
  assert.equal(delivery().stage, "closed");
  s.advance(16 * 60000);
  assert.equal(poll(() => ({ ...merged, head })).resolved, 1);
  assert.equal(delivery().stage, "merged");
  assert.equal(q.db.prepare("SELECT * FROM external_merges").get(), undefined);
});

test("a stale approval request cannot override a conflicting revision", (t) => {
  const { q, poll, delivery, pending } = fixture(t);
  q.notice(job, request);
  q.db.prepare("UPDATE revisions SET base=?").run(revised);
  assert.equal(poll().resolved, 0);
  assert.equal(delivery().stage, "held");
  assert.ok(pending().includes(request));
});

function rereview(
  q: ReturnType<typeof fixture>["q"],
  previous = task,
  base = previous.base,
  bytes?: string,
) {
  const next = refreshed(previous, base, true);
  save(q, "rereview:" + previous.id, flow(q, previous)!.head!);
  q.add(next);
  q.db.prepare("UPDATE jobs SET status='held' WHERE id=?").run(next.id);
  q.db
    .prepare(
      "INSERT INTO integrations SELECT ?,job,digest,'replay' FROM deliveries WHERE job=?",
    )
    .run(next.id, previous.id);
  q.db
    .prepare("UPDATE deliveries SET job=? WHERE job=?")
    .run(next.id, previous.id);
  if (bytes) {
    rememberBuild(q, next);
    recordExport(q, next, bytes);
    q.db.prepare("UPDATE deliveries SET digest=?").run(digest(bytes));
  }
  return next;
}

// Substitute only the host operations imported directly by this copy of
// backfill. Exercise the real reservation, verification transaction and poll.
async function offlineBackfill() {
  const url = new URL("../src/backfill.ts?offline", import.meta.url).href;
  const stubs: Record<string, string> = {
    "node:child_process": "export function execFileSync() {}",
    "node:fs": "export function mkdirSync() {}",
    "./publisher.ts": `export const sealedPatch = () => ${JSON.stringify(edits)}`,
    "./delivery.ts":
      "export function validatePatch() {} export function gate() {}",
    "./intake.ts":
      "export const trustedTip = () => '2'.repeat(40), prepare = () => 'eligible'",
    "./replay.ts":
      "export const replayPatch = () => ({files: [], patch: 'replay'})",
    "./projects.ts":
      "export function checkout() {} export const verify = async () => 'second edit\\nthird edit'",
  };
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      const real = next(specifier, context);
      if (context.parentURL !== url || !Object.hasOwn(stubs, specifier))
        return real;
      const source = `export * from "${real.url}"; ${stubs[specifier]}`;
      return {
        url: "data:text/javascript," + encodeURIComponent(source),
        shortCircuit: true,
      };
    },
  });
  try {
    const module: typeof import("../src/backfill.ts") = await import(url);
    return module.recheckHeld;
  } finally {
    hooks.deregister();
  }
}

function specialistHold(t: TestContext, base = task.base) {
  const held = fixture(t);
  const { q } = held;
  const old: Task = { ...task, base, publish: true };
  q.db.exec(`DELETE FROM revisions;
    DELETE FROM controls WHERE name='draft:original';
    UPDATE deliveries SET pr=NULL,head=NULL,tree=NULL`);
  q.db
    .prepare("UPDATE jobs SET task=?,reason='Specialist requested correction'")
    .run(JSON.stringify(old));
  return { ...held, old };
}

test("a verified backfill retains its own export when main absorbs another edit after publication", async (t) => {
  const recheck = await offlineBackfill();
  const { q, delivery, poll, old } = specialistHold(t);
  const next = refreshed(old, "2".repeat(40));
  assert.equal(await recheck(q, job, () => true), next.id);
  assert.equal(delivery().stage, "held");
  assert.equal(exportedPatch(q, old), undefined);
  assert.equal(control(q, "intent:" + next.id), undefined);
  assert.equal(exportedPatch(q, next), digest("second edit\nthird edit"));
  q.db
    .prepare("UPDATE deliveries SET pr=?,head=?,tree=?")
    .run(pr, original, tree);
  revision(q, next, flow(q, next)!);
  rereview(q, next, "3".repeat(40), "third edit");
  assert.equal(poll().resolved, 1);
  assert.equal(delivery().stage, "superseded");
});

test("a backfill cannot replace a conflicting export or supply missing proof on an unchanged base", async (t) => {
  const recheck = await offlineBackfill();
  const base = "2".repeat(40);
  const { q, old, delivery } = specialistHold(t);
  const next = refreshed(old, base);
  const key = "export:" + next.id;
  const conflict = JSON.stringify({
    task: digest(JSON.stringify(next)),
    patch,
  });
  save(q, key, conflict);
  const before = delivery();
  await assert.rejects(
    recheck(q, job, () => true),
    /UNIQUE constraint/,
  );
  assert.deepEqual(delivery(), before);
  assert.equal(control(q, key), conflict);
  assert.equal(q.db.prepare("SELECT * FROM integrations").get(), undefined);

  const same = specialistHold(t, base);
  assert.equal(await recheck(same.q, job, () => true), job);
  assert.equal(exportedPatch(same.q, same.old), undefined);
  assert.equal(same.delivery().stage, "held");
});

test("a smaller patch on each new base preserves the published candidate history", (t) => {
  const { s, q, poll, delivery } = fixture(t);
  rememberBuild(q, task);
  recordExport(q, task, edits);
  const middle = rereview(q, task, "2".repeat(40), "second edit\nthird edit");
  const last = rereview(q, middle, "3".repeat(40), "third edit");
  save(
    q,
    "approved:" + root,
    [original, last.base, digest("third edit")].join(":"),
  );
  assert.equal(poll().resolved, 1);
  assert.equal(delivery().digest, digest("third edit"));
  s.restart();
  const view = decision(s.q, root, context, s.now)!;
  assert.equal(view.candidate.base, task.base);
  assert.equal(view.candidate.head, original);
  assert.equal(view.candidate.tree, tree);
  assert.equal(view.candidate.patch, patch);
  assert.equal(view.candidate.exported, patch);
  assert.equal(view.replaySource?.patch, patch);
  assert.equal(view.approval, false);
});

test("changed patch evidence must match the source, intermediate and final tasks", (t) => {
  for (const change of [
    "DELETE FROM controls WHERE name='export:repair'",
    "UPDATE controls SET value='broken' WHERE name='export:'||(SELECT job FROM integrations WHERE previous='repair')",
    "UPDATE controls SET value=json_set(value,'$.task','other') WHERE name='export:'||(SELECT job FROM deliveries)",
    "UPDATE integrations SET digest=lower(hex(zeroblob(32))) WHERE previous='repair'",
    "UPDATE integrations SET digest=lower(hex(zeroblob(32))) WHERE previous!='repair'",
    "UPDATE deliveries SET digest=lower(hex(zeroblob(32)))",
  ]) {
    const { q, poll, delivery, pending } = fixture(t);
    rememberBuild(q, task);
    recordExport(q, task, edits);
    q.notice(job, request);
    const middle = rereview(q, task, "2".repeat(40), "second edit\nthird edit");
    rereview(q, middle, "3".repeat(40), "third edit");
    assert.equal(q.db.prepare(change).run().changes, 1);
    assert.equal(poll().resolved, 0, change);
    assert.equal(delivery().stage, "held");
    assert.ok(pending().includes(request));
  }
});

test("a same-base rereview cannot change the patch or contradict a saved export", (t) => {
  for (const bytes of [edits, "third edit"]) {
    const { q, poll, delivery } = fixture(t);
    rememberBuild(q, task);
    recordExport(q, task, edits);
    const next = rereview(q, task, task.base, bytes);
    if (bytes === edits)
      save(q, "export:" + next.id, control(q, "export:" + job)!);
    assert.equal(poll().resolved, 0);
    assert.equal(delivery().stage, "held");
  }
});

const repaired = "f".repeat(40);
function publishedRepair(t: TestContext, reviewFirst = false) {
  const held = fixture(t);
  const { s, q } = held;
  const clock = t.mock.method(Date, "now", () => s.now - 30000);
  q.notice(job, request);
  const previous = reviewFirst ? rereview(q) : task;
  if (reviewFirst) q.notice(previous.id, request);
  queueNotice(q, root, "approve");
  q.db.exec("UPDATE deliveries SET stage='repair'");
  let next!: Task;
  repair(
    q,
    previous,
    flow(q, previous)!,
    "Correct the first edit",
    edits,
    (t) => {
      next = t;
    },
  );
  onOutcome(q, next, "review", "corrected edit", undefined, true);
  q.db.prepare("UPDATE jobs SET status='held' WHERE id=?").run(next.id);
  q.db
    .prepare("UPDATE deliveries SET stage='held',head=?,tree=? WHERE job=?")
    .run(repaired, "1".repeat(40), next.id);
  revision(q, next, flow(q, next)!);
  q.notice(next.id, request);
  clock.mock.restore();
  return { ...held, next, previous };
}

test("an external merge after a published repair retires requests on both revisions", async (t) => {
  const { s, q, poll, pending, delivery } = publishedRepair(t);
  const warning = "Check GitHub before retrying review publication" + url;
  q.notice(job, warning);
  q.notice(job, request + "0");
  q.notice("another", request);
  save(q, "ambiguous:" + job, "reserved");
  const history = q.db
    .prepare("SELECT * FROM revisions ORDER BY created")
    .all();
  assert.equal(history.length, 2);
  assert.equal(pending().length, 5);
  assert.deepEqual(poll(), { checked: 1, resolved: 1 });
  assert.equal(delivery().stage, "superseded");
  assert.equal(delivery().head, repaired);
  s.restart();
  assert.deepEqual(pending(), [warning, request + "0", request]);
  assert.equal(control(s.q, "pr-action:" + root), undefined);
  assert.equal(control(s.q, "ambiguous:" + job), "reserved");
  assert.deepEqual(
    s.q.db.prepare("SELECT * FROM revisions ORDER BY created").all(),
    history,
  );
  const view = decision(s.q, root, context, s.now)!;
  assert.equal(view.candidate.head, repaired);
  assert.equal(view.externalMerge?.head, revised);
  const row = (await inbox(s.q, context, s.now)).find((r) => r.id === root)!;
  assert.equal(row.category, "Investigate");
  assert.ok(row.next.action.includes(original));
  assert.ok(!row.next.action.includes(repaired));
  assert.match(row.next.action, /Do not replay/);
  assert.deepEqual(poll(), { checked: 0, resolved: 0 });
});

test("a rereview of the repair keeps the earlier publication in scope and preserves receipts", (t) => {
  const { s, q, next, poll, pending } = publishedRepair(t);
  const notice = { head: original, receipts: ["Operator command rejected"] };
  save(
    q,
    "pr-action:" + root,
    JSON.stringify({ ...notice, action: "approve" }),
  );
  const last = rereview(q, next);
  q.notice(last.id, request);
  save(q, "approved:" + root, [original, task.base, patch].join(":"));
  assert.equal(poll().resolved, 1);
  assert.deepEqual(pending(), []);
  assert.deepEqual(JSON.parse(control(q, "pr-action:" + root)!), notice);
  const view = decision(q, root, context, s.now)!;
  assert.equal(view.candidate.head, repaired);
  assert.equal(view.candidate.patch, digest("corrected edit"));
  assert.equal(view.approval, false);
});

test("an uncertain rereview of a repair cannot be hidden by an earlier publication marker", (t) => {
  const { s, q, poll, next } = publishedRepair(t);
  const last = rereview(q, next);
  for (const id of [job, last.id]) save(q, "ambiguous:" + id, "reserved");
  assert.equal(poll().resolved, 1);
  s.restart();
  const view = decision(s.q, root, context, s.now)!;
  assert.match(view.next.action, /across revisions/);
  assert.match(view.next.action, /Do not replay/);
  for (const id of [job, last.id])
    assert.equal(control(s.q, "ambiguous:" + id), "reserved");
  assert.equal(poll().checked, 0);
});

test("a rereview before repair retires its request and retains its uncertain write", (t) => {
  const { s, q, poll, previous, pending } = publishedRepair(t, true);
  const warning = "Check GitHub before retrying review publication" + url;
  q.notice(previous.id, warning);
  save(q, "ambiguous:" + previous.id, "reserved");
  assert.deepEqual(pending(), [request, request, request, warning]);
  assert.equal(poll().resolved, 1);
  s.restart();
  assert.deepEqual(pending(), [warning]);
  assert.equal(control(s.q, "ambiguous:" + previous.id), "reserved");
  const view = decision(s.q, root, context, s.now)!;
  assert.equal(view.candidate.head, repaired);
  assert.equal(view.externalMerge?.head, revised);
  assert.match(view.next.action, /across revisions/);
  assert.match(view.next.action, /Do not replay/);
  assert.equal(poll().checked, 0);
});

test("damaged historical rereview bindings leave their requests pending", (t) => {
  for (const change of [
    "UPDATE controls SET value='other' WHERE name='rereview:repair'",
    "UPDATE integrations SET mode='conflict' WHERE previous='repair'",
    "UPDATE integrations SET digest='broken' WHERE previous='repair'",
    "UPDATE jobs SET task=json_set(task,'$.objective','unrelated') WHERE id=(SELECT job FROM integrations WHERE previous='repair')",
    "INSERT INTO controls SELECT 'export:'||job,'broken' FROM integrations WHERE previous='repair'",
  ]) {
    const { q, poll, pending } = publishedRepair(t, true);
    assert.equal(q.db.prepare(change).run().changes, 1);
    assert.equal(poll().resolved, 1, change);
    assert.deepEqual(pending(), [request], change);
  }
});

test("uncertain writes on different published heads require inspection across revisions", (t) => {
  const { s, q, poll, next } = publishedRepair(t);
  for (const id of [job, next.id]) save(q, "ambiguous:" + id, "reserved");
  assert.equal(poll().resolved, 1);
  const view = decision(q, root, context, s.now)!;
  assert.match(view.next.action, /across revisions/);
  for (const id of [job, next.id])
    assert.equal(control(q, "ambiguous:" + id), "reserved");
});

test("a repair cannot retire requests for an unrelated or damaged publication", (t) => {
  for (const change of [
    "UPDATE revisions SET root='other' WHERE job='repair'",
    "UPDATE revisions SET pr=pr+1 WHERE job='repair'",
    "UPDATE revisions SET base=head WHERE job='repair'",
    "UPDATE revisions SET tree=NULL WHERE job='repair'",
    "UPDATE jobs SET project='tactus' WHERE id='repair'",
    "UPDATE jobs SET task=json_set(task,'$.id','other') WHERE id='repair'",
  ]) {
    const { q, poll, pending } = publishedRepair(t);
    const before = control(q, "pr-action:" + root);
    assert.equal(q.db.prepare(change).run().changes, 1);
    assert.equal(poll().resolved, 1, change);
    assert.deepEqual(pending(), [request], change);
    assert.equal(control(q, "pr-action:" + root), before, change);
  }
});

test("supersession retires exact requests on verified predecessor jobs only", (t) => {
  const { s, q, poll, pending } = fixture(t);
  const warning = "Check GitHub before retrying review publication" + url;
  q.notice(job, request);
  q.notice(job, request + "0");
  const middle = rereview(q);
  q.notice(
    middle.id,
    "Review passed. Waiting for operator approval of this draft" + url,
  );
  q.notice(middle.id, warning);
  save(q, "ambiguous:" + middle.id, "reserved");
  const last = rereview(q, middle);
  q.notice(last.id, request);
  q.notice("another", request);
  assert.equal(pending().length, 6);
  assert.equal(poll().resolved, 1);
  s.restart();
  assert.deepEqual(pending(), [request + "0", warning, request]);
  assert.equal(control(s.q, "ambiguous:" + middle.id), "reserved");
  assert.equal(
    s.q.db.prepare("SELECT count(*) n FROM notices WHERE seen=0").get()?.n,
    6,
  );
});

test("unchanged rereviews retire the delivery with the original published candidate", (t) => {
  const { s, q, poll, delivery } = fixture(t);
  const next = rereview(q, rereview(q), "2".repeat(40));
  save(q, "approved:" + root, [original, next.base, patch].join(":"));
  const before = q.db.prepare("SELECT * FROM revisions").all();
  assert.equal(poll().resolved, 1);
  assert.equal(delivery().stage, "superseded");
  assert.equal(delivery().job, next.id);
  s.restart();
  assert.deepEqual(s.q.db.prepare("SELECT * FROM revisions").all(), before);
  const view = decision(s.q, root, context, s.now)!;
  assert.equal(view.candidate.head, original);
  assert.equal(view.candidate.tree, tree);
  assert.equal(view.candidate.base, task.base);
  assert.equal(view.candidate.patch, patch);
  assert.equal(view.replaySource?.attempt, job);
  assert.equal(view.approval, false);
  assert.equal(view.externalMerge?.head, revised);
});

test("a failed, unrelated or mismatched replay cannot retire a recorded revision", (t) => {
  for (const change of [
    "UPDATE deliveries SET digest=NULL",
    "UPDATE integrations SET mode='conflict'",
    "UPDATE integrations SET previous=job",
    "UPDATE integrations SET digest=lower(hex(zeroblob(32)))",
    "UPDATE controls SET value='other' WHERE name LIKE 'rereview:%'",
    "UPDATE revisions SET tree=head",
    "UPDATE revisions SET pr=pr+1",
    "UPDATE revisions SET base=head",
    "UPDATE jobs SET project='tactus' WHERE id='repair'",
    "UPDATE jobs SET task=json_set(task,'$.objective','unrelated') WHERE id='repair'",
  ]) {
    const { q, poll, delivery } = fixture(t);
    const next = rereview(q);
    q.notice(next.id, request);
    q.db.exec(change);
    assert.equal(poll().resolved, 0, change);
    assert.equal(delivery().stage, "held");
  }
});

test("reconciliation follows the reserved notice head across a repair and supersession", async (t) => {
  const { s, q, poll } = fixture(t);
  const prior = "1".repeat(40);
  const reservation = JSON.stringify({
    head: prior,
    action: "approve",
    receipts: ["private receipt"],
  });
  save(q, "ambiguous-notice:" + root, reservation);
  assert.equal(poll().resolved, 1);
  s.restart();
  const row = (await inbox(s.q, context, s.now))[0]!;
  assert.equal(row.category, "Investigate");
  assert.ok(row.next.action.includes(prior));
  assert.ok(!row.next.action.includes(original));
  assert.ok(!JSON.stringify(row).includes("private receipt"));
  assert.equal(control(s.q, "ambiguous-notice:" + root), reservation);
});

test("supersession retires only the exact conflict notices for this PR", (t) => {
  const { q, poll, pending } = fixture(t);
  const conflict = "Merge conflict with main in src/a.ts, test/a.test.ts";
  const alerts = [
    conflict + url + "0",
    conflict + " needs investigation" + url,
    "Check this " + conflict + url,
    "Merge conflict with main in " + url,
  ];
  for (const detail of alerts) q.notice(job, detail);
  for (const files of [["src/a.ts"], ["src/a.ts", "test/a.test.ts"]]) {
    q.db.exec("UPDATE deliveries SET stage='replaying'");
    holdConflict(q, flow(q, task)!, files);
  }
  assert.equal(pending().length, alerts.length + 2);
  assert.equal(poll().resolved, 1);
  assert.deepEqual(pending(), alerts);
});

test("retiring an unsent approval preserves command receipts and an independent veto", async (t) => {
  const { s, q, poll } = fixture(t);
  const notice = { head: original, receipts: ["Operator command rejected"] };
  save(
    q,
    "pr-action:" + root,
    JSON.stringify({ ...notice, action: "approve" }),
  );
  save(q, "review-hold:" + job, "veto");
  assert.equal(poll().resolved, 1);
  assert.deepEqual(JSON.parse(control(q, "pr-action:" + root)!), notice);
  assert.equal(control(q, "review-hold:" + job), "veto");
  const row = (await inbox(q, context, s.now))[0]!;
  assert.equal(row.category, "Investigate");
  assert.match(row.next.action, /veto/);
});

for (const marker of [
  "ambiguous:" + job,
  "ambiguous:" + root,
  "ambiguous-notice:" + root,
])
  test(
    "supersession preserves an uncertain write and investigation across restart · " +
      marker,
    async (t) => {
      const { s, q, poll, pending, delivery } = fixture(t);
      const warning = "Check GitHub before retrying review publication" + url;
      q.notice(job, warning);
      save(q, marker, "reserved");
      const action = JSON.stringify({
        head: revised,
        action: "merge",
        receipts: [],
      });
      save(q, "pr-action:" + root, action);
      assert.equal(poll().resolved, 1);
      assert.equal(delivery().stage, "superseded");
      assert.deepEqual(pending(), [warning]);
      s.restart();
      s.q.db.exec("UPDATE notices SET seen=1");
      const row = (await inbox(s.q, context, s.now))[0]!;
      assert.equal(row.category, "Investigate");
      assert.match(row.next.action, /reviews and comments/);
      if (marker === "ambiguous-notice:" + root) {
        assert.match(row.next.action, /reserved head is unknown/);
        assert.ok(!row.next.action.includes(original));
      } else assert.ok(row.next.action.includes(original));
      assert.match(row.next.action, /Do not replay/);
      assert.match(JSON.stringify(row.evidence), new RegExp(revised));
      assert.equal(poll().checked, 0);
      assert.equal(control(s.q, marker), "reserved");
      assert.equal(control(s.q, "pr-action:" + root), action);
    },
  );

test("pause, stop, freeze, integration ownership and stale snapshots prevent retirement", (t) => {
  const { q, poll, delivery } = fixture(t);
  let reads = 0;
  const pause = () =>
    q.db.prepare("INSERT INTO paused_projects VALUES(?)").run(project);
  const resume = () => q.db.exec("DELETE FROM paused_projects");
  pause();
  poll(() => {
    reads++;
    return merged;
  });
  assert.equal(reads, 0);
  resume();
  let active = true;
  poll(
    () => {
      active = false;
      return merged;
    },
    () => active,
  );
  poll(() => {
    pause();
    return merged;
  });
  resume();
  poll(() => {
    save(q, "freeze:" + root, original);
    return merged;
  });
  assert.equal(control(q, "freeze:" + root), original);
  q.db.prepare("DELETE FROM controls WHERE name=?").run("freeze:" + root);
  q.db.exec("CREATE TABLE merge_entries(project,job,payload)");
  q.db
    .prepare("INSERT INTO merge_entries VALUES(?,?,?)")
    .run(project, job, JSON.stringify({ root }));
  assert.equal(poll().resolved, 0);
  q.db.exec("DELETE FROM merge_entries");
  poll(() => {
    q.db.exec("UPDATE deliveries SET updated=updated+1");
    return merged;
  });
  poll(() => {
    q.db.exec("DELETE FROM revisions");
    return merged;
  });
  assert.equal(delivery().stage, "held");
  assert.equal(q.db.prepare("SELECT * FROM pull_status").get(), undefined);
  assert.equal(q.db.prepare("SELECT * FROM external_merges").get(), undefined);
});
