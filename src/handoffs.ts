import { run } from "./host.ts";
import { author, operator } from "./identity.ts";
import { branch } from "./registry.ts";
import { projects, type Project } from "./policy.ts";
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
type Remote = {
  number: number;
  user: { login: string; id?: number; type?: string };
  head: { ref: string; sha: string; repo: { full_name: string } };
  base: { ref: string; repo: { full_name: string } };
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
        "repos/richard-berg/" + project + "/pulls/" + pr,
      ],
      undefined,
      15000,
    ),
  );
}
type Observation = { state: string; at?: number; sha?: string };
export function observe(
  d: Handoff,
  p: Remote,
  expected: string,
  now: number,
): Observation {
  const repo = "richard-berg/" + d.project;
  if (
    !/^[a-f0-9]{40}$/.test(d.head) ||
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
    p.head.sha !== d.head
  )
    return { state: "changed" };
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
  // Unmerged PRs can have a synthetic merge_commit_sha. Only merged=true
  // and a matching reviewed head, merge timestamp and commit prove a merge.
  if (
    p.merged
      ? !p.merged_at || !/^[0-9a-f]{40}$/.test(p.merge_commit_sha ?? "")
      : p.merged_at !== null
  )
    throw Error("Incomplete PR result");
  const at = Date.parse(p.merged ? p.merged_at! : p.closed_at);
  if (!Number.isFinite(at) || at <= 0 || at > now + 60000)
    throw Error("Invalid PR timestamp");
  return p.merged
    ? { state: "merged", at, sha: p.merge_commit_sha! }
    : { state: "closed", at };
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
      `SELECT d.job,d.project,d.pr,d.branch,d.head,d.stage,d.updated,(SELECT value FROM controls WHERE name='legacy-owner:'||d.root) legacy,
 EXISTS(SELECT 1 FROM events e WHERE e.job=d.job AND e.detail='Green PR requires operator approval and merge https://github.com/richard-berg/'||d.project||'/pull/'||d.pr) AS manual,
 EXISTS(SELECT 1 FROM revisions v WHERE v.root=d.root AND v.job=d.job AND v.pr=d.pr AND v.head=d.head AND v.tree=d.tree) AS recorded
 FROM deliveries d LEFT JOIN pull_status s ON d.job=s.job
 WHERE d.pr IS NOT NULL AND d.head IS NOT NULL
 AND (coalesce(s.checked,0)<? OR NOT EXISTS(SELECT 1 FROM revisions v WHERE v.root=d.root))
 AND (d.stage='held' OR (d.stage='closed' AND d.updated>? AND coalesce(s.checked,0)<?))
 AND d.project NOT IN (SELECT project FROM paused_projects)
 ORDER BY coalesce(s.checked,0),d.updated`,
    )
    .all(start - 300000, start - 7 * 86400000, start - 15 * 60000) as Handoff[];
  let checked = 0,
    resolved = 0;
  for (const d of rows) {
    if (!active() || clock() - start >= 45000) break;
    if (
      !Object.hasOwn(projects, d.project) ||
      !Number.isSafeInteger(d.pr) ||
      d.pr < 1 ||
      q.paused(d.project)
    )
      continue;
    const begun = clock();
    let result: Observation;
    try {
      result = observe(d, read(d.project, d.pr), expected, clock());
    } catch {
      result = { state: "unavailable" };
    }
    if (!active()) break;
    q.tx(() => {
      if (
        q.paused(d.project) ||
        !q.db
          .prepare(
            "SELECT 1 FROM deliveries WHERE job=? AND project=? AND pr=? AND head=? AND branch=? AND stage=? AND updated=?",
          )
          .get(d.job, d.project, d.pr, d.head, d.branch, d.stage, d.updated)
      )
        return;
      const prior = q.db
        .prepare("SELECT * FROM pull_status WHERE job=?")
        .get(d.job);
      if (prior && Number(prior.checked) > begun) return;
      const now = clock(),
        state = result.state;
      const verified =
        state === "unavailable" || state === "changed"
          ? (prior?.verified ?? null)
          : now;
      q.db
        .prepare("INSERT OR REPLACE INTO pull_status VALUES(?,?,?,?)")
        .run(d.job, now, state, verified);
      checked++;
      if (state !== prior?.state) {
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
        .run(next, result.at ?? now, d.job);
      if (state === "merged")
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
