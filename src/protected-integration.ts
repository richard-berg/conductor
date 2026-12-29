import { isDeepStrictEqual } from "node:util";
import { requireClear } from "./denials.ts";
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
  reconcileEntry,
  entry,
  type Entry,
} from "./integration.ts";
import { draftAuthority } from "./live-draft.ts";
import { blocked } from "./main-repair.ts";
import { assignment } from "./pilot.ts";
import {
  checkExportPin,
  checkPilot,
  directedBuild,
  permitsDraftReplay,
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
import { inputs as releaseInputs } from "./release-archive.ts";
import { risk } from "./risk.ts";
import type { Queue } from "./state.ts";
import { targetFor, type Summary } from "./watch-main.ts";

// The installed supervisor resolves qualification outside the candidate.
// The ordinary publisher is never a readiness mutation provider.
const source = targetFor(project)!;
export const gates = [
  "directedPilot",
  "otherRepositoryQueue",
  "privateReplay",
  "extraRepair",
  "publishedReplay",
  "concurrency",
  "restart",
  "offlineRecovery",
] as const;
export type Cutover = {
  operator: number;
  repository: number;
  branch: string;
  release: string;
  mode: "managed";
  automaticApproval: false;
  evidence: Record<(typeof gates)[number], string>;
  expires: number;
};
export type Action =
  "ready" | "confirm-ready" | "operator-squash" | "confirm-squash";
export type Permission = {
  id: string;
  actor: number;
  source: "dashboard" | "cli";
  action: Action;
  version: string;
  expires: number;
  ticket?: string;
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

export type ManualHost = Omit<ProtectedHost, "readiness"> & {
  readiness: "operator";
};
type Host = ProtectedHost | ManualHost;
function manual(host: Host): host is ManualHost {
  return host.readiness === "operator";
}
const hash = (value: unknown) => digest(JSON.stringify(value));
const validId = (id: number) => Number.isSafeInteger(id) && id > 0;
const oid = (s: string) => /^[a-f0-9]{40}$/.test(s);
const readyKey = (job: string) => "protected-ready:" + job;
const priorReadyKey = (job: string) => "protected-not-applied:" + job;
const useKey = (id: string) => "protected-decision:" + id;

const confirmedKey = (job: string) => "protected-confirmed:" + job;
type Timeline = {
  before: string;
  event: number;
  at: number;
  additions?: string[];
};
function continuesTimeline(current: Timeline, confirmed: Timeline) {
  return (
    current.before === confirmed.before &&
    current.event === confirmed.event &&
    current.at === confirmed.at &&
    (confirmed.additions ?? []).every(
      (value, index) => current.additions?.[index] === value,
    )
  );
}
function checkedPolicy(policy: Cutover | undefined, at: number) {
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
    !Number.isSafeInteger(at) ||
    policy.expires <= at ||
    gates.some(
      (key) =>
        typeof policy.evidence?.[key] !== "string" ||
        !/^[a-f0-9]{64}$/.test(policy.evidence[key]),
    ) ||
    !registration.automaticDelivery ||
    registration.autonomy !== "directed" ||
    registration.verification !== "conductor-check"
  )
    throw Error("Protected cutover disabled or unqualified");
  return policy;
}
function local(q: Queue, job: string, host: Host, reservation?: Entry) {
  const policy = checkedPolicy(host.cutover(), Date.now());
  // Only a previously reserved squash can use historical qualification to
  // authenticate its evidence. Every new decision requires live qualification.
  const recorded = reservation?.handoff?.manual
    ? JSON.parse(control(q, useKey(reservation.handoff.receipt)) ?? "null")
    : undefined;
  const originalPolicy =
    reservation && recorded?.policy !== undefined
      ? checkedPolicy(recorded.policy, reservation.at)
      : policy;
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
    f.stage !== (reservation ? "merging" : "held") ||
    (reservation && f.updated !== reservation.at) ||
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
  const replay = q.db
    .prepare(
      "SELECT previous,digest FROM integrations WHERE job=? AND mode='replay'",
    )
    .get(job);
  const parent = control(q, "pilot-repair-parent:" + job);
  if (
    replay &&
    (parent !== undefined ||
      !permitsDraftReplay(q, t) ||
      replay.digest !== f.digest)
  )
    throw Error("Directed replay permission or verification changed");
  checkPilot(q, t, replay ? String(replay.previous) : parent);
  checkExportPin(q, t, t.base);
  if (
    q.paused(project) ||
    blocked(q, project, f.root) ||
    q.maintenanceHold(t) ||
    q.db
      .prepare("SELECT 1 FROM integrations WHERE job=? AND mode='diagnostic'")
      .get(job) ||
    ciBlocks(q).some((b) => b.project === project) ||
    // Reconciliation requires exactly the expected pending integration.
    // squashReceipt proves sole ownership before offering or consuming it.
    !isDeepStrictEqual(
      recoveryRestrictions(q.db, project, f.root, job),
      reservation ? ["integration pending"] : [],
    ) ||
    mergeFeedback(q, f.root, f.head) ||
    [
      "local:",
      "freeze:",
      "ambiguous:",
      "directed-rereview:",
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
  if (
    !!receipt.replay !== !!replay ||
    (replay && receipt.replay?.job !== replay.previous)
  )
    throw Error("Directed replay verification changed");
  requireClear(q, project, f.root, draft ? "ready" : "merge");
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
  const updated = reservation?.handoff?.manual?.updated ?? f.updated;
  const revision = (isDraft: boolean, pendingValue: string | undefined) =>
    hash([
      originalPolicy,
      candidate,
      isDraft,
      pendingValue,
      priorReady,
      updated,
    ]);
  let request: ReadyRequest | undefined;
  let handoff:
    | {
        before: string;
        at: number;
        expires: number;
        ci: unknown;
        confirmed?: Timeline;
      }
    | undefined;
  if (pending !== undefined) {
    const ready = JSON.parse(pending);
    const spent = JSON.parse(control(q, useKey(ready.id)) ?? "null");
    const { node, version, action, ci, timeline, ...original } =
      spent?.offer ?? {};
    if (
      ready.candidate !== hash(candidate) ||
      !ready.id ||
      spent?.decision?.id !== ready.id ||
      spent.decision.action !== "ready" ||
      spent.decision.actor !== operator ||
      !["dashboard", "cli"].includes(spent.decision.source) ||
      manual(host) !== (timeline !== undefined) ||
      action !== "ready" ||
      !ci ||
      typeof node !== "string" ||
      !node ||
      !/^[a-f0-9]{64}$/.test(version) ||
      spent.decision.version !== version ||
      !isDeepStrictEqual(original, candidate)
    )
      throw Error("Readiness reservation changed");
    if (manual(host)) {
      if (
        !timeline ||
        !/^[a-f0-9]{64}$/.test(timeline.before) ||
        timeline.event !== 0 ||
        timeline.at !== 0 ||
        !Number.isSafeInteger(spent.at) ||
        !Number.isSafeInteger(spent.decision.expires) ||
        spent.at >= spent.decision.expires ||
        spent.decision.expires > originalPolicy.expires ||
        !/^[a-f0-9]{64}$/.test(spent.decision.ticket ?? "") ||
        version !==
          hash([revision(true, undefined), action, ci, node, timeline])
      )
        throw Error("Manual readiness evidence changed");
      handoff = {
        before: timeline.before,
        at: spent.at,
        expires: spent.decision.expires,
        ci,
      };
      const confirmation = control(q, confirmedKey(job));
      if (draft && confirmation !== undefined)
        throw Error("Conflicting readiness receipt");
      if (!draft) {
        const proof = JSON.parse(
          control(q, useKey(confirmation ?? "")) ?? "null",
        );
        const event = proof?.offer?.timeline;
        if (
          !confirmation ||
          proof?.decision?.id !== confirmation ||
          proof.decision.actor !== operator ||
          proof.decision.action !== "confirm-ready" ||
          !/^[a-f0-9]{64}$/.test(proof.decision.ticket ?? "") ||
          !Number.isSafeInteger(proof.at) ||
          !Number.isSafeInteger(proof.decision.expires) ||
          proof.at >= proof.decision.expires ||
          proof.decision.expires > originalPolicy.expires ||
          !["dashboard", "cli"].includes(proof.decision.source) ||
          !event ||
          event.before !== timeline.before ||
          !validId(event.event) ||
          !Number.isSafeInteger(event.at) ||
          event.at <= spent.at ||
          event.at >= spent.decision.expires ||
          event.at > proof.at ||
          (reservation && proof.at > reservation.at) ||
          proof.decision.version !==
            hash([revision(true, pending), "confirm-ready", ci, node, event]) ||
          !isDeepStrictEqual(proof.offer, {
            ...candidate,
            action: "confirm-ready",
            ci,
            node,
            timeline: event,
            version: proof.decision.version,
          })
        )
          throw Error("Missing exact operator readiness confirmation");
        handoff.confirmed = event;
      }
    }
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
    handoff,
    updated,
    policy,
    originalPolicy,
    version: revision(draft, pending),
  };
}

// The workflow ID and green step names can survive a change to the command.
// Check the same immutable inputs as release export, even after a restart.
function verifyInputs(api: Endpoint, state: ReturnType<typeof local>) {
  const release = state.originalPolicy.release;
  const commit = api<{ sha: string; tree: { sha: string } }>(
    "git/commits/" + release,
  );
  if (
    commit.sha !== release ||
    typeof commit.tree?.sha !== "string" ||
    !oid(commit.tree.sha)
  )
    throw Error("Missing qualified release for verification inputs");
  const blobs = (sha: string) => {
    const page = api<{
      sha: string;
      truncated: boolean;
      tree: { path: string; type: string; mode: string; sha: string }[];
    }>("git/trees/" + sha + "?recursive=1");
    if (
      page.sha !== sha ||
      page.truncated !== false ||
      !Array.isArray(page.tree)
    )
      throw Error("Incomplete verification input tree");
    return releaseInputs.map((path) => {
      const matches = page.tree.filter(
        (row) => row.path.toLowerCase() === path.toLowerCase(),
      );
      const file = matches[0];
      if (
        matches.length !== 1 ||
        !file ||
        file.path !== path ||
        file.type !== "blob" ||
        !["100644", "100755"].includes(file.mode) ||
        typeof file.sha !== "string" ||
        !oid(file.sha)
      )
        throw Error("Missing or unsafe verification input " + path);
      return [file.mode, file.sha];
    });
  };
  if (!isDeepStrictEqual(blobs(commit.tree.sha), blobs(state.candidate.tree)))
    throw Error("Candidate verification inputs differ from qualified release");
}

// Context names alone can also occur in an unrelated Actions workflow.
// Require those very check runs to be the jobs of the pinned PR workflow.
type CheckEvidence = {
  workflow: number;
  run: number;
  attempt: number;
  jobs: number[];
  checks: number[];
};
function checks(
  api: Endpoint,
  p:
    | Pull
    | {
        number: number;
        head: { ref: string; sha: string };
        base: { sha: string };
      },
  reserved?: CheckEvidence,
): CheckEvidence {
  const head = p.head.sha;
  const runs = verifyCandidate(
    { project, branch: source.branch, mode: "managed", base: p.base.sha, head },
    api,
  );
  if (
    runs.some(
      (r) =>
        r.head_sha !== head ||
        r.status !== "completed" ||
        r.conclusion !== "success",
    )
  )
    throw Error("Combined candidate has incomplete or unsuccessful checks");
  if (
    "draft" in p &&
    !p.draft &&
    assessCI(project, head, p, runs).kind !== "merge"
  )
    throw Error("Ready PR is not green and clean");
  type RunRef = { ref: string; sha: string; repo: { id: number } };
  type PullRun = Omit<Summary, "pull_requests"> & {
    path: string;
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
  // GitHub can remove a merged PR from the run's pull_requests list.
  // Only the original squash reservation can supply that association.
  // Recheck the entire CI receipt below and the actual merge in reconcileEntry.
  const detached = reserved && run?.pull_requests?.length === 0;
  const exactLink =
    run?.pull_requests?.length === 1 &&
    linked?.number === p.number &&
    linked.head?.repo?.id === source.repositoryId &&
    linked.head.ref === p.head.ref &&
    linked.head.sha === head &&
    linked.base?.repo?.id === source.repositoryId &&
    linked.base.ref === source.branch &&
    linked.base.sha === p.base.sha;
  if (
    page.total_count !== 1 ||
    page.workflow_runs.length !== 1 ||
    !run ||
    !validId(run.id) ||
    !validId(run.run_attempt) ||
    run.workflow_id !== source.workflow ||
    run.path !== ".github/workflows/check.yml" ||
    run.event !== "pull_request" ||
    run.head_sha !== head ||
    run.head_branch !== p.head.ref ||
    !Array.isArray(run.pull_requests) ||
    (!exactLink && !detached) ||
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
      check_run_url?: string;
      labels: string[];
      runner_group_name: string;
      steps: { name: string; status: string; conclusion: string }[];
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
    const check = runs.find((r) => r.name === name);
    const stepName = name === "lifecycle (ubuntu-24.04)"
      ? "Verify Linux release lifecycle"
      : "Run pnpm check";
    const verification = Array.isArray(j?.steps)
      ? j.steps.filter((step) => step.name === stepName)
      : [];
    if (
      match.length !== 1 ||
      !j ||
      !validId(j.id) ||
      j.runner_group_name !== "GitHub Actions" ||
      !Array.isArray(j.labels) ||
      j.labels.length !== 1 ||
      typeof j.labels[0] !== "string" ||
      j.labels[0] !== "ubuntu-24.04" ||
      verification.length !== 1 ||
      verification[0]?.status !== "completed" ||
      verification[0].conclusion !== "success" ||
      !check ||
      !validId(check.id) ||
      (j.check_run_url === undefined
        ? j.id !== check.id
        : j.check_run_url !==
          "https://api.github.com/repos/" +
            source.repo +
            "/check-runs/" +
            check.id) ||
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
  const evidence = {
    workflow: source.workflow,
    run: run.id,
    attempt: run.run_attempt,
    jobs,
    checks: source.jobs.map((name) => runs.find((r) => r.name === name)!.id),
  };
  if (reserved && !isDeepStrictEqual(evidence, reserved))
    throw Error("Squash checks changed");
  return evidence;
}

// A submitted, text-free human approval on this head is evidence only.
// Require the same identity and timestamp in reviews and the timeline.
function approval(value: unknown, head: string) {
  const r = value as {
    id: number;
    state: string;
    commit_id: string;
    submitted_at: string;
    user?: { id: number; login: string; type: string };
    body?: string | null;
    performed_via_github_app?: unknown;
  };
  if (
    !r ||
    !validId(r.id) ||
    !["APPROVED", "approved"].includes(r.state) ||
    r.commit_id !== head ||
    r.user?.type !== "User" ||
    !validId(r.user.id) ||
    typeof r.user.login !== "string" ||
    !r.user.login ||
    (r.user.id === operator) !== (r.user.login === "richard-berg") ||
    (r.body !== null && r.body !== "") ||
    r.performed_via_github_app != null ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(r.submitted_at)
  )
    return;
  const at = Date.parse(r.submitted_at);
  if (!Number.isSafeInteger(at) || at > Date.now()) return;
  return {
    at,
    pin: hash([r.id, head, r.user.id, r.user.login, r.submitted_at]),
  };
}

function inspect(
  q: Queue,
  state: ReturnType<typeof local>,
  host: Host,
  draft: boolean,
) {
  const { t, f, receipt, candidate: c } = state;
  const dest = { ...target(q, t, f), draft };
  const manualReview = manual(host) && !draft && !!state.handoff;
  const discussion = (pull: Pull, api: Endpoint) => {
    const approvals: string[] = [];
    const items = activity(pull, api, true).filter(({ kind, c: item }) => {
      if (!manualReview || kind !== "review") return true;
      const accepted = approval(item, c.head);
      if (!accepted) return true;
      approvals.push(accepted.pin);
      return false;
    });
    if (untracked(q, dest, items).length)
      throw Error("Unprocessed PR feedback");
    return approvals.sort();
  };
  // Use the same feedback classification during publisher inspection and
  // the forced reread. The timeline must independently match every approval.
  let initial: string[] | undefined;
  const p = inspectPublished(
    manualReview
      ? {
          ...dest,
          discussion(pull: Pull, api: Endpoint) {
            initial = discussion(pull, api);
          },
        }
      : dest,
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
  const approvals = discussion(p, host.api);
  if (initial && !isDeepStrictEqual(initial, approvals))
    throw Error("Approval history changed during inspection");
  return { ...p, approvals };
}

// GitHub's ready_for_review event can have a null commit_id. In that case
// require the exact prior history and operator event. Only independently
// matched approvals and review requests may accompany that event.
export function operatorTimeline(
  api: Endpoint,
  pr: number,
  topic: string,
  head: string,
  prior?: { before: string; at: number; expires: number; confirmed?: Timeline },
  approvals: readonly string[] = [],
): Timeline {
  type Event = {
    event: string;
    id?: number;
    sha?: string;
    commit_id?: string | null;
    actor?: { id: number; login: string; type: string };
    created_at?: string;
    performed_via_github_app?: unknown;
    requested_reviewer?: { id: number };
    requested_team?: { id: number };
  };
  const events = api<Event[]>("issues/" + pr + "/timeline?per_page=100");
  if (!Array.isArray(events) || !events.length || events.length >= 100)
    throw Error("Incomplete PR timeline");
  const readyIndex = prior
    ? events.findIndex((e) => e?.event === "ready_for_review")
    : -1;
  if (prior && readyIndex < 0) throw Error("Missing operator readiness event");
  const later = prior ? events.splice(readyIndex + 1) : [];
  const last = prior ? events.pop() : undefined;
  const ids = events.map((e) => {
    if (
      !e ||
      typeof e.event !== "string" ||
      !e.event ||
      [
        "ready_for_review",
        "convert_to_draft",
        "converted_to_draft",
        "head_ref_force_pushed",
        "head_ref_deleted",
        "head_ref_restored",
        "base_ref_changed",
        "closed",
        "reopened",
        "merged",
      ].includes(e.event)
    )
      throw Error("Ambiguous PR revision history");
    if (e.event === "committed" && e.sha && oid(e.sha)) return [e.event, e.sha];
    if (!e.id || !validId(e.id)) throw Error("Unidentified PR event");
    return [e.event, e.id, e.commit_id, e.actor?.id, e.created_at];
  });
  const fingerprint = () => hash([source.repositoryId, pr, topic, head, ids]);
  // Automatic reviewer requests can precede the readiness event in the same
  // response. Recover only the exact pinned prefix, never skip a revision.
  const requests: Event[] = [];
  while (
    prior &&
    fingerprint() !== prior.before &&
    events.at(-1)?.event === "review_requested"
  ) {
    requests.unshift(events.pop()!);
    ids.pop();
  }
  const ref = api<{ ref: string; object: { type: string; sha: string } }>(
    "git/ref/heads/" + topic,
  );
  if (
    new Set(ids.map((i) => JSON.stringify(i))).size !== ids.length ||
    events.filter((e) => e.event === "committed" && e.sha === head).length !==
      1 ||
    ref.ref !== "refs/heads/" + topic ||
    ref.object.type !== "commit" ||
    ref.object.sha !== head
  )
    throw Error("Unconfirmed PR head history");
  const before = fingerprint();
  if (!prior) return { before, event: 0, at: 0 };
  const at = Date.parse(last?.created_at ?? "");
  if (
    before !== prior.before ||
    last?.event !== "ready_for_review" ||
    !last.id ||
    !validId(last.id) ||
    events.some((e) => e.id === last.id) ||
    last.actor?.id !== operator ||
    last.actor.login !== "richard-berg" ||
    last.actor.type !== "User" ||
    last.performed_via_github_app != null ||
    (last.commit_id != null && last.commit_id !== head) ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(last.created_at ?? "") ||
    !Number.isSafeInteger(at) ||
    at <= prior.at ||
    at >= prior.expires ||
    at > Date.now()
  )
    throw Error("Missing unambiguous operator readiness event");
  const seen = new Set([...events.map((e) => e.id), last.id]);
  const matched: string[] = [];
  const additions = [...requests, ...later].map((e, index) => {
    if (!e?.id || !validId(e.id) || seen.has(e.id))
      throw Error("Ambiguous review event");
    seen.add(e.id);
    if (e.event === "reviewed" && index >= requests.length) {
      const accepted = approval(e, head);
      if (!accepted || accepted.at < at)
        throw Error("Unconfirmed human approval");
      matched.push(accepted.pin);
      return accepted.pin;
    }
    const time = Date.parse(e.created_at ?? "");
    const recipient = e.requested_reviewer ?? e.requested_team;
    if (
      e.event !== "review_requested" ||
      !recipient ||
      !validId(recipient.id) ||
      !!e.requested_reviewer === !!e.requested_team ||
      !e.actor ||
      !validId(e.actor.id) ||
      (e.commit_id != null && e.commit_id !== head) ||
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(e.created_at ?? "") ||
      !Number.isSafeInteger(time) ||
      time <= prior.at ||
      time > Date.now() ||
      (index < requests.length ? time > at : time < at)
    )
      throw Error("Unexpected activity after readiness reservation");
    return hash([
      e.event,
      e.id,
      e.actor.id,
      e.requested_reviewer?.id,
      e.requested_team?.id,
      time,
      e.commit_id,
    ]);
  });
  if (!isDeepStrictEqual(matched.sort(), approvals))
    throw Error("Approval history changed");
  const result: Timeline = {
    before,
    event: last.id,
    at,
    ...(additions.length ? { additions } : {}),
  };
  if (prior.confirmed && !continuesTimeline(result, prior.confirmed))
    throw Error("Operator readiness event changed");
  return result;
}

function observe(q: Queue, state: ReturnType<typeof local>, host: Host) {
  const { t, receipt, candidate: c } = state;
  const draft = state.draft && !state.handoff;
  if (
    draft &&
    !manual(host) &&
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
    assignment(issue, c.base, !!t.brief!.tables).brief!.hash !==
      c.requirements ||
    pulls.length !== others.length + 1 ||
    others.some((p) => p.headRefName === c.topic || p.number === c.pr) ||
    pullConflict(issue, others)
  )
    throw Error("Issue or competing PR changed");
  const pr = inspect(q, state, host, draft);
  verifyInputs(host.api, state);
  const ci = checks(host.api, pr);
  if (host.trustedTip(project) !== c.base)
    throw Error("Main advanced. Repeat verification and review");
  const latest = inspect(q, state, host, draft);
  if (
    latest.node_id !== pr.node_id ||
    !isDeepStrictEqual(latest.approvals, pr.approvals) ||
    (!draft && latest.mergeable_state !== "clean")
  )
    throw Error("PR changed during admission");
  const action: Action = draft
    ? "ready"
    : state.draft
      ? "confirm-ready"
      : "operator-squash";
  const timeline = manual(host)
    ? operatorTimeline(
        host.api,
        c.pr,
        c.topic,
        c.head,
        state.handoff,
        latest.approvals,
      )
    : undefined;
  if (manual(host)) {
    if (
      (state.handoff && !isDeepStrictEqual(state.handoff.ci, ci)) ||
      !isDeepStrictEqual(checks(host.api, latest), ci) ||
      host.trustedTip(project) !== c.base
    )
      throw Error("Protected checks or main changed during admission");
    const final = inspect(q, state, host, draft);
    if (
      final.node_id !== latest.node_id ||
      (!draft && final.mergeable_state !== "clean") ||
      !isDeepStrictEqual(
        timeline,
        operatorTimeline(
          host.api,
          c.pr,
          c.topic,
          c.head,
          state.handoff,
          final.approvals,
        ),
      )
    )
      throw Error("Protected PR changed during admission");
  }
  const offer = {
    ...c,
    action,
    ci,
    node: latest.node_id!,
    ...(timeline ? { timeline } : {}),
    version: hash([
      state.version,
      action,
      ci,
      latest.node_id,
      ...(timeline ? [timeline] : []),
    ]),
  };
  return { offer, latest };
}

type Offer = Omit<ReturnType<typeof observe>["offer"], "action"> & {
  action: Action;
};
function squashReceipt(
  q: Queue,
  state: ReturnType<typeof local>,
  e: Entry,
): Offer {
  const h = e.handoff;
  const c = state.candidate;
  const spent = JSON.parse(control(q, useKey(h?.receipt ?? "")) ?? "null");
  const offer: Offer = spent?.offer;
  const timeline = offer?.timeline;
  const owners = q.db
    .prepare("SELECT job,payload FROM merge_entries WHERE project=?")
    .all(project);
  if (
    !h?.manual ||
    owners.length !== 1 ||
    owners[0]?.job !== c.job ||
    owners[0].payload !== JSON.stringify(e) ||
    q.db
      .prepare(
        "SELECT count(*) AS n FROM deliveries WHERE project=? AND stage='merging'",
      )
      .get(project)?.n !== 1 ||
    state.draft ||
    !timeline ||
    !state.handoff?.confirmed ||
    !continuesTimeline(timeline, state.handoff.confirmed) ||
    !state.request ||
    !offer ||
    e.project !== project ||
    e.mode !== "managed" ||
    e.job !== c.job ||
    e.root !== c.root ||
    e.repository !== c.repository ||
    e.branch !== c.branch ||
    e.pr !== c.pr ||
    e.base !== c.base ||
    e.head !== c.head ||
    e.tree !== c.tree ||
    e.digest !== c.patch ||
    h.topic !== c.topic ||
    h.publisher !== author(state.receipt.publisher) ||
    h.manual.node !== state.request.node ||
    h.manual.expires !== spent.decision?.expires ||
    spent.decision?.id !== h.receipt ||
    spent.decision.actor !== operator ||
    !["dashboard", "cli"].includes(spent.decision.source) ||
    spent.decision.action !== "operator-squash" ||
    !/^[a-f0-9]{64}$/.test(spent.decision.ticket ?? "") ||
    spent.decision.version !== h.evidence ||
    !Number.isSafeInteger(spent.at) ||
    spent.at < e.at ||
    spent.at >= h.manual.expires ||
    h.manual.expires > state.originalPolicy.expires ||
    !Number.isSafeInteger(e.at) ||
    !Number.isSafeInteger(h.manual.expires) ||
    e.at >= h.manual.expires ||
    h.evidence !==
      hash([
        state.version,
        "operator-squash",
        state.handoff?.ci,
        state.request.node,
        timeline,
      ]) ||
    !isDeepStrictEqual(offer, {
      ...c,
      action: "operator-squash",
      ci: state.handoff?.ci,
      node: state.request.node,
      timeline,
      version: h.evidence,
    })
  )
    throw Error("Protected squash reservation changed");
  return {
    ...offer,
    action: "confirm-squash",
    version: hash(["confirm-squash", e, offer, state.policy]),
  };
}

// Read only. Pending handoffs can offer observation only.
export function protectedOffer(q: Queue, job: string, host: Host): Offer {
  const e = entry(q, project);
  if (e && (!manual(host) || e.job !== job || !e.handoff?.manual))
    throw Error("Integration already reserved");
  const state = local(q, job, host, e);
  if (e) return squashReceipt(q, state, e);
  if (state.draft && state.pending && !manual(host))
    throw Error("Reconcile readiness first");
  const offer = observe(q, state, host).offer;
  if (local(q, job, host).version !== state.version || entry(q, project))
    throw Error("Protected preview changed");
  return offer;
}

export function protectedReceipt(q: Queue, id: string) {
  const raw = control(q, useKey(id));
  if (!raw) return;
  const { decision, offer, at, sha } = JSON.parse(raw) as {
    decision: Permission;
    offer: Offer;
    at: number;
    sha?: string;
  };
  if (
    decision.id !== id ||
    decision.actor !== operator ||
    decision.version !== offer.version ||
    decision.action !== offer.action ||
    !decision.ticket ||
    !Number.isSafeInteger(at)
  )
    throw Error("Invalid protected receipt");
  return {
    id,
    at,
    action: decision.action,
    source: decision.source,
    expires: decision.expires,
    version: decision.version,
    ticket: decision.ticket,
    job: offer.job,
    pr: offer.pr,
    base: offer.base,
    head: offer.head,
    tree: offer.tree,
    patch: offer.patch,
    sha,
  };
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
  if (outcome === "not-applied") inspect(q, state, host, true);
  else {
    const spent = JSON.parse(control(q, useKey(request.id))!);
    const live = observe(q, { ...state, draft: false }, host);
    if (
      !isDeepStrictEqual(live.offer.ci, spent.offer.ci) ||
      live.offer.node !== request.node
    )
      throw Error("Readiness checks changed");
  }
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
export function advanceProtected(q: Queue, job: string, host: Host) {
  const e = entry(q, project);
  if (e && (!manual(host) || e.job !== job || !e.handoff?.manual))
    throw Error("Integration already reserved");
  const state = local(q, job, host, e);
  if (state.draft && state.pending && !manual(host))
    return confirmReady(q, state, host);
  const { offer, latest } = e
    ? { offer: squashReceipt(q, state, e), latest: undefined }
    : observe(q, state, host);
  const { action, version } = offer;
  const decision = host.current(job, action);
  if (!decision) throw Error("Missing separate operator decision");
  const binding = JSON.stringify(decision);
  const reserve = (sha?: string) => {
    const live = local(q, job, host, e);
    if (
      !q.db.isTransaction ||
      live.version !== state.version ||
      !isDeepStrictEqual(live.policy, state.policy) ||
      !isDeepStrictEqual(entry(q, project), e) ||
      (e && !isDeepStrictEqual(squashReceipt(q, live, e), offer)) ||
      (manual(host) &&
        (!decision.ticket ||
          !/^[a-f0-9]{64}$/.test(decision.ticket) ||
          decision.expires > (host.cutover()?.expires ?? 0))) ||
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
    q.db.prepare("INSERT INTO controls VALUES(?,?)").run(
      useKey(decision.id),
      JSON.stringify({
        decision,
        offer,
        at: Date.now(),
        sha,
        ...(manual(host) && action === "operator-squash"
          ? { policy: live.policy }
          : {}),
      }),
    );
    return true;
  };
  if (action === "confirm-squash") {
    if (!e || !manual(host)) throw Error("Missing manual squash reservation");
    const user = host.api<{ id: number; login: string; type: string }>("user");
    const app = host.publisherApp();
    const saved = host.inspect(state.t);
    if (
      user.id !== operator ||
      user.login !== "richard-berg" ||
      user.type !== "User" ||
      !app ||
      app.appId !== state.receipt.publisher.appId ||
      app.slug !== state.receipt.publisher.slug ||
      publisherPin(project, app).id !==
        state.receipt.publisher.installationId ||
      saved.commit !== offer.commit ||
      saved.tree !== offer.tree ||
      digest(saved.patch) !== offer.patch
    )
      throw Error("Squash identity or saved candidate changed");
    host.guards(project, true);
    verifyInputs(host.api, state);
    checks(
      host.api,
      {
        number: e.pr,
        head: { ref: offer.topic, sha: e.head },
        base: { sha: e.base },
      },
      offer.ci,
    );
    const result = reconcileEntry(q, project, host.api, e.job, (live, sha) => {
      if (!isDeepStrictEqual(live, e))
        throw Error("Squash reservation changed");
      reserve(sha);
    });
    if (!result) throw Error("Operator squash not confirmed");
    return "merged" as const;
  }
  if (action === "confirm-ready") {
    if (
      !manual(host) ||
      !state.handoff ||
      !state.draft ||
      !offer.timeline?.event
    )
      throw Error("Missing manual readiness evidence");
    q.tx(() => {
      reserve();
      q.db
        .prepare("INSERT INTO controls VALUES(?,?)")
        .run(confirmedKey(job), decision.id);
      save(q, "draft:" + state.f.root, "no");
      q.event(
        job,
        "Confirmed operator readiness on " +
          offer.head +
          ". Held for a separate squash decision.",
      );
    });
    return "ready" as const;
  }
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
    if (manual(host)) return "awaiting-readiness" as const;
    const reserved = local(q, job, host);
    const request = reserved.request;
    if (
      !reserved.draft ||
      !request ||
      request.id !== decision.id ||
      request.version !== version ||
      !latest ||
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
        ...(manual(host)
          ? {
              manual: {
                node: offer.node,
                expires: decision.expires,
                updated: state.updated,
              },
            }
          : {}),
      },
    },
    reserve,
  );
  return "awaiting-operator" as const;
}
