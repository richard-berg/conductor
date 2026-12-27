import { assignmentBlocked, inspectionRequired } from "./assignment-gates.ts";
import { requireClear } from "./denials.ts";
import { recordOutcome } from "./outcomes.ts";
import { queueProblem, type QueueRule } from "./queue-policy.ts";
import { route, type Route, nativeState, enqueue } from "./native-queue.ts";
import { operator, refreshDiscussion } from "./discussion.ts";
import { productFeedback } from "./product-feedback.ts";
import {
  blocked,
  recordIntegration,
  requireRepairProof,
} from "./main-repair.ts";
import { spec } from "./registry.ts";
import {
  assertPull,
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
  mode: "managed" | "native";
  feedbackEnforced?: true;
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
export function entry(q: Queue, project: string): Entry | undefined {
  if (q.readOnly && !q.hasTable("merge_entries")) return;
  if (!q.readOnly)
    q.db.exec(
      "CREATE TABLE IF NOT EXISTS merge_entries(project TEXT PRIMARY KEY,job TEXT UNIQUE NOT NULL, payload TEXT NOT NULL)",
    );
  const row = q.db
    .prepare("SELECT payload FROM merge_entries WHERE project=?")
    .get(project);
  return row ? JSON.parse(String(row.payload)) : undefined;
}
export function verifyCandidate(
  e: Pick<Entry, "project" | "branch" | "mode" | "base" | "head">,
  api: Endpoint,
) {
  const required = spec(e.project).checks;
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
    requireRepairProof(q, e.project, e.root, e.job, e.base, e.digest);
    if (
      !permitted ||
      assignmentBlocked(q, e.root) ||
      inspectionRequired(q, e.root) ||
      q.paused(e.project) ||
      entry(q, e.project) ||
      !q.db
        .prepare(
          `UPDATE deliveries SET stage='merging',updated=? WHERE stage=? AND job=? AND root=? AND project=? AND head=? AND tree=? AND digest=? AND pr=?
 AND NOT EXISTS(SELECT 1 FROM controls WHERE name IN ('freeze:'||deliveries.root,'ambiguous:'||deliveries.job,'local:'||deliveries.root))
 AND NOT EXISTS(SELECT 1 FROM deliveries other WHERE other.project=deliveries.project AND other.stage='merging')`,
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
function complete(
  q: Queue,
  e: Entry,
  sha: string,
  api: Endpoint,
  confirm?: (entry: Entry, sha: string) => void,
) {
  // A squash object can exist without being on the target. Accept a later
  // tip only if it still contains the result, including after a lost reply.
  const result = api<{ merge_base_commit: { sha: string } }>(
    "compare/" + sha + "..." + encodeURIComponent(e.branch),
  );
  if (result.merge_base_commit.sha !== sha)
    throw Error("Queue result missing on target");
  q.tx(() => {
    if (e.handoff?.manual && !confirm)
      throw Error("Explicit squash observation required");
    confirm?.(e, sha);
    if (
      !q.db
        .prepare(
          "DELETE FROM merge_entries WHERE project=? AND job=? AND payload=?",
        )
        .run(e.project, e.job, JSON.stringify(e)).changes ||
      !q.db
        .prepare(
          "UPDATE deliveries SET stage='merged',updated=? WHERE job=? AND stage='merging' AND head=? AND digest=?",
        )
        .run(Date.now(), e.job, e.head, e.digest).changes
    )
      throw Error("Merge reservation changed");
    recordIntegration(q, e, sha);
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
export function integrate(
  q: Queue,
  t: Target,
  api: Endpoint,
  job: string,
  digest: string,
  allowed: () => boolean,
  now: number,
  policy: Route = route(t.project),
  // No installed route currently proves atomic enforcement for ordinary
  // comments. Isolated queue replays supply an enforcing remote.
  enforced?: (entry: Readonly<Entry>) => boolean,
) {
  if (t.project === "conductor")
    throw Error("Conductor requires a protected operator squash");
  requireClear(q, t.project, t.root, "merge");
  const target = targetFor(t.project);
  checkTarget(q, t.project, t.root);
  if (
    !target ||
    !t.head ||
    !t.pr ||
    !t.tree ||
    t.draft ||
    !digest ||
    entry(q, t.project)
  )
    throw Error("Check integration configuration and pending writes");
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
  assertReviewAllowed(q, e);
  const p = api<Remote>("pulls/" + e.pr);
  same(e, p);
  const admit = () => {
    api.prepareWrite?.();
    const live = api<Remote>("pulls/" + e.pr);
    same(e, live);
    assertPull(t, live);
    if (live.mergeable !== true || live.mergeable_state !== "clean")
      throw Error("PR mergeability changed");
    if (refreshDiscussion(q, t, live, api).length)
      throw Error("Unprocessed GitHub feedback");
    if (mergeFeedback(q, e.root, e.head))
      throw Error("Inspect outstanding PR feedback before integration");
    if (enforced?.(e) !== true)
      throw Error(
        "Unattended integration disabled. Verify enforced merge-time feedback protection",
      );
    e.feedbackEnforced = true;
    reserveIntegration(q, e, allowed);
  };
  verifyCandidate(e, api);
  if (
    api<{ sha: string }>("commits/" + encodeURIComponent(e.branch)).sha !==
    e.base
  )
    throw Error("Main advanced");
  if (policy.mode === "native") {
    if (
      spec(e.project).checks.some((name) => !policy.groupChecks.includes(name))
    )
      throw Error("Verify required merge_group workflows before activation");
    const live = inspect(t, api);
    if (
      live.mergeable !== true ||
      !live.node_id ||
      live.mergeable_state !== "clean"
    )
      throw Error("Check native queue conflict or protection");
    const node = nativeState(api, e);
    if (node.id !== live.node_id || node.isInMergeQueue)
      throw Error("Reconcile existing native queue entry");
    const prior = node.timelineItems.nodes[0];
    if (
      prior?.beforeCommit?.oid === e.head ||
      q.db
        .prepare("SELECT 1 FROM controls WHERE name=?")
        .get("ejected:" + e.root + ":" + e.head)
    )
      throw Error("Queue ejected this revision. Inspect before a new review");
    if (prior) e.priorRemoval = prior.id;
    admit();
    enqueue(api, e, node.id);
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
      // Comment counters can lag behind publication. Read all three lists
      // after the last base check, even when the PR reports no comments.
      admit();
    }
    return api<T>(path, method, body);
  });
  complete(q, e, sha, api);
}

export function reconcileEntry(
  q: Queue,
  project: string,
  api: Endpoint,
  confirm?: (entry: Entry, sha: string) => void,
) {
  const e = entry(q, project);
  if (!e) return;
  // Installed manual handoffs have an explicit observation request. A
  // background sweep must never consume it or poll through changed evidence.
  if (e.handoff?.manual && !confirm) return;
  if (confirm && !e.handoff?.manual) throw Error("Expected manual reservation");
  if (
    project !== e.project ||
    (project === "conductor" && (!e.handoff || e.mode !== "managed"))
  )
    throw Error("Missing protected integration evidence");
  const p = api<Remote>("pulls/" + e.pr);
  same(e, p);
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
      unsafe =
        refreshDiscussion(q, target, p, api).length > 0 ||
        mergeFeedback(q, e.root, e.head);
    } catch {
      /* incomplete discussion is a restriction */
    }
    if (unsafe || (e.mode === "native" && !e.feedbackEnforced))
      q.tx(() => {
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
    if (p.merged && p.state === "closed" && p.merge_commit_sha) {
      complete(q, e, p.merge_commit_sha, api);
      return p.merge_commit_sha;
    }
    const node = nativeState(api, e);
    const removed = node.timelineItems.nodes[0];
    if (node.mergeQueueEntry) {
      const status = node.mergeQueueEntry.state;
      const hold = blocked(q, e.project, e.root);
      if (status === "UNMERGEABLE") {
        q.tx(() => {
          if (
            q.db
              .prepare("INSERT OR IGNORE INTO controls VALUES(?,?)")
              .run("native-watch:" + e.job, status).changes
          )
            q.notice(
              e.job,
              "Combined candidate failing or conflicting. Inspect queue checks",
            );
        });
      } else if (hold) {
        // The incident already alerts the operator. Keep the reservation
        // until GitHub confirms integration or removal.
        q.tx(() => {
          if (
            q.db
              .prepare("INSERT OR IGNORE INTO controls VALUES(?,?)")
              .run("native-hold:" + e.job, status).changes
          )
            q.event(
              e.job,
              "Target incident during native wait. Inspect in-flight entry",
            );
        });
      }
      return "waiting";
    }
    if (p.state === "closed" || (removed && removed.id !== e.priorRemoval)) {
      q.tx(() => {
        if (
          !q.db
            .prepare(
              "DELETE FROM merge_entries WHERE project=? AND job=? AND payload=?",
            )
            .run(e.project, e.job, JSON.stringify(e)).changes ||
          !q.db
            .prepare(
              "UPDATE deliveries SET stage='held',updated=? WHERE job=? AND stage='merging' AND head=?",
            )
            .run(Date.now(), e.job, e.head).changes
        )
          throw Error("Queue ownership changed");
        q.db
          .prepare("DELETE FROM controls WHERE name=?")
          .run("approved:" + e.root);
        q.db
          .prepare("INSERT OR REPLACE INTO controls VALUES(?,?)")
          .run("ejected:" + e.root + ":" + e.head, removed?.id ?? "closed");
        q.notice(
          e.job,
          "Native queue ejected or closed PR #" +
            e.pr +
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
  complete(q, e, p.merge_commit_sha, api, confirm);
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
