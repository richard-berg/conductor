import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { record, tracked } from "../src/discussion.ts";
import {
  entry,
  integrate,
  mergeFeedback,
  reconcileEntry,
  uncertain,
} from "../src/integration.ts";
import type { Endpoint } from "../src/publisher.ts";
import { personalOnions, scenario } from "./scenario.ts";
import { managedCandidate, managedIncident } from "./managed-incident.ts";

function managedScenario(t: TestContext) {
  personalOnions(t);
  return scenario(t);
}

test("two green heads require fresh combined CI, strict protection and exactly one write across a crash", (t) =>
  managedIncident(managedScenario(t)));
test("an acknowledged squash outside the target stays reserved until ancestry is confirmed", (t) =>
  managedIncident(managedScenario(t), "acknowledged"));

test("lost squash reply survives interrupted reconciliation and a stale open PR after restart", async (t) => {
  const s = managedScenario(t);
  const { p, api, project, send, fixed, landed, advance } = managedCandidate(s);
  const pull = "pulls/" + p.number;
  const read: Endpoint = <T>(path: string, method?: string) => {
    assert.ok(!method || method === "GET");
    return path === pull ? s.take<T>(pull) : api<T>(path, method);
  };
  const reconcile = () => reconcileEntry(s.q, project, read);
  const stage = () =>
    s.q.db.prepare("SELECT stage FROM deliveries WHERE job='managed-job'").get()
      ?.stage;
  const notices = () =>
    s.q.db
      .prepare("SELECT detail FROM notices WHERE job='managed-job' ORDER BY id")
      .all()
      .map((row) => String(row.detail));

  // Snapshot the open PR before the PUT changes it. The older read arrives
  // between two identical confirmations of the squash on main.
  s.reply(pull, p, 10);
  assert.throws(send, /lost response/);
  uncertain(s.q, "managed-job");
  const reserved = entry(s.q, project);
  assert.equal(reserved?.head, fixed);
  advance();
  s.reply(pull, p);
  s.reply(pull, p, 20);

  // Fail after the reservation deletion and delivery update, inside the
  // real completion transaction. The temporary trigger dies on restart.
  s.q.db.exec(`CREATE TEMP TRIGGER interrupt_merge AFTER INSERT ON notices
    WHEN NEW.job='managed-job' AND
      (SELECT stage FROM deliveries WHERE job=NEW.job)='merged'
    BEGIN SELECT RAISE(ABORT, 'interrupted merge notice'); END`);
  assert.throws(reconcile, /interrupted merge notice/);
  uncertain(s.q, "managed-job");
  s.restart();
  assert.deepEqual(entry(s.q, project), reserved);
  assert.equal(stage(), "merging");
  assert.equal(notices().length, 1);

  s.advance(10);
  assert.equal(reconcile(), undefined);
  assert.throws(send, /pending writes/);
  assert.deepEqual(entry(s.q, project), reserved);
  assert.equal(stage(), "merging");

  s.q.add({
    id: "parallel",
    project: "tactus",
    kind: "audit",
    base: "e".repeat(40),
    priority: 1,
    objective: "Inspect dependency contracts.",
    paths: [],
  });
  s.reply("parallel", "complete");
  assert.equal(await s.workers(1), "parallel complete");
  assert.deepEqual(entry(s.q, project), reserved);

  s.advance(10);
  assert.equal(reconcile(), landed);
  s.restart();
  assert.equal(reconcile(), undefined);
  assert.equal(entry(s.q, project), undefined);
  assert.equal(stage(), "merged");
  assert.equal(
    s.q.status().find((r) => r.id === "parallel")?.status,
    "complete",
  );
  const messages = notices();
  assert.equal(messages.length, 2);
  assert.match(messages[0]!, /unconfirmed integration/);
  assert.ok(messages[1]!.includes(landed.slice(0, 12)));
  assert.deepEqual(
    s.effects.map((e) => e.kind),
    ["merge", "worker"],
  );
  assert.deepEqual(s.effects[0]!.value, { merge_method: "squash", sha: fixed });
});

test("managed submission checks late discussion and retains operator feedback across heads", (t) => {
  const s = managedScenario(t);
  const { d, api, p, second } = managedCandidate(s);
  const comment = {
    id: 42,
    user: p.user,
    body: "Check the output mapping",
    created_at: new Date(s.now).toISOString(),
  };
  const issue = "issues/624/comments?per_page=100";
  const inline = "pulls/624/comments?per_page=100";
  const reviews = "pulls/624/reviews?per_page=100";
  function attempt(path: string, result: unknown, late = true) {
    let tips = 0;
    const remote: Endpoint = <T>(
      url: string,
      method?: string,
      body?: unknown,
    ) => {
      if (url === "commits/main") tips++;
      // The PR counters can still report zero after the final base read.
      if (url === path && (!late || tips === 2)) {
        if (result instanceof Error) throw result;
        return result as T;
      }
      return api<T>(url, method, body);
    };
    d.discussion = tracked(s.q, d);
    integrate(s.q, d, remote, "managed-job", "digest", () => true, s.now);
  }
  for (const path of [issue, inline])
    assert.throws(() => attempt(path, [comment]), /Incomplete PR discussion/);
  assert.throws(
    () => attempt(reviews, [comment]),
    /Unprocessed GitHub feedback|Unverified operator feedback|graphql/,
  );
  assert.throws(() => attempt(reviews, new Error("outage")), /outage/);
  assert.throws(() => attempt(reviews, Array(100).fill(comment)), /Incomplete/);
  assert.throws(() => attempt(reviews, [comment, comment]), /Incomplete/);

  p.comments = 1;
  record(
    s.q,
    { ...d, head: second },
    { kind: "issue", c: comment },
    "feedback",
  );
  s.restart();
  assert.throws(() => attempt(issue, [comment], false), /feedback/);
  assert.equal(entry(s.q, d.project), undefined);
  assert.equal(
    s.q.db.prepare("SELECT stage FROM deliveries").get()?.stage,
    "ci",
  );
  assert.deepEqual(s.effects, []);
});

test("merge feedback distinguishes publisher receipts, operator comments and independent reviews", (t) => {
  const { q } = scenario(t);
  const receipt = q.db.prepare(
    "INSERT INTO discussion(root,head,kind,id,actor,outcome) VALUES(?,'prior',?,?,?,?)",
  );
  receipt.run("one", "review", 1, 999, "published");
  receipt.run("one", "issue", 2, 23229242, "approval recorded");
  receipt.run("two", "review", 3, 999, "feedback");
  assert.equal(mergeFeedback(q, "two", "new"), true);
  assert.equal(mergeFeedback(q, "one", "new"), false);
  q.db.prepare("INSERT INTO controls VALUES('feedback:one','new')").run();
  assert.equal(mergeFeedback(q, "one", "new"), true);
  assert.equal(mergeFeedback(q, "one", "later"), false);
  receipt.run("one", "inline", 4, 23229242, "feedback");
  assert.equal(mergeFeedback(q, "one", "later"), true);
});
