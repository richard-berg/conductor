import { isDeepStrictEqual } from "node:util";
import { assignmentBlocked } from "./assignment-gates.ts";
import { snapshots } from "./candidates.ts";
import { control, save } from "./delivery.ts";
import { exportedPatch, oid } from "./handoffs.ts";
import { run } from "./host.ts";
import { operator } from "./identity.ts";
import { detail } from "./intake.ts";
import { checkPilot, pilotProject as project } from "./pilot-scope.ts";
import type { Task } from "./policy.ts";
import { digest } from "./publisher.ts";
import { branch, spec } from "./registry.ts";
import { identities } from "./repository-identity.ts";
import type { Queue } from "./state.ts";

// The operator can publish a private candidate directly. Look up the saved
// commit, not the issue's closing links. Never adopt the operator's branch.
type Repo = { id: number; full_name: string };
type Ref = { repo: Repo; sha: string; ref: string };
type Actor = { id: number; type: string };
type Pull = {
  number: number;
  user: Actor;
  merged_by: Actor;
  head: Ref;
  base: Ref;
  state: string;
  merged: boolean;
  merge_commit_sha: string;
  merged_at: string;
};
type Commit = {
  sha: string;
  tree: { sha: string };
  parents: { sha: string }[];
};
type Read = (path: string) => unknown;
const get: Read = (path) =>
  JSON.parse(
    run(
      "gh",
      [
        "api",
        "--hostname",
        "github.com",
        "--method",
        "GET",
        "repos/" + spec(project).repository + "/" + path,
      ],
      undefined,
      10000,
    ),
  );
const snapshot = (t: Task) => snapshots(t).inspect();
const issueState = (n: number) => {
  const i = detail(project, n);
  if (i.number !== n) throw Error("Wrong issue");
  return i.state;
};
const observed = "pilot-merge:";
function next(q: Queue, now: number) {
  if (q.paused(project)) return;
  return q.db
    .prepare(
      `SELECT d.root,d.job,d.digest,d.updated,d.stage,d.attempt,j.task,j.status,
    c.value AS prior FROM deliveries d JOIN jobs j ON d.job=j.id
    LEFT JOIN controls c ON c.name='pilot-merge:'||d.job
    WHERE d.project='conductor' AND j.project=d.project AND d.root GLOB 'pilot-dashboard-[0-9]*'
    AND d.stage IN ('held','local') AND d.pr IS NULL AND d.head IS NULL AND d.tree IS NULL
    AND d.digest IS NOT NULL AND j.status IN ('held','ready','review','complete')
    AND NOT EXISTS(SELECT 1 FROM revisions WHERE root=d.root)
    AND NOT EXISTS(SELECT 1 FROM controls WHERE name IN ('assignment-pause:'||d.root,
        'assignment-pending:'||d.root,'assignment-cancel:'||d.root,'freeze:'||d.root,
        'ambiguous:'||d.job,'ambiguous-notice:'||d.root))
    AND NOT EXISTS(SELECT 1 FROM jobs WHERE status IN ('running','queued','verifying','waiting')
        AND (json_extract(task,'$.subject')=d.job OR json_extract(task,'$.parent')=d.job))
    AND coalesce(json_extract(c.value,'$.checked'),0) <= ?
    ORDER BY coalesce(json_extract(c.value,'$.checked'),0),d.job LIMIT 1`,
    )
    .get(now - 1800000);
}
export function pilotObservationDue(q: Queue, now = Date.now()) {
  return !!next(q, now);
}

function verify(
  read: Read,
  t: Task,
  saved: ReturnType<typeof snapshot>,
  now: number,
) {
  const { commit, tree } = saved;
  if (!oid(commit) || !oid(tree) || !oid(t.base)) throw Error();
  const list = read("commits/" + commit + "/pulls?per_page=100") as Pull[];
  if (
    !Array.isArray(list) ||
    list.length !== 1 ||
    !Number.isSafeInteger(list[0]?.number) ||
    list[0]!.number < 1
  )
    throw Error();
  const n = list[0]!.number;
  const p = read("pulls/" + n) as Pull;
  const valid = (r: Repo) =>
    r.id === identities[project]![0] &&
    r.full_name === spec(project).repository;
  const owner = (a: Actor) => a.id === operator && a.type === "User";
  const at = Date.parse(p.merged_at);
  if (
    p.number !== n ||
    p.merged !== true ||
    p.state !== "closed" ||
    !owner(p.user) ||
    !owner(p.merged_by) ||
    !valid(p.head.repo) ||
    !valid(p.base.repo) ||
    p.head.sha !== commit ||
    p.base.ref !== branch(project) ||
    p.base.sha !== t.base ||
    !oid(p.merge_commit_sha) ||
    !Number.isSafeInteger(at) ||
    at <= 0 ||
    at > now + 60000
  )
    throw Error();
  const sha = p.merge_commit_sha;
  const landed = read("git/commits/" + sha) as Commit;
  if (
    landed.sha !== sha ||
    landed.tree.sha !== tree ||
    !Array.isArray(landed.parents) ||
    landed.parents[0]?.sha !== t.base ||
    !(
      landed.parents.length === 1 ||
      (landed.parents.length === 2 && landed.parents[1]?.sha === commit)
    )
  )
    throw Error();
  const proof = read(
    "compare/" + sha + "..." + encodeURIComponent(branch(project)),
  ) as { merge_base_commit: { sha: string } };
  if (proof.merge_base_commit.sha !== sha) throw Error();
  return { pr: n, head: commit, tree, sha, at };
}

export function reconcilePilot(
  q: Queue,
  active: () => boolean,
  read = get,
  inspect = snapshot,
  issue = issueState,
  now = Date.now(),
) {
  if (!active()) return;
  const row = next(q, now);
  if (!row) return;
  const id = String(row.job),
    root = String(row.root),
    key = observed + id;
  const task: Task = JSON.parse(String(row.task));
  const number = task.brief?.issue;
  const binding = () => [
    control(q, "pilot:dashboard:" + number),
    control(q, "export:" + id),
    control(q, "pilot-repair-parent:" + id),
    q.db
      .prepare(
        "SELECT previous FROM integrations WHERE job=? AND mode='replay'",
      )
      .get(id)?.previous,
    control(q, "pilot-parent:" + id),
    control(q, "pilot-pin:" + number + ":" + task.base),
  ];
  const before = binding();
  let reason: string | undefined, match: ReturnType<typeof verify> | undefined;
  try {
    if (
      !number ||
      !Number.isSafeInteger(number) ||
      number < 1 ||
      root !== "pilot-dashboard-" + number ||
      task.id !== id ||
      task.project !== project ||
      task.kind !== "build" ||
      task.publish ||
      assignmentBlocked(q, root)
    )
      throw Error();
    const state = issue(number);
    if (state === "CLOSED") {
      reason =
        "Closed pilot issue. Inspect the saved assignment and export before reconciling.";
      checkPilot(q, task, String(before[3] ?? before[2] ?? root));
      const saved = inspect(task);
      const pin = exportedPatch(q, task);
      if (
        !saved.patch ||
        digest(saved.patch) !== row.digest ||
        (pin !== undefined && pin !== row.digest)
      )
        throw Error();
      if (before[1]) {
        const recorded = JSON.parse(String(before[1]));
        if (
          (recorded.commit !== undefined || recorded.tree !== undefined) &&
          (recorded.commit !== saved.commit || recorded.tree !== saved.tree)
        )
          throw Error();
      }
      reason =
        "Closed pilot issue. Check for one operator PR matching the saved head, base, tree and merge on main. Handoffs will recheck.";
      match = verify(read, task, saved, now);
      reason = undefined;
    } else if (state !== "OPEN") throw Error();
  } catch {
    reason ??=
      "Pilot observation unavailable. Check assignment holds and GitHub access. Handoffs will recheck.";
  }
  if (!active()) return;
  q.tx(() => {
    if (
      !active() ||
      !isDeepStrictEqual(next(q, now), row) ||
      !isDeepStrictEqual(before, binding())
    )
      return;
    if (match) {
      checkPilot(q, task, String(before[3] ?? before[2] ?? root));
      q.db
        .prepare("UPDATE deliveries SET stage='merged',updated=? WHERE job=?")
        .run(now, id);
      q.event(
        id,
        "Confirmed operator PR #" +
          match.pr +
          " on main at " +
          match.sha +
          ". Review results and repair charges preserved.",
      );
    }
    save(
      q,
      key,
      JSON.stringify({ checked: now, root, patch: row.digest, reason, match }),
    );
  });
}

export function pilotObservation(
  q: Queue,
  root: string,
  job: string,
  patch: string | null,
) {
  if (!root.startsWith("pilot-dashboard-")) return;
  const r = JSON.parse(control(q, observed + job) ?? "null");
  if (r?.root === root && r.patch === patch)
    return r as { reason?: string; match?: ReturnType<typeof verify> };
}
