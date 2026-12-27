import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { snapshots } from "../src/candidates.ts";
import {
  eligible,
  flow,
  onOutcome,
  repair,
  save,
  target,
} from "../src/delivery.ts";
import { holdDeclinedCommand } from "../src/command-hold.ts";
import { CommandDeclined } from "../src/host.ts";
import { finishReview, resolvePanel } from "../src/quality.ts";
import {
  finalPlan,
  history,
  reviewPin,
  storeInput,
} from "../src/review-history.ts";
import type { Task } from "../src/policy.ts";
import {
  advanceDirectedDraft,
  registerDirectedReview,
  type DraftReceipt,
  type DraftHost,
} from "../src/directed-draft.ts";
import { deferInfrastructure } from "../src/preflight.ts";
import { reverifySaved } from "../src/recovery.ts";
import { repin } from "../src/intake.ts";
import { operator } from "../src/identity.ts";
import { recordExport, rememberBuild } from "../src/inflight.ts";
import { admit, assignment } from "../src/pilot.ts";
import { digest, type Pull } from "../src/publisher.ts";
import { scenario } from "./scenario.ts";

import {
  admitDraft,
  verifiedDraft,
  draftAuthority,
} from "../src/live-draft.ts";
function pilot(ctx: TestContext, live = false) {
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
  if (live)
    t.id = admitDraft(
      s.q,
      issue,
      base,
      { appId: 1, installationId: 2, slug: "publisher" },
      () => true,
    );
  else admit(s.q, t, "operator");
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
    publisher: { appId: 1, installationId: 2, slug: "publisher" },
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
      () =>
        live
          ? verifiedDraft(s.q, t, patch, repo.cwd)
          : registerDirectedReview(s.q, t, patch, permission),
    );
  let pull: Pull | undefined;
  const head = "b".repeat(40);
  const revised = "c".repeat(40);
  const secondRevision = "d".repeat(40);
  const trees = new Map([[head, tree]]);
  let update: DraftReceipt | undefined;
  const feedback = "The dashboard loses its heading after a refresh.";
  const correction = {
    id: "approved-correction",
    job: t.id,
    head,
    feedback: digest("architecture review: " + feedback),
    repair: true as const,
  };
  const host: DraftHost = {
    current: (id) => (id === t.id ? receipt : update),
    correction: () => correction,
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
    publisherApp: () => ({ ...receipt.publisher }),
    guards: () => {},
    reviewContext: () => "verified",
    api<T>(path: string, method = "GET", body?: unknown): T {
      assert.equal(s.q.db.isTransaction, false);
      if (path === "user") return { id: operator } as T;
      if (path.startsWith("git/ref/heads/"))
        return { object: { sha: head } } as T;
      if (method === "POST") {
        assert.equal(claim(), undefined);
        s.effect(path, body);
        if (path === "git/refs") return {} as T;
        if (path === "graphql") {
          const input = (
            body as { variables: { input: { expectedHeadOid: string } } }
          ).variables.input;
          assert.equal(input.expectedHeadOid, pull?.head.sha ?? base);
          const oid = pull
            ? pull.head.sha === head
              ? revised
              : secondRevision
            : head;
          if (pull) {
            assert.ok(!trees.has(oid));
            trees.set(oid, update!.tree);
            pull.head.sha = oid;
          }
          return {
            data: {
              createCommitOnBranch: {
                commit: {
                  oid,
                  tree: { oid: pull ? update!.tree : tree },
                },
              },
            },
          } as T;
        }
        if (path === "pulls") {
          const p = body as {
            title: string;
            body: string;
            head: string;
            base: string;
            draft: boolean;
          };
          const repo = { full_name: repository, id: 1511736007 };
          pull = {
            ...p,
            number: 33,
            state: "open",
            merged: false,
            user: { login: "publisher[bot]", type: "Bot" },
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
      if (path.startsWith("git/commits/") && trees.has(path.slice(12)))
        return { tree: { sha: trees.get(path.slice(12))! } } as T;
      if (path === "pulls/33/files?per_page=100")
        return [{ filename: file }] as T;
      if (/^(issues|pulls)\/33\/(comments|reviews)\?per_page=100$/.test(path))
        return [] as T;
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
    meter,
    revised,
    secondRevision,
    correction,
    repo,
    patch,
    requestRepair(
      source: "legacy" | "panel" | "review" = "panel",
      subject = t,
      round = 0,
    ) {
      const q = s.q;
      const finding = {
        id: round ? "heading-refresh-" + round : "heading-refresh",
        kind: "acceptance",
        severity: "major",
        scope: "assignment",
        evidence: round
          ? "The second heading disappears after sorting and refreshing."
          : feedback,
        impact: "The operator cannot identify the active table.",
        resolution: "Keep both headings visible after a refresh.",
      } as const;
      for (const row of q.db
        .prepare("SELECT task FROM jobs WHERE json_extract(task,'$.subject')=?")
        .all(subject.id)) {
        const audit: Task = JSON.parse(String(row.task));
        const fix = source !== "review" && audit.specialist === "architecture";
        q.recordLocal(audit, "scripted reviewer");
        if (source !== "legacy")
          storeInput(q, subject, audit, {
            verdict: fix ? "changes" : "complete",
            disposition: fix ? "repair" : "operator",
            review: {
              findings: fix ? [finding] : [],
              resolved:
                fix && round
                  ? [
                      {
                        id: "heading-refresh",
                        evidence:
                          "The original refresh now preserves the first heading.",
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
            fix ? finding.evidence : "No issues detected.",
          );
        resolvePanel(q, subject.id);
      }
      if (source === "review") {
        const reviewer = claim()!;
        assert.equal(reviewer.kind, "review");
        const answer = {
          verdict: "changes",
          disposition: "repair",
          report: feedback,
          review: { findings: [finding], resolved: [] },
        };
        const plan = finalPlan(q, reviewer, answer);
        q.finish(
          reviewer,
          "premium-1",
          plan.status,
          "scripted reviewer",
          1,
          meter,
          undefined,
          s.now,
          () => {
            assert.equal(finishReview(q, reviewer, answer, plan), false);
            onOutcome(q, reviewer, plan.status, "", answer, true);
          },
        );
        correction.feedback = digest(feedback);
      }
      assert.equal(flow(q, subject)?.stage, "repair");
    },
    verify(
      build: Task,
      publish = true,
      previous: NonNullable<DraftReceipt["previous"]> = {
        job: t.id,
        pr: 33,
        head,
        correction: correction.id,
      },
    ) {
      rememberBuild(s.q, build);
      writeFileSync(
        join(repo.cwd, file),
        previous.job === t.id
          ? "// heading regression after refresh\n"
          : "// heading regression after refresh\n// retain second heading after sorting\n",
      );
      repo.git("add", file);
      const bytes = repo.git("diff", "--cached", base) + "\n";
      const commit = snapshots(build, false, repo.cwd).save(bytes);
      recordExport(s.q, build, bytes);
      update = {
        ...receipt,
        id: "approved-update",
        job: build.id,
        commit,
        tree: repo.git("rev-parse", commit + "^{tree}"),
        patch: digest(bytes),
        previous,
      };
      s.q.finish(
        build,
        "premium-1",
        "review",
        "verified",
        1,
        meter,
        undefined,
        s.now,
        () =>
          live
            ? verifiedDraft(s.q, build, bytes, repo.cwd)
            : registerDirectedReview(
                s.q,
                build,
                bytes,
                publish ? update : undefined,
              ),
      );
      return update;
    },
    head,
    issue,
    get pull() {
      return pull!;
    },
    advance: (id = t.id) =>
      advanceDirectedDraft(
        s.q,
        id,
        live
          ? { ...host, ...draftAuthority(s.q, { ...t, id }, () => true) }
          : host,
      ),
  };
}

test("operator draft uses only the fresh grant and exact verified revisions across restart", (ctx) => {
  const x = pilot(ctx, true);
  const app = x.receipt.publisher;
  assert.equal(
    admitDraft(x.s.q, x.issue, x.t.base, app, () => true),
    x.t.id,
  );
  assert.throws(
    () =>
      admitDraft(
        x.s.q,
        { ...x.issue, body: "revised" },
        x.t.base,
        app,
        () => true,
      ),
    /changed/,
  );
  assert.throws(
    () => admitDraft(x.s.q, x.issue, x.t.base, app, () => false),
    /unavailable/,
  );
  x.finish();
  assert.equal(x.claim(), undefined);
  assert.equal(
    draftAuthority(x.s.q, x.t, () => false).current(x.t.id),
    undefined,
  );
  x.s.restart();
  x.advance();
  assert.equal(x.pull.draft, true);
  assert.equal(x.pull.body.includes("Private report"), false);
  x.requestRepair();
  x.advance();
  const next = x.claim()!;
  x.verify(next);
  x.s.restart();
  x.advance(next.id);
  const f = flow(x.s.q, next)!;
  assert.equal(f.pr, 33);
  assert.equal(f.head, x.revised);
  assert.equal(f.stage, "review");
  assert.equal(!!eligible(x.s.q, next, f), false);
  assert.equal(
    draftAuthority(x.s.q, next, () => true).correction(next.id),
    undefined,
  );
});
test("a private worker cannot become a draft by reusing the issue", (ctx) => {
  const x = pilot(ctx);
  assert.throws(
    () => admitDraft(x.s.q, x.issue, x.t.base, x.receipt.publisher, () => true),
    /private assignment/,
  );
  assert.throws(
    () => verifiedDraft(x.s.q, x.t, x.patch, x.repo.cwd),
    /permission/,
  );
  x.finish();
  assert.equal(flow(x.s.q, x.t)?.stage, "review");
});
test("a directed assignment cannot become a private retry or skip its draft on recovery", async (ctx) => {
  const x = pilot(ctx, true);
  assert.equal(
    deferInfrastructure(x.s.q, x.t, "Command failed: docker run"),
    false,
  );
  assert.throws(() => repin(x.s.q, x.t, "e".repeat(40)), /authorized base/);
  await assert.rejects(
    reverifySaved(x.s.q, x.t.id, () => true),
    /draft review/,
  );
  x.finish();
  const api = x.host.api;
  x.host.api = <T>(path: string, method?: string, body?: unknown) =>
    path.startsWith("git/ref/heads/")
      ? ({ object: { sha: "e".repeat(40) } } as T)
      : api<T>(path, method, body);
  assert.throws(() => x.advance(), /branch changed/);
  assert.equal(x.pull, undefined);
});
function repairing(ctx: TestContext) {
  const x = pilot(ctx);
  x.finish(x.receipt);
  x.advance();
  x.requestRepair();
  x.advance();
  x.s.restart();
  x.advance();
  const build = x.claim();
  assert.equal(build?.kind, "build");
  assert.equal(flow(x.s.q, build!)?.attempt, 1);
  return { ...x, build: build!, revise: () => x.advance(build!.id) };
}

test("#7 updates the original draft before fresh independent review", (ctx) => {
  const x = repairing(ctx);
  const update = x.verify(x.build);
  assert.equal(x.claim(), undefined);
  x.s.restart();
  x.revise();
  x.revise();
  const f = flow(x.s.q, x.build)!;
  assert.equal(f.stage, "review");
  assert.equal(f.head, x.revised);
  assert.equal(f.pr, 33);
  assert.equal(f.tree, update.tree);
  assert.equal(f.attempt, 1);
  assert.equal(
    x.s.q.db
      .prepare("SELECT count(*) n FROM revisions WHERE root=? AND pr=33")
      .get(x.t.id)?.n,
    2,
  );
  const previous = history(x.s.q, x.t.id)[0]!.pin;
  const current = reviewPin(x.s.q, x.build);
  assert.equal(previous.head, x.head);
  assert.equal(current.head, x.revised);
  assert.equal(current.patch, update.patch);
  assert.notEqual(current.revision, previous.revision);
  assert.equal(x.claim()?.subject, x.build.id);
  assert.ok(!eligible(x.s.q, x.build, f));
  assert.deepEqual(
    x.s.effects.map((e) => e.kind),
    ["git/refs", "graphql", "pulls", "graphql"],
  );
  assert.doesNotMatch(
    JSON.stringify(x.s.effects),
    /approved-update|after a refresh|Private report/,
  );
});

test("private #7 repair keeps its independent review and cannot opt into publication", (ctx) => {
  const x = pilot(ctx);
  x.finish();
  x.requestRepair();
  x.advance();
  const f = flow(x.s.q, x.t)!;
  repair(x.s.q, x.t, f, f.feedback!, x.patch);
  const build = x.claim()!;
  assert.throws(() => x.verify(build), /same-draft/);
  x.verify(build, false);
  x.s.restart();
  x.advance(build.id);
  assert.equal(flow(x.s.q, build)?.pr, null);
  assert.equal(x.claim()?.subject, build.id);
  assert.deepEqual(x.s.effects, []);
});

test("a draft grant alone, changed findings or revoked permission cannot spend a repair", (ctx) => {
  const x = pilot(ctx);
  x.finish(x.receipt);
  x.advance();
  x.requestRepair();
  x.host.correction = () => undefined;
  assert.throws(x.advance, /correction permission/);
  x.host.correction = () => ({ ...x.correction, feedback: "other" });
  assert.throws(x.advance, /correction permission/);
  x.host.correction = () => (x.s.q.db.isTransaction ? undefined : x.correction);
  assert.throws(x.advance, /permission changed/);
  x.host.correction = () => x.correction;
  x.host.trustedTip = () => "d".repeat(40);
  assert.throws(x.advance, /Main advanced/);
  x.host.trustedTip = () => x.t.base;
  x.pull.head.sha = "e".repeat(40);
  assert.throws(x.advance, /ownership/);
  x.pull.head.sha = x.head;
  save(x.s.q, "veto:" + x.t.id, "stop");
  x.s.restart();
  assert.throws(x.advance, /veto/);
  assert.equal(flow(x.s.q, x.t)?.attempt, 0);
  assert.equal(x.claim(), undefined);
  assert.equal(x.s.effects.length, 3);
});

test("legacy panel results cannot authorize a directed draft repair without a structured decision", (ctx) => {
  const x = pilot(ctx);
  x.finish(x.receipt);
  x.advance();
  x.requestRepair("legacy");
  x.s.restart();
  assert.deepEqual(history(x.s.q, x.t.id), []);
  assert.throws(x.advance, /specialist decision/);
  assert.equal(flow(x.s.q, x.t)?.attempt, 0);
  assert.equal(x.claim(), undefined);
  assert.equal(x.s.effects.length, 3);
});

test("a final review correction needs the matching completed panel and reviewer", (ctx) => {
  const x = pilot(ctx);
  x.finish(x.receipt);
  x.advance();
  x.requestRepair("review");
  const q = x.s.q;
  const key = "review-round:" + x.t.id + ":" + x.t.id + ":review";
  const round = history(q, x.t.id).at(-1)!;
  save(
    q,
    key,
    JSON.stringify({
      ...round,
      inputs: [{ ...round.inputs[0], job: "other-review" }],
    }),
  );
  assert.throws(x.advance, /final review evidence/);
  assert.equal(flow(q, x.t)?.attempt, 0);
  save(q, key, JSON.stringify(round));
  x.s.restart();
  x.advance();
  const build = x.claim()!;
  assert.equal(build.kind, "build");
  assert.equal(flow(x.s.q, build)?.attempt, 1);
  assert.equal(x.s.effects.length, 3);
});

test("repair reservation rechecks the current decision and every specialist input", (ctx) => {
  const x = pilot(ctx);
  x.finish(x.receipt);
  x.advance();
  x.requestRepair();
  const q = x.s.q;
  const round = history(q, x.t.id)[0]!;
  const key = "review-round:" + x.t.id + ":" + x.t.id + ":panel";
  save(
    q,
    key,
    JSON.stringify({ ...round, pin: { ...round.pin, head: "f".repeat(40) } }),
  );
  assert.throws(x.advance, /Stale review revision/);
  save(
    q,
    key,
    JSON.stringify({
      ...round,
      decision: { ...round.decision, action: "held" },
    }),
  );
  assert.throws(x.advance, /repair decision/);
  save(q, key, JSON.stringify(round));
  const api = x.host.api;
  x.host.api = <T>(path: string, method?: string, body?: unknown) => {
    if (path.startsWith("pulls/33/reviews"))
      q.db
        .prepare("DELETE FROM controls WHERE name=?")
        .run("review-input:" + round.inputs[1]!.job);
    return api<T>(path, method, body);
  };
  assert.throws(x.advance, /specialist evidence/);
  assert.equal(flow(q, x.t)?.attempt, 0);
  assert.equal(x.claim(), undefined);
  assert.equal(x.s.effects.length, 3);
});

test("main moving during the final discussion read prevents reservation and publication", (ctx) => {
  const x = repairing(ctx);
  const update = x.verify(x.build);
  const api = x.host.api;
  let filesRead = false;
  let moved = false;
  x.host.api = <T>(path: string, method?: string, body?: unknown) => {
    if (path.startsWith("pulls/33/files")) filesRead = true;
    if (filesRead && path.startsWith("pulls/33/reviews")) moved = true;
    return api<T>(path, method, body);
  };
  x.host.trustedTip = () => (moved ? "d".repeat(40) : x.t.base);
  assert.throws(x.revise, /Main advanced/);
  assert.ok(moved);
  assert.equal(x.s.effects.length, 3);
  assert.equal(x.pull.head.sha, x.head);
  const f = flow(x.s.q, x.build)!;
  assert.equal(f.stage, "draft");
  assert.equal(f.attempt, 1);
  assert.equal(f.digest, update.patch);
  assert.equal(x.claim(), undefined);
});

test("an unrelated main change after verification preserves the repair without updating the draft", (ctx) => {
  const x = repairing(ctx);
  const update = x.verify(x.build);
  const tip = x.repo.commit("unrelated guidance", x.t.base);
  x.host.trustedTip = () => tip;
  assert.throws(x.revise, /Main advanced/);
  x.s.restart();
  assert.throws(x.revise, /Main advanced/);
  const f = flow(x.s.q, x.build)!;
  assert.equal(f.head, x.head);
  assert.equal(f.attempt, 1);
  assert.equal(f.digest, update.patch);
  assert.equal(
    snapshots(x.build, false, x.repo.cwd).inspect().commit,
    update.commit,
  );
  assert.equal(x.claim(), undefined);
  assert.equal(x.s.effects.length, 3);
});

test("a declined repair command stays held across duplicate events and restart", (ctx) => {
  const x = repairing(ctx);
  holdDeclinedCommand(
    x.s.q,
    x.build,
    "premium-1",
    x.meter,
    new CommandDeclined(1),
  );
  x.s.restart();
  x.advance();
  x.revise();
  const f = flow(x.s.q, x.build)!;
  assert.equal(f.stage, "held");
  assert.equal(f.attempt, 1);
  assert.equal(x.claim(), undefined);
  assert.equal(x.s.effects.length, 3);
});

test("repair needs fresh draft and CI permission and the pinned App and repository", (ctx) => {
  const x = repairing(ctx);
  const update = x.verify(x.build);
  const original = { ...x.host };
  x.host.current = () => x.receipt;
  assert.throws(x.revise, /permission/);
  x.host.current = () => ({ ...update, ci: false }) as unknown as DraftReceipt;
  assert.throws(x.revise, /permission/);
  x.host.current = original.current;
  x.host.publisherApp = () => ({ ...x.receipt.publisher, installationId: 3 });
  assert.throws(x.revise, /identity/);
  x.host.publisherApp = original.publisherApp;
  x.pull.head.repo.id = 3;
  assert.throws(x.revise, /identity/);
  x.pull.head.repo.id = 1511736007;
  x.pull.user.login = "other[bot]";
  assert.throws(x.revise, /ownership/);
  x.pull.user.login = "publisher[bot]";
  x.pull.draft = false;
  assert.throws(x.revise, /ownership/);
  assert.equal(x.claim(), undefined);
  assert.equal(x.s.effects.length, 3);
});

test("new operator feedback during preflight and a persisted feedback hold fence the repair", (ctx) => {
  const x = repairing(ctx);
  x.verify(x.build);
  const api = x.host.api;
  let submitted = false;
  x.host.api = <T>(path: string, method?: string, body?: unknown) => {
    if (path.startsWith("pulls/33/files")) submitted = true;
    if (submitted && path.startsWith("pulls/33/reviews"))
      return [
        {
          id: 47,
          user: { login: "richard-berg", id: operator, type: "User" },
          state: "CHANGES_REQUESTED",
          commit_id: x.head,
          body: "Check both headings.",
        },
      ] as T;
    return api<T>(path, method, body);
  };
  assert.throws(x.revise, /feedback/);
  assert.equal(x.s.effects.length, 3);
  save(x.s.q, "feedback:" + x.t.id, x.head);
  x.s.restart();
  x.host.api = api;
  assert.throws(x.revise, /feedback/);
  assert.equal(x.claim(), undefined);
  assert.equal(flow(x.s.q, x.build)?.attempt, 1);
  assert.equal(x.s.effects.length, 3);
});

test("lost confirmation reconciles the acknowledged repair once after a pause and restart", (ctx) => {
  const x = repairing(ctx);
  x.verify(x.build);
  const api = x.host.api;
  x.host.api = <T>(path: string, method?: string, body?: unknown) => {
    if (path === "pulls/33" && x.pull.head.sha === x.revised)
      throw Error("lost confirmation");
    return api<T>(path, method, body);
  };
  assert.throws(x.revise, /lost confirmation/);
  assert.equal(flow(x.s.q, x.build)?.stage, "publishing");
  save(x.s.q, "freeze:" + x.t.id, "pause");
  x.s.restart();
  x.host.api = api;
  assert.throws(x.revise, /freeze/);
  x.s.q.db.prepare("DELETE FROM controls WHERE name=?").run("freeze:" + x.t.id);
  x.pull.head.sha = "e".repeat(40);
  assert.throws(x.revise, /ownership/);
  assert.equal(x.claim(), undefined);
  x.pull.head.sha = x.revised;
  x.revise();
  x.revise();
  assert.equal(flow(x.s.q, x.build)?.head, x.revised);
  assert.equal(x.claim()?.subject, x.build.id);
  assert.equal(x.s.effects.length, 4);
});

test("a lost commit response cannot adopt a matching tree or repeat the mutation", (ctx) => {
  const x = repairing(ctx);
  x.verify(x.build);
  const api = x.host.api;
  x.host.api = <T>(path: string, method?: string, body?: unknown) => {
    const response = api<T>(path, method, body);
    if (path === "graphql") throw Error("lost commit response");
    return response;
  };
  assert.throws(x.revise, /lost commit response/);
  x.s.restart();
  assert.throws(x.revise, /Unconfirmed branch/);
  assert.equal(x.claim(), undefined);
  assert.equal(flow(x.s.q, x.build)?.head, x.head);
  assert.equal(x.s.effects.length, 4);
});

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

test("#7 two separately authorized corrections preserve one draft and three exact revisions", (ctx) => {
  // Exercise the lower-level receipt protocol. The live dashboard admission
  // still allows only one correction and cannot issue the second receipt.
  const x = repairing(ctx);
  const first = x.verify(x.build);
  x.revise();
  const branch = x.pull.head.ref;
  assert.equal(x.pull.head.sha, x.revised);
  x.requestRepair("panel", x.build, 1);
  const reviewed = flow(x.s.q, x.build)!;
  assert.equal(reviewed.attempt, 1);
  assert.equal(reviewed.digest, first.patch);
  assert.equal(history(x.s.q, x.t.id).at(-1)?.pin.head, x.revised);
  assert.throws(x.revise, /correction permission/);
  assert.equal(x.claim(), undefined);
  const second = {
    id: "independent-second-correction",
    job: x.build.id,
    head: x.revised,
    feedback: digest(reviewed.feedback!),
    repair: true as const,
  };
  x.host.correction = (job) => (job === second.job ? second : undefined);
  x.s.restart();
  x.revise();
  x.revise();
  const writer = x.claim()!;
  assert.equal(writer.kind, "build");
  assert.equal(flow(x.s.q, writer)?.attempt, 2);
  const update = x.verify(writer, true, {
    job: x.build.id,
    pr: 33,
    head: x.revised,
    correction: second.id,
  });
  assert.notEqual(update.patch, first.patch);
  assert.equal(x.claim(), undefined);
  x.s.restart();
  x.advance(writer.id);
  x.advance(writer.id);
  const f = flow(x.s.q, writer)!;
  assert.equal(f.stage, "review");
  assert.equal(f.branch, branch);
  assert.equal(f.pr, 33);
  assert.equal(f.head, x.secondRevision);
  assert.equal(f.tree, update.tree);
  assert.equal(f.attempt, 2);
  assert.equal(x.pull.draft, true);
  assert.equal(x.pull.head.sha, f.head);
  assert.equal(
    x.s.q.db
      .prepare("SELECT count(*) n FROM revisions WHERE root=? AND pr=33")
      .get(x.t.id)?.n,
    3,
  );
  const pin = reviewPin(x.s.q, writer);
  assert.equal(pin.head, f.head);
  assert.equal(pin.patch, update.patch);
  assert.ok(
    history(x.s.q, x.t.id).every(
      (round) => round.pin.revision !== pin.revision,
    ),
  );
  assert.equal(x.claim()?.subject, writer.id);
  assert.ok(!eligible(x.s.q, writer, f));
  assert.deepEqual(
    x.s.effects.map((e) => e.kind),
    ["git/refs", "graphql", "pulls", "graphql", "graphql"],
  );
  assert.doesNotMatch(
    JSON.stringify(x.s.effects),
    /independent-second-correction|disappears after sorting|Private report/,
  );
});
