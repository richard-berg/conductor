import type { Queue } from "./state.ts";
import type { Task } from "./policy.ts";
import { proactive } from "./capacity.ts";
import { dependencyGraph, observation, scans } from "./issues.ts";
import { blocked, recoveryRoot } from "./main-repair.ts";
import { boardPriority } from "./projects.ts";
import { spec } from "./registry.ts";

const day = 86400000;
export type Signals = {
  incident: boolean;
  urgent: boolean;
  downstream: number;
  immediate: number;
  finishing: boolean;
  age: number;
  maintenance: boolean;
  repeatedRepair?: boolean;
};
// The final tie breaker is the existing stable capacity order. No amount
// of waiting can move a scan or unsolicited fix into the approved queue.
export function priority(s: Signals) {
  const impact = s.downstream + " downstream · " + s.immediate + " immediate";
  if (s.maintenance)
    return {
      tier: 6,
      score: 0,
      reason: "Spare capacity by maintenance weight",
    };
  if (s.incident) return { tier: 0, score: 0, reason: "Confirmed main repair" };
  // Order by when work joined the urgent queue. An unbounded stream of
  // new P0s must not keep passing a job that has already waited a day.
  if (s.urgent || s.age >= day)
    return {
      tier: 1,
      score: (s.urgent ? 0 : day) - s.age,
      urgent: s.urgent,
      reason: s.urgent
        ? "Urgent operator request · P0"
        : "Aged " + Math.floor(s.age / 3600000) + "h · " + impact,
    };
  if (s.downstream >= 3)
    return { tier: 3, score: -s.downstream, reason: impact };
  if (s.finishing)
    return { tier: 4, score: 0, reason: "Review or first repair · " + impact };
  // A generated priority zero must not win the product tie on every retry.
  if (s.repeatedRepair)
    return { tier: 5, score: 1, reason: "Repeat repair · " + impact };
  return { tier: 5, score: 0, reason: "Product work · " + impact };
}
type Rank = ReturnType<typeof priority> & {
  immediate: number;
  downstream: number;
  band: number;
  priority: number;
};
function compare(a: Rank, b: Rank) {
  const order = a.tier - b.tier || a.score - b.score;
  if (order) return order;
  if (a.tier === 1) return Number(b.urgent) - Number(a.urgent);
  if (a.tier === 3) return b.immediate - a.immediate;
  if (a.tier === 5)
    return (
      a.band - b.band || a.priority - b.priority || b.downstream - a.downstream
    );
  return 0;
}

type Scan = ReturnType<typeof observation>;
function freshScan(scan: Scan & { next: number }, now: number) {
  return (
    !scan.error && scan.at <= now && scan.next > 0 && now <= scan.next + 240000
  );
}
function freshScans(observed: ReturnType<typeof scans>, now: number) {
  const seen = new Map(observed);
  for (const [project, scan] of seen)
    if (!freshScan(scan, now)) seen.delete(project);
  return seen;
}

// A saved candidate can pass live checks after recurring intake stops.
// Expire Ready status, but retain explicit closure and dependency holds.
function issueRestricted(
  item: Scan["items"][number] | undefined,
  freshBoard?: Scan,
) {
  if (!item) return !!freshBoard?.fullBoard;
  return !!(
    (freshBoard &&
      (item.outside || item.decision === "Outside the Ready queue")) ||
    item.closed ||
    item.decision === "incomplete dependencies" ||
    item.dependencies.some((d) => !d.closed)
  );
}

export function intakeReservations(q: Queue, t: Task, current?: Scan) {
  if (!q.impactScheduling || t.work !== "issue" || !t.issue) return;
  // Intake saves the current pass after admission. A failed or partial
  // observation must never fall back to an older view of this project.
  const scan = current
    ? { next: current.at, ...current }
    : scans(q).get(t.project);
  if (!scan?.fullBoard || !freshScan(scan, Date.now())) return;
  // Every blocked link in a chain yields, even when its prerequisite
  // isn't the issue being admitted. Omitted issues also lose their slot.
  const eligible = new Set(
    scan.items
      .filter((item) => !issueRestricted(item, scan))
      .map((item) => item.issue),
  );
  return eligible.has(t.issue) ? eligible : undefined;
}

function impact(
  graph: ReturnType<typeof dependencyGraph>,
  project: string,
  issue?: number,
) {
  const key = spec(project).repository + "#" + issue;
  return {
    downstream: graph.descendants.get(key)?.size ?? 0,
    immediate: graph.immediate.get(key)?.size ?? 0,
  };
}

// Use this read of the complete board, including blocked and backlog nodes,
// before the per-project intake limit can hide an upstream prerequisite.
// Only the original Ready rows proceed to the normal approval checks.
export function intakeOrder(
  q: Queue,
  project: string,
  board: Parameters<typeof observation>[0],
  now: number,
) {
  const rows = board.filter((r) => !r.Outside && !r.BlockedBy);
  if (!q.impactScheduling || rows.length < 2) return rows;
  const observed = scans(q);
  const seen = freshScans(observed, now);
  const current = observation(board, [], now, observed.get(project));
  seen.set(project, { ...current, next: now });
  const graph = dependencyGraph(seen);
  const since = new Map(current.items.map((r) => [r.issue, r.waitingSince]));
  return rows
    .map((row) => {
      const counts = impact(graph, project, row.Issue);
      const band = boardPriority(row);
      return {
        row,
        band,
        priority: band,
        ...counts,
        ...priority({
          ...counts,
          incident: false,
          urgent: row.Priority === "P0",
          finishing: false,
          maintenance: false,
          age: Math.max(0, now - (since.get(row.Issue) ?? now)),
        }),
      };
    })
    .sort(compare)
    .map(({ row }) => row);
}

export function rankQueue(q: Queue, tasks: Task[], now: number) {
  const observed = scans(q);
  const seen = freshScans(observed, now);
  const graph = dependencyGraph(seen);
  const info = q.db.prepare(`SELECT j.task,d.root,d.attempt,
 (SELECT min(at) FROM history WHERE job=? AND phase='queued') AS queued
 FROM jobs j LEFT JOIN deliveries d ON d.job=j.id AND d.project=j.project WHERE j.id=? AND j.project=?`);
  const scope = q.db.prepare(
    "SELECT json_extract(value,'$.job') job FROM controls WHERE name=?",
  );
  const rows = tasks.map((task) => {
    const scopeJob =
      task.planning && task.id.startsWith("scope-")
        ? scope.get(task.id)?.job
        : undefined;
    const id = task.subject ?? task.parent ?? String(scopeJob ?? task.id);
    const row = info.get(task.id, id, task.project);
    const build: Task = row ? JSON.parse(String(row.task)) : task;
    const project = task.project,
      issue = build.issue ?? build.brief?.issue;
    const counts = impact(graph, project, issue);
    const fresh = seen.get(project);
    const item = observed.get(project)?.items.find((r) => r.issue === issue);
    const root = String(row?.root ?? id),
      attempt = Number(row?.attempt ?? 0);
    const rank = priority({
      ...counts,
      maintenance: !!(proactive(task) || proactive(build)),
      incident:
        root.startsWith("main-fix-") && recoveryRoot(q, project) === root,
      urgent:
        !!(
          fresh &&
          item &&
          !item.outside &&
          !item.closed &&
          item.priority === "P0"
        ) ||
        (build.kind === "build" &&
          !build.generation &&
          !!(build.manual || build.work === "goal") &&
          build.priority === 0 &&
          attempt === 0),
      finishing:
        attempt <= 1 &&
        (!!scopeJob ||
          !!task.specialist ||
          task.kind === "review" ||
          attempt === 1),
      repeatedRepair: attempt > 1,
      age: Math.max(0, now - Number(row?.queued ?? now)),
    });
    const restriction =
      root.startsWith("main-fix-") && blocked(q, project, root, undefined, now)
        ? "Waiting for current incident authority"
        : issueRestricted(item, build.work === "issue" ? fresh : undefined)
          ? "Waiting for issue eligibility and dependencies"
          : null;
    const band =
      build.work === "initiative" ? Math.max(6, task.priority) : task.priority;
    return {
      task,
      ...rank,
      ...counts,
      band,
      priority: task.priority,
      restriction,
    };
  });
  return rows.sort(compare).map(({ task, reason, restriction }, order) => ({
    task,
    restriction,
    reason,
    order,
  }));
}
