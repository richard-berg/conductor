import type { Queue } from "./state.ts";
import type { Task } from "./policy.ts";
import { proactive } from "./capacity.ts";
import { dependencyGraph, scans } from "./issues.ts";
import { blocked, recoveryRoot } from "./main-repair.ts";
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
  if (s.urgent)
    return { tier: 1, score: -s.age, reason: "Urgent operator request · P0" };
  if (s.age >= day)
    return {
      tier: 2,
      score: -s.age,
      reason: "Aged " + Math.floor(s.age / 3600000) + "h · " + impact,
    };
  if (s.downstream >= 3)
    return { tier: 3, score: -s.downstream, reason: impact };
  if (s.finishing)
    return { tier: 4, score: 0, reason: "Review or first repair · " + impact };
  return { tier: 5, score: 0, reason: "Product work · " + impact };
}
export function rankQueue(q: Queue, tasks: Task[], now: number) {
  const seen = scans(q);
  for (const [project, scan] of seen)
    if (scan.error || !scan.next || now > scan.next + 240000)
      seen.delete(project);
  const graph = dependencyGraph(seen);
  const info = q.db.prepare(`SELECT j.task,d.root,d.attempt,
 (SELECT min(at) FROM history WHERE job=? AND phase='queued') AS queued
 FROM jobs j LEFT JOIN deliveries d ON d.job=j.id WHERE j.id=?`);
  const rows = tasks.map((task) => {
    const id = task.subject ?? task.parent ?? task.id;
    const row = info.get(task.id, id);
    const build: Task = row ? JSON.parse(String(row.task)) : task;
    const project = task.project,
      issue = build.issue ?? build.brief?.issue;
    const key = spec(project).repository + "#" + issue;
    const item = seen.get(project)?.items.find((r) => r.issue === issue);
    const root = String(row?.root ?? id),
      attempt = Number(row?.attempt ?? 0);
    const rank = priority({
      maintenance: !!(proactive(task) || proactive(build)),
      incident:
        root.startsWith("main-fix-") && recoveryRoot(q, project) === root,
      urgent:
        !!(item && !item.outside && !item.closed && item.priority === "P0") ||
        (!!(build.manual || build.work === "goal") &&
          build.priority === 0 &&
          attempt === 0),
      downstream: graph.descendants.get(key)?.size ?? 0,
      immediate: graph.immediate.get(key)?.size ?? 0,
      finishing:
        attempt <= 1 &&
        (!!task.specialist || task.kind === "review" || attempt === 1),
      age: Math.max(0, now - Number(row?.queued ?? now)),
    });
    // A fresh negative observation can remove a candidate from the trial.
    // Absence of a blocker never grants permission to execute or publish.
    const restriction =
      root.startsWith("main-fix-") && blocked(q, project, root, undefined, now)
        ? "Waiting for current incident authority"
        : item &&
            (item.closed ||
              (build.work === "issue" && item.outside) ||
              item.decision === "incomplete dependencies" ||
              item.dependencies.some((d) => !d.closed))
          ? "Waiting for issue eligibility and dependencies"
          : null;
    return { task, ...rank, restriction };
  });
  const ordered = [...rows].sort(
    (a, b) => a.tier - b.tier || a.score - b.score,
  );
  const positions = new Map(ordered.map(({ task }, i) => [task.id, i]));
  return (q.impactScheduling ? ordered : rows).map(
    ({ task, reason, restriction }) => ({
      task,
      restriction,
      reason,
      order: positions.get(task.id)!,
    }),
  );
}
