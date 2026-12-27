import test from "node:test";
import assert from "node:assert/strict";
import { record, tracked } from "../src/discussion.ts";
import { entry, integrate, mergeFeedback } from "../src/integration.ts";
import type { Endpoint } from "../src/publisher.ts";
import { scenario } from "./scenario.ts";
import { managedCandidate, managedIncident } from "./managed-incident.ts";
test("two green heads require fresh combined CI, strict protection and exactly one write across a crash", (t) =>
  managedIncident(scenario(t)));
test("an acknowledged squash outside the target stays reserved until ancestry is confirmed", (t) =>
  managedIncident(scenario(t), "acknowledged"));

test("managed submission checks late discussion and retains operator feedback across heads", (t) => {
  const s = scenario(t);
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
    /Unprocessed GitHub feedback/,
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
