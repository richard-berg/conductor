import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { scenario } from "./scenario.ts";
import { assignment, admit } from "../src/pilot.ts";
import { control, save, flow } from "../src/delivery.ts";
import { pilotObservationDue, reconcilePilot } from "../src/pilot-merge.ts";
import { inbox } from "../src/inbox.ts";
import { digest } from "../src/publisher.ts";
import { decision } from "../src/decision.ts";
import { operator } from "../src/identity.ts";

const base = "a".repeat(40),
  commit = "b".repeat(40),
  tree = "c".repeat(40),
  sha = "d".repeat(40);
const context = { release: "fixture", paused: false, delivery: true };
function fixture(t: TestContext) {
  const s = scenario(t);
  const task = assignment(
    {
      number: 7,
      title: "Dashboard",
      body: "Fix the heading",
      state: "OPEN",
      author: { login: "richard-berg" },
      lastEditedAt: null,
      editor: null,
      labels: { nodes: [], totalCount: 0 },
      assignees: { totalCount: 0 },
      closedByPullRequestsReferences: { totalCount: 0 },
    },
    base,
  );
  const id = task.id;
  admit(s.q, task, "operator");
  s.q.db.exec(
    "UPDATE jobs SET status='held',reason='Independent review blocked'",
  );
  const patch = "saved correction";
  s.q.db
    .prepare(
      "INSERT INTO deliveries(root,job,project,branch,stage,digest,attempt,updated) VALUES(?,?,'conductor','pilot','held',?,2,?)",
    )
    .run(id, id, digest(patch), s.now);
  save(s.q, "veto:" + id, "required");
  const repo = { full_name: "richard-berg/conductor", id: 1511736007 };
  const user = { id: operator, type: "User" };
  const saved = { commit, tree, patch };
  const pr = {
    number: 33,
    merged: true,
    state: "closed",
    user,
    merged_by: user,
    merged_at: new Date(s.now - 1).toISOString(),
    merge_commit_sha: sha,
    base: { repo, ref: "main", sha: base },
    head: { repo, ref: "operator", sha: commit },
  };
  const landed = { sha, tree: { sha: tree }, parents: [{ sha: base }] };
  const proof = { merge_base_commit: { sha } };
  const links = [{ number: 33 }];
  const responses: Record<string, unknown> = {
    ["commits/" + commit + "/pulls?per_page=100"]: links,
    "pulls/33": pr,
    ["git/commits/" + sha]: landed,
    ["compare/" + sha + "...main"]: proof,
  };
  const scan = (state = "CLOSED", onRead = () => {}) =>
    reconcilePilot(
      s.q,
      () => true,
      (path) => {
        onRead();
        assert.ok(Object.hasOwn(responses, path));
        return responses[path];
      },
      () => saved,
      () => state,
      s.now,
    );
  return { s, task, id, landed, proof, saved, links, pr, scan };
}
for (const style of ["squash", "merge"]) {
  test(
    "private #7 confirmed by exact operator #33 " +
      style +
      " keeps the prior review and charges",
    async (t) => {
      const { s, task, id, landed, scan } = fixture(t);
      if (style === "merge") landed.parents.push({ sha: commit });
      assert.equal(pilotObservationDue(s.q, s.now), true);
      scan();
      assert.equal(flow(s.q, task)?.stage, "merged");
      s.restart();
      assert.equal(pilotObservationDue(s.q, s.now), false);
      scan();
      const view = decision(s.q, id, context, s.now)!;
      assert.equal(view.retired, true);
      assert.equal(view.repairs.spent, 2);
      assert.equal(view.target.pr, null);
      assert.equal(control(s.q, "veto:" + id), "required");
      assert.equal(
        s.q.db.prepare("SELECT reason FROM jobs WHERE id=?").get(id)?.reason,
        "Independent review blocked",
      );
      assert.equal(
        s.q.db.prepare("SELECT count(*) n FROM revisions").get()?.n,
        0,
      );
      const row = (await inbox(s.q, context, s.now)).find((r) => r.id === id)!;
      assert.equal(row.category, "History");
      assert.equal(
        row.history.filter((h) => h.pr === 33 && h.head === commit).length,
        1,
      );
      assert.deepEqual(s.effects, []);
    },
  );
}
test("closed issue or ambiguous evidence only prompts inspection", async (t) => {
  const { s, task, id, proof, scan, links, pr, saved, landed } = fixture(t);
  const advance = () => s.advance(31 * 60000);
  scan("OPEN");
  assert.equal(flow(s.q, task)?.stage, "held");
  for (const change of [
    () => {
      links.push({ number: 42 });
    },
    () => {
      links.pop();
      pr.base.sha = sha;
    },
    () => {
      pr.base.sha = base;
      pr.head.sha = sha;
    },
    () => {
      pr.head.sha = commit;
      pr.head.repo.id++;
    },
    () => {
      pr.head.repo.id--;
      pr.merged_by.id++;
    },
    () => {
      pr.merged_by.id--;
      landed.tree.sha = commit;
    },
    () => {
      landed.tree.sha = tree;
      landed.parents[0]!.sha = commit;
    },
    () => {
      landed.parents[0]!.sha = base;
      proof.merge_base_commit.sha = base;
    },
    () => {
      proof.merge_base_commit.sha = sha;
      saved.patch = "other bytes";
    },
  ]) {
    advance();
    change();
    scan();
    assert.equal(flow(s.q, task)?.stage, "held");
    assert.equal(pilotObservationDue(s.q, s.now), false);
    const row = (await inbox(s.q, context, s.now)).find((r) => r.id === id)!;
    assert.match(JSON.stringify(row.evidence), /Closed pilot issue/);
    assert.equal(
      row.history.some((h) => h.pr === 33),
      false,
    );
  }
  assert.deepEqual(s.effects, []);
});
test("an assignment change during remote observation fences retirement", (t) => {
  const { s, task, id, scan } = fixture(t);
  scan("CLOSED", () => save(s.q, "assignment-pause:" + id, "paused"));
  assert.equal(flow(s.q, task)?.stage, "held");
  assert.equal(control(s.q, "pilot-merge:" + id), undefined);
});
