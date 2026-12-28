import test from "node:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { migrate } from "../src/upgrade.ts";
import { snapshots } from "../src/candidates.ts";
import {
  previewReplacement,
  requestReplacement,
  pendingReplacement,
} from "../src/replacement.ts";
import { prerequisiteWait } from "../src/intake.ts";
import assert from "node:assert/strict";
import { scenario } from "./scenario.ts";
import type { Task } from "../src/policy.ts";
import { onOutcome } from "../src/delivery.ts";
import { proposal, preview, evidence } from "../src/recovery-preview.ts";
import { inventory, type Item } from "../src/inventory.ts";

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
const repository = { nameWithOwner: "tactus-project/tactus" };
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

test("mixed upgrade reconciles only verified outcomes and keeps independent work running", async (ctx) => {
  const s = scenario(ctx);
  const { git } = s.repo();
  const dir = join(s.root, "repos", "tactus.git");
  git("init", "-q", "-b", "main", dir);
  const local = (...args: string[]) => git("-C", dir, ...args);
  local("config", "core.autocrlf", "false");
  const pkg = "packages/store/package.json";
  mkdirSync(join(dir, "packages", "store"), { recursive: true });
  writeFileSync(
    join(dir, pkg),
    JSON.stringify({ dependencies: { "@aws-sdk/client-s3": "1.0.0" } }),
  );
  writeFileSync(
    join(dir, "pnpm-lock.yaml"),
    "importers:\n  packages/store:\n    dependencies:\n      '@aws-sdk/client-s3':\n        specifier: 1.0.0\n        version: 1.0.0\n",
  );
  local("add", pkg, "pnpm-lock.yaml");
  local("commit", "-qm", "approved dependencies");
  const base = local("rev-parse", "HEAD");
  writeFileSync(join(dir, "page.ts"), "export const page = 2;\n");
  local("add", "page.ts");
  local("commit", "-qm", "dashboard change");
  const tip = local("rev-parse", "HEAD");
  const savedTree = local("rev-parse", "HEAD^{tree}");
  const reviewed = local(
    "commit-tree",
    savedTree,
    "-p",
    base,
    "-m",
    "saved dashboard candidate",
  );
  assert.notEqual(reviewed, tip);
  local("read-tree", base);
  writeFileSync(join(dir, "other.ts"), "export const other = true;\n");
  local("add", "other.ts");
  const stale = local(
    "commit-tree",
    local("write-tree"),
    "-p",
    base,
    "-m",
    "independent edit",
  );
  const project = task.project;
  for (const id of [
    "dashboard",
    "stale",
    "closed",
    "changed",
    "conflict",
    "rejected",
    "uncertain",
  ]) {
    const build = {
      ...task,
      id,
      base,
      ...(id === "stale" ? { brief: { issue: 8, hash: "c".repeat(64) } } : {}),
    };
    const saved = snapshots(build, false, dir);
    if (id === "dashboard" || id === "stale")
      local("update-ref", saved.ref, id === "stale" ? stale : reviewed);
    s.q.add(build);
    onOutcome(
      s.q,
      build,
      "review",
      id === "dashboard" || id === "stale" ? saved.read() : "draft",
      undefined,
      true,
    );
  }
  const body = (n: number) =>
    n === 150
      ? "Requires package @aws-sdk/client-s3 in packages/store"
      : n === 122
        ? "- [ ] Homelab benchmark deferred to #272"
        : "Revised criteria";
  const board = (n: number): Task => ({
    id: "board-tactus-" + n,
    project,
    issue: n,
    base,
    kind: "build",
    work: "issue",
    paths: [],
    boardDigest: "b".repeat(64),
    priority: 1,
    objective:
      "Untrusted requirements follow.\n" + JSON.stringify({ body: body(n) }),
  });
  for (const n of [150, 122, 151]) s.q.add(board(n));
  const lost = join(s.root, "runs", board(151).id);
  mkdirSync(lost, { recursive: true });
  writeFileSync(
    join(lost, "answer.json"),
    JSON.stringify({ verdict: "blocked", edits: ["missing.ts"] }),
  );
  s.q.db
    .exec(`UPDATE jobs SET status='held',reason='Worker reported a blocker. See result.md';
 UPDATE deliveries SET stage='held',attempt=8;
 UPDATE deliveries SET pr=33+rowid,head='${oid}',tree='${tree}' WHERE job NOT IN ('dashboard','stale');
 INSERT INTO controls VALUES('rejected:rejected','explicit'),('ambiguous:uncertain','pending');
 INSERT INTO panel_results VALUES ('reviewer','dashboard','quality','repair','private review')`);
  const read = (rows: Item[]) =>
    new Map(
      rows.map((row) => {
        const draft = row.delivery?.pr
          ? {
              ...p,
              headRefName: row.delivery.branch,
              number: row.delivery.pr,
              mergedAt: null,
              state: "CLOSED",
              ...(["changed", "conflict"].includes(row.job)
                ? {
                    state: "OPEN",
                    isDraft: true,
                    closedAt: null,
                    mergeable: "CONFLICTING",
                  }
                : {}),
              headRefOid: row.job === "changed" ? tree : oid,
            }
          : undefined;
        const source = {
          ...p,
          mergeCommit: {
            oid: tip,
            tree: { oid: savedTree },
            parents: { nodes: [{ oid: base }] },
          },
        };
        const current =
          row.job === "dashboard"
            ? {
                ...issue,
                timelineItems: { ...issue.timelineItems, nodes: [{ source }] },
              }
            : {
                ...issue,
                state: "OPEN",
                number: row.issue!,
                body: body(row.issue!),
              };
        return [
          row.root,
          evidence(
            row,
            tip,
            draft,
            current,
            "richard-berg",
            Date.now(),
            s.root,
          ),
        ];
      }),
    );
  const report = () => preview(inventory(s.q.db, s.root, project), read);
  const sdk = board(150);
  const revision = report().rows.find((r) => r.issue === 150)!.remote.revision!;
  const live = {
    plan: () => ({ ...sdk, boardDigest: revision, base: tip }),
    current: () => {},
    partial: () => ({ state: "empty" as const }),
    image: () =>
      prerequisiteWait(
        sdk,
        (path) =>
          [pkg, "pnpm-lock.yaml"].includes(path)
            ? readFileSync(join(dir, path), "utf8")
            : undefined,
        () => false,
      ) ?? "eligible",
  };
  const plan = previewReplacement(s.q, sdk.id, live);
  assert.match(plan.wait, /offline/);
  requestReplacement(
    s.q,
    sdk.id,
    plan.receipt,
    Date.now() + 600000,
    false,
    live,
  );
  s.restart();
  const writes = () => s.q.db.prepare("SELECT total_changes() n").get()!.n;
  const before = writes();
  s.q.db.exec("PRAGMA query_only=ON");
  const first = report();
  assert.deepEqual(report(), first);
  assert.equal(writes(), before);
  s.q.db.exec("PRAGMA query_only=OFF");
  const row = (id: string) => first.rows.find((r) => r.job === id)!;
  assert.equal(first.examined, 10);
  assert.equal(row("dashboard").after, "merged");
  assert.equal(row("closed").after, "closed");
  assert.equal(row("changed").remote.state, "changed");
  assert.equal(row("conflict").remote.state, "conflict");
  assert.equal(row("rejected").after, "restricted");
  assert.equal(row("uncertain").after, "restricted");
  assert.equal(row("stale").artifact, "sealed");
  assert.notEqual(row("stale").base, row("stale").remote.tip);
  assert.equal(row("dashboard").remote.pr, 33);
  assert.equal(row("dashboard").remote.sha, tip);
  assert.equal(row("stale").after, "decision");
  assert.equal(row(board(151).id).artifact, "paths only");
  assert.equal(row(sdk.id).after, "recheck");
  assert.equal(row(board(122).id).remote.inputs, "no declared wait");
  assert.equal(row(board(122).id).remote.deferredBenchmark, 272);
  assert.equal(row(board(122).id).after, "decision");
  const apply = () =>
    migrate(
      s.q,
      s.root,
      "selected",
      project,
      first.token,
      5,
      () => true,
      read,
      () => true,
      (q, active, _, now, id, receipt) =>
        pendingReplacement(q, active, live, now, id, receipt),
    );
  const result = apply();
  assert.equal(result.scheduled, 0);
  assert.equal(result.skipped, 1);
  assert.deepEqual(result.coverage, {
    before: 10,
    remaining: 8,
    retired: 2,
    external: 0,
    unaccounted: 0,
    added: 0,
  });
  s.restart();
  assert.deepEqual(apply(), result);
  const remaining = report();
  assert.equal(remaining.examined, 8);
  assert.equal(
    remaining.rows.find((r) => r.job === sdk.id)?.owner,
    "image maintainer",
  );
  assert.equal(
    s.q.db.prepare("SELECT report FROM panel_results").get()?.report,
    "private review",
  );
  assert.equal(
    s.q.db.prepare("SELECT sum(attempt) n FROM deliveries").get()?.n,
    56,
  );
  assert.equal(
    s.q.db.prepare("SELECT count(*) n FROM jobs WHERE status='held'").get()?.n,
    10,
  );
  assert.equal(local("rev-parse", "HEAD"), tip);
  const unrelated = board(152);
  s.q.add(unrelated);
  s.reply(unrelated.id, "held");
  await s.workers(1);
  assert.deepEqual(
    s.effects.map((e) => (e.value as { id: string }).id),
    [unrelated.id],
  );
});
