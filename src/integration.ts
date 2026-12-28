import { assignmentBlocked, inspectionRequired } from "./assignment-gates.ts";
import { requireClear } from "./denials.ts";
import { recordOutcome } from "./outcomes.ts";
import { admissionChecks, queueProblem, type QueueRule } from "./queue-policy.ts";
import { author } from "./identity.ts";
import {
  route,
  type Route,
  nativeState,
  enqueue,
  confirmedRemoval,
  clearRemovalHistory,
  rejectionKey,
  observeReceipt,
  type NativeReceipt,
} from "./native-queue.ts";
import {
  activity,
  discussionDigest,
  reviewDigest,
  inspectDiscussion,
  operator,
  refreshDiscussion,
} from "./discussion.ts";
import { feedbackProtection } from "./feedback-protection.ts";
import { productFeedback } from "./product-feedback.ts";
import {
  blocked,
  recordIntegration,
  requireRepairProof,
} from "./main-repair.ts";
import { spec } from "./registry.ts";
import {
  assertPull,
  conflicting,
  MergeConflict,
  inspect,
  merge,
  type Target,
  type Endpoint,
  type Pull,
  type Check,
} from "./publisher.ts";
import type { Queue } from "./state.ts";
import { targetFor } from "./watch-main.ts";
import { wakeIntake } from "./issues.ts";
import { assertReviewAllowed } from "./review-stop.ts";

export type Entry = {
  project: string;
  repository: number;
  branch: string;
  priorRemoval?: string;
  receipt?: NativeReceipt;
  mode: "managed" | "native";
  feedbackEnforced?: true;
  discussionDigest?: string;
  reviewDigest?: string;
  job: string;
  root: string;
  pr: number;
  head: string;
  base: string;
  tree: string;
  digest: string;
  at: number;
  // Manual Conductor handoff. This reservation can only be observed.
  handoff?: {
    topic: string;
    publisher: string;
    receipt: string;
    evidence: string;
    manual?: { node: string; expires: number; updated: number };
  };
};
function reservations(q: Queue, project: string, job?: string) {
  if (!q.hasTable("merge_entries")) return [];
  return q.db
    .prepare(
      `SELECT job,payload FROM merge_entries WHERE project=? AND (? IS NULL OR job=?) ORDER BY rowid`,
    )
    .all(project, job ?? null, job ?? null)
    .map((row) => {
      const payload = String(row.payload);
      const value: Entry = JSON.parse(payload);
      if (value.project !== project || value.job !== row.job)
        throw Error("Merge reservation identity changed");
      return { value, payload };
    });
}
export function entries(q: Queue, project: string): Entry[] {
  return reservations(q, project).map((r) => r.value);
}
// Project-only lookup remains available for existing status readers.
export function entry(
  q: Queue,
  project: string,
  job?: string,
): Entry | undefined {
  return reservations(q, project, job)[0]?.value;
}
function owns(q: Queue, e: Entry, payload: string) {
  return !!q.db
    .prepare(
      `SELECT 1 FROM merge_entries m JOIN deliveries d ON d.job=m.job AND d.project=m.project
     WHERE m.project=? AND m.job=? AND m.payload=? AND d.stage='merging'
     AND d.root=? AND d.pr=? AND d.head=? AND d.tree=? AND d.digest=?`,
    )
    .get(e.project, e.job, payload, e.root, e.pr, e.head, e.tree, e.digest);
}
// Read every owned reservation in the inbox snapshot. Admission alone does
// not establish that GitHub accepted a submission.
export function integrationObservations(q: Queue) {
  const result = new Map<string, string>();
  if (!q.hasTable("merge_entries")) return result;
  const state = q.db.prepare("SELECT value FROM controls WHERE name=?");
  for (const row of q.db
    .prepare(
      `SELECT d.root,d.project,d.head,d.pr,c.name FROM controls c
     JOIN deliveries d ON c.value=d.job
     WHERE c.name GLOB 'native-rejected:*' AND d.stage='held'`,
    )
    .all()) {
    const t = targetFor(String(row.project));
    if (
      t &&
      row.name ===
        rejectionKey(t.repositoryId, Number(row.pr), String(row.head))
    )
      result.set(
        String(row.root),
        `native queue · PR #${row.pr} · ${t.branch} · ${row.head} · rejected by branch protection`,
      );
  }
  for (const row of q.db
    .prepare("SELECT DISTINCT project FROM merge_entries")
    .all()) {
    for (const { value: e, payload } of reservations(q, String(row.project))) {
      if (!owns(q, e, payload)) continue;
      const observed =
        e.mode === "native" && state.get("native-state:" + e.job)?.value;
      const status =
        observed === "waiting" ||
        observed === "failing or conflicting" ||
        observed === "conflicting"
          ? "last observed " + observed
          : "reserved, awaiting confirmation";
      result.set(
        e.root,
        `${e.mode} queue · PR #${e.pr} · ${e.branch} · ${e.head} · ${status}`,
      );
    }
  }
  return result;
}
// This is an advisory scheduling check until repeated under BEGIN IMMEDIATE.
// Only fully accounted native peers on this exact target may coexist.
export function integrationBusy(
  q: Queue,
  project: string,
  pr: number | null,
  mode: Route["mode"],
) {
  const pending = reservations(q, project);
  const merging = q.db
    .prepare(
      "SELECT count(*) n FROM deliveries WHERE project=? AND stage='merging'",
    )
    .get(project)!;
  if (merging.n !== pending.length) return true;
  if (!pending.length) return false;
  const target = targetFor(project);
  return (
    mode !== "native" ||
    !target ||
    pending.some(
      ({ value: peer, payload }) =>
        peer.mode !== "native" ||
        peer.repository !== target.repositoryId ||
        peer.branch !== target.branch ||
        !Number.isSafeInteger(peer.pr) ||
        peer.pr <= 0 ||
        peer.pr === pr ||
        !owns(q, peer, payload),
    )
  );
}
function release(
  q: Queue,
  e: Entry,
  payload: string,
  stage: "merged" | "held",
) {
  if (
    !owns(q, e, payload) ||
    !q.db
      .prepare(
        "DELETE FROM merge_entries WHERE project=? AND job=? AND payload=?",
      )
      .run(e.project, e.job, payload).changes ||
    !q.db
      .prepare(
        "UPDATE deliveries SET stage=?,updated=? WHERE job=? AND stage='merging'",
      )
      .run(stage, Date.now(), e.job).changes
  )
    throw Error("Merge reservation changed");
}
// Persist acceptance only on the exact reservation that issued the mutation.
// A delayed response or poll cannot relabel a replacement delivery.
function saveReceipt(
  q: Queue,
  e: Entry,
  payload: string,
  receipt: NativeReceipt,
) {
  if (
    !owns(q, e, payload) ||
    !q.db
      .prepare(
        "UPDATE merge_entries SET payload=? WHERE project=? AND job=? AND payload=?",
      )
      .run(JSON.stringify({ ...e, receipt }), e.project, e.job, payload).changes
  )
    throw Error("Merge reservation changed");
}
function invalidateApproval(q: Queue, e: Entry, payload: string) {
  q.tx(() => {
    if (!owns(q, e, payload)) throw Error("Merge reservation changed");
    q.db.prepare("DELETE FROM controls WHERE name=?").run("approved:" + e.root);
  });
}
function checkRejection(q: Queue, e: Entry) {
  if (
    q.db
      .prepare("SELECT 1 FROM controls WHERE name=?")
      .get(rejectionKey(e.repository, e.pr, e.head))
  )
    throw Error(
      "Queue rejected this revision. Inspect branch protection and publisher access",
    );
}
function ejected(q: Queue, e: Entry) {
  return !!q.db
    .prepare("SELECT 1 FROM controls WHERE name IN (?,?)")
    .get(
      "ejected:" + e.root + ":" + e.head,
      "native-ejected:" + e.repository + ":" + e.pr + ":" + e.head,
    );
}
export function verifyCandidate(
  e: Pick<Entry, "project" | "branch" | "mode" | "base" | "head">,
  api: Endpoint,
) {
  const required = admissionChecks(e.project);
  const rules = api<QueueRule[]>(
    "rules/branches/" + encodeURIComponent(e.branch),
  );
  const problem = queueProblem(e.project, e.mode, rules);
  if (problem) throw Error(problem);
  // A head containing the current tip is itself the combined candidate.
  if (e.mode === "managed") {
    const comparison = api<{ merge_base_commit: { sha: string } }>(
      "compare/" + e.base + "..." + e.head,
    );
    if (comparison.merge_base_commit.sha !== e.base)
      throw Error(
        "Rebuild combined candidate on current base and repeat review",
      );
  }
  const page = api<{ total_count: number; check_runs: Check[] }>(
    "commits/" + e.head + "/check-runs?per_page=100",
  );
  if (
    page.total_count !== page.check_runs.length ||
    required.some((name) => {
      const jobs = page.check_runs.filter((c) => c.name === name);
      return (
        jobs.length !== 1 ||
        jobs[0]?.head_sha !== e.head ||
        jobs[0].app.id !== 15368 ||
        jobs[0].status !== "completed" ||
        jobs[0].conclusion !== "success"
      );
    })
  )
    throw Error(
      "Required combined candidate checks changed. Inspect current head CI",
    );
  return page.check_runs;
}
// A newer head does not clear an operator comment. Only count feedback,
// never the publisher's review receipts or an operational command.
export function mergeFeedback(q: Queue, root: string, head: string) {
  return (
    productFeedback(q, root, head).blocked ||
    !!q.db
      .prepare(
        `SELECT 1 FROM controls WHERE name=? AND value=?
       UNION ALL SELECT 1 FROM discussion WHERE root=? AND outcome='feedback'
       AND (kind='review' OR actor=?) LIMIT 1`,
      )
      .get("feedback:" + root, head, root, operator)
  );
}
// A regression can arrive during preflight. Leave the delivery in CI so
// verified recovery can resume it through all the normal gates.
export class TargetHold extends Error {}
function checkTarget(q: Queue, project: string, root: string) {
  if (blocked(q, project, root))
    throw new TargetHold("Target integration held");
}
export function reserveIntegration(q: Queue, e: Entry, allowed: () => boolean) {
  q.tx(() => {
    if (
      (e.project === "conductor") !== !!e.handoff ||
      (e.handoff && e.mode !== "managed")
    )
      throw Error("Expected protected Conductor handoff");
    requireClear(q, e.project, e.root, "merge");
    assertReviewAllowed(q, e);
    if (mergeFeedback(q, e.root, e.head))
      throw Error("Inspect outstanding PR feedback before integration");
    const permitted = allowed();
    checkTarget(q, e.project, e.root);
    if (integrationBusy(q, e.project, e.pr, e.mode))
      throw new TargetHold("Integration waiting for pending writes");
    // Switching modes cannot bypass an earlier refusal or ejection.
    checkRejection(q, e);
    if (ejected(q, e))
      throw Error("Queue ejected this revision. Inspect before a new review");
    requireRepairProof(q, e.project, e.root, e.job, e.base, e.digest);
    if (
      !permitted ||
      assignmentBlocked(q, e.root) ||
      inspectionRequired(q, e.root) ||
      q.paused(e.project) ||
      !q.db
        .prepare(
          `UPDATE deliveries SET stage='merging',updated=? WHERE stage=? AND job=? AND root=? AND project=? AND head=? AND tree=? AND digest=? AND pr=?
 AND NOT EXISTS(SELECT 1 FROM controls WHERE name IN ('freeze:'||deliveries.root,'ambiguous:'||deliveries.job,'local:'||deliveries.root))
 AND NOT EXISTS(SELECT 1 FROM merge_entries WHERE job=deliveries.job)`,
        )
        .run(
          e.at,
          e.handoff ? "held" : "ci",
          e.job,
          e.root,
          e.project,
          e.head,
          e.tree,
          e.digest,
          e.pr,
        ).changes
    )
      throw Error("Integration paused or admission changed");
    q.db
      .prepare("INSERT INTO merge_entries VALUES(?,?,?)")
      .run(e.project, e.job, JSON.stringify(e));
    if (e.handoff)
      recordOutcome(q.db, e.job, {
        kind: "gate",
        code: "merge",
        candidate: e.digest,
        link: e.handoff.receipt,
      });
    q.event(
      e.job,
      (e.handoff ? "Awaiting operator squash of" : "Admitted " + e.mode) +
        " candidate " +
        e.head +
        " on " +
        e.base,
    );
  });
}
// GitHub can land a change before the next poll. Report late activity
// without treating it as a new command or retrying an irreversible merge.
function finalDiscussion(
  q: Queue,
  e: Entry,
  sha: string,
  api: Endpoint,
  merged?: Remote,
) {
  if (!e.discussionDigest) return;
  try {
    const p = merged ?? api<Remote>("pulls/" + e.pr);
    same(e, p);
    if (p.state !== "closed" || p.merged !== true || p.merge_commit_sha !== sha)
      return "could not be verified";
    const observed = discussionDigest(activity(p, api, true));
    if (
      observed !== e.discussionDigest &&
      !q.db
        .prepare("SELECT 1 FROM controls WHERE name=?")
        .get("late-comments:" + e.job + ":" + observed)
    )
      return "changed since admission";
  } catch {
    return "could not be verified";
  }
}
function complete(
  q: Queue,
  e: Entry,
  sha: string,
  api: Endpoint,
  payload = JSON.stringify(e),
  merged?: Remote,
  confirm?: (entry: Entry, sha: string) => void,
) {
  // A squash object can exist without being on the target. Accept a later
  // tip only if it still contains the result, including after a lost reply.
  const result = api<{ merge_base_commit: { sha: string } }>(
    "compare/" + sha + "..." + encodeURIComponent(e.branch),
  );
  if (result.merge_base_commit.sha !== sha)
    throw Error("Queue result missing on target");
  const discussion = finalDiscussion(q, e, sha, api, merged);
  q.tx(() => {
    if (e.handoff?.manual && !confirm)
      throw Error("Explicit squash observation required");
    confirm?.(e, sha);
    release(q, e, payload, "merged");
    recordIntegration(q, e, sha);
    if (discussion) {
      q.db
        .prepare("DELETE FROM controls WHERE name=?")
        .run("approved:" + e.root);
      q.notice(
        e.job,
        `PR #${e.pr} merged. Discussion ${discussion}. Inspect feedback on https://github.com/${spec(e.project).repository}/pull/${e.pr} before follow-up.`,
      );
    }
    if (e.handoff)
      q.db
        .prepare("INSERT INTO controls VALUES(?,?)")
        .run("protected-result:" + e.job, JSON.stringify({ entry: e, sha }));
    q.notice(
      e.job,
      "Merged reviewed patch " +
        sha.slice(0, 12) +
        " https://github.com/" +
        spec(e.project).repository +
        "/pull/" +
        e.pr,
    );
    wakeIntake(q, e.project);
  });
}
type Remote = Pull & {
  merge_commit_sha: string;
  merged_at?: string;
  auto_merge?: unknown;
  merged_by?: { id: number; login: string; type: string };
  head: { repo: { id: number } };
  base: { repo: { id: number } };
};
function same(e: Entry, p: Remote) {
  const name = spec(e.project).repository;
  if (
    p.number !== e.pr ||
    p.base.ref !== e.branch ||
    p.base.repo.id !== e.repository ||
    p.head.repo.id !== e.repository ||
    p.base.repo.full_name !== name ||
    p.head.repo.full_name !== name ||
    p.head.sha !== e.head
  )
    throw Error("Repository or reviewed PR changed. Inspect integration");
}
// Missing enforcement is an operator handoff, never a reservation or
// approval. Keep the reason bound to this observation only.
type Observed = Pick<
  Entry,
  "project" | "job" | "root" | "pr" | "head" | "tree" | "digest" | "base"
>;
function protectionPin(mode: Entry["mode"], e: Observed, updated: number) {
  return JSON.stringify([
    mode,
    e.project,
    e.job,
    e.root,
    e.pr,
    e.head,
    e.tree,
    e.digest,
    e.base,
    updated,
  ]);
}
export function heldProtection(q: Queue, e: Observed, updated: number) {
  const pin = q.db
    .prepare("SELECT value FROM controls WHERE name=?")
    .get("integration-protection:" + e.job)?.value;
  return (["native", "managed"] as const).find(
    (mode) => pin === protectionPin(mode, e, updated),
  );
}
function holdProtection(
  q: Queue,
  e: Entry,
  allowed: () => boolean,
  observed: unknown,
) {
  return q.tx(() => {
    if (
      typeof observed !== "number" ||
      !allowed() ||
      q.paused(e.project) ||
      assignmentBlocked(q, e.root) ||
      inspectionRequired(q, e.root) ||
      mergeFeedback(q, e.root, e.head) ||
      integrationBusy(q, e.project, e.pr, e.mode)
    )
      return;
    const updated = Date.now();
    if (
      !q.db
        .prepare(
          `UPDATE deliveries SET stage='held',updated=? WHERE stage='ci'
      AND job=? AND root=? AND project=? AND pr=? AND head=? AND tree=? AND digest=? AND updated=?
      AND NOT EXISTS(SELECT 1 FROM controls WHERE name IN ('freeze:'||deliveries.root,'ambiguous:'||deliveries.job,'local:'||deliveries.root))`,
        )
        .run(
          updated,
          e.job,
          e.root,
          e.project,
          e.pr,
          e.head,
          e.tree,
          e.digest,
          observed,
        ).changes
    )
      return;
    q.db
      .prepare("INSERT OR REPLACE INTO controls VALUES(?,?)")
      .run(
        "integration-protection:" + e.job,
        protectionPin(e.mode, e, updated),
      );
    recordOutcome(q.db, e.job, {
      kind: "gate",
      code: "merge",
      candidate: e.digest,
      link: e.head,
    });
    q.notice(
      e.job,
      `PR #${e.pr} on ${e.head} held before ${e.mode} admission. Cannot verify required review thread resolution on GitHub. Inspect current feedback, checks and permissions in GitHub.`,
    );
    return true;
  });
}
export function integrate(
  q: Queue,
  t: Target,
  api: Endpoint,
  job: string,
  digest: string,
  allowed: () => boolean,
  now: number,
  policy: Route = route(t.project),
  // Isolated replays can supply their own enforcing remote. Production
  // checks GitHub's effective branch rule before the final discussion read.
  enforced?: (entry: Readonly<Entry>) => boolean,
) {
  if (t.project === "conductor")
    throw Error("Conductor requires a protected operator squash");
  requireClear(q, t.project, t.root, "merge");
  const target = targetFor(t.project);
  checkTarget(q, t.project, t.root);
  if (!target || !t.head || !t.pr || !t.tree || t.draft || !digest)
    throw Error("Check integration configuration and pending writes");
  if (integrationBusy(q, t.project, t.pr, policy.mode))
    throw new TargetHold("Check integration configuration and pending writes");
  const e: Entry = {
    project: t.project,
    repository: target.repositoryId,
    branch: target.branch,
    mode: policy.mode,
    job,
    root: t.root,
    pr: t.pr,
    head: t.head,
    base: t.base,
    tree: t.tree,
    digest,
    at: now,
  };
  const observed = q.db
    .prepare("SELECT updated FROM deliveries WHERE job=? AND stage='ci'")
    .get(job)?.updated;
  assertReviewAllowed(q, e);
  const p = api<Remote>("pulls/" + e.pr);
  same(e, p);
  verifyCandidate(e, api);
  if (
    api<{ sha: string }>("commits/" + encodeURIComponent(e.branch)).sha !==
    e.base
  )
    throw Error("Main advanced");
  // Both publishers must inspect discussion after their last remote
  // preflight, including lists whose PR counters still report zero.
  function reserveSubmission(nodeId?: string) {
    api.prepareWrite?.();
    const protectedByGitHub = !enforced && feedbackProtection(e, api);
    const live = api<Remote>("pulls/" + e.pr);
    same(e, live);
    assertPull(t, live);
    if (nodeId !== undefined && live.node_id !== nodeId)
      throw Error("Native PR identity changed");
    if (conflicting(live)) throw new MergeConflict();
    if (live.mergeable !== true || live.mergeable_state !== "clean")
      throw Error("PR mergeability changed");
    const discussion = inspectDiscussion(q, t, live, api);
    if (discussion.fresh.length) throw Error("Unprocessed GitHub feedback");
    if (mergeFeedback(q, e.root, e.head))
      throw Error("Inspect outstanding PR feedback before integration");
    if (!protectedByGitHub && enforced?.(e) !== true) {
      if (!holdProtection(q, e, allowed, observed))
        throw new TargetHold(
          "Integration preflight changed. Refresh before admission.",
        );
      throw Error(
        "Unattended integration disabled. Verify enforced merge-time feedback protection",
      );
    }
    e.feedbackEnforced = true;
    e.discussionDigest = discussionDigest(discussion.items);
    if (protectedByGitHub) e.reviewDigest = reviewDigest(discussion.items);
    reserveIntegration(q, e, allowed);
  }
  if (policy.mode === "native") {
    if (
      admissionChecks(e.project).some((name) => !policy.groupChecks.includes(name))
    )
      throw Error("Verify required merge_group workflows before activation");
    const live = inspect(t, api);
    if (conflicting(live)) throw new MergeConflict();
    if (
      live.mergeable !== true ||
      !live.node_id ||
      live.mergeable_state !== "clean"
    )
      throw Error("Check native queue conflict or protection");
    const node = nativeState(api, e);
    if (node.id !== live.node_id || node.isInMergeQueue)
      throw Error("Reconcile existing native queue entry");
    checkRejection(q, e);
    if (ejected(q, e))
      throw Error("Queue ejected this revision. Inspect before a new review");
    if (!clearRemovalHistory(q, node, e.repository, e.pr))
      throw Error("Inspect incomplete native queue removal evidence");
    const prior = node.timelineItems.nodes.at(-1);
    if (prior) e.priorRemoval = prior.id;
    if (
      api<{ sha: string }>("commits/" + encodeURIComponent(e.branch)).sha !==
      e.base
    )
      throw Error("Main advanced");
    const history = JSON.stringify(node.timelineItems);
    reserveSubmission(node.id);
    const payload = JSON.stringify(e);
    const ack = enqueue(api, e, node.id);
    if (ack === "protected-ref") {
      // An explicit refusal still cannot release a newer reservation or
      // contradict evidence of an admission observed by another poll.
      const remote = api<Remote>("pulls/" + e.pr);
      same({ ...e, head: remote.head.sha }, remote);
      if (remote.head.sha !== e.head) {
        invalidateApproval(q, e, payload);
        throw Error(
          "Reviewed head changed. Inspect the original queue reservation",
        );
      }
      const after = nativeState(api, e);
      if (
        remote.state !== "open" ||
        remote.merged !== false ||
        remote.node_id !== node.id ||
        after.id !== node.id ||
        after.isInMergeQueue ||
        typeof after.timelineItems.pageInfo?.hasPreviousPage !== "boolean" ||
        JSON.stringify(after.timelineItems) !== history
      )
        throw Error("Inspect conflicting native queue rejection");
      q.tx(() => {
        if (
          q.db
            .prepare("SELECT 1 FROM controls WHERE name=?")
            .get("native-state:" + e.job)
        )
          throw Error("Inspect conflicting native queue observation");
        release(q, e, payload, "held");
        q.db
          .prepare("DELETE FROM controls WHERE name=?")
          .run("approved:" + e.root);
        q.db
          .prepare("INSERT INTO controls VALUES(?,?)")
          .run(rejectionKey(e.repository, e.pr, e.head), e.job);
        q.notice(
          e.job,
          `Native queue rejected PR #${e.pr} on ${e.head}. Inspect branch protection and publisher App access before reviewing a new revision. https://github.com/${spec(e.project).repository}/pull/${e.pr}`,
        );
      });
      return;
    }
    q.tx(() => saveReceipt(q, e, payload, ack));
    return;
  }
  // Only reserve immediately before the one mutation, after publisher.inspect
  // repeats ownership, discussion, tree, mergeability and base checks.
  const sha = merge(t, <T>(path: string, method?: string, body?: unknown) => {
    if (
      method &&
      method !== "GET" &&
      !(
        path === "graphql" &&
        method === "POST" &&
        (body as { query: string }).query.startsWith("query")
      )
    ) {
      if (method !== "PUT" || path !== "pulls/" + e.pr + "/merge")
        throw Error("Unexpected mutation");
      reserveSubmission();
    }
    return api<T>(path, method, body);
  });
  complete(q, e, sha, api);
}

export function reconcileEntry(
  q: Queue,
  project: string,
  api: Endpoint,
  job?: string,
  confirm?: (entry: Entry, sha: string) => void,
) {
  const pending = reservations(q, project, job);
  if (pending.length > 1) throw Error("Select a merge reservation by job");
  const reservation = pending[0];
  if (!reservation) return;
  const { value: e, payload } = reservation;
  // A background sweep must not consume a manual observation.
  if (e.handoff?.manual && !confirm) return;
  if (confirm && !e.handoff?.manual) throw Error("Expected manual reservation");
  if (
    project !== e.project ||
    (project === "conductor") !== !!e.handoff ||
    (e.handoff && e.mode !== "managed")
  )
    throw Error("Missing protected integration evidence");
  if (!owns(q, e, payload)) throw Error("Merge reservation changed");
  const p = api<Remote>("pulls/" + e.pr);
  const changed = e.mode === "native" && p.head.sha !== e.head;
  // A replacement head can corroborate removal of the old revision only.
  // Never adopt it as the reviewed candidate or accept its merge result.
  const observedEntry = changed ? { ...e, head: p.head.sha } : e;
  same(observedEntry, p);
  if (
    e.handoff &&
    (p.head.ref !== e.handoff.topic ||
      p.user.type !== "Bot" ||
      p.user.login !== e.handoff.publisher ||
      (p.merged &&
        (p.draft !== false ||
          p.merged_by?.id !== operator ||
          p.merged_by.login !== "richard-berg" ||
          p.merged_by.type !== "User" ||
          !/^[a-f0-9]{40}$/.test(p.merge_commit_sha))))
  )
    throw Error("Inspect operator squash identity");
  // A pre-cutover write may already be irrevocable. Never retry or claim
  // withdrawal without proof. Keep observing the result even on read errors.
  if (p.state === "open") {
    const target: Target = { ...e, branch: p.head.ref };
    let unsafe = true;
    try {
      if (
        e.reviewDigest &&
        e.discussionDigest &&
        e.feedbackEnforced &&
        !e.handoff
      ) {
        const items = activity(p, api, true);
        const observed = discussionDigest(items);
        unsafe =
          changed ||
          reviewDigest(items) !== e.reviewDigest ||
          mergeFeedback(q, e.root, e.head) ||
          !feedbackProtection(e, api);
        if (!unsafe && observed !== e.discussionDigest)
          q.tx(() => {
            if (!owns(q, e, payload)) return;
            if (
              q.db
                .prepare("INSERT OR IGNORE INTO controls VALUES(?,?)")
                .run("late-comments:" + e.job + ":" + observed, "yes").changes
            )
              q.notice(
                e.job,
                `New or changed comments after admission. Follow up on https://github.com/${spec(e.project).repository}/pull/${e.pr}.`,
              );
          });
      } else {
        unsafe =
          refreshDiscussion(q, target, p, api).length > 0 ||
          mergeFeedback(q, e.root, e.head);
      }
    } catch {
      /* incomplete discussion is a restriction */
    }
    if (unsafe || (e.mode === "native" && !e.feedbackEnforced))
      q.tx(() => {
        if (!owns(q, e, payload)) return;
        q.db
          .prepare("DELETE FROM controls WHERE name=?")
          .run("approved:" + e.root);
        if (
          q.db
            .prepare("INSERT OR IGNORE INTO controls VALUES(?,?)")
            .run("feedback-investigate:" + e.job, "yes").changes
        )
          q.notice(
            e.job,
            e.handoff
              ? "Inspect outstanding feedback on PR #" +
                  e.pr +
                  " before operator squash."
              : "Integration already submitted. Inspect PR #" +
                  e.pr +
                  " immediately and withdraw any pending queue entry. Withdrawal is unconfirmed.",
          );
      });
  }
  if (e.handoff?.manual) {
    const at = Date.parse(p.merged_at ?? "");
    if (
      p.node_id !== e.handoff.manual.node ||
      p.auto_merge != null ||
      p.merged !== true ||
      p.state !== "closed" ||
      !Number.isSafeInteger(at) ||
      at <= e.at ||
      at >= e.handoff.manual.expires ||
      at > Date.now()
    )
      throw Error("Missing timely authenticated operator squash");
  }
  if (e.mode === "native") {
    if (changed) invalidateApproval(q, e, payload);
    if (p.merged) {
      if (changed || p.state !== "closed" || !p.merge_commit_sha)
        throw Error("Merged PR or reviewed revision changed");
      complete(q, e, p.merge_commit_sha, api, payload, p);
      return p.merge_commit_sha;
    }
    if (p.merged !== false) throw Error("Unconfirmed native merge state");
    const node = nativeState(api, observedEntry);
    if (!p.node_id || node.id !== p.node_id)
      throw Error("Native PR identity changed");
    const removed = confirmedRemoval(node, e);
    if (changed && !removed)
      throw Error(
        "Reviewed head changed. Inspect the original queue reservation",
      );
    if (node.mergeQueueEntry) {
      if (
        e.receipt &&
        (node.mergeQueueEntry.id !== e.receipt.entry ||
          node.id !== e.receipt.pr)
      )
        throw Error("Inspect conflicting native queue entry");
      const ack = e.receipt ? undefined : observeReceipt(node, e, author());
      const status = node.mergeQueueEntry.state;
      const hold = blocked(q, e.project, e.root);
      const observed = conflicting(p)
        ? "conflicting"
        : status === "UNMERGEABLE"
          ? "failing or conflicting"
          : "waiting";
      q.tx(() => {
        if (!owns(q, e, payload)) return;
        if (ack) saveReceipt(q, e, payload, ack);
        q.db
          .prepare(
            `INSERT INTO controls VALUES(?,?) ON CONFLICT(name) DO UPDATE SET value=excluded.value WHERE controls.value IS NOT excluded.value`,
          )
          .run("native-state:" + e.job, observed);
        if (observed !== "waiting") {
          if (
            q.db
              .prepare("INSERT OR IGNORE INTO controls VALUES(?,?)")
              .run("native-watch:" + e.job, status).changes
          )
            q.notice(
              e.job,
              "Combined candidate failing or conflicting. Inspect queue checks",
            );
        } else if (hold) {
          // The incident already alerts the operator. Keep the reservation
          // until GitHub confirms integration or removal.
          if (
            q.db
              .prepare("INSERT OR IGNORE INTO controls VALUES(?,?)")
              .run("native-hold:" + e.job, status).changes
          )
            q.event(
              e.job,
              "Target incident during native wait. Inspect in-flight entry",
            );
        }
      });
      return "waiting";
    }
    if (p.state === "closed" || removed) {
      q.tx(() => {
        release(q, e, payload, "held");
        q.db
          .prepare("DELETE FROM controls WHERE name=?")
          .run("approved:" + e.root);
        q.db
          .prepare("INSERT OR REPLACE INTO controls VALUES(?,?)")
          .run("ejected:" + e.root + ":" + e.head, removed?.id ?? "closed");
        q.db
          .prepare("INSERT OR REPLACE INTO controls VALUES(?,?)")
          .run(
            "native-ejected:" + e.repository + ":" + e.pr + ":" + e.head,
            removed?.id ?? "closed",
          );
        q.notice(
          e.job,
          "Native queue ejected or closed PR #" +
            e.pr +
            (removed ? " (" + removed.reason + ")" : "") +
            ". Inspect checks and conflicts before a new review",
        );
      });
      return "ejected";
    }
    return;
  }
  if (!p.merged || p.state !== "closed" || !p.merge_commit_sha) return;
  const commit = api<{ tree: { sha: string }; parents: { sha: string }[] }>(
    "git/commits/" + p.merge_commit_sha,
  );
  if (
    commit.tree.sha !== e.tree ||
    commit.parents.length !== 1 ||
    commit.parents[0]?.sha !== e.base
  )
    throw Error("Merged result changed. Inspect tree and parent");
  complete(q, e, p.merge_commit_sha, api, payload, p, confirm);
  return p.merge_commit_sha;
}

export function uncertain(q: Queue, job: string) {
  q.tx(() => {
    if (
      q.db
        .prepare("INSERT OR IGNORE INTO controls VALUES(?,?)")
        .run("integration-investigate:" + job, "yes").changes
    )
      q.notice(
        job,
        "Inspect unconfirmed integration in GitHub. No write will be repeated",
      );
  });
}
