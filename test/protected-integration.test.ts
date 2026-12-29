import test, { type TestContext } from "node:test";
import { createHmac } from "node:crypto";
import {
  protectedRequest,
  protectedFence,
  qualification,
  type ProtectedInput,
} from "../src/protected-control.ts";
import assert from "node:assert/strict";
import { configuredRoute } from "../src/native-queue.ts";
import {
  control,
  flow,
  onOutcome,
  revision,
  save,
  target,
} from "../src/delivery.ts";
import {
  registerDirectedReview,
  revisionPin,
  type DraftReceipt,
} from "../src/directed-draft.ts";
import { operator } from "../src/identity.ts";
import { recordExport, rememberBuild } from "../src/inflight.ts";
import { entry, integrate, reconcileEntry } from "../src/integration.ts";
import { admitDraft } from "../src/live-draft.ts";
import { assignment, admit } from "../src/pilot.ts";
import type { Task } from "../src/policy.ts";
import {
  advanceProtected,
  protectedOffer,
  type Permission,
  type ManualHost,
  type ProtectedHost,
  type ReadyRequest,
} from "../src/protected-integration.ts";
import { description, digest, type Pull } from "../src/publisher.ts";
import { finishReview, resolvePanel } from "../src/quality.ts";
import { recoveryRestrictions } from "../src/recovery-restrictions.ts";
import { finalPlan, storeInput } from "../src/review-history.ts";
import { scenario } from "./scenario.ts";

const base = "a".repeat(40),
  head = "b".repeat(40),
  tree = "c".repeat(40),
  commit = "d".repeat(40),
  landed = "e".repeat(40);
const repo = { id: 1511736007, full_name: "richard-berg/conductor" };
const user = { id: operator, type: "User", login: "richard-berg" };
const publisher = { appId: 1, installationId: 2, slug: "publisher" };
const project = "conductor";

function fixture(ctx: TestContext) {
  const s = scenario(ctx);
  const q = s.q;
  const issue = {
    number: 7,
    title: "Restore dashboard headings",
    body: "Keep both tables accessible.",
    state: "OPEN",
    author: { login: user.login },
    editor: null,
    lastEditedAt: null,
    labels: { nodes: [], totalCount: 0 },
    assignees: { totalCount: 0 },
    closedByPullRequestsReferences: { totalCount: 0 },
  };
  const job = admitDraft(q, issue, base, publisher, () => true);
  const t = { ...assignment(issue, base), id: job };
  const grant = control(q, "draft:dashboard:7")!;
  const patch = "dashboard edits";
  const receipt: DraftReceipt = {
    id: digest(grant),
    publisher,
    repository: repo.full_name,
    job,
    requirements: t.brief!.hash,
    base,
    commit,
    tree,
    patch: digest(patch),
    publishDraft: true,
    ci: true,
    copy: JSON.parse(grant).copy,
  };
  // Synthetic verified export and GitHub confirmation. No Git, network,
  // installation, worker process or writable shared queue in this rehearsal.
  q.db.exec("UPDATE jobs SET status='running',lane='premium-1'");
  rememberBuild(q, t);
  recordExport(q, t, patch);
  const meter = { owner: "premium-1", at: s.now, windows: [] };
  q.finish(
    t,
    "premium-1",
    "review",
    "verified",
    1,
    meter,
    undefined,
    s.now,
    () => {
      registerDirectedReview(q, t, patch, receipt);
      save(q, "draft-proof:" + job, JSON.stringify(receipt));
    },
  );
  q.tx(() => {
    save(q, "publication:" + job, JSON.stringify(receipt.copy));
    save(q, "reference:" + job, "7");
    save(q, "directed-head:" + job, head);
    q.db
      .prepare(
        "UPDATE deliveries SET stage='review',pr=33,head=?,tree=? WHERE job=?",
      )
      .run(head, tree, job);
    const f = flow(q, t)!;
    revision(q, t, f);
    save(q, "directed-revision:" + job, revisionPin(q, t, f, job, receipt));
  });
  for (const row of q.db
    .prepare("SELECT task FROM jobs WHERE json_extract(task,'$.subject')=?")
    .all(job)) {
    const audit: Task = JSON.parse(String(row.task));
    q.recordLocal(audit, "scripted specialist");
    storeInput(q, t, audit, {
      verdict: "complete",
      disposition: "operator",
      review: { findings: [], resolved: [] },
    });
    q.db
      .prepare("INSERT INTO panel_results VALUES(?,?,?,?,?)")
      .run(audit.id, job, audit.specialist!, "complete", "Reviewed.");
    resolvePanel(q, job);
  }
  const reviewer: Task = JSON.parse(
    String(
      q.db.prepare("SELECT task FROM jobs WHERE id=?").get(job + "-review")!
        .task,
    ),
  );
  const answer = {
    verdict: "approve",
    disposition: "manual-pr",
    report: "Reviewed.",
    review: { findings: [], resolved: [] },
  };
  const plan = finalPlan(q, reviewer, answer);
  q.db
    .prepare("UPDATE jobs SET status='running',lane='premium-1' WHERE id=?")
    .run(reviewer.id);
  q.finish(
    reviewer,
    "premium-1",
    plan.status,
    "reviewed",
    1,
    meter,
    undefined,
    s.now,
    () => {
      assert.equal(finishReview(q, reviewer, answer, plan), false);
      onOutcome(q, reviewer, plan.status, "", answer, true);
    },
  );
  const dest = target(q, t, flow(q, t)!);
  assert.equal(flow(q, t)!.stage, "held");
  const p = {
    ...description(dest),
    number: 33,
    node_id: "PR_NODE",
    user: { login: "publisher[bot]", type: "Bot" },
    head: { repo, sha: head, ref: dest.branch },
    base: { repo, sha: base, ref: "main" },
    draft: true,
    state: "open",
    merged: false,
    labels: [],
    assignees: [],
    comments: 0,
    review_comments: 0,
    mergeable: true,
    mergeable_state: "clean",
    merged_by: user,
    merge_commit_sha: landed,
  } satisfies Pull & { merged_by: typeof user; merge_commit_sha: string };
  const names = ["check (ubuntu-24.04)", "lifecycle (ubuntu-24.04)"];
  const rules = {
    strict_required_status_checks_policy: true,
    required_status_checks: names.map((context) => ({
      context,
      integration_id: 15368,
    })),
  };
  const runs = names.map((name, i) => ({
    id: i + 1,
    head_sha: head,
    name,
    status: "completed",
    conclusion: "success",
    app: { id: 15368 },
  }));
  const run = {
    id: 123,
    workflow_id: 469590479,
    path: ".github/workflows/check.yml",
    run_attempt: 1,
    repository: repo,
    head_repository: repo,
    event: "pull_request",
    head_sha: head,
    head_branch: dest.branch,
    pull_requests: [
      {
        number: p.number,
        head: structuredClone(p.head),
        base: structuredClone(p.base),
      },
    ],
    status: "completed",
    conclusion: "success",
  };
  const jobs = runs.map((r) => ({
    ...r,
    run_id: run.id,
    run_attempt: run.run_attempt,
    labels: ["ubuntu-24.04"],
    runner_group_name: "GitHub Actions",
    steps: [
      { name: r.name.startsWith("lifecycle") ? "Verify Linux release lifecycle" : "Run pnpm check", status: "completed", conclusion: "success" },
    ],
  }));
  const inputs = [
    ".github/workflows/check.yml",
    ".node-version",
    "package.json",
    "tsconfig.json",
    "pnpm-lock.yaml",
  ].map((path) => ({
    path,
    mode: "100644",
    type: "blob",
    sha: digest(path).slice(0, 40),
  }));
  const qualified = { sha: "9".repeat(40), truncated: false, tree: inputs };
  const remote = {
    qualified,
    candidate: { ...structuredClone(qualified), sha: tree },
    p: p as Pull & { merged_by: typeof user; merge_commit_sha: string },
    rules,
    runs,
    run,
    jobs,
    lost: false,
    tip: base,
    parent: base,
    resultTree: tree,
    reachable: true,
    comments: [] as unknown[],
    reviews: [] as unknown[],
    beforeRead: (_path: string) => {},
    beforeApply: () => {},
    reject: false,
  };
  const cutover: NonNullable<ReturnType<ProtectedHost["cutover"]>> = {
    operator,
    repository: repo.id,
    release: base,
    branch: "main",
    mode: "managed",
    automaticApproval: false,
    expires: Date.now() + 600000,
    evidence: {
      directedPilot: digest("pilot"),
      otherRepositoryQueue: digest("queue"),
      privateReplay: digest("private"),
      extraRepair: digest("repair"),
      publishedReplay: digest("draft"),
      concurrency: digest("parallel"),
      restart: digest("restart"),
      offlineRecovery: digest("offline"),
    },
  };
  let permission: Permission | undefined;
  // Model an atomic provider whose terminal records survive supervisor restart.
  const outcomes = new Map<
    string,
    { pin: ReadyRequest; result: "applied" | "not-applied" }
  >();
  const host: ProtectedHost = {
    cutover: () => cutover,
    current: () => permission,
    inspect: () => ({ commit, tree, patch }),
    publisherApp: () => publisher,
    guards: (name, strict) => {
      assert.equal(name, project);
      assert.equal(strict, true);
    },
    trustedTip: () => remote.tip,
    detail: () => issue,
    openPulls: () => [
      { number: 33, headRefName: p.head.ref, title: p.title, body: p.body },
    ],
    readiness: {
      settle(pin) {
        assert.equal(s.q.db.isTransaction, false);
        const previous = outcomes.get(pin.id);
        if (previous) {
          assert.deepEqual(pin, previous.pin);
          return previous.result;
        }
        // Atomically fence an unused request before reporting non-application.
        outcomes.set(pin.id, { pin, result: "not-applied" });
        return "not-applied";
      },
      dispatch: <T>(pin: ReadyRequest, body: unknown): T => {
        assert.equal(s.q.db.isTransaction, false);
        if (outcomes.has(pin.id)) throw Error("Readiness request fenced");
        const request = body as { query: string; variables: { id: string } };
        assert.match(request.query, /markPullRequestReadyForReview/);
        assert.equal(request.variables.id, p.node_id);
        assert.ok(control(s.q, "protected-ready:" + job));
        assert.equal(request.variables.id, pin.node);
        assert.equal(
          pin.id,
          JSON.parse(control(s.q, "protected-ready:" + job)!).id,
        );
        assert.equal(
          pin.version,
          JSON.parse(control(s.q, "protected-decision:" + pin.id)!).decision
            .version,
        );
        remote.beforeApply();
        if (outcomes.has(pin.id)) throw Error("Readiness request fenced");
        if (
          remote.reject ||
          !remote.p.draft ||
          remote.p.state !== "open" ||
          remote.p.number !== pin.pr ||
          remote.p.node_id !== pin.node ||
          remote.p.head.repo.id !== pin.repository ||
          remote.p.base.repo.id !== pin.repository ||
          remote.p.head.ref !== pin.topic ||
          remote.p.head.sha !== pin.head ||
          remote.p.base.ref !== pin.branch ||
          remote.p.base.sha !== pin.base ||
          remote.tip !== pin.base
        ) {
          outcomes.set(pin.id, { pin, result: "not-applied" });
          throw Error("Conditional readiness rejected");
        }
        outcomes.set(pin.id, { pin, result: "applied" });
        s.effect("ready", body);
        remote.p.draft = false;
        if (remote.lost) throw Error("lost response");
        return {
          data: {
            markPullRequestReadyForReview: {
              pullRequest: { isDraft: false, headRefOid: head },
            },
          },
        } as T;
      },
    },
    api: Object.assign(
      <T>(path: string, method = "GET"): T => {
        assert.equal(s.q.db.isTransaction, false);
        assert.equal(method, "GET", "ordinary endpoint must remain read-only");
        remote.beforeRead(path);
        const data: Record<string, unknown> = {
          user,
          "pulls/33": p,
          ["git/commits/" + head]: { tree: { sha: tree } },
          ["git/commits/" + base]: { sha: base, tree: { sha: qualified.sha } },
          ["git/commits/" + "f".repeat(40)]: {
            sha: "f".repeat(40),
            tree: { sha: qualified.sha },
          },
          ["git/trees/" + qualified.sha + "?recursive=1"]: remote.qualified,
          ["git/trees/" + tree + "?recursive=1"]: remote.candidate,
          "issues/33/comments?per_page=100": remote.comments,
          "pulls/33/comments?per_page=100": [],
          "pulls/33/reviews?per_page=100": remote.reviews,
          "rules/branches/main": [
            { type: "required_status_checks", parameters: rules },
          ],
          ["compare/" + base + "..." + head]: {
            merge_base_commit: { sha: base },
          },
          ["commits/" + head + "/check-runs?per_page=100"]: {
            total_count: runs.length,
            check_runs: runs,
          },
          ["actions/workflows/469590479/runs?event=pull_request&head_sha=" +
          head +
          "&per_page=100"]: { total_count: 1, workflow_runs: [run] },
          [`actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`]:
            {
              total_count: jobs.length,
              jobs,
            },
          ["git/commits/" + landed]: {
            tree: { sha: remote.resultTree },
            parents: [{ sha: remote.parent }],
          },
          ["compare/" + landed + "...main"]: {
            merge_base_commit: { sha: remote.reachable ? landed : base },
          },
        };
        if (!Object.hasOwn(data, path)) throw Error("Unexpected read " + path);
        return structuredClone(data[path]) as T;
      },
      { prepareWrite: () => assert.equal(s.q.db.isTransaction, false) },
    ),
  };
  const offer = () => protectedOffer(s.q, job, host);
  const grantAction = () => {
    const { version, action } = offer();
    permission = {
      version,
      id: action + "-receipt",
      actor: operator,
      source: "dashboard",
      action,
      expires: Date.now() + 60000,
    };
    return permission;
  };
  const advance = () => advanceProtected(s.q, job, host);
  const reconcile = () => reconcileEntry(s.q, project, host.api);
  return {
    s,
    t,
    job,
    host,
    dest,
    issue,
    remote,
    cutover,
    offer,
    grantAction,
    advance,
    reconcile,
  };
}

test("exact readiness survives lost response and only the operator's reachable squash completes once", (ctx) => {
  const { s, t, job, remote, grantAction, advance, reconcile } = fixture(ctx);
  assert.equal(configuredRoute(project), undefined);
  assert.throws(advance, /operator decision/);
  const ready = grantAction();
  remote.lost = true;
  assert.throws(advance, /lost response/);
  s.restart();
  remote.p.draft = true;
  assert.throws(advance, /ownership/);
  remote.p.draft = false;
  assert.equal(advance(), "ready");
  assert.equal(flow(s.q, t)?.stage, "held");
  assert.throws(advance, /unauthorized/);
  const merge = grantAction();
  merge.id = ready.id;
  assert.throws(advance, /reused/);
  merge.id = "second";
  merge.source = "cli";
  assert.equal(advance(), "awaiting-operator");
  assert.equal(entry(s.q, project)?.handoff?.receipt, merge.id);
  assert.throws(advance);
  s.restart();
  assert.equal(reconcile(), undefined);
  remote.p.state = "closed";
  remote.p.merged = true;
  remote.p.merged_by = { ...user, type: "Bot" };
  assert.throws(reconcile, /identity/);
  remote.p.merged_by = user;
  remote.parent = "f".repeat(40);
  assert.throws(reconcile, /parent/);
  remote.parent = base;
  remote.resultTree = base;
  assert.throws(reconcile, /tree/);
  remote.resultTree = tree;
  remote.reachable = false;
  assert.throws(reconcile, /missing on target/);
  assert.equal(flow(s.q, t)?.stage, "merging");
  remote.reachable = true;
  s.restart();
  assert.equal(reconcile(), landed);
  assert.equal(reconcile(), undefined);
  assert.equal(flow(s.q, t)?.stage, "merged");
  assert.equal(
    JSON.parse(control(s.q, "protected-result:" + job)!).sha,
    landed,
  );
  assert.equal(
    s.q.db
      .prepare(
        "SELECT count(*) n FROM notices WHERE detail LIKE 'Merged reviewed%'",
      )
      .get()?.n,
    1,
  );
  assert.deepEqual(
    s.effects.map((e) => e.kind),
    ["ready"],
  );
});

test("no live route, automatic submission, private upgrade or authority inferred from draft and review", (ctx) => {
  const { s, host, dest, issue, advance, job, cutover, grantAction } =
    fixture(ctx);
  assert.throws(
    () =>
      integrate(
        s.q,
        { ...dest, draft: false },
        host.api,
        job,
        "digest",
        () => true,
        Date.now(),
        { mode: "managed" },
      ),
    /operator squash/,
  );
  assert.throws(
    () => admit(s.q, assignment(issue, base), "operator"),
    /draft assignment/,
  );
  assert.equal(
    admitDraft(s.q, issue, base, publisher, () => true),
    job,
  );
  assert.equal(
    s.q.db
      .prepare(
        "SELECT count(*) n FROM jobs WHERE json_extract(task,'$.kind')='build'",
      )
      .get()?.n,
    1,
  );
  save(
    s.q,
    "approved:" + job,
    [head, base, digest("dashboard edits")].join(":"),
  );
  assert.throws(advance, /operator decision/);
  const permission = grantAction();
  const valid = { ...permission };
  for (const change of [
    { actor: 1 },
    { source: "github" },
    { action: "operator-squash" },
    { version: digest("old") },
    { expires: 1 },
  ]) {
    Object.assign(permission, valid, change);
    assert.throws(advance, /unauthorized/);
  }
  Object.assign(permission, valid);
  host.cutover = () => undefined;
  assert.throws(advance, /cutover/);
  for (const change of [
    { operator: 0 },
    { repository: 1 },
    { branch: "other" },
    { automaticApproval: true },
    { mode: "native" },
    { expires: 1 },
    ...Object.keys(cutover.evidence).map((k) => ({
      evidence: { ...cutover.evidence, [k]: "" },
    })),
  ]) {
    host.cutover = () => Object.assign({ ...cutover }, change);
    assert.throws(advance, /cutover/);
  }
  host.cutover = () => ({ ...cutover, release: "f".repeat(40) });
  assert.throws(advance, /unauthorized/);
  assert.equal(s.effects.length, 0);
});

test("strict effective protection, installation and both Linux verification and release lifecycle jobs are mandatory", (ctx) => {
  const { s, remote: r, advance, host, grantAction } = fixture(ctx);
  grantAction();
  const guards = host.guards;
  host.guards = () => {
    throw Error("protection drift");
  };
  assert.throws(advance, /drift/);
  host.guards = guards;
  host.publisherApp = () => ({ ...publisher, installationId: 3 });
  assert.throws(advance, /publisher/);
  host.publisherApp = () => publisher;
  const prepare = host.api.prepareWrite!;
  delete host.api.prepareWrite;
  assert.throws(advance, /App preflight/);
  host.api.prepareWrite = prepare;
  r.rules.strict_required_status_checks_policy = false;
  assert.throws(advance, /strict/);
  r.rules.strict_required_status_checks_policy = true;
  for (const check of r.runs) {
    check.conclusion = "failure";
    assert.throws(advance, /combined candidate/);
    check.conclusion = "success";
    check.app.id = 1;
    assert.throws(advance, /combined candidate/);
    check.app.id = 15368;
    check.head_sha = base;
    assert.throws(advance, /combined candidate/);
    check.head_sha = head;
    r.runs.push({ ...check });
    assert.throws(advance, /combined candidate/);
    r.runs.pop();
  }
  r.jobs[0]!.run_attempt = 2;
  assert.throws(advance, /platform check/);
  r.jobs[0]!.run_attempt = 1;
  r.run.workflow_id++;
  assert.throws(advance, /workflow/);
  r.run.workflow_id--;
  r.run.event = "push";
  assert.throws(advance, /workflow/);
  r.run.event = "pull_request";
  const linked = r.run.pull_requests[0]!;
  for (const change of [
    { number: 34 },
    { base: { ...linked.base, ref: "other" } },
    { base: { ...linked.base, sha: landed } },
    { base: { ...linked.base, repo: { ...repo, id: 1 } } },
    { head: { ...linked.head, sha: landed } },
    { head: { ...linked.head, ref: "other" } },
    { head: { ...linked.head, repo: { ...repo, id: 1 } } },
  ]) {
    r.run.pull_requests = [{ ...linked, ...change }];
    assert.throws(advance, /workflow/);
  }
  r.run.pull_requests = [];
  assert.throws(advance, /workflow/);
  r.run.pull_requests = [linked, linked];
  assert.throws(advance, /workflow/);
  r.run.pull_requests = [linked];
  r.jobs[1]!.id = 7;
  assert.throws(advance, /platform check/);
  assert.equal(s.effects.length, 0);
});

test("green check names cannot replace the qualified workflow, runner and verification inputs", (ctx) => {
  const { remote: r, advance, grantAction, s } = fixture(ctx);
  grantAction();
  r.run.path = ".github/workflows/other.yml";
  assert.throws(advance, /workflow/);
  r.run.path = ".github/workflows/check.yml";
  for (const job of r.jobs) {
    const original = structuredClone(job);
    const step = original.steps[0]!;
    for (const change of [
      { labels: [] },
      { labels: ["self-hosted", ...original.labels] },
      {
        labels: [
          original.labels[0] === "ubuntu-24.04"
            ? "windows-2025"
            : "ubuntu-24.04",
        ],
      },
      { runner_group_name: "custom" },
      { steps: undefined },
      { steps: [] },
      { steps: [step, step] },
      { steps: [{ ...step, name: "Run something else" }] },
      { steps: [{ ...step, status: "in_progress" }] },
      { steps: [{ ...step, conclusion: "skipped" }] },
      { steps: [{ ...step, conclusion: "failure" }] },
    ]) {
      Object.assign(job, change);
      assert.throws(advance, /platform check/);
      Object.assign(job, original);
    }
  }
  // Preserving the workflow ID, runner, step name and green result is insufficient.
  for (const blob of r.candidate.tree) {
    const trusted = blob.sha;
    blob.sha = landed;
    assert.throws(advance, /verification input/);
    blob.sha = trusted;
  }
  const good = structuredClone(r.candidate);
  const input = good.tree[0]!;
  for (const change of [
    { sha: head },
    { truncated: true },
    { tree: good.tree.slice(1) },
    { tree: [...good.tree, input] },
    { tree: [...good.tree, { ...input, path: input.path.toUpperCase() }] },
    { tree: [{ ...input, mode: "120000" }, ...good.tree.slice(1)] },
  ]) {
    Object.assign(r.candidate, change);
    assert.throws(advance, /verification input/);
    Object.assign(r.candidate, good);
  }
  r.qualified.truncated = true;
  assert.throws(advance, /verification input/);
  assert.equal(s.effects.length, 0);
});

test("missing or changed approval, specialist evidence, sealed bytes and verification block promotion", (ctx) => {
  const { s, job, host, advance, grantAction } = fixture(ctx);
  grantAction();
  const inspect = host.inspect;
  host.inspect = (t) => ({ ...inspect(t), patch: "different" });
  assert.throws(advance, /candidate changed/);
  host.inspect = inspect;
  for (const sql of [
    "DELETE FROM controls WHERE name GLOB 'directed-reviewed:*'",
    "DELETE FROM controls WHERE name GLOB 'review-round:*:review'",
    "DELETE FROM controls WHERE name GLOB 'review-input:*'",
    "UPDATE controls SET value=json_set(value,'$.pin.base','old') WHERE name GLOB 'review-round:*:panel'",
    "UPDATE controls SET value=json_set(value,'$.inputs[0].verdict','changes') WHERE name GLOB 'review-round:*:review'",
    "UPDATE jobs SET status='held' WHERE id LIKE '%-review'",
    "DELETE FROM revisions",
    "DELETE FROM controls WHERE name GLOB 'draft-proof:*'",
    "DELETE FROM controls WHERE name GLOB 'intent:*'",
    "DELETE FROM controls WHERE name GLOB 'export:*'",
    "UPDATE deliveries SET tree=head",
    "INSERT INTO integrations VALUES('" +
      job +
      "','previous','digest','diagnostic')",
  ]) {
    // The local gate must reject before any simulated remote calls.
    s.q.db.exec("SAVEPOINT corrupt;" + sql);
    try {
      assert.throws(
        advance,
        /review|verification|approval|specialist|revision|permission|restricted/i,
        sql,
      );
    } finally {
      s.q.db.exec("ROLLBACK TO corrupt; RELEASE corrupt");
    }
  }
  assert.equal(s.effects.length, 0);
});

test("moved base, conflicts, competing PRs, late feedback and superseded evidence preserve the branch and other work", async (ctx) => {
  const {
    s,
    remote: r,
    issue,
    host,
    t,
    job,
    grantAction,
    advance,
  } = fixture(ctx);
  grantAction();
  r.tip = "f".repeat(40);
  assert.throws(advance, /Main advanced/);
  r.tip = base;
  r.p.head.sha = "f".repeat(40);
  assert.throws(advance, /ownership/);
  r.p.head.sha = head;
  issue.body += "changed";
  assert.throws(advance, /Issue/);
  issue.body = issue.body.slice(0, -7);
  const pulls = host.openPulls;
  host.openPulls = (project) => [
    ...pulls(project),
    {
      number: 55,
      title: "Another PR",
      body: "Fixes #7",
      headRefName: "competing",
    },
  ];
  assert.throws(advance, /competing/);
  host.openPulls = pulls;
  const beforeConflict = {
    mergeable: r.p.mergeable,
    mergeable_state: r.p.mergeable_state,
  };
  r.p.mergeable = false;
  r.p.mergeable_state = "dirty";
  assert.throws(advance, /mergeability/);
  Object.assign(r.p, beforeConflict);
  let reads = 0;
  r.beforeRead = (path) => {
    if (path === "pulls/33" && ++reads === 2) {
      r.p.comments = 1;
      r.comments.push({
        id: 22,
        user,
        body: "Please inspect this.",
        created_at: new Date().toISOString(),
      });
    }
  };
  assert.throws(advance, /feedback/);
  r.comments = [];
  r.p.comments = 0;
  r.beforeRead = () => {};
  // Removing a GitHub comment cannot clear an outstanding operator restriction.
  assert.throws(advance, /restricted or disputed/);
  assert.equal(flow(s.q, t)?.stage, "held");
  assert.equal(flow(s.q, t)?.head, head);
  assert.equal(entry(s.q, project), undefined);
  s.q.add({
    id: "unrelated",
    project: "tactus",
    base,
    kind: "audit",
    priority: 1,
    paths: [],
    objective: "Inspect the API contract.",
  });
  s.reply("unrelated", "complete");
  assert.equal(await s.workers(1), "unrelated complete");
  assert.deepEqual(
    s.effects.map((e) => e.kind),
    ["worker"],
  );
  assert.equal(control(s.q, "protected-ready:" + job), undefined);
});

test("recheck restrictions and permissions at reservation, including after readiness", (ctx) => {
  const { s, job, host, advance, grantAction, remote } = fixture(ctx);
  const ready = grantAction();
  for (const key of [
    "freeze",
    "ambiguous",
    "feedback",
    "veto",
    "single",
    "rejected",
    "local",
    "review-hold",
    "ci-stop",
  ]) {
    save(s.q, key + ":" + job, JSON.stringify({ head }));
    assert.throws(advance, /restricted/);
    s.q.db.prepare("DELETE FROM controls WHERE name=?").run(key + ":" + job);
  }
  host.current = () => (s.q.db.isTransaction ? undefined : ready);
  assert.throws(advance, /unauthorized/);
  assert.equal(s.effects.length, 0);
  host.current = () => ready;
  assert.equal(advance(), "ready");
  const merge = grantAction();
  host.current = () => merge;
  remote.runs[0]!.conclusion = "failure";
  assert.throws(advance, /combined candidate/);
  remote.runs[0]!.conclusion = "success";
  remote.beforeRead = (path) => {
    if (path === "rules/branches/main") save(s.q, "freeze:" + job, "yes");
  };
  assert.throws(advance, /restricted/);
  assert.equal(entry(s.q, project), undefined);
  assert.deepEqual(
    s.effects.map((e) => e.kind),
    ["ready"],
  );
});

test("interrupted readiness requires terminal evidence, fences late dispatch and spends a fresh decision", (ctx) => {
  const { s, t, job, host, remote, grantAction, advance, offer } = fixture(ctx);
  const first = grantAction();
  const { dispatch, settle } = host.readiness;
  let delayed: (() => unknown) | undefined;
  host.readiness.dispatch = (pin, body) => {
    assert.ok(control(s.q, "protected-ready:" + job));
    delayed = () => dispatch(pin, body);
    throw Error("crash before dispatch");
  };
  assert.throws(advance, /crash before dispatch/);
  s.restart();
  host.readiness.dispatch = dispatch;
  host.readiness.settle = () => "unknown";
  assert.throws(advance, /unresolved/);
  assert.throws(offer, /Reconcile/);
  assert.ok(control(s.q, "protected-ready:" + job));
  assert.equal(remote.p.draft, true);
  host.readiness.settle = settle;
  assert.equal(advance(), "not-applied");
  assert.equal(control(s.q, "protected-ready:" + job), undefined);
  assert.ok(control(s.q, "protected-decision:" + first.id));
  assert.equal(control(s.q, "draft:" + job), "yes");
  assert.equal(flow(s.q, t)?.stage, "held");
  assert.throws(() => delayed!(), /fenced/);
  assert.notEqual(offer().version, first.version);
  assert.throws(advance, /unauthorized/);
  first.id = "stale-new-id";
  assert.throws(advance, /unauthorized/);
  const next = grantAction();
  assert.throws(advance, /reused/);
  assert.equal(s.effects.length, 0);
  next.id = "fresh-readiness";
  assert.equal(advance(), "ready");
  assert.equal(entry(s.q, project), undefined);
  assert.deepEqual(
    s.effects.map((e) => e.kind),
    ["ready"],
  );
});

test("definitive readiness rejection permits a separately authorized retry after restart", (ctx) => {
  const { s, remote, grantAction, advance, offer } = fixture(ctx);
  const first = grantAction();
  remote.reject = true;
  assert.throws(advance, /Conditional readiness rejected/);
  s.restart();
  remote.reject = false;
  assert.equal(advance(), "not-applied");
  assert.equal(remote.p.draft, true);
  assert.notEqual(offer().version, first.version);
  assert.throws(advance, /unauthorized/);
  assert.equal(s.effects.length, 0);
  grantAction().id = "after-rejection";
  assert.equal(advance(), "ready");
  assert.deepEqual(
    s.effects.map((e) => e.kind),
    ["ready"],
  );
});

test("conditional readiness rejects head movement at mutation time without changing the replacement revision", (ctx) => {
  const { s, t, job, remote, grantAction, advance, offer } = fixture(ctx);
  grantAction();
  remote.beforeApply = () => {
    assert.ok(control(s.q, "protected-ready:" + job));
    remote.p.head.sha = "f".repeat(40);
  };
  assert.throws(advance, /Conditional readiness rejected/);
  assert.equal(remote.p.draft, true);
  assert.equal(s.effects.length, 0);
  s.restart();
  assert.throws(advance, /ownership/);
  assert.throws(offer, /Reconcile/);
  assert.equal(flow(s.q, t)?.stage, "held");
  assert.equal(control(s.q, "draft:" + job), "yes");
  assert.equal(entry(s.q, project), undefined);
  assert.equal(s.effects.length, 0);
});

test("readiness cannot fall back to an ordinary GitHub mutation", (ctx) => {
  const { s, job, host, grantAction, advance } = fixture(ctx);
  grantAction();
  Reflect.deleteProperty(host, "readiness");
  assert.throws(advance, /conditional readiness provider/);
  assert.equal(control(s.q, "protected-ready:" + job), undefined);
  assert.equal(s.effects.length, 0);
});

function installedFixture(ctx: TestContext) {
  const f = fixture(ctx);
  let now = Math.floor(Date.now() / 1000) * 1000;
  ctx.mock.method(Date, "now", () => now);
  const events: Record<string, unknown>[] = [{ event: "committed", sha: head }];
  const key = digest("isolated operator key");
  const session = {
    key,
    seal: digest("ephemeral supervisor"),
    version: "test-release",
  };
  const original = f.host.api;
  const host: ManualHost = {
    ...f.host,
    readiness: "operator",
    current: () => undefined,
    api: Object.assign(
      <T>(path: string, method = "GET", body?: unknown): T => {
        assert.equal(method, "GET");
        assert.equal(body, undefined);
        assert.equal(f.s.q.db.isTransaction, false);
        if (path === "issues/33/timeline?per_page=100")
          return structuredClone(events) as T;
        if (path === "git/ref/heads/" + f.dest.branch)
          return {
            ref: "refs/heads/" + f.dest.branch,
            object: { type: "commit", sha: f.remote.p.head.sha },
          } as T;
        return original<T>(path, method);
      },
      { prepareWrite: original.prepareWrite! },
    ),
  };
  const input = (
    selection = "",
    receipt = "",
    source: ProtectedInput["source"] = "dashboard",
  ): ProtectedInput => {
    const nonce = "a".repeat(48);
    const path =
      "/api/v1/protected/" +
      (receipt ? "receipt/" + receipt : "richard-berg/conductor/pull/33");
    const method = selection ? "POST" : "GET";
    const proof = createHmac("sha256", Buffer.from(key, "hex"))
      .update([nonce, method, path, source, selection].join("\n"))
      .digest("hex");
    return { nonce, path, method, source, selection, proof };
  };
  const send = (i: ProtectedInput) => protectedRequest(f.s.q, host, i, session);
  const preview = (source: ProtectedInput["source"] = "dashboard") => {
    const view = send(input("", "", source));
    if (!("selection" in view) || !view.selection || !view.offer || !view.id)
      throw Error("Missing protected preview");
    return {
      ...view,
      selection: view.selection,
      offer: view.offer,
      id: view.id,
    };
  };
  const tick = (ms = 2000) => {
    now += ms;
    return new Date(now).toISOString().replace(".000Z", "Z");
  };
  const ready = () => {
    f.remote.p.draft = false;
    events.push({
      event: "ready_for_review",
      id: 999,
      actor: user,
      commit_id: null,
      created_at: tick(),
      performed_via_github_app: null,
    });
  };
  return { ...f, host, events, session, input, send, preview, tick, ready };
}

test("installed manual protocol spends separate exact decisions and recovers after restart without a mutation", (ctx) => {
  const f = installedFixture(ctx);
  const one = f.preview();
  const racing = f.preview("cli");
  assert.equal(one.offer.action, "ready");
  assert.equal(one.commit, base);
  assert.equal(one.offer.commit, commit);
  assert.notEqual(one.commit, one.offer.commit);
  assert.throws(() =>
    f.send({ ...f.input(one.selection), proof: digest("bad") }),
  );
  assert.throws(() => f.send(f.input(one.selection, "", "cli")));
  assert.throws(() => f.send(f.input(one.selection + ".extra")));
  assert.equal(control(f.s.q, "protected-ready:" + f.job), undefined);
  const first = f.send(f.input(one.selection));
  assert.ok("result" in first && first.result === "awaiting-readiness");
  assert.equal(f.remote.p.draft, true);
  assert.equal(flow(f.s.q, f.t)?.stage, "held");
  assert.throws(() => f.send(f.input(racing.selection, "", "cli")));
  f.s.restart();
  f.session.seal = digest("replacement process");
  assert.ok("receipt" in f.send(f.input("", one.id)));
  assert.ok("historical" in f.send(f.input(one.selection)));
  assert.throws(() => f.preview());
  f.ready();
  const two = f.preview("cli");
  assert.equal(two.offer.action, "confirm-ready");
  f.send(f.input(two.selection, "", "cli"));
  assert.equal(flow(f.s.q, f.t)?.stage, "held");
  assert.equal(entry(f.s.q, project), undefined);
  const three = f.preview();
  assert.equal(three.offer.action, "operator-squash");
  f.send(f.input(three.selection));
  assert.equal(entry(f.s.q, project)?.handoff?.receipt, three.id);
  assert.equal(reconcileEntry(f.s.q, project, f.host.api), undefined);
  f.s.restart();
  const four = f.preview();
  assert.equal(four.offer.action, "confirm-squash");
  assert.throws(() => f.send(f.input(four.selection)));
  Object.assign(f.remote.p, {
    state: "closed",
    merged: true,
    merged_at: f.tick(),
    auto_merge: null,
  });
  f.remote.parent = head;
  assert.throws(() => f.send(f.input(four.selection)), /parent/);
  f.remote.parent = base;
  f.remote.p.merged_by = { ...user, type: "Bot" };
  assert.throws(() => f.send(f.input(four.selection)), /identity/);
  f.remote.p.merged_by = user;
  f.remote.reachable = false;
  assert.throws(() => f.send(f.input(four.selection)), /missing on target/);
  f.remote.reachable = true;
  const result = f.send(f.input(four.selection));
  assert.ok("result" in result && result.result === "merged");
  f.s.restart();
  const recovered = f.send(f.input("", four.id));
  assert.ok("receipt" in recovered && recovered.receipt.sha === landed);
  assert.equal(flow(f.s.q, f.t)?.stage, "merged");
  assert.equal(entry(f.s.q, project), undefined);
  assert.equal(f.s.effects.length, 0);
  assert.equal(
    f.s.q.db
      .prepare(
        "SELECT count(*) n FROM notices WHERE detail LIKE 'Merged reviewed%'",
      )
      .get()?.n,
    1,
  );
});

test("operator evidence must follow reservation on the unchanged head and original CI attempt", (ctx) => {
  const f = installedFixture(ctx);
  const first = f.preview();
  f.send(f.input(first.selection));
  f.ready();
  const event = f.events.at(-1)!;
  const valid = structuredClone(event);
  for (const change of [
    { actor: { ...user, id: 1 } },
    { actor: { ...user, type: "Bot" } },
    { performed_via_github_app: { id: 1 } },
    { commit_id: landed },
    { created_at: "2020-01-01T00:00:00Z" },
    { event: "commented" },
    { id: 0 },
  ]) {
    Object.assign(event, valid, change);
    assert.throws(() => f.preview());
  }
  Object.assign(event, valid);
  f.events.splice(1, 0, { event: "head_ref_force_pushed", id: 12 });
  assert.throws(() => f.preview());
  f.events.splice(1, 1);
  f.events.push({ ...event, id: 1000 });
  assert.throws(() => f.preview());
  f.events.pop();
  const confirm = f.preview();
  f.remote.run.run_attempt++;
  for (const job of f.remote.jobs) job.run_attempt++;
  assert.throws(() => f.send(f.input(confirm.selection)));
  f.remote.run.run_attempt--;
  for (const job of f.remote.jobs) job.run_attempt--;
  f.remote.tip = landed;
  assert.throws(() => f.send(f.input(confirm.selection)), /Main advanced/);
  f.remote.tip = base;
  f.remote.runs[0]!.conclusion = "failure";
  assert.throws(() => f.send(f.input(confirm.selection)));
  f.remote.runs[0]!.conclusion = "success";
  f.tick(310000);
  assert.throws(() => f.send(f.input(confirm.selection)));
  assert.equal(control(f.s.q, "draft:" + f.job), "yes");
  assert.equal(flow(f.s.q, f.t)?.stage, "held");
  assert.equal(f.s.effects.length, 0);
});

test("qualification resolves all eight external operator records and rejects malformed or stale authority", (ctx) => {
  const { cutover } = fixture(ctx);
  const proofs = new Map<string, string>();
  for (const gate of Object.keys(
    cutover.evidence,
  ) as (keyof typeof cutover.evidence)[]) {
    const bytes = JSON.stringify({
      gate,
      operator,
      repository: repo.id,
      release: base,
      passed: true,
      record: "private rehearsal " + gate,
    });
    proofs.set(gate, bytes);
    cutover.evidence[gate] = digest(bytes);
  }
  const value = {
    protocol: 1,
    purpose: "manual-protected-handoffs",
    version: "installed",
    operatorKey: digest("operator"),
    policy: cutover,
  };
  const read = (gate: string) => proofs.get(gate)!;
  const check = (v: unknown) =>
    qualification(JSON.stringify(v), "installed", base, read);
  assert.deepEqual(check(value).policy, cutover);
  for (const change of [
    { version: "other" },
    { protocol: 2 },
    { operatorKey: "" },
    { grant: true },
    { policy: { ...cutover, expires: 0 } },
    { policy: { ...cutover, automaticApproval: true } },
    { policy: { ...cutover, release: head } },
    {
      policy: {
        ...cutover,
        evidence: { ...cutover.evidence, extra: digest("extra") },
      },
    },
  ])
    assert.throws(() => check({ ...value, ...change }));
  assert.throws(() =>
    qualification(
      JSON.stringify(value).replace(
        '{"protocol":1',
        '{"protocol":2,"protocol":1',
      ),
      "installed",
      base,
      read,
    ),
  );
  for (const [gate, bytes] of proofs) {
    proofs.set(gate, bytes + " ");
    assert.throws(() => check(value));
    proofs.set(gate, bytes);
  }
});

test("issue 7 on a moved base stays held across restart without an implicit replay or repair grant", (ctx) => {
  const f = installedFixture(ctx);
  const original = flow(f.s.q, f.t)!;
  const selection = f.preview();
  f.remote.tip = landed;
  f.s.restart();
  assert.throws(() => f.send(f.input(selection.selection)), /Main advanced/);
  assert.deepEqual(flow(f.s.q, f.t), original);
  assert.equal(control(f.s.q, "protected-ready:" + f.job), undefined);
  assert.equal(entry(f.s.q, project), undefined);
  assert.equal(f.s.effects.length, 0);
});

function reserveManual(ctx: TestContext) {
  const f = installedFixture(ctx);
  f.send(f.input(f.preview().selection));
  f.ready();
  f.send(f.input(f.preview().selection));
  const squash = f.preview();
  assert.equal(squash.offer.action, "operator-squash");
  f.send(f.input(squash.selection));
  Object.assign(f.remote.p, {
    state: "closed",
    merged: true,
    merged_at: f.tick(),
    auto_merge: null,
  });
  return { ...f, squash };
}

test("only confirmation of a reserved squash can use a run whose PR association has disappeared", (ctx) => {
  const f = installedFixture(ctx);
  const { run, jobs, runs, p } = f.remote;
  const linked = run.pull_requests[0]!;
  const submit = () => f.send(f.input(f.preview().selection));
  submit();
  f.ready();
  run.pull_requests = [];
  assert.throws(submit, /workflow/);
  run.pull_requests = [linked];
  submit();
  run.pull_requests = [];
  assert.throws(submit, /workflow/);
  run.pull_requests = [linked];
  submit();
  const reserved = entry(f.s.q, project);
  assert.ok(reserved?.handoff?.manual);
  f.s.restart();
  run.pull_requests = [];
  const confirmation = f.preview();
  const confirm = () => f.send(f.input(confirmation.selection));
  assert.throws(confirm, /timely/);
  Object.assign(p, {
    state: "closed",
    merged: true,
    merged_at: f.tick(),
    auto_merge: null,
  });

  // Empty is distinct from missing, malformed, conflicting or ambiguous.
  for (const links of [
    undefined,
    null,
    { length: 0 },
    [{ ...linked, number: 99 }],
    [{ ...linked, base: { ...linked.base, sha: landed } }],
    [linked, linked],
  ]) {
    Object.assign(run, { pull_requests: links });
    assert.throws(confirm, /workflow/);
  }
  run.pull_requests = [];
  run.run_attempt++;
  for (const j of jobs) j.run_attempt++;
  assert.throws(confirm, /checks changed/);
  run.run_attempt--;
  for (const j of jobs) j.run_attempt--;
  run.id++;
  for (const j of jobs) j.run_id++;
  assert.throws(confirm, /checks changed/);
  run.id--;
  for (const j of jobs) j.run_id--;
  runs[0]!.id += 100;
  jobs[0]!.id += 100;
  assert.throws(confirm, /checks changed/);
  runs[0]!.id -= 100;
  jobs[0]!.id -= 100;
  p.node_id = "another-pr";
  assert.throws(confirm, /timely/);
  p.node_id = reserved.handoff.manual.node;
  f.remote.parent = head;
  assert.throws(confirm, /parent/);
  f.remote.parent = base;
  assert.deepEqual(entry(f.s.q, project), reserved);
  assert.equal(
    control(f.s.q, "protected-decision:" + confirmation.id),
    undefined,
  );

  const result = confirm();
  assert.ok("result" in result && result.result === "merged");
  assert.ok("historical" in confirm());
  assert.equal(flow(f.s.q, f.t)?.stage, "merged");
  assert.equal(entry(f.s.q, project), undefined);
  assert.equal(f.s.effects.length, 0);
});

test("manual squash reconciliation requires the sole exact reservation and preserves independent restrictions", (ctx) => {
  const f = reserveManual(ctx);
  const q = f.s.q;
  const reserved = entry(q, project)!;
  assert.deepEqual(recoveryRestrictions(q.db, project, reserved.root, f.job), [
    "integration pending",
  ]);
  const selection = f.preview();
  assert.equal(selection.offer.action, "confirm-squash");
  for (const sql of [
    "UPDATE merge_entries SET job='other-owner'",
    "UPDATE merge_entries SET payload=payload || ' '",
    "UPDATE merge_entries SET payload=json_set(payload,'$.handoff.evidence','changed')",
    "UPDATE merge_entries SET payload=json_remove(payload,'$.handoff.manual')",
    "UPDATE deliveries SET updated=updated+1 WHERE stage='merging'",
  ]) {
    q.db.exec("SAVEPOINT changed;" + sql);
    try {
      assert.throws(() => f.preview(), sql);
      assert.throws(() => f.send(f.input(selection.selection)), sql);
      assert.equal(control(q, "protected-decision:" + selection.id), undefined);
    } finally {
      q.db.exec("ROLLBACK TO changed; RELEASE changed");
    }
  }
  save(q, "review-hold:" + f.job, "yes");
  assert.throws(() => f.preview(), /restricted/);
  q.db.prepare("DELETE FROM controls WHERE name=?").run("review-hold:" + f.job);
  f.remote.beforeRead = (path) => {
    if (path === "compare/" + landed + "...main")
      save(q, "veto:" + f.job, "yes");
  };
  assert.throws(() => f.send(f.input(selection.selection)), /restricted/);
  assert.equal(control(q, "veto:" + f.job), "yes");
  assert.equal(control(q, "protected-decision:" + selection.id), undefined);
  assert.equal(control(q, "protected-result:" + f.job), undefined);
  assert.deepEqual(entry(q, project), reserved);
  assert.equal(flow(q, f.t)?.stage, "merging");
  assert.equal(f.s.effects.length, 0);
});

test("a newly qualified release can confirm only the original timely squash and must obtain a fresh decision", (ctx) => {
  const f = reserveManual(ctx);
  const old = f.preview();
  const reserved = entry(f.s.q, project);
  f.s.restart();
  f.tick(610000);
  assert.throws(() => f.preview());
  f.session.version = "replacement-release";
  f.session.seal = digest("replacement seal");
  f.cutover.release = landed;
  f.cutover.expires = Date.now() + 600000;
  f.cutover.evidence = {
    ...f.cutover.evidence,
    restart: digest("new rehearsal"),
  };
  assert.throws(() => f.send(f.input(old.selection)));
  assert.equal(reconcileEntry(f.s.q, project, f.host.api), undefined);
  const fresh = f.preview();
  assert.equal(fresh.offer.action, "confirm-squash");
  assert.notEqual(fresh.offer.version, old.offer.version);
  assert.equal(fresh.commit, landed);
  assert.equal(fresh.offer.commit, commit);
  const inputs = structuredClone(f.remote.candidate.tree);
  f.remote.candidate.tree[0]!.sha = head;
  assert.throws(() => f.send(f.input(fresh.selection)), /verification input/);
  f.remote.candidate.tree = inputs;
  const platform = f.remote.jobs[0]!;
  platform.steps[0]!.conclusion = "skipped";
  assert.throws(() => f.send(f.input(fresh.selection)), /platform check/);
  platform.steps[0]!.conclusion = "success";
  const mergedAt = Reflect.get(f.remote.p, "merged_at");
  Object.assign(f.remote.p, { merged_at: f.tick() });
  assert.throws(() => f.send(f.input(fresh.selection)), /timely/);
  Object.assign(f.remote.p, { merged_at: mergedAt });
  f.remote.run.run_attempt++;
  for (const job of f.remote.jobs) job.run_attempt++;
  assert.throws(() => f.send(f.input(fresh.selection)), /checks changed/);
  f.remote.run.run_attempt--;
  for (const job of f.remote.jobs) job.run_attempt--;
  assert.deepEqual(entry(f.s.q, project), reserved);
  assert.equal(control(f.s.q, "protected-decision:" + fresh.id), undefined);
  const result = f.send(f.input(fresh.selection));
  assert.ok("result" in result && result.result === "merged");
  assert.equal(entry(f.s.q, project), undefined);
  assert.equal(flow(f.s.q, f.t)?.stage, "merged");
  assert.equal(f.s.effects.length, 0);
});

test("renewal invalidates a squash observation preview and historical evidence cannot authorize new work", (ctx) => {
  const f = reserveManual(ctx);
  const first = f.preview();
  f.cutover.expires += 600000;
  assert.throws(() => f.send(f.input(first.selection)));
  const next = f.preview();
  assert.notEqual(next.offer.version, first.offer.version);
  const name = "protected-decision:" + f.squash.id;
  const original = control(f.s.q, name)!;
  const changed = JSON.parse(original);
  changed.policy.release = head;
  save(f.s.q, name, JSON.stringify(changed));
  assert.throws(() => f.send(f.input(next.selection)));
  save(f.s.q, name, original);
  f.cutover.evidence.restart = "";
  assert.throws(() => f.send(f.input(next.selection)));
  assert.equal(flow(f.s.q, f.t)?.stage, "merging");
  assert.equal(control(f.s.q, "protected-decision:" + next.id), undefined);
  assert.equal(f.s.effects.length, 0);
});

test("human approvals and review requests remain evidence while revision changes and feedback block squash", (ctx) => {
  const f = installedFixture(ctx);
  f.send(f.input(f.preview().selection));
  f.ready();
  f.events.splice(1, 0, {
    event: "review_requested",
    id: 850,
    actor: user,
    requested_team: { id: 98 },
    created_at: f.events.at(-1)!.created_at,
  });
  const confirm = f.preview();
  assert.equal(confirm.offer.action, "confirm-ready");
  f.send(f.input(confirm.selection));
  const prior = f.preview();
  const review = {
    id: 1001,
    user: { id: 12345, login: "human-reviewer", type: "User" },
    body: "",
    state: "APPROVED",
    commit_id: head,
    submitted_at: f.tick(),
  };
  const event = { ...review, event: "reviewed", state: "approved" };
  f.remote.reviews.push(review);
  assert.throws(() => f.preview());
  f.events.push(event);
  const authorized = f.preview();
  assert.equal(authorized.offer.action, "operator-squash");
  assert.notEqual(authorized.offer.version, prior.offer.version);
  f.remote.reviews.push({
    ...review,
    id: 1004,
    state: "CHANGES_REQUESTED",
    body: "Please revise.",
  });
  assert.throws(() => f.preview(), /feedback/);
  assert.throws(() => f.send(f.input(authorized.selection)), /feedback/);
  assert.equal(
    control(f.s.q, "protected-decision:" + authorized.id),
    undefined,
  );
  f.remote.reviews.pop();
  assert.throws(() => f.send(f.input(prior.selection)));
  assert.equal(entry(f.s.q, project), undefined);
  for (const change of [
    { state: "CHANGES_REQUESTED" },
    { state: "DISMISSED" },
    { commit_id: base },
    { body: "Needs investigation" },
    { user: { ...review.user, type: "Bot" } },
    { performed_via_github_app: { id: 1 } },
    { id: 1002 },
  ]) {
    f.remote.reviews[0] = { ...review, ...change };
    assert.throws(() => f.preview());
  }
  f.remote.reviews[0] = review;
  for (const name of [
    "head_ref_force_pushed",
    "committed",
    "review_dismissed",
    "commented",
    "convert_to_draft",
    "ready_for_review",
  ]) {
    f.events.push({ event: name, id: 1003, sha: head });
    assert.throws(() => f.preview());
    f.events.pop();
  }
  f.events.splice(1, 1);
  assert.throws(() => f.preview());
  f.events.splice(1, 0, {
    event: "review_requested",
    id: 850,
    actor: user,
    requested_team: { id: 98 },
    created_at: f.events[1]!.created_at,
  });
  f.send(f.input(authorized.selection));
  assert.equal(entry(f.s.q, project)?.handoff?.receipt, authorized.id);
  Object.assign(f.remote.p, {
    state: "closed",
    merged: true,
    merged_at: f.tick(),
    auto_merge: null,
  });
  const result = f.send(f.input(f.preview().selection));
  assert.ok("result" in result && result.result === "merged");
  assert.equal(f.s.effects.length, 0);
});

test("drain during remote squash confirmation fences the transaction without consuming the request", (ctx) => {
  const f = reserveManual(ctx);
  const selection = f.preview();
  const parent = protectedFence();
  const worker = protectedFence(new Int32Array(parent.state.buffer));
  f.remote.beforeRead = (path) => {
    if (path === "compare/" + landed + "...main") parent.stop();
  };
  assert.throws(() =>
    protectedRequest(f.s.q, f.host, f.input(selection.selection), {
      ...f.session,
      fence: worker,
    }),
  );
  assert.equal(parent.draining, true);
  assert.equal(control(f.s.q, "protected-decision:" + selection.id), undefined);
  assert.equal(control(f.s.q, "protected-result:" + f.job), undefined);
  assert.equal(flow(f.s.q, f.t)?.stage, "merging");
  assert.ok(entry(f.s.q, project));
  assert.equal(f.s.effects.length, 0);
});

test("drain serializes with an admitted commit and cannot reopen admission", () => {
  const parent = protectedFence();
  const worker = protectedFence(new Int32Array(parent.state.buffer));
  worker.enter();
  parent.stop();
  assert.equal(parent.stopping, true);
  assert.equal(parent.draining, false);
  assert.throws(() => worker.enter());
  parent.leave();
  assert.equal(parent.draining, true);
  assert.throws(() => worker.enter());
});
