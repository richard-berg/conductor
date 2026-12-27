import test from "node:test";
import assert from "node:assert/strict";
import { scenario } from "./scenario.ts";
import type { Task } from "../src/policy.ts";
import { onOutcome } from "../src/delivery.ts";
import { proposal, preview, evidence } from "../src/recovery-preview.ts";
import { inventory } from "../src/inventory.ts";

const task: Task = {
  id: "dashboard",
  project: "tactus",
  kind: "build",
  manual: true,
  paths: ["packages/db/src/bootstrap.ts"],
  priority: 1,
  base: "a".repeat(40),
  brief: { issue: 7, hash: "c".repeat(64) },
  objective: "private text",
};
const oid = "e".repeat(40),
  tree = "d".repeat(40);
function held(ctx: test.TestContext) {
  const s = scenario(ctx);
  s.q.add(task);
  onOutcome(s.q, task, "review", "changes", undefined, true);
  s.q.db.exec(
    "UPDATE jobs SET status='held';UPDATE deliveries SET stage='held',attempt=8",
  );
  return s;
}

function fixture(ctx: test.TestContext) {
  const s = held(ctx);
  s.q.db.exec("PRAGMA query_only=ON");
  const rows = inventory(s.q.db, s.root);
  assert.equal(rows.length, 1);
  return { ...rows[0]!, savedTree: tree, artifact: "sealed" };
}
const repository = { nameWithOwner: "richard-berg/tactus" };
const branch = "conductor/" + "a".repeat(24);
const p = {
  number: 33,
  state: "MERGED",
  isDraft: false,
  closedAt: "2026-01-02",
  mergedAt: "2026-01-02",
  author: { login: "richard-berg", __typename: "User", databaseId: 23229242 },
  repository,
  headRepository: repository,
  headRefName: branch,
  headRefOid: oid,
  baseRefName: "main",
  baseRefOid: task.base,
  mergeable: "MERGEABLE",
  commits: { nodes: [{ commit: { oid, tree: { oid: tree } } }] },
  mergeCommit: {
    oid,
    tree: { oid: tree },
    parents: { nodes: [{ oid: task.base }] },
  },
};
const issue = {
  number: 7,
  state: "CLOSED",
  title: "private",
  body: "private",
  labels: { totalCount: 0, nodes: [] },
  timelineItems: {
    pageInfo: { hasPreviousPage: false },
    nodes: [{ source: p }],
  },
};
test("manual squash requires one complete match on repository, sealed tree and parent", (ctx) => {
  const item = fixture(ctx);
  const result = preview(
    [item],
    () =>
      new Map([
        [item.root, evidence(item, oid, undefined, issue, "richard-berg")],
      ]),
  );
  assert.equal(result.rows[0]?.remote.pr, 33);
  assert.deepEqual(result.counts, { merged: 1 });
  assert.doesNotMatch(JSON.stringify(result), /private text/);
  for (const bad of [
    { ...item, base: oid },
    { ...item, savedTree: oid },
    { ...item, project: "conductor" },
  ]) {
    assert.equal(
      evidence(bad, oid, undefined, issue, "richard-berg").state,
      "issue closed",
    );
  }
  const duplicate = structuredClone(issue);
  duplicate.timelineItems.nodes.push({ source: p });
  assert.equal(
    evidence(item, oid, undefined, duplicate, "richard-berg").state,
    "issue closed",
  );
});
test("existing draft identity, closure, conflict and vetoes are independent", (ctx) => {
  const item = fixture(ctx);
  item.delivery = { ...item.delivery!, pr: 33, head: oid, tree, branch };
  const remote = (
    update:
      | Partial<typeof p>
      | {
          mergedAt: null;
          state: string;
          closedAt: string | null;
          mergeable: string;
        },
  ) => evidence(item, oid, { ...p, ...update }, undefined, "richard-berg");
  const closed = remote({
    state: "CLOSED",
    mergedAt: null,
    closedAt: p.closedAt,
    mergeable: "UNKNOWN",
  });
  assert.equal(proposal(item, closed).after, "closed");
  for (const reason of ["freeze", "paused", "ambiguous", "veto"])
    assert.equal(
      proposal({ ...item, restrictions: [reason] }, closed).after,
      "restricted",
    );
  assert.equal(remote({ headRefOid: tree }).state, "changed");
  assert.equal(remote({ baseRefName: "other" }).state, "changed");
  assert.equal(
    remote({
      state: "OPEN",
      closedAt: null,
      mergedAt: null,
      mergeable: "CONFLICTING",
    }).state,
    "conflict",
  );
  assert.equal(proposal(item).after, "unknown");
  assert.equal(
    proposal(item, { state: "no PR", inputs: "offline image check required" })
      .after,
    "prerequisite",
  );
  assert.equal(
    proposal({ ...item, scheduled: true }, closed).after,
    "scheduled",
  );
});
test("legacy rows, lost edits and a failed capture survive restart and preserve reviews", (ctx) => {
  const s = held(ctx);
  s.q.db
    .exec(`INSERT INTO panel_results VALUES('dashboard','dashboard','quality','changes','sensitive');
 INSERT INTO controls VALUES('partial:dashboard','{}');
 INSERT INTO jobs(id,project,status,priority,task) VALUES('legacy','retired','held',1,'{}')`);
  s.restart();
  s.q.db.exec("PRAGMA query_only=ON");
  const rows = inventory(s.q.db, s.root);
  assert.equal(rows.length, 2);
  const item = rows[0]!;
  assert.equal(item.attempts[0]?.review, "changes");
  assert.equal(item.artifact, "failed");
  assert.equal(
    proposal(
      { ...item, artifact: "paths only" },
      { state: "no PR", requirements: "revised" },
    ).after,
    "decision",
  );
  assert.equal(proposal(rows[1]!).after, "restricted");
  assert.doesNotMatch(JSON.stringify(rows), /sensitive/);
});
test("legacy audit drafts keep their PR outcome without becoming build work", (ctx) => {
  const item = fixture(ctx);
  item.role = "audit";
  item.delivery!.pr = 33;
  assert.equal(
    proposal(item, { state: "closed", pr: 33, at: 1000 }).after,
    "closed",
  );
  assert.equal(proposal(item, { state: "conflict" }).after, "investigate");
});
