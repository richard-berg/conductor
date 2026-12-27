import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { scenario } from "./scenario.ts";
import { admit, assignment } from "../src/pilot.ts";
import {
  admitDraft,
  checkDraftReplay,
  directedReceipt,
  draftAuthority,
  duplicateDraft,
  previewDirected,
  runDraft,
  verifiedDraft,
} from "../src/live-draft.ts";
import {
  advanceDirectedDraft,
  registerDirectedReview,
  type DraftHost,
} from "../src/directed-draft.ts";
import { control, flow, save, eligible, repair } from "../src/delivery.ts";
import { pinPilot, pilotKey } from "../src/pilot-scope.ts";
import { compatibleBase } from "../src/intake.ts";
import { operator } from "../src/identity.ts";
import { rememberBuild, recordExport, staleBuild } from "../src/inflight.ts";
import { refreshed, recordReplayExport } from "../src/reconcile.ts";
import { digest, type Pull } from "../src/publisher.ts";
import type { Task } from "../src/policy.ts";
import { history, reviewPin, storeInput } from "../src/review-history.ts";
import { resolvePanel } from "../src/quality.ts";
import { decision } from "../src/decision.ts";
import { inbox } from "../src/inbox.ts";
import { spec } from "../src/registry.ts";

const issue = {
  number: 7,
  state: "OPEN",
  title: "Restore dashboard headings",
  body: "Restore column headings. Private evidence stays local.",
  author: { login: "richard-berg" },
  editor: null,
  lastEditedAt: null,
  labels: { nodes: [], totalCount: 0 },
  assignees: { totalCount: 0 },
  closedByPullRequestsReferences: { totalCount: 0 },
};
const app = { appId: 1, installationId: 2, slug: "publisher" };
const base = "a".repeat(40),
  tip = "d".repeat(40);
const options = { cleanReplay: true, stopForReview: true };
const selection = {
  ...options,
  preview: previewDirected(issue, base, app, options).preview,
};
const oid = (text: string) => digest(text).slice(0, 40);
const tree = (t: Task, patch: string) => oid(t.base + patch);
const file = "test/dashboard-issue-7.test.ts";
const patch = "diff --git a/" + file + " b/" + file + "\n+heading\n";
const repaired = patch + "+regression\n";

// The queue and review protocol are real. The only backing store for
// snapshots, reconstructed trees and the remote is this synthetic fixture.
function replay(ctx: TestContext, authorized = true) {
  const s = scenario(ctx);
  const t = assignment(issue, base);
  const admitOnce = () =>
    admitDraft(s.q, issue, base, app, () => true, selection);
  if (authorized) t.id = admitOnce();
  else admit(s.q, t, "operator");
  const saved = new Map<
    string,
    { commit: string; tree: string; patch: string }
  >();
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
  const snapshot = (task: Task) => saved.get(task.id)!;
  function verify(task: Task, bytes: string) {
    saved.set(task.id, {
      commit: oid(task.id + bytes),
      tree: tree(task, bytes),
      patch: bytes,
    });
    if (authorized)
      verifiedDraft(s.q, task, bytes, undefined, () => snapshot(task));
    else registerDirectedReview(s.q, task, bytes);
  }
  function finish(task: Task, bytes: string) {
    assert.equal(claim()?.id, task.id);
    rememberBuild(s.q, task);
    recordExport(s.q, task, bytes);
    s.q.finish(
      task,
      "premium-1",
      "review",
      "verified",
      1,
      meter,
      undefined,
      s.now,
      () => verify(task, bytes),
    );
  }
  let main = base,
    head = "",
    pull: Pull | undefined;
  const commits = new Map<
    string,
    { tree: { sha: string }; parents: { sha: string }[] }
  >();
  const repo = { id: 1511736007, full_name: "richard-berg/conductor" };
  let lose = "";
  const reviews: unknown[] = [];
  let checkHead = "";
  function host(task: Task): DraftHost {
    return {
      ...draftAuthority(s.q, task, () => true),
      repo: "unused",
      snapshot,
      reconstruct: (task, bytes) => ({
        tree: tree(task, bytes),
        additions: [
          { path: file, contents: Buffer.from(bytes).toString("base64") },
        ],
      }),
      publisherApp: () => app,
      guards: () => {},
      trustedTip: () => main,
      detail: () => issue,
      reviewContext: () => "verified",
      openPulls: () =>
        pull
          ? [
              {
                number: 33,
                headRefName: pull.head.ref,
                title: pull.title,
                body: pull.body,
              },
            ]
          : [],
      api<T>(path: string, method = "GET", body?: unknown): T {
        assert.equal(s.q.db.isTransaction, false);
        if (method === "GET") {
          if (path === "user") return { id: operator } as T;
          if (path.startsWith("git/ref/heads/"))
            return { object: { sha: head } } as T;
          if (path === "pulls/33") return pull as T;
          if (path.startsWith("pulls?")) return [pull] as T;
          if (path.startsWith("git/commits/"))
            return commits.get(path.slice(12)) as T;
          if (path.includes("/files?")) return [{ filename: file }] as T;
          if (path.includes("/check-runs?")) {
            const check_runs = spec("conductor").checks.map((name, id) => ({
              name,
              id,
              head_sha: checkHead || head,
              app: { id: 15368 },
              status: "completed",
              conclusion: "success",
            }));
            return { total_count: check_runs.length, check_runs } as T;
          }
          if (path.includes("/reviews?")) return reviews as T;
          if (/\/(comments|reviews)\?/.test(path)) return [] as T;
          throw Error("Unexpected read " + path);
        }
        s.effect(path, body);
        if (path === "git/refs") {
          assert.equal(head, "");
          head = (body as { sha: string }).sha;
          return {} as T;
        }
        if (path === "graphql") {
          const { expectedHeadOid } = (
            body as { variables: { input: { expectedHeadOid: string } } }
          ).variables.input;
          assert.equal(expectedHeadOid, head);
          head = oid("remote" + task.id);
          commits.set(head, {
            tree: { sha: snapshot(task).tree },
            parents: [{ sha: expectedHeadOid }],
          });
          if (pull) pull.head.sha = head;
          return {
            data: {
              createCommitOnBranch: {
                commit: { oid: head, tree: { oid: snapshot(task).tree } },
              },
            },
          } as T;
        }
        if (path === "pulls") {
          assert.equal(pull, undefined);
          const p = body as {
            head: string;
            base: string;
            title: string;
            body: string;
            draft: boolean;
          };
          pull = {
            ...p,
            number: 33,
            state: "open",
            merged: false,
            user: { type: "Bot", login: "publisher[bot]" },
            base: { repo, ref: p.base, sha: main },
            head: { repo, ref: p.head, sha: head },
            labels: [],
            assignees: [],
            comments: 0,
            review_comments: 0,
            mergeable: true,
            mergeable_state: "clean",
          };
        } else if (path === "pulls/33/update-branch") {
          assert.equal(method, "PUT");
          assert.deepEqual(body, { expected_head_sha: head });
          const prior = head;
          head = oid("sync" + main);
          pull!.head.sha = head;
          commits.set(head, {
            tree: { sha: tree(task, patch) },
            parents: [{ sha: prior }, { sha: main }],
          });
        } else throw Error("Unexpected write " + path);
        if (lose === path) {
          lose = "";
          throw Error("Lost confirmation");
        }
        return pull as T;
      },
    };
  }
  const advance = (task = t) => advanceDirectedDraft(s.q, task.id, host(task));
  function reviewRound(subject: Task, round = 0) {
    const q = s.q;
    for (const r of q.db
      .prepare("SELECT task FROM jobs WHERE json_extract(task,'$.subject')=?")
      .all(subject.id)) {
      const audit: Task = JSON.parse(String(r.task));
      const fix = audit.specialist === "architecture";
      const finding = {
        id: round ? "sorted-headings" : "headings",
        kind: "acceptance",
        severity: "major",
        scope: "assignment",
        evidence: round
          ? "Sorting removes the remaining heading."
          : "Reload removes the heading on the second table.",
        impact: "The table becomes ambiguous.",
        resolution: "Keep headings on refresh.",
      } as const;
      q.recordLocal(audit, "reviewed");
      storeInput(q, subject, audit, {
        verdict: fix ? "changes" : "complete",
        disposition: fix ? "repair" : "operator",
        review: {
          findings: fix ? [finding] : [],
          resolved:
            fix && round
              ? [
                  {
                    id: "headings",
                    evidence: "The original reload now preserves the heading.",
                  },
                ]
              : [],
        },
      });
      q.db
        .prepare("INSERT INTO panel_results VALUES(?,?,?,?,?)")
        .run(
          audit.id,
          subject.id,
          audit.specialist!,
          fix ? "repair" : "complete",
          fix ? finding.evidence : "No issues.",
        );
      resolvePanel(q, subject.id);
    }
  }
  function panel() {
    const q = s.q;
    reviewRound(t);
    const f = flow(q, t)!;
    assert.equal(f.stage, "repair");
    if (authorized) advance();
    else repair(q, t, f, f.feedback!, patch);
    const task: Task = JSON.parse(
      String(
        q.db
          .prepare(
            "SELECT task FROM jobs WHERE status='queued' AND json_extract(task,'$.kind')='build'",
          )
          .get()?.task,
      ),
    );
    finish(task, repaired);
    return task;
  }
  async function refresh(task: Task, bytes: string) {
    const q = s.q;
    assert.equal(flow(q, task)?.stage, "refresh");
    compatibleBase(
      task,
      main,
      (_, sha) => sha + "\tREADME.md\0",
      () => "same",
    );
    const next = refreshed(task, main);
    q.db.exec("UPDATE deliveries SET stage='replaying'");
    await q.reverify(
      next.id,
      async () => {
        assert.throws(
          () => recordReplayExport(q, next, bytes + "changed", bytes),
          /patch changed/,
        );
        recordReplayExport(q, next, bytes, bytes);
      },
      () => verify(next, bytes),
      () => {
        if (authorized) checkDraftReplay(q, task);
        pinPilot(q, task, next);
        q.add(next, task.id);
        q.db
          .prepare(
            "UPDATE jobs SET status='held' WHERE id=? OR json_extract(task,'$.parent')=? OR json_extract(task,'$.subject')=? OR id=?",
          )
          .run(task.id, task.id, task.id, next.id);
        q.db
          .prepare("INSERT INTO integrations VALUES(?,?,?,'replay')")
          .run(next.id, task.id, digest(bytes));
        q.db
          .prepare(
            "UPDATE deliveries SET job=?,stage='repairing',digest=NULL WHERE job=?",
          )
          .run(next.id, task.id);
        rememberBuild(q, next);
      },
    );
    return next;
  }
  return {
    s,
    t,
    host,
    claim,
    admitOnce,
    finish,
    advance,
    panel,
    reviewRound,
    refresh,
    reviews,
    check(sha: string) {
      checkHead = sha;
    },
    move(sha = tip) {
      main = sha;
      if (pull) pull.base.sha = main;
    },
    lose(path: string) {
      lose = path;
    },
    get pull() {
      return pull!;
    },
    get commit() {
      return commits.get(head)!;
    },
  };
}

test("directed preview binds public copy, publisher, replay and stop without starting work", (ctx) => {
  const { q } = scenario(ctx);
  const local = previewDirected(issue, base);
  assert.equal(local.start, true);
  for (const key of [
    "publishDraft",
    "ci",
    "ready",
    "merge",
    "release",
    "stopForReview",
  ] as const)
    assert.equal(local[key], false);
  const plan = previewDirected(issue, base, app, options);
  assert.ok(
    plan.publishDraft && plan.ci && plan.stopForReview && plan.cleanReplay,
  );
  assert.ok(!plan.ready && !plan.merge && !plan.release);
  assert.throws(
    () =>
      admitDraft(
        q,
        { ...issue, title: "Changed public title" },
        base,
        app,
        () => true,
        selection,
      ),
    /preview changed/,
  );
  assert.throws(
    () =>
      admitDraft(q, issue, base, app, () => true, {
        ...selection,
        stopForReview: false,
      }),
    /preview changed/,
  );
  assert.throws(
    () =>
      admitDraft(
        q,
        issue,
        base,
        { ...app, installationId: 7 },
        () => true,
        selection,
      ),
    /preview changed/,
  );
  assert.equal(q.db.prepare("SELECT count(*) n FROM jobs").get()?.n, 0);
});

test("#7 private repair, duplicate delivery and restart never reach the publisher", (ctx) => {
  const x = replay(ctx, false);
  x.finish(x.t, patch);
  x.advance();
  const build = x.panel();
  x.s.restart();
  x.advance(build);
  assert.equal(flow(x.s.q, build)?.stage, "review");
  assert.equal(flow(x.s.q, build)?.pr, null);
  assert.equal(x.claim()?.subject, build.id);
  assert.throws(x.admitOnce, /private assignment/);
  assert.deepEqual(x.s.effects, []);
});

test("#7 one authorized draft across repair, unrelated main, uncertain writes, pause, duplicates and veto", async (ctx) => {
  const x = replay(ctx);
  const { s, t } = x;
  const receipt = directedReceipt(s.q, t.id)!;
  assert.equal(receipt.stage, "queued");
  assert.equal(x.host(t).current(t.id), undefined);
  assert.equal(x.host(t).correction(t.id), undefined);
  assert.equal(x.admitOnce(), t.id);
  x.finish(t, patch);
  assert.equal(x.claim(), undefined);
  x.lose("pulls");
  runDraft(s.q, t, x.host(t));
  assert.equal(flow(s.q, t)?.stage, "publishing");
  save(s.q, "freeze:" + t.id, "pause");
  s.restart();
  runDraft(s.q, t, x.host(t));
  assert.equal(x.claim(), undefined);
  s.q.db.prepare("DELETE FROM controls WHERE name=?").run("freeze:" + t.id);
  x.advance();
  x.advance();
  const branch = x.pull.head.ref;
  assert.match(x.pull.body, /Related to #7$/);
  const build = x.panel();
  x.move();
  x.advance(build);
  const next = await x.refresh(build, repaired);
  assert.equal(x.claim(), undefined);
  x.lose("pulls/33/update-branch");
  runDraft(s.q, next, x.host(next));
  assert.equal(flow(s.q, next)?.stage, "sync");
  s.restart();
  x.advance(next);
  assert.equal(flow(s.q, next)?.stage, "draft");
  assert.equal(x.claim(), undefined);
  x.advance(next);
  x.advance(next);
  const f = flow(s.q, next)!;
  assert.equal(f.stage, "review");
  assert.equal(f.attempt, 1);
  assert.equal(f.pr, 33);
  assert.equal(f.branch, branch);
  assert.equal(f.head, x.pull.head.sha);
  assert.equal(f.tree, tree(next, repaired));
  assert.ok(!eligible(s.q, next, f));
  assert.equal(history(s.q, t.id).length, 1);
  assert.notEqual(
    history(s.q, t.id)[0]!.pin.revision,
    reviewPin(s.q, next).revision,
  );
  assert.equal(directedReceipt(s.q, t.id)?.receipt, receipt.receipt);
  assert.equal(directedReceipt(s.q, t.id)?.stopForReview, true);
  assert.equal(x.claim()?.subject, next.id);
  save(s.q, "veto:" + t.id, "operator");
  s.restart();
  assert.equal(x.claim(), undefined);
  assert.ok(directedReceipt(s.q, t.id)?.restrictions.includes("veto"));
  assert.deepEqual(
    s.effects.map((e) => e.kind),
    ["git/refs", "graphql", "pulls", "pulls/33/update-branch", "graphql"],
  );
  assert.doesNotMatch(
    JSON.stringify(s.effects),
    /Private evidence|Reload removes|receipt/,
  );
});

test("published replay confirms only the exact parents and tree before a fresh panel", async (ctx) => {
  const x = replay(ctx);
  x.finish(x.t, patch);
  x.advance();
  x.move();
  assert.ok(
    staleBuild(
      x.s.q,
      { ...x.t, id: x.t.id + "-review", kind: "review", parent: x.t.id },
      "",
    ),
  );
  const next = await x.refresh(x.t, patch);
  x.advance(next);
  const parents = x.commit.parents;
  x.commit.parents = [{ sha: base }, { sha: tip }];
  assert.throws(() => x.advance(next), /does not match/);
  x.commit.parents = parents;
  x.advance(next);
  assert.equal(x.claim(), undefined);
  x.advance(next);
  assert.equal(x.claim()?.subject, next.id);
  assert.equal(x.s.effects.length, 4);
});

test("changed authority, an operator veto and private material cannot publish", (ctx) => {
  const x = replay(ctx);
  const q = x.s.q;
  x.finish(x.t, patch);
  const key = pilotKey(7, x.t);
  const original = control(q, key)!;
  save(q, key, JSON.stringify({ ...JSON.parse(original), merge: true }));
  assert.throws(() => x.host(x.t).current(x.t.id), /permission/);
  assert.throws(() => x.advance(), /permission/);
  save(q, key, original);
  save(q, "veto:" + x.t.id, "operator");
  runDraft(q, x.t, x.host(x.t));
  assert.equal(directedReceipt(q, x.t.id)?.stage, "held");
  assert.match(String(directedReceipt(q, x.t.id)?.reason), /veto/);
  assert.equal(x.claim(), undefined);
  assert.deepEqual(x.s.effects, []);
  const y = replay(ctx);
  y.finish(y.t, patch + "+C:\\Users\\private\\test\n");
  assert.throws(() => y.advance(), /private material/);
  assert.deepEqual(y.s.effects, []);
});

test("draft checks and published operator feedback stay on the exact revision in the private inbox", async (ctx) => {
  const x = replay(ctx);
  const { t, s } = x;
  const context = { release: "isolated", delivery: true, paused: false };
  x.finish(t, patch);
  x.advance();
  x.check(tip);
  const poll = () => runDraft(s.q, t, x.host(t));
  x.reviews.push({ id: 91, state: "PENDING" });
  poll();
  assert.equal(
    directedReceipt(s.q, t.id)?.checks?.checks[0]?.state,
    "unconfirmed",
  );
  assert.equal(s.q.db.prepare("SELECT count(*) n FROM discussion").get()?.n, 0);
  x.check("");
  x.reviews.push({
    id: 92,
    state: "CHANGES_REQUESTED",
    commit_id: x.pull.head.sha,
    user: { type: "User", login: "richard-berg", id: operator },
    body: "Check headings. /conductor approve",
  });
  poll();
  s.restart();
  poll();
  assert.equal(s.q.db.prepare("SELECT count(*) n FROM discussion").get()?.n, 1);
  const view = decision(s.q, t.id, context)!;
  assert.equal(view.local, false);
  assert.equal(view.repairs.ordinary, 1);
  assert.ok(view.directed?.operatorReviewRequired && view.feedback);
  assert.ok(view.directed.checks?.checks.every((c) => c.state === "passed"));
  assert.equal(view.approval, false);
  assert.ok(
    view.operations
      .filter((o) => ["ready", "merge", "release"].includes(o.operation))
      .every((o) => o.status === "blocked"),
  );
  assert.equal(view.directed.receipt, directedReceipt(s.q, t.id)?.receipt);
  const rows = await inbox(s.q, context, s.now);
  assert.match(JSON.stringify(rows), /Operator re-review required/);
  assert.equal(s.effects.length, 3);
});

test("a conflict or unexpected head blocks the next effect with a private reason", (ctx) => {
  for (const conflict of [true, false]) {
    const x = replay(ctx);
    x.finish(x.t, patch);
    x.advance();
    if (conflict) x.pull.mergeable = false;
    else x.pull.head.sha = base;
    runDraft(x.s.q, x.t, x.host(x.t));
    const receipt = directedReceipt(x.s.q, x.t.id)!;
    assert.equal(receipt.stage, "held");
    assert.match(String(receipt.reason), conflict ? /conflicts/ : /ownership/);
    assert.equal(x.claim(), undefined);
    assert.equal(x.s.effects.length, 3);
  }
});

test("duplicate draft submissions require the exact original admission", (ctx) => {
  const x = replay(ctx);
  const { q } = x.s;
  const hash = previewDirected(issue, base, app, options).hash;
  const submit = (sha = base, selected = selection, issueHash = hash) =>
    duplicateDraft(q, issue, sha, issueHash, app, selected);
  assert.equal(submit()?.assignment, x.t.id);
  assert.throws(
    () => submit(base, { ...selection, preview: "0".repeat(64) }),
    /preview changed/,
  );
  assert.throws(
    () => submit(base, selection, "0".repeat(64)),
    /preview changed/,
  );
  assert.throws(
    () =>
      submit(tip, {
        ...options,
        preview: previewDirected(issue, tip, app, options).preview,
      }),
    /assignment changed/,
  );
  for (const changed of [
    { ...options, cleanReplay: false },
    { ...options, stopForReview: false },
  ]) {
    assert.throws(
      () =>
        submit(base, {
          ...changed,
          preview: previewDirected(issue, base, app, changed).preview,
        }),
      /assignment changed/,
    );
  }
  assert.equal(q.db.prepare("SELECT count(*) n FROM jobs").get()?.n, 1);
  assert.deepEqual(x.s.effects, []);
});

test("main movement invalidates green checks even when the draft head stays fixed", (ctx) => {
  const x = replay(ctx);
  const { s, t } = x;
  x.finish(t, patch);
  x.advance();
  runDraft(s.q, t, x.host(t));
  const before = directedReceipt(s.q, t.id)!;
  assert.equal(before.checks?.checks[0]?.state, "passed");
  x.move();
  runDraft(s.q, t, x.host(t));
  s.restart();
  const after = directedReceipt(s.q, t.id)!;
  assert.equal(after.head, before.head);
  assert.equal(after.checks, null);
  assert.equal(control(s.q, "directed-ci:" + t.id), undefined);
  assert.equal(s.effects.length, 3);
});

test("a tip change while reading checks cannot refresh stale evidence", (ctx) => {
  const x = replay(ctx);
  x.finish(x.t, patch);
  x.advance();
  runDraft(x.s.q, x.t, x.host(x.t));
  const host = x.host(x.t);
  const read = host.api;
  host.api = <T>(path: string, method?: string, body?: unknown) => {
    const response = read<T>(path, method, body);
    if (path.includes("/check-runs?")) x.move();
    return response;
  };
  runDraft(x.s.q, x.t, host);
  assert.equal(directedReceipt(x.s.q, x.t.id)?.checks, null);
  assert.equal(x.s.effects.length, 3);
});

test("a lost synchronization response is reconciled against its pinned parents before replaying a second main advance", async (ctx) => {
  for (const correction of [false, true]) {
    const x = replay(ctx);
    const { s, t } = x;
    x.finish(t, patch);
    x.advance();
    const branch = x.pull.head.ref;
    const task = correction ? x.panel() : t;
    const bytes = correction ? repaired : patch;
    x.move();
    if (correction) x.advance(task);
    else
      assert.ok(
        staleBuild(
          s.q,
          { ...t, id: t.id + "-review", kind: "review", parent: t.id },
          "",
        ),
      );
    const first = await x.refresh(task, bytes);
    x.lose("pulls/33/update-branch");
    runDraft(s.q, first, x.host(first));
    assert.equal(flow(s.q, first)?.stage, "sync");
    const intermediate = x.pull.head.sha;
    const secondBase = "e".repeat(40);
    x.move(secondBase);
    s.restart();
    runDraft(s.q, first, x.host(first));
    assert.equal(control(s.q, "directed-sync:" + first.id), intermediate);
    assert.equal(x.claim(), undefined);
    runDraft(s.q, first, x.host(first));
    assert.equal(flow(s.q, first)?.stage, "refresh");
    assert.equal(flow(s.q, first)?.head, intermediate);
    assert.equal(control(s.q, "ambiguous:" + first.id), undefined);
    assert.equal(
      s.effects.filter((e) => e.kind === "pulls/33/update-branch").length,
      1,
    );
    assert.equal(s.effects.filter((e) => e.kind === "graphql").length, 1);
    const second = await x.refresh(first, bytes);
    assert.equal(second.base, secondBase);
    x.advance(second);
    assert.equal(x.commit.parents[0]?.sha, intermediate);
    assert.equal(x.commit.parents[1]?.sha, secondBase);
    x.advance(second);
    assert.equal(x.claim(), undefined);
    x.advance(second);
    const final = flow(s.q, second)!;
    assert.equal(final.stage, "review");
    assert.equal(final.tree, tree(second, bytes));
    assert.equal(final.head, x.pull.head.sha);
    assert.equal(final.branch, branch);
    assert.equal(final.pr, 33);
    assert.equal(final.attempt, correction ? 1 : 0);
    assert.equal(s.effects.filter((e) => e.kind === "pulls").length, 1);
    assert.equal(
      s.effects.filter((e) => e.kind === "pulls/33/update-branch").length,
      2,
    );
    assert.equal(
      s.effects.filter((e) => e.kind === "graphql").length,
      correction ? 2 : 1,
    );
    assert.equal(x.claim()?.subject, second.id);
  }
});

test("#41 check-only observation of green CI cannot promote a draft or replenish its correction", (ctx) => {
  const x = replay(ctx);
  const { s, t } = x;
  x.finish(t, patch);
  x.advance();
  const initial = directedReceipt(s.q, t.id)!;
  const build = x.panel();
  x.advance(build);
  const head = x.pull.head.sha;
  assert.notEqual(head, initial.head);
  const writes = s.effects.length;
  for (let i = 0; i < 2; i++) {
    s.restart();
    runDraft(s.q, build, x.host(build));
    const receipt = directedReceipt(s.q, t.id)!;
    assert.equal(receipt.receipt, initial.receipt);
    assert.equal(receipt.spent, 1);
    assert.equal(receipt.permissions.repairs, 1);
    assert.equal(receipt.checks?.head, head);
    assert.equal(receipt.checks?.base, base);
    assert.ok(receipt.checks?.checks.length);
    assert.ok(receipt.checks.checks.every((check) => check.state === "passed"));
    for (const permission of ["ready", "merge", "release"] as const)
      assert.equal(receipt.permissions[permission], false);
    assert.equal(receipt.stage, "review");
    assert.equal(control(s.q, "approved:" + t.id), undefined);
    assert.equal(x.pull.draft, true);
    assert.equal(x.pull.head.sha, head);
    assert.ok(!eligible(s.q, build, flow(s.q, build)!));
    assert.equal(s.effects.length, writes);
  }
  x.reviewRound(build, 1);
  assert.equal(history(s.q, t.id).at(-1)?.pin.head, head);
  assert.equal(x.host(build).correction(build.id), undefined);
  runDraft(s.q, build, x.host(build));
  s.restart();
  runDraft(s.q, build, x.host(build));
  const final = directedReceipt(s.q, t.id)!;
  assert.equal(final.spent, 1);
  assert.equal(final.permissions.repairs, 1);
  assert.equal(final.head, head);
  assert.equal(final.pr, 33);
  assert.equal(
    s.q.db
      .prepare(
        "SELECT count(*) n FROM jobs WHERE status='queued' AND json_extract(task,'$.kind')='build'",
      )
      .get()?.n,
    0,
  );
  assert.equal(s.effects.length, writes);
  assert.equal(s.effects.filter((e) => e.kind === "pulls").length, 1);
  assert.equal(s.effects.filter((e) => e.kind === "graphql").length, 2);
});

test("#41 private check-only completion cannot obtain a draft receipt or publish on restart", (ctx) => {
  const x = replay(ctx, false);
  x.finish(x.t, patch);
  const original = flow(x.s.q, x.t)!;
  const pin = reviewPin(x.s.q, x.t);
  for (let i = 0; i < 2; i++) {
    x.s.restart();
    runDraft(x.s.q, x.t, x.host(x.t));
    assert.equal(directedReceipt(x.s.q, x.t.id), undefined);
    assert.equal(x.host(x.t).current(x.t.id), undefined);
    assert.equal(x.host(x.t).correction(x.t.id), undefined);
    assert.equal(control(x.s.q, "directed-ci:" + x.t.id), undefined);
    assert.equal(control(x.s.q, "approved:" + x.t.id), undefined);
    assert.deepEqual(reviewPin(x.s.q, x.t), pin);
    assert.deepEqual(flow(x.s.q, x.t), original);
    assert.throws(x.admitOnce, /private assignment/);
    assert.deepEqual(x.s.effects, []);
  }
  assert.equal(x.claim()?.subject, x.t.id);
});
