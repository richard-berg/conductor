import { isDeepStrictEqual } from "node:util";
import { run } from "./host.ts";
import { author, operator } from "./identity.ts";
import { branch, spec } from "./registry.ts";
import { identities } from "./repository-identity.ts";
import { recoveryRestrictions } from "./recovery-restrictions.ts";
import { projects, type Project, type Task } from "./policy.ts";
import { digest } from "./publisher.ts";
import { refreshed } from "./reconcile.ts";
import { measure } from "./outcomes.ts";
import type { Queue } from "./state.ts";

type Handoff = {
  job: string;
  project: Project;
  pr: number;
  branch: string;
  head: string;
  stage: "held" | "closed";
  updated: number;
  manual: number;
  recorded: number;
  legacy: string | null;
};
type Repository = { full_name: string; id?: number };
type Remote = {
  number: number;
  user: { login: string; id?: number; type?: string };
  head: { ref: string; sha: string; repo: Repository };
  base: { ref: string; repo: Repository };
  state: string;
  merged: boolean;
  draft: boolean;
  mergeable_state: string;
  mergeable?: boolean | null;
  merged_at: string | null;
  closed_at: string | null;
  merge_commit_sha: string | null;
};
// Use the operator's read session. No publisher token and no GitHub writes.
// Review comments, PR prose and movement on main are expected during handoff.
function fetchPull(project: Project, pr: number): Remote {
  return JSON.parse(
    run(
      "gh",
      [
        "api",
        "--hostname",
        "github.com",
        "--method",
        "GET",
        "repos/" + spec(project).repository + "/pulls/" + pr,
      ],
      undefined,
      15000,
    ),
  );
}
type Supersession = {
  state: "superseded";
  head: string;
  at: number;
  sha: string;
};
type Observation =
  | Supersession
  | { state: "merged"; at: number; sha: string }
  | { state: "closed"; at: number }
  | {
      state:
        "changed" | "unavailable" | "conflict" | "draft" | "open" | "check PR";
    };

export function oid(value: unknown): value is string {
  return typeof value === "string" && /^(?!0{40}$)[a-f0-9]{40}$/.test(value);
}
function mergeTimestamp(value: string | null, now: number) {
  if (typeof value !== "string") throw Error("Missing PR timestamp");
  const at = Date.parse(value);
  if (
    !Number.isFinite(at) ||
    at <= 0 ||
    at > now + 60000 ||
    new Date(at).toISOString() !==
      value.replace(/(\d\d:\d\d:\d\d)Z$/, "$1.000Z")
  )
    throw Error("Invalid PR timestamp");
  return at;
}
export function observe(
  d: Handoff,
  p: Remote,
  expected: string,
  now: number,
): Observation {
  const repo = spec(d.project).repository;
  if (
    !oid(d.head) ||
    !/^conductor\/[a-f0-9]{24}$/.test(d.branch) ||
    p.number !== d.pr ||
    (d.legacy === JSON.stringify([d.project, d.pr, d.branch, operator])
      ? p.user?.login !== "richard-berg" ||
        p.user.id !== operator ||
        p.user.type !== "User"
      : p.user?.login !== expected) ||
    p.head?.repo?.full_name !== repo ||
    p.base?.repo?.full_name !== repo ||
    p.base.ref !== branch(d.project) ||
    p.head.ref !== d.branch ||
    !oid(p.head.sha)
  )
    return { state: "changed" };
  if (p.head.sha !== d.head) {
    // A changed head is never usable for review or recovery. Only the REST
    // observer has both immutable repository IDs to prove supersession.
    const id = identities[d.project]?.[0];
    if (
      !id ||
      p.head.repo.id !== id ||
      p.base.repo.id !== id ||
      p.state !== "closed" ||
      p.merged !== true ||
      p.draft !== false ||
      (p.user.login === "richard-berg"
        ? p.user.type !== "User" || p.user.id !== operator
        : p.user.type !== "Bot")
    )
      return { state: "changed" };
    if (!oid(p.merge_commit_sha) || p.merge_commit_sha === d.head)
      throw Error("Incomplete external merge");
    mergeTimestamp(p.closed_at, now);
    return {
      state: "superseded",
      head: p.head.sha,
      sha: p.merge_commit_sha,
      at: mergeTimestamp(p.merged_at, now),
    };
  }
  if (
    p.state === "open" &&
    p.merged === false &&
    p.merged_at === null &&
    p.closed_at === null
  )
    return {
      state:
        p.mergeable === false || p.mergeable_state === "dirty"
          ? "conflict"
          : p.draft
            ? "draft"
            : p.mergeable_state === "clean"
              ? "open"
              : "check PR",
    };
  if (p.state !== "closed" || typeof p.merged !== "boolean" || !p.closed_at)
    throw Error("Inconsistent PR");
  // A closed, unmerged PR can still have a synthetic merge_commit_sha.
  if (
    p.merged ? !p.merged_at || !oid(p.merge_commit_sha) : p.merged_at !== null
  )
    throw Error("Incomplete PR result");
  const at = Date.parse(p.merged ? p.merged_at! : p.closed_at);
  if (!Number.isFinite(at) || at <= 0 || at > now + 60000)
    throw Error("Invalid PR timestamp");
  return p.merged
    ? { state: "merged", at, sha: p.merge_commit_sha! }
    : { state: "closed", at };
}

type Delivery = Handoff & {
  root: string;
  tree: string | null;
  digest: string | null;
  checked: number | null;
  state: string | null;
  verified: number | null;
};
const selection = `SELECT d.root,d.job,d.project,d.pr,d.branch,d.head,d.tree,d.digest,d.stage,d.updated,
 s.checked,s.state,s.verified,
 (SELECT value FROM controls WHERE name='legacy-owner:'||d.root) legacy,
 EXISTS(SELECT 1 FROM events e WHERE e.job=d.job AND manual_handoff(e.detail,d.project,d.pr)) AS manual,
 EXISTS(SELECT 1 FROM revisions v WHERE v.root=d.root AND v.job=d.job AND v.pr=d.pr AND v.head=d.head AND v.tree=d.tree) AS recorded
 FROM deliveries d LEFT JOIN pull_status s ON d.job=s.job`;

type Binding = {
  root: string;
  project: string;
  job: string;
  head: string | null;
  tree: string | null;
  pr: number | null;
  digest: string | null;
};

export function publishedRevision(q: Queue, d: Binding) {
  if (!oid(d.head) || !oid(d.tree) || !d.pr) return;
  return q.db
    .prepare(
      `SELECT v.job,v.base,v.created FROM revisions v JOIN jobs j ON j.id=v.job
       WHERE v.root=? AND v.head=? AND v.tree=? AND v.pr=? AND j.project=?
       AND v.base=json_extract(j.task,'$.base')`,
    )
    .get(d.root, d.head, d.tree, d.pr, d.project) as
    { job: string; base: string; created: number } | undefined;
}

// An absent legacy export differs from a damaged or mismatched receipt.
export function exportedPatch(q: Queue, task: Task): string | null | undefined {
  const row = q.db
    .prepare("SELECT value FROM controls WHERE name=?")
    .get("export:" + task.id);
  if (!row) return;
  try {
    const pin = JSON.parse(String(row.value));
    if (
      pin.task === digest(JSON.stringify(task)) &&
      typeof pin.patch === "string" &&
      /^[a-f0-9]{64}$/.test(pin.patch)
    )
      return pin.patch;
  } catch {
    // Unreadable evidence stays unresolved.
  }
  return null;
}

// The published head and tree stay on the original job. Each integration
// records its input patch. Its output is the next input or the delivery digest.
export function unchangedRereview(q: Queue, d: Binding, original: string) {
  if (!d.digest || !/^[0-9a-f]{64}$/.test(d.digest) || d.job === original)
    return;
  return rereviewChain(q, d, original, d.digest);
}

// Only historical notice matching may lack the final delivery digest.
// Current candidate validation always supplies it through unchangedRereview.
function rereviewChain(
  q: Queue,
  d: Pick<Binding, "project" | "head" | "job">,
  original: string,
  patch: string | undefined,
) {
  const link = q.db.prepare(`
    SELECT j.task, p.task AS prior, p.id, i.digest FROM integrations i
    JOIN jobs j ON j.id=i.job AND j.project=?
    JOIN jobs p ON p.id=i.previous AND p.project=j.project
    JOIN controls c ON c.name='rereview:'||p.id AND c.value=?
    WHERE i.job=? AND i.mode='replay'`);
  const predecessors: string[] = [];
  let job = d.job;
  // refreshed requires a strictly increasing, bounded generation.
  while (true) {
    const row = link.get(d.project, d.head, job);
    if (
      !row ||
      typeof row.digest !== "string" ||
      !/^[a-f0-9]{64}$/.test(row.digest)
    )
      return;
    try {
      const prior: Task = JSON.parse(String(row.prior));
      const next: Task = JSON.parse(String(row.task));
      if (
        prior.id !== row.id ||
        !oid(prior.base) ||
        prior.project !== d.project ||
        next.id !== job ||
        !isDeepStrictEqual(next, refreshed(prior, next.base, true))
      )
        return;
      const input = exportedPatch(q, prior);
      const output = exportedPatch(q, next);
      // A repair replaces the historical delivery digest. Check any surviving
      // export without attributing the repair's bytes to the rereview.
      const expected = patch ?? output;
      // A new base can absorb part of the change. Require both task-bound
      // exports to explain a different patch, and reject conflicting pins
      // even when the digests match.
      if (
        (input !== undefined && input !== row.digest) ||
        output === null ||
        (output !== undefined && output !== expected) ||
        (expected !== undefined &&
          row.digest !== expected &&
          (prior.base === next.base || !input || !output))
      )
        return;
      predecessors.push(prior.id);
      if (prior.id === original)
        return {
          predecessors,
          base: prior.base,
          patch: row.digest,
          exported: input ?? null,
        };
      job = prior.id;
      patch = row.digest;
    } catch {
      return;
    }
  }
}

type NoticeScope = { jobs: Set<string>; heads: string[] };
function candidatePredecessors(q: Queue, d: Delivery): NoticeScope | undefined {
  const revision = publishedRevision(q, d);
  const jobs = new Set<string>();
  const heads = [d.head];
  if (!revision) {
    // Legacy manual handoffs predate revision tracking. A historical request
    // must never override a conflicting revision or a different attempt.
    if (
      d.manual &&
      !q.db.prepare("SELECT 1 FROM revisions WHERE root=?").get(d.root)
    )
      return { jobs, heads };
    return;
  }
  if (revision.job !== d.job) {
    const replay = unchangedRereview(q, d, revision.job);
    if (!replay) return;
    for (const job of replay.predecessors) jobs.add(job);
  }

  // A repair publishes a new revision, so the unchanged replay chain stops
  // at its job. Earlier publications bind notices to this delivery and PR
  // independently. They cannot establish the current candidate or approval.
  const prior = q.db
    .prepare(
      `SELECT v.job,v.head,v.tree,v.base FROM revisions v JOIN jobs j ON j.id=v.job
       WHERE v.root=? AND v.pr=? AND v.head<>? AND v.created BETWEEN 1 AND ? AND j.project=?
       AND CASE WHEN json_valid(j.task) THEN json_extract(j.task,'$.kind')='build'
         AND json_extract(j.task,'$.id')=v.job AND json_extract(j.task,'$.project')=j.project
         AND json_extract(j.task,'$.base')=v.base END
       AND NOT EXISTS (SELECT 1 FROM deliveries WHERE job=v.job AND root<>v.root)
       AND NOT EXISTS (SELECT 1 FROM superseded_predecessors WHERE job=v.job)`,
    )
    .all(d.root, d.pr, d.head, revision.created, d.project);
  // A rereview before a repair has no publication row of its own. Follow
  // only replay links anchored to this earlier publication and head. Never
  // cross another delivery, publication or supersession binding.
  const children = q.db.prepare(`
    SELECT i.job FROM integrations i
    JOIN controls c ON c.name='rereview:'||i.previous AND c.value=?
    WHERE i.previous=? AND i.mode='replay'
      AND NOT EXISTS (SELECT 1 FROM deliveries WHERE job=i.job OR root=i.job)
      AND NOT EXISTS (SELECT 1 FROM revisions WHERE job=i.job)
      AND NOT EXISTS (SELECT 1 FROM superseded_predecessors WHERE job=i.job)`);
  for (const row of prior) {
    if (
      typeof row.job !== "string" ||
      !oid(row.head) ||
      !oid(row.tree) ||
      !oid(row.base)
    )
      continue;
    if (row.job !== d.job) jobs.add(row.job);
    heads.push(row.head);
    const pending = [row.job];
    while (pending.length) {
      for (const child of children.all(row.head, pending.pop()!)) {
        if (typeof child.job !== "string" || jobs.has(child.job)) continue;
        if (
          !rereviewChain(
            q,
            { project: d.project, head: row.head, job: child.job },
            row.job,
            undefined,
          )
        )
          continue;
        jobs.add(child.job);
        pending.push(child.job);
      }
    }
  }
  return { jobs, heads };
}

function supersede(
  q: Queue,
  d: Delivery,
  result: Supersession,
  predecessors: NoticeScope,
) {
  const { repository, branch } = spec(d.project);
  // Keep the published candidate and all review bindings on the original
  // head. This is evidence of a different outcome, never a new revision.
  q.db
    .prepare(
      `INSERT INTO external_merges
    (job,repository,target,pr,recorded_head,merged_head,merge_commit,merged_at)
    VALUES(?,?,?,?,?,?,?,?)`,
    )
    .run(
      d.job,
      repository,
      branch,
      d.pr,
      d.head,
      result.head,
      result.sha,
      result.at,
    );
  const bind = q.db.prepare(
    "INSERT INTO superseded_predecessors(job,successor) VALUES(?,?)",
  );
  for (const job of predecessors.jobs) bind.run(job, d.job);
  q.db
    .prepare("UPDATE deliveries SET stage='superseded',updated=? WHERE job=?")
    .run(result.at, d.job);
  // Only withdraw unsent requests for these published heads. A reserved write in
  // ambiguous-notice is independent, as are the command receipts.
  const heads = JSON.stringify(predecessors.heads);
  q.db
    .prepare(
      `DELETE FROM controls WHERE name=? AND CASE WHEN json_valid(value) THEN
    json_extract(value,'$.head') IN (SELECT value FROM json_each(?))
    AND json_type(value,'$.receipts')='array'
    AND json_array_length(value,'$.receipts')=0 END`,
    )
    .run("pr-action:" + d.root, heads);
  q.db
    .prepare(
      `UPDATE controls SET value=json_remove(value,'$.action') WHERE name=?
    AND CASE WHEN json_valid(value) THEN
    json_extract(value,'$.head') IN (SELECT value FROM json_each(?))
    AND json_type(value,'$.receipts')='array' END`,
    )
    .run("pr-action:" + d.root, heads);
  q.event(
    d.job,
    `PR #${d.pr} superseded ${d.head}. GitHub merged external head ${result.head} as ${result.sha} at ${new Date(result.at).toISOString()}`,
  );
}

export function reconcileHandoffs(
  q: Queue,
  active: () => boolean,
  read = fetchPull,
  clock = Date.now,
  expected = author(),
) {
  const start = clock();
  const rows = q.db
    .prepare(
      `${selection}
 WHERE d.pr IS NOT NULL AND d.head IS NOT NULL
 AND (coalesce(s.checked,0)<? OR NOT EXISTS(SELECT 1 FROM revisions v WHERE v.root=d.root))
 AND (d.stage='held' OR (d.stage='closed' AND d.updated>? AND coalesce(s.checked,0)<?))
 AND d.project NOT IN (SELECT project FROM paused_projects)
 ORDER BY coalesce(s.checked,0),d.updated`,
    )
    .all(
      start - 300000,
      start - 7 * 86400000,
      start - 15 * 60000,
    ) as Delivery[];
  const current = q.db.prepare(selection + " WHERE d.job=?");
  let checked = 0,
    resolved = 0;
  for (const d of rows) {
    if (!active() || clock() - start >= 45000) break;
    if (
      !Object.hasOwn(projects, d.project) ||
      !Number.isSafeInteger(d.pr) ||
      d.pr < 1 ||
      (d.checked !== null && d.checked > start) ||
      q.paused(d.project)
    )
      continue;
    let result: Observation;
    try {
      result = measure(q.db, d.job, "poll", () => observe(d, read(d.project, d.pr), expected, clock()));
    } catch {
      result = { state: "unavailable" };
    }
    if (!active()) break;
    q.tx(() => {
      // Compare the complete binding and prior observation under the write
      // lock, including changes that don't bump the delivery timestamp.
      if (
        !active() ||
        q.paused(d.project) ||
        !isDeepStrictEqual(current.get(d.job), d)
      )
        return;
      let predecessors: NoticeScope | undefined;
      if (result.state === "superseded") {
        const holds = recoveryRestrictions(q.db, d.project, d.root, d.job);
        if (
          holds.some((h) =>
            ["freeze", "integration pending", "unknown integration"].includes(
              h,
            ),
          )
        )
          return;
        predecessors = candidatePredecessors(q, d);
        if (!predecessors) result = { state: "changed" };
      }
      const now = clock(),
        state = result.state;
      const verified =
        state === "unavailable" || state === "changed" || state === "superseded"
          ? d.verified
          : now;
      q.db
        .prepare("INSERT OR REPLACE INTO pull_status VALUES(?,?,?,?)")
        .run(d.job, now, state, verified);
      checked++;
      if (result.state === "superseded" && predecessors) {
        supersede(q, d, result, predecessors);
        resolved++;
        return;
      }
      if (state !== d.state) {
        if (state === "changed")
          q.notice(
            d.job,
            "PR identity or reviewed head changed. Inspect PR #" + d.pr,
          );
        else q.event(d.job, "GitHub PR #" + d.pr + " " + state);
      }
      // An operator may finish a recorded draft directly on GitHub. Record
      // that fact without granting approval, replaying writes or unfreezing work.
      if (state === "unavailable" || state === "changed") return;
      if (
        !d.manual &&
        (state !== "merged" ||
          !d.recorded ||
          q.db
            .prepare(
              "SELECT 1 FROM deliveries WHERE job=? AND EXISTS (SELECT 1 FROM controls WHERE name IN ('ambiguous:'||job,'freeze:'||root))",
            )
            .get(d.job))
      )
        return;
      const next = state === "merged" || state === "closed" ? state : "held";
      if (next === d.stage) return;
      q.db
        .prepare("UPDATE deliveries SET stage=?,updated=? WHERE job=?")
        .run(next, "at" in result ? result.at : now, d.job);
      if (result.state === "merged")
        q.event(d.job, "Confirmed external merge on GitHub " + result.sha);
      else
        q.notice(
          d.job,
          "PR #" +
            d.pr +
            (next === "closed"
              ? " closed without merge"
              : " reopened for manual review"),
        );
      resolved++;
    });
  }
  return { checked, resolved };
}
