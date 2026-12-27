import { isDeepStrictEqual } from "node:util";
import {
  ciBlocks,
  control,
  flow,
  requiresHuman,
  save,
  target,
} from "./delivery.ts";
import { confirmedDraft, type DraftHost } from "./directed-draft.ts";
import { directedPanel } from "./directed-repair.ts";
import { activity, changeDraft, untracked } from "./discussion.ts";
import { author, operator, publisherPin } from "./identity.ts";
import { pullConflict } from "./intake.ts";
import {
  mergeFeedback,
  reserveIntegration,
  verifyCandidate,
  entry,
} from "./integration.ts";
import { draftAuthority } from "./live-draft.ts";
import { blocked } from "./main-repair.ts";
import { assignment } from "./pilot.ts";
import {
  checkExportPin,
  checkPilot,
  directedBuild,
  pilotProject as project,
} from "./pilot-scope.ts";
import { checkTask, localOnly, type Task } from "./policy.ts";
import {
  assessCI,
  digest,
  inspectPublished,
  type Endpoint,
  type Pull,
} from "./publisher.ts";
import { recoveryRestrictions } from "./recovery-restrictions.ts";
import { spec } from "./registry.ts";
import { history, reviewInput } from "./review-history.ts";
import { risk } from "./risk.ts";
import type { Queue } from "./state.ts";
import { targetFor, type Summary } from "./watch-main.ts";

// Qualification interface only. There is deliberately no live provider,
// command, environment switch or default route. Evidence references must be
// resolved and authenticated outside the candidate by the selected supervisor.
const source = targetFor(project)!;
const gates = [
  "directedPilot",
  "otherRepositoryQueue",
  "privateReplay",
  "extraRepair",
  "publishedReplay",
  "concurrency",
  "restart",
  "offlineRecovery",
] as const;
type Cutover = {
  operator: number;
  repository: number;
  branch: string;
  release: string;
  mode: "managed";
  automaticApproval: false;
  evidence: Record<(typeof gates)[number], string>;
  expires: number;
};
type Action = "ready" | "operator-squash";
export type Permission = {
  id: string;
  actor: number;
  source: "dashboard" | "cli";
  action: Action;
  version: string;
  expires: number;
};
export type ReadyRequest = Readonly<{
  id: string;
  version: string;
  repository: number;
  pr: number;
  node: string;
  topic: string;
  head: string;
  branch: string;
  base: string;
}>;
export type ProtectedHost = Pick<
  DraftHost,
  "api" | "publisherApp" | "guards" | "detail" | "openPulls" | "trustedTip"
> & {
  // These lookups are local, including inside SQLite reservations. Return
  // undefined on revocation, pause, stale selection or unresolved evidence.
  cutover(): Cutover | undefined;
  current(job: string, action: Action): Permission | undefined;
  // Trusted supervisor boundary. Dispatch must enforce the exact PR and
  // revision through mutation completion, including against other writers.
  // A preflight GET followed by ordinary GraphQL cannot implement this.
  // Settle authenticates the durable outcome for this exact request. A
  // not-applied result must also permanently fence any delayed dispatch.
  // A draft observation or a timeout alone is never terminal evidence.
  readiness: {
    dispatch<T>(request: ReadyRequest, body: unknown): T;
    settle(request: ReadyRequest): "applied" | "not-applied" | "unknown";
  };
  inspect(t: Task): { commit: string; tree: string; patch: string };
};

const hash = (value: unknown) => digest(JSON.stringify(value));
const validId = (id: number) => Number.isSafeInteger(id) && id > 0;
const oid = (s: string) => /^[a-f0-9]{40}$/.test(s);
const readyKey = (job: string) => "protected-ready:" + job;
const priorReadyKey = (job: string) => "protected-not-applied:" + job;
const useKey = (id: string) => "protected-decision:" + id;

function local(q: Queue, job: string, host: ProtectedHost) {
  const policy = host.cutover();
  const registration = spec(project);
  if (
    !policy ||
    policy.operator !== operator ||
    policy.repository !== source.repositoryId ||
    policy.branch !== source.branch ||
    policy.mode !== "managed" ||
    policy.automaticApproval !== false ||
    !oid(policy.release) ||
    !Number.isSafeInteger(policy.expires) ||
    policy.expires <= Date.now() ||
    gates.some((key) => !/^[a-f0-9]{64}$/.test(policy.evidence?.[key])) ||
    !registration.automaticDelivery ||
    registration.autonomy !== "directed" ||
    registration.verification !== "conductor-check"
  )
    throw Error("Protected cutover disabled or unqualified");

  const row = q.db
    .prepare("SELECT task FROM jobs WHERE id=? AND project=? AND status='held'")
    .get(job, project);
  if (!row) throw Error("Expected reviewed directed build");
  const t: Task = JSON.parse(String(row.task));
  checkTask(t);
  const f = flow(q, t);
  if (
    !directedBuild(t) ||
    t.kind !== "build" ||
    t.id !== job ||
    !t.brief ||
    !f ||
    f.project !== project ||
    f.job !== job ||
    f.stage !== "held" ||
    f.root !== "draft-dashboard-" + t.brief.issue ||
    !f.pr ||
    !validId(f.pr) ||
    !f.head ||
    !oid(f.head) ||
    !f.tree ||
    !oid(f.tree) ||
    !f.digest ||
    f.feedback !== null ||
    localOnly(t) ||
    risk(t) !== "R3" ||
    !requiresHuman(q, t, f.root)
  )
    throw Error("Expected held, reviewed directed PR");
  const parent = control(q, "pilot-repair-parent:" + job);
  checkPilot(q, t, parent);
  checkExportPin(q, t, t.base);
  if (
    q.paused(project) ||
    blocked(q, project, f.root) ||
    q.maintenanceHold(t) ||
    q.db
      .prepare("SELECT 1 FROM integrations WHERE job=? AND mode='diagnostic'")
      .get(job) ||
    ciBlocks(q).some((b) => b.project === project) ||
    recoveryRestrictions(q.db, project, f.root, job).length ||
    mergeFeedback(q, f.root, f.head) ||
    [
      "local:",
      "feedback:",
      "partial:",
      "ci-stop:",
      "ambiguous-notice:",
      "dirty:",
    ].some((prefix) =>
      [f.root, job].some((id) => control(q, prefix + id) !== undefined),
    ) ||
    q.db
      .prepare(
        "SELECT 1 FROM pull_status WHERE job=? AND state IN ('conflict','closed','merged')",
      )
      .get(job) ||
    q.db
      .prepare("SELECT 1 FROM deliveries WHERE project=? AND job<>? AND pr=?")
      .get(project, job, f.pr)
  )
    throw Error("Integration restricted or disputed");
  const receipt = draftAuthority(q, t, () => true).current(job);
  const draft = control(q, "draft:" + f.root) === "yes";
  if (!receipt || !oid(receipt.commit) || receipt.repository !== source.repo)
    throw Error("Missing verified draft permission");
  confirmedDraft(q, t, f, receipt, draft);
  const rounds = history(q, f.root);
  const { last: panel, results } = directedPanel(q, t, rounds.at(-2), {
    root: f.root,
    job,
    base: t.base,
    patch: f.digest,
    head: f.head,
    attempt: f.attempt,
  });
  const final = rounds.at(-1);
  const reviewer: Task = {
    ...t,
    id: job + "-review",
    kind: "review",
    priority: 0,
    parent: job,
  };
  const input = final?.inputs[0];
  if (
    control(q, "directed-reviewed:" + job) !==
      JSON.stringify([
        reviewer.id,
        f.pr,
        t.base,
        f.head,
        f.tree,
        f.digest,
        f.attempt,
      ]) ||
    panel.decision.action !== "final-review" ||
    panel.decision.blockers.length ||
    panel.inputs.some((i) => i.verdict !== "complete") ||
    final?.phase !== "review" ||
    !isDeepStrictEqual(final.pin, panel.pin) ||
    final.decision.revision !== panel.pin.revision ||
    final.decision.action !== "final-review" ||
    final.decision.blockers.length ||
    final.inputs.length !== 1 ||
    input?.verdict !== "approve" ||
    !isDeepStrictEqual(
      input,
      reviewInput(reviewer, { ...input, review: input }),
    ) ||
    !q.db
      .prepare(
        "SELECT 1 FROM jobs WHERE id=? AND project=? AND status='ready' AND task=?",
      )
      .get(reviewer.id, project, JSON.stringify(reviewer))
  )
    throw Error("Expected independent approval of this exact revision");

  const candidate = {
    repository: source.repositoryId,
    branch: source.branch,
    issue: t.brief.issue,
    requirements: t.brief.hash,
    root: f.root,
    job,
    pr: f.pr,
    topic: f.branch,
    base: t.base,
    head: f.head,
    tree: f.tree,
    commit: receipt.commit,
    patch: f.digest,
    reviews: hash([rounds, results]),
    draftPermission: hash(receipt),
  };
  const pending = control(q, readyKey(job));
  const priorReady = control(q, priorReadyKey(job));
  let request: ReadyRequest | undefined;
  if (pending !== undefined) {
    const ready = JSON.parse(pending);
    const spent = JSON.parse(control(q, useKey(ready.id)) ?? "null");
    const { node, version, action, ci, ...original } = spent?.offer ?? {};
    if (
      ready.candidate !== hash(candidate) ||
      !ready.id ||
      spent?.decision?.id !== ready.id ||
      spent.decision.action !== "ready" ||
      action !== "ready" ||
      !ci ||
      typeof node !== "string" ||
      !node ||
      !/^[a-f0-9]{64}$/.test(version) ||
      spent.decision.version !== version ||
      !isDeepStrictEqual(original, candidate)
    )
      throw Error("Readiness reservation changed");
    request = Object.freeze({
      id: ready.id,
      version,
      node,
      repository: candidate.repository,
      pr: candidate.pr,
      topic: candidate.topic,
      head: candidate.head,
      branch: candidate.branch,
      base: candidate.base,
    });
  } else if (!draft) throw Error("Missing separate readiness decision");
  return {
    t,
    f,
    receipt,
    candidate,
    draft,
    pending,
    request,
    version: hash([policy, candidate, draft, pending, priorReady, f.updated]),
  };
}

// Context names alone can also occur in an unrelated Actions workflow.
// Require those very check runs to be the jobs of the pinned PR workflow.
function checks(api: Endpoint, p: Pull) {
  const head = p.head.sha;
  const runs = verifyCandidate(
    { project, branch: source.branch, mode: "managed", base: p.base.sha, head },
    api,
  );
  if (!p.draft && assessCI(project, head, p, runs).kind !== "merge")
    throw Error("Ready PR is not green and clean");
  type RunRef = { ref: string; sha: string; repo: { id: number } };
  type PullRun = Omit<Summary, "pull_requests"> & {
    pull_requests: { number: number; head: RunRef; base: RunRef }[];
  };
  const page = api<{ total_count: number; workflow_runs: PullRun[] }>(
    "actions/workflows/" +
      source.workflow +
      "/runs?event=pull_request&head_sha=" +
      head +
      "&per_page=100",
  );
  const run = page.workflow_runs[0];
  const linked = run?.pull_requests?.[0];
  if (
    page.total_count !== 1 ||
    page.workflow_runs.length !== 1 ||
    !run ||
    !validId(run.id) ||
    !validId(run.run_attempt) ||
    run.workflow_id !== source.workflow ||
    run.event !== "pull_request" ||
    run.head_sha !== head ||
    run.head_branch !== p.head.ref ||
    !Array.isArray(run.pull_requests) ||
    run.pull_requests.length !== 1 ||
    !linked ||
    linked.number !== p.number ||
    linked.head?.repo?.id !== source.repositoryId ||
    linked.head.ref !== p.head.ref ||
    linked.head.sha !== head ||
    linked.base?.repo?.id !== source.repositoryId ||
    linked.base.ref !== source.branch ||
    linked.base.sha !== p.base.sha ||
    [run.repository, run.head_repository].some(
      (r) => r.id !== source.repositoryId || r.full_name !== source.repo,
    ) ||
    run.status !== "completed" ||
    run.conclusion !== "success"
  )
    throw Error("Missing trusted PR workflow");
  const attempt = api<{
    total_count: number;
    jobs: {
      name: string;
      id: number;
      run_id: number;
      run_attempt: number;
      head_sha: string;
      status: string;
      conclusion: string;
    }[];
  }>(
    "actions/runs/" +
      run.id +
      "/attempts/" +
      run.run_attempt +
      "/jobs?per_page=100",
  );
  if (attempt.jobs.length !== attempt.total_count)
    throw Error("Incomplete workflow jobs");
  const jobs = source.jobs.map((name) => {
    const match = attempt.jobs.filter((j) => j.name === name);
    const j = match[0];
    if (
      match.length !== 1 ||
      !j ||
      !validId(j.id) ||
      j.id !== runs.find((r) => r.name === name)?.id ||
      j.head_sha !== head ||
      j.run_id !== run.id ||
      j.run_attempt !== run.run_attempt ||
      j.status !== "completed" ||
      j.conclusion !== "success"
    )
      throw Error("Untrusted platform check " + name);
    return j.id;
  });
  if (new Set(jobs).size !== jobs.length) throw Error("Duplicate platform job");
  return {
    workflow: source.workflow,
    run: run.id,
    attempt: run.run_attempt,
    jobs,
  };
}

function inspect(
  q: Queue,
  state: ReturnType<typeof local>,
  host: ProtectedHost,
  draft: boolean,
) {
  const { t, f, receipt, candidate: c } = state;
  const dest = { ...target(q, t, f), draft };
  const p = inspectPublished(
    dest,
    host.api,
    null,
    undefined,
    author(receipt.publisher),
  );
  if (
    !p.node_id ||
    (state.request && p.node_id !== state.request.node) ||
    p.user.type !== "Bot" ||
    p.head.repo.id !== c.repository ||
    p.base.repo.id !== c.repository ||
    p.mergeable !== true ||
    p.mergeable_state === "dirty"
  )
    throw Error("PR ownership or mergeability changed");
  if (untracked(q, dest, activity(p, host.api, true)).length)
    throw Error("Unprocessed PR feedback");
  return p;
}

function observe(
  q: Queue,
  state: ReturnType<typeof local>,
  host: ProtectedHost,
) {
  const { t, receipt, candidate: c, draft } = state;
  if (
    draft &&
    (typeof host.readiness?.dispatch !== "function" ||
      typeof host.readiness?.settle !== "function")
  )
    throw Error("Missing conditional readiness provider");
  const app = host.publisherApp();
  const user = host.api<{ id: number; type: string; login: string }>("user");
  if (
    !app ||
    publisherPin(project, app).id !== receipt.publisher.installationId ||
    app.appId !== receipt.publisher.appId ||
    app.slug !== receipt.publisher.slug ||
    user.id !== operator ||
    user.login !== "richard-berg" ||
    user.type !== "User"
  )
    throw Error("Operator or publisher changed");
  if (!host.api.prepareWrite) throw Error("Missing scoped App preflight");
  host.api.prepareWrite();
  host.guards(project, true);
  const saved = host.inspect(t);
  if (
    saved.commit !== c.commit ||
    saved.tree !== c.tree ||
    digest(saved.patch) !== c.patch
  )
    throw Error("Saved candidate changed");
  const issue = host.detail(project, c.issue);
  const pulls = host.openPulls(project);
  const others = pulls.filter(
    (p) => p.number !== c.pr || p.headRefName !== c.topic,
  );
  if (
    issue.number !== c.issue ||
    issue.title !== receipt.copy.title ||
    assignment(issue, c.base).brief!.hash !== c.requirements ||
    pulls.length !== others.length + 1 ||
    others.some((p) => p.headRefName === c.topic || p.number === c.pr) ||
    pullConflict(issue, others)
  )
    throw Error("Issue or competing PR changed");
  const pr = inspect(q, state, host, draft);
  const ci = checks(host.api, pr);
  if (host.trustedTip(project) !== c.base)
    throw Error("Main advanced. Repeat verification and review");
  const latest = inspect(q, state, host, draft);
  if (
    latest.node_id !== pr.node_id ||
    (!draft && latest.mergeable_state !== "clean")
  )
    throw Error("PR changed during admission");
  const action: Action = draft ? "ready" : "operator-squash";
  const offer = {
    ...c,
    action,
    ci,
    node: latest.node_id,
    version: hash([state.version, action, ci, latest.node_id]),
  };
  return { offer, latest };
}

// Read only. The caller displays this version before accepting either action.
export function protectedOffer(q: Queue, job: string, host: ProtectedHost) {
  const state = local(q, job, host);
  if (state.draft && state.pending) throw Error("Reconcile readiness first");
  if (entry(q, project)) throw Error("Integration already reserved");
  return observe(q, state, host).offer;
}

function confirmReady(
  q: Queue,
  state: ReturnType<typeof local>,
  host: ProtectedHost,
) {
  const { request, pending } = state;
  const job = state.candidate.job;
  if (!request || !pending || !state.draft)
    throw Error("Missing pending readiness");
  const outcome = host.readiness.settle(request);
  if (outcome !== "applied" && outcome !== "not-applied")
    throw Error("Readiness outcome unresolved. Reconcile before retrying");
  inspect(q, state, host, outcome === "not-applied");
  q.tx(() => {
    if (local(q, job, host).version !== state.version)
      throw Error("Readiness changed");
    if (outcome === "not-applied") {
      if (
        !q.db
          .prepare("DELETE FROM controls WHERE name=? AND value=?")
          .run(readyKey(job), pending).changes
      )
        throw Error("Readiness reservation changed");
      // Retain the spent decision and invalidate every earlier offer.
      save(q, priorReadyKey(job), request.id);
      q.event(
        job,
        "Readiness was not applied on " +
          request.head +
          ". A new operator decision is required.",
      );
      return;
    }
    save(q, "draft:" + state.f.root, "no");
    q.event(
      job,
      "Confirmed ready on " +
        state.candidate.head +
        ". Separate operator squash required.",
    );
  });
  return outcome === "not-applied"
    ? ("not-applied" as const)
    : ("ready" as const);
}

// The caller dispatches one authenticated request, never a sweep. A lost
// readiness response takes the observation path even if a grant is replayed.
export function advanceProtected(q: Queue, job: string, host: ProtectedHost) {
  const state = local(q, job, host);
  if (state.draft && state.pending) return confirmReady(q, state, host);
  if (entry(q, project)) throw Error("Integration already reserved");
  const { offer, latest } = observe(q, state, host);
  const { action, version } = offer;
  const decision = host.current(job, action);
  if (!decision) throw Error("Missing separate operator decision");
  const binding = JSON.stringify(decision);
  const reserve = () => {
    if (
      local(q, job, host).version !== state.version ||
      !/^[a-zA-Z0-9_-]{1,100}$/.test(decision.id) ||
      decision.actor !== operator ||
      !["dashboard", "cli"].includes(decision.source) ||
      decision.action !== action ||
      decision.version !== version ||
      !Number.isSafeInteger(decision.expires) ||
      decision.expires <= Date.now() ||
      JSON.stringify(host.current(job, action)) !== binding ||
      control(q, useKey(decision.id)) !== undefined
    )
      throw Error("Stale, reused or unauthorized operator decision");
    q.db
      .prepare("INSERT INTO controls VALUES(?,?)")
      .run(useKey(decision.id), JSON.stringify({ decision, offer }));
    return true;
  };
  if (action === "ready") {
    q.tx(() => {
      reserve();
      q.db
        .prepare("INSERT INTO controls VALUES(?,?)")
        .run(
          readyKey(job),
          JSON.stringify({ candidate: hash(state.candidate), id: decision.id }),
        );
      q.event(job, "Reserved readiness for " + offer.head);
    });
    const reserved = local(q, job, host);
    const request = reserved.request;
    if (
      !reserved.draft ||
      !request ||
      request.id !== decision.id ||
      request.version !== version ||
      request.node !== latest.node_id
    )
      throw Error("Readiness reservation changed");
    // Keep the existing mutation and response validation, but never send a
    // node-only mutation through the ordinary GitHub endpoint.
    const conditional: Endpoint = <T>(
      path: string,
      method?: string,
      body?: unknown,
    ) => {
      if (path !== "graphql" || method !== "POST" || !body)
        throw Error("Unexpected readiness mutation");
      return host.readiness.dispatch<T>(request, body);
    };
    changeDraft(latest, conditional, false);
    return confirmReady(q, reserved, host);
  }
  // manual:true is permanent. Reserve the managed target and let the
  // operator perform the protected squash. No App merge, approval or push.
  reserveIntegration(
    q,
    {
      project,
      repository: offer.repository,
      branch: offer.branch,
      mode: "managed",
      job,
      root: offer.root,
      pr: offer.pr,
      head: offer.head,
      base: offer.base,
      tree: offer.tree,
      digest: offer.patch,
      at: Date.now(),
      handoff: {
        topic: offer.topic,
        publisher: author(state.receipt.publisher),
        receipt: decision.id,
        evidence: version,
      },
    },
    reserve,
  );
  return "awaiting-operator" as const;
}
