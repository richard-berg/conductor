import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { snapshots } from "../src/candidates.ts";
import { eligible, flow, onOutcome, save, target } from "../src/delivery.ts";
import {
  advanceDirectedDraft,
  registerDirectedReview,
  type DraftReceipt,
  type DraftHost,
} from "../src/directed-draft.ts";
import { operator } from "../src/identity.ts";
import { recordExport, rememberBuild } from "../src/inflight.ts";
import { admit, assignment } from "../src/pilot.ts";
import { digest, type Pull } from "../src/publisher.ts";
import { scenario } from "./scenario.ts";

function pilot(ctx: TestContext) {
  const s = scenario(ctx);
  const repo = s.repo();
  const base = repo.commit("dashboard");
  const issue = {
    number: 7,
    state: "OPEN",
    title: "Project status tables",
    body: "Keep both headings visible. Private report should never be copied.",
    author: { login: "richard-berg" },
    editor: null,
    lastEditedAt: null,
    labels: { nodes: [], totalCount: 0 },
    assignees: { totalCount: 0 },
    closedByPullRequestsReferences: { totalCount: 0 },
  };
  const t = assignment(issue, base);
  admit(s.q, t, "operator");
  s.q.db.exec("UPDATE jobs SET status='running',lane='premium-1'");
  rememberBuild(s.q, t);
  const file = t.create![0]!;
  mkdirSync(join(repo.cwd, "test"));
  writeFileSync(join(repo.cwd, file), "// heading regression\n");
  repo.git("add", file);
  const patch = repo.git("diff", "--cached", base) + "\n";
  const commit = snapshots(t, false, repo.cwd).save(patch);
  const tree = repo.git("rev-parse", commit + "^{tree}");
  recordExport(s.q, t, patch);
  const repository = "richard-berg/conductor";
  const receipt: DraftReceipt = {
    id: "approved-draft",
    repository,
    job: t.id,
    requirements: t.brief!.hash,
    base,
    commit,
    tree,
    patch: digest(patch),
    publishDraft: true,
    ci: true,
    copy: {
      title: "Keep dashboard headings visible",
      summary: "Render both project tables when help text is missing.",
      verification: "Ran the dashboard regression and local checks.",
    },
  };
  const meter = {
    owner: "premium-1",
    at: s.now,
    windows: [
      {
        windowDurationMins: 10080,
        usedPercent: 5,
        resetsAt: s.now / 1000 + 500000,
      },
    ],
  };
  s.q.connect("premium-1", meter, s.now);
  const claim = () => s.q.claim("premium-1", meter, s.now);
  const finish = (permission?: DraftReceipt) =>
    s.q.finish(
      t,
      "premium-1",
      "review",
      "verified",
      1,
      meter,
      undefined,
      s.now,
      () => registerDirectedReview(s.q, t, patch, permission),
    );
  let pull: Pull | undefined;
  const head = "b".repeat(40);
  const host: DraftHost = {
    current: () => receipt,
    repo: repo.cwd,
    detail: () => issue,
    openPulls: () =>
      pull
        ? [
            {
              number: pull.number,
              headRefName: pull.head.ref,
              title: pull.title,
              body: pull.body,
            },
          ]
        : [],
    trustedTip: () => base,
    publisherApp: () => ({ appId: 1, installationId: 2, slug: "publisher" }),
    guards: () => {},
    reviewContext: () => "verified",
    api<T>(path: string, method = "GET", body?: unknown): T {
      assert.equal(s.q.db.isTransaction, false);
      if (path === "user") return { id: operator } as T;
      if (method === "POST") {
        assert.equal(claim(), undefined);
        s.effect(path, body);
        if (path === "git/refs") return {} as T;
        if (path === "graphql")
          return {
            data: {
              createCommitOnBranch: {
                commit: { oid: head, tree: { oid: tree } },
              },
            },
          } as T;
        if (path === "pulls") {
          const p = body as {
            title: string;
            body: string;
            head: string;
            base: string;
            draft: boolean;
          };
          const repo = { full_name: repository };
          pull = {
            ...p,
            number: 33,
            state: "open",
            merged: false,
            user: { login: "publisher[bot]" },
            base: { repo, ref: p.base, sha: base },
            head: { repo, ref: p.head, sha: head },
            labels: [],
            assignees: [],
            comments: 0,
            review_comments: 0,
            mergeable: true,
            mergeable_state: "clean",
          };
          return pull as T;
        }
      }
      if (path.startsWith("pulls?")) return (pull ? [pull] : []) as T;
      if (path === "pulls/33") return pull as T;
      if (path === "git/commits/" + head) return { tree: { sha: tree } } as T;
      if (path === "pulls/33/reviews") {
        assert.equal(claim(), undefined);
        return [] as T;
      }
      throw Error("Unexpected GitHub call " + path);
    },
  };
  return {
    s,
    t,
    finish,
    claim,
    receipt,
    host,
    head,
    issue,
    get pull() {
      return pull!;
    },
    advance: () => advanceDirectedDraft(s.q, t.id, host),
  };
}

test("#7 stays private across duplicate events and restart without a trusted draft receipt", (ctx) => {
  const x = pilot(ctx);
  x.finish();
  x.advance();
  x.s.restart();
  // Even a later positive lookup cannot upgrade private work.
  x.advance();
  assert.equal(flow(x.s.q, x.t)?.stage, "review");
  assert.ok(x.claim()?.specialist);
  assert.deepEqual(x.s.effects, []);
});

test("#7 confirms one linked managed draft before specialist dispatch and stops there", (ctx) => {
  const x = pilot(ctx);
  x.finish(x.receipt);
  assert.equal(x.claim(), undefined);
  x.s.restart();
  // A duplicate submission wins during read-only preflight. The stale
  // contender must lose its reservation without sending any more writes.
  const original = x.host.openPulls;
  x.host.openPulls = () => {
    x.host.openPulls = original;
    x.advance();
    return [];
  };
  assert.throws(x.advance, /reservation changed/);
  x.s.restart();
  x.advance();
  const q = x.s.q;
  const f = flow(q, x.t)!;
  assert.equal(f.stage, "review");
  assert.equal(f.head, x.head);
  assert.equal(f.pr, 33);
  assert.equal(f.tree, x.receipt.tree);
  assert.equal(target(q, x.t, f).reference, 7);
  assert.equal(x.pull.draft, true);
  assert.match(x.pull.body, /Related to #7$/);
  assert.doesNotMatch(
    JSON.stringify(x.s.effects),
    /Private report|approved-draft/,
  );
  assert.deepEqual(
    x.s.effects.map((e) => e.kind),
    ["git/refs", "graphql", "pulls"],
  );
  assert.equal(q.db.prepare("SELECT count(*) n FROM revisions").get()?.n, 1);
  assert.ok(x.claim()?.specialist);
  assert.ok(!eligible(q, x.t, f));
  onOutcome(
    q,
    { ...x.t, kind: "review", parent: x.t.id, id: x.t.id + "-review" },
    "ready",
    "",
    { verdict: "approve", disposition: "manual-pr", report: "approved" },
    true,
  );
  assert.equal(flow(q, x.t)?.stage, "local");
});

function lostReply(ctx: TestContext) {
  const x = pilot(ctx);
  x.finish(x.receipt);
  const api = x.host.api;
  x.host.api = <T>(path: string, method?: string, body?: unknown) => {
    const result = api<T>(path, method, body);
    if (path === "pulls") throw Error("lost response");
    return result;
  };
  assert.throws(x.advance, /lost response/);
  x.s.restart();
  return x;
}

test("lost draft response reconciles only the supervisor App's acknowledged head", (ctx) => {
  const x = lostReply(ctx);
  x.pull.user.login = "richard-berg";
  assert.throws(x.advance, /ownership/);
  assert.equal(x.claim(), undefined);
  x.pull.user.login = "publisher[bot]";
  x.pull.head.sha = "e".repeat(40);
  assert.throws(x.advance, /ownership/);
  assert.equal(x.claim(), undefined);
  x.pull.head.sha = x.head;
  x.advance();
  assert.equal(flow(x.s.q, x.t)?.pr, 33);
  assert.ok(x.claim()?.specialist);
  assert.equal(x.s.effects.length, 3);
});

test("a competing reference after a lost reply keeps specialists blocked across restart", (ctx) => {
  const x = lostReply(ctx);
  const own = x.host.openPulls;
  for (const other of [
    { number: 34, headRefName: "other" },
    { number: 34, headRefName: x.pull.head.ref },
    { number: x.pull.number, headRefName: "other" },
  ]) {
    x.host.openPulls = (project) => [
      ...own(project),
      { ...other, title: "Another fix", body: "Refs #7" },
    ];
    assert.throws(x.advance, /Competing/);
    assert.equal(x.claim(), undefined);
    assert.equal(flow(x.s.q, x.t)?.pr, null);
  }
  x.s.restart();
  x.host.openPulls = own;
  x.advance();
  assert.equal(flow(x.s.q, x.t)?.pr, 33);
  assert.ok(x.claim()?.specialist);
  assert.equal(x.s.effects.length, 3);
});

test("fresh publication rechecks the issue after confirming the draft", (ctx) => {
  const x = pilot(ctx);
  x.finish(x.receipt);
  x.host.detail = () =>
    x.pull ? { ...x.issue, body: "Revised scope" } : x.issue;
  assert.throws(x.advance, /issue changed/);
  assert.equal(x.claim(), undefined);
  assert.equal(x.s.effects.length, 3);
});

test("an incomplete grant, stale candidate or untrusted task cannot authorize #7", (ctx) => {
  const x = pilot(ctx);
  for (const stale of [
    { ci: false },
    { publishDraft: false },
    { requirements: "changed" },
    { patch: "changed" },
    { job: "other" },
  ]) {
    assert.throws(
      () => x.finish({ ...x.receipt, ...stale } as DraftReceipt),
      /permission/,
    );
    assert.equal(flow(x.s.q, x.t), undefined);
  }
  assert.throws(
    () =>
      x.s.q.tx(() =>
        registerDirectedReview(x.s.q, { ...x.t, publish: true }, "self-grant"),
      ),
    /local pilot/,
  );
  x.receipt.commit = "c".repeat(40);
  x.finish(x.receipt);
  assert.throws(x.advance, /candidate changed/);
  assert.deepEqual(x.s.effects, []);
});

test("trusted preflight and current permissions fence publication", (ctx) => {
  const x = pilot(ctx);
  x.finish(x.receipt);
  const clean = { ...x.host };
  x.host.current = () => undefined;
  assert.throws(x.advance, /permission/);
  x.host.current = clean.current;
  x.host.publisherApp = () => undefined;
  assert.throws(x.advance, /identity/);
  x.host.publisherApp = clean.publisherApp;
  x.host.guards = () => {
    throw Error("GitHub protection drift");
  };
  assert.throws(x.advance, /protection drift/);
  x.host.guards = clean.guards;
  x.host.openPulls = () => [
    { title: "Another fix", body: "Refs #7", headRefName: "other" },
  ];
  assert.throws(x.advance, /Competing/);
  x.host.openPulls = clean.openPulls;
  x.host.trustedTip = () => "d".repeat(40);
  assert.throws(x.advance, /Main advanced/);
  x.s.q.db.exec("INSERT INTO paused_projects VALUES('conductor')");
  assert.throws(x.advance, /paused/);
  x.s.q.db.exec("DELETE FROM paused_projects");
  save(x.s.q, "veto:" + x.t.id, "stop");
  x.s.restart();
  assert.throws(x.advance, /veto/);
  assert.equal(x.claim(), undefined);
  assert.deepEqual(x.s.effects, []);
});

test("interruption before a confirmed commit never retries a branch write", (ctx) => {
  const x = pilot(ctx);
  x.finish(x.receipt);
  const api = x.host.api;
  x.host.api = <T>(path: string, method?: string, body?: unknown) => {
    const result = api<T>(path, method, body);
    if (path === "git/refs") save(x.s.q, "freeze:" + x.t.id, "paused");
    return result;
  };
  assert.throws(x.advance, /freeze/);
  x.s.restart();
  x.s.q.db.prepare("DELETE FROM controls WHERE name=?").run("freeze:" + x.t.id);
  assert.throws(x.advance, /Unconfirmed branch/);
  assert.equal(x.claim(), undefined);
  assert.deepEqual(
    x.s.effects.map((e) => e.kind),
    ["git/refs"],
  );
});
