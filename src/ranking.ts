import type { Queue } from "./state.ts";
import type { Task } from "./policy.ts";
import { proactive } from "./capacity.ts";
import {
  dependencyGraph,
  freshScan,
  freshScans,
  issueRestricted,
  observation,
  scans,
} from "./issues.ts";
import { blocked, managedRepair, recoveryRoot } from "./main-repair.ts";
import { boardPriority } from "./projects.ts";
import { projectNames, spec } from "./registry.ts";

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
  if (!eligible.has(t.issue)) return;
  // A missing row alone cannot release a review reservation. Require
  // positive evidence that the reviewed issue has an open dependency.
  const blockedReviews = new Set(
    scan.items
      .filter(
        (item) =>
          !eligible.has(item.issue) &&
          item.dependencies.some((ref) => !ref.closed),
      )
      .map((item) => item.issue),
  );
  return { eligible, blockedReviews };
}

// Keep the issue graph intact for dependency checks, cycles and explanations.
// Collapse identities only when counting impact. Conflicting assignments on
// one issue cannot establish which objective that issue represents.
export function objectiveImpact(
  q: Queue,
  graph: Pick<ReturnType<typeof dependencyGraph>, "descendants" | "immediate">,
) {
  const identities = new Map<string, string>();
  if (graph.descendants.size && q.hasTable("outcome_bindings_v1")) {
    const repositories = new Map<string, string>(
      projectNames.map((project) => [project, spec(project).repository]),
    );
    for (const row of q.db
      .prepare(
        `SELECT project,issue,min(stream) stream
      FROM outcome_bindings_v1 WHERE role='build' AND issue IS NOT NULL
      GROUP BY project,issue HAVING count(DISTINCT stream)=1
        AND count(stream)=count(*) AND count(attempt)=count(*)
        AND min(job=attempt AND length(job)=16 AND job NOT GLOB '*[^0-9a-f]*')=1`,
      )
      .iterate()) {
      const repository = repositories.get(String(row.project));
      if (
        !repository ||
        typeof row.issue !== "number" ||
        !Number.isSafeInteger(row.issue) ||
        row.issue <= 0 ||
        typeof row.stream !== "string" ||
        !/^[a-f0-9]{16}$/.test(row.stream)
      )
        continue;
      identities.set(
        repository + "#" + row.issue,
        row.project + ":" + row.stream,
      );
    }
  }
  const identity = (key: string) => identities.get(key) ?? key;
  return (key: string) => {
    const source = identity(key);
    function count(nodes?: ReadonlySet<string>) {
      if (!nodes || !identities.size) return nodes?.size ?? 0;
      const targets = new Set<string>();
      for (const node of nodes) {
        const target = identity(node);
        if (target !== source) targets.add(target);
      }
      return targets.size;
    }
    return {
      downstream: count(graph.descendants.get(key)),
      immediate: count(graph.immediate.get(key)),
    };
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
  const ready = board.filter((r) => !r.Outside && !r.BlockedBy);
  if (!q.impactScheduling) return ready;
  const rows = ready.filter((r) => r.Dependencies.every((d) => d.closed));
  if (rows.length < 2) return rows;
  const observed = scans(q);
  const seen = freshScans(observed, now);
  const current = observation(board, [], now, observed.get(project));
  seen.set(project, { ...current, next: now });
  const impact = objectiveImpact(q, dependencyGraph(seen));
  const since = new Map(current.items.map((r) => [r.issue, r.waitingSince]));
  return rows
    .map((row) => {
      const counts = impact(spec(project).repository + "#" + row.Issue);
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

export function rankingScans(q: Queue, now: number) {
  const observed = scans(q);
  const seen = freshScans(observed, now);
  // Admission folds an unlock promotion into the stored priority. Recover
  // the ordinary board band when that observation expires, including for
  // the capacity order used to break otherwise equal ranks.
  function expiredPriority(task: Task) {
    if (
      task.kind !== "build" ||
      task.work !== "issue" ||
      !task.issue ||
      seen.has(task.project)
    )
      return;
    const scan = observed.get(task.project);
    if (!scan) return;
    const item = scan.items.find((r) => r.issue === task.issue);
    if (item?.priority === undefined && !task.boardDigest) return;
    return boardPriority({ Priority: item?.priority ?? "", Unlocks: 0 });
  }
  return { observed, seen, expiredPriority };
}

// Reserve planning and dispatch must agree about durable dependency evidence
// and the shorter lifetime of Ready membership. Neither read grants approval.
export function issueEligibility(
  context: ReturnType<typeof rankingScans>,
  project: string,
  build: Task,
) {
  const issue = build.issue ?? build.brief?.issue;
  const fresh = context.seen.get(project);
  const scan = context.observed.get(project);
  const item = scan?.items.find((r) => r.issue === issue);
  const unresolved = !!(issue && scan?.unresolved?.includes(issue));
  const restricted =
    unresolved ||
    issueRestricted(item, build.work === "issue" ? fresh : undefined);
  return { issue, fresh, item, unresolved, restricted };
}

export function rankQueue(
  q: Queue,
  tasks: Task[],
  now: number,
  context = rankingScans(q, now),
) {
  if (!tasks.length) return [];
  const { seen, expiredPriority } = context;
  const impact = objectiveImpact(q, dependencyGraph(seen));
  // A preview can run during a release handoff. Reading recovery evidence
  // must not initialize health tables or acquire a writer reservation.
  const reader: Queue = Object.create(q, { readOnly: { value: true } });
  const info = q.db.prepare(`SELECT j.task,d.root,d.attempt,
 (SELECT min(at) FROM history WHERE job=? AND phase='queued') AS queued
 FROM jobs j LEFT JOIN deliveries d ON d.job=j.id AND d.project=j.project WHERE j.id=? AND j.project=?`);
  const scope = q.db.prepare(`SELECT d.job FROM controls c
    JOIN deliveries d ON d.job=json_extract(c.value,'$.job') AND d.project=?
    JOIN jobs b ON b.id=d.job AND b.project=d.project
    WHERE c.name=? AND d.stage='scope' AND d.pr IS NULL AND d.head IS NULL
      AND json_extract(c.value,'$.digest')=d.digest
      AND json_extract(b.task,'$.base')=?
      AND NOT EXISTS(SELECT 1 FROM controls WHERE name='freeze:'||d.root)`);
  const rows = tasks.map((task) => {
    const scopeAudit = task.planning && task.id.startsWith("scope-");
    const scopeJob = scopeAudit
      ? scope.get(task.project, task.id, task.base)?.job
      : undefined;
    const id = task.subject ?? task.parent ?? String(scopeJob ?? task.id);
    const row = info.get(task.id, id, task.project);
    const build: Task = row ? JSON.parse(String(row.task)) : task;
    const project = task.project;
    const { issue, fresh, item, restricted } = issueEligibility(
      context,
      project,
      build,
    );
    const counts = impact(spec(project).repository + "#" + issue);
    const root = String(row?.root ?? id),
      attempt = Number(row?.attempt ?? 0);
    // The priority zero on a generated review, replay or repair is a
    // scheduling default. Only the originating request can supply urgency.
    const directed =
      (build.kind === "build" || build.kind === "audit") &&
      !build.planning &&
      !build.specialist &&
      !build.proposal &&
      !build.boardDigest &&
      !build.generation &&
      !build.lineage &&
      (!build.work || build.work === "goal") &&
      build.priority === 0 &&
      attempt === 0;
    const recovery = managedRepair(reader, project, root);
    const rank = priority({
      ...counts,
      maintenance: !!(proactive(task) || proactive(build)),
      incident: recovery && recoveryRoot(reader, project) === root,
      urgent:
        !!(
          fresh &&
          item &&
          !item.outside &&
          !item.closed &&
          item.priority === "P0"
        ) || directed,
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
      scopeAudit && !scopeJob
        ? "Waiting for current scope review authority"
        : recovery && blocked(reader, project, root, undefined, now)
          ? "Waiting for current incident authority"
          : restricted
            ? "Waiting for issue eligibility and dependencies"
            : null;
    // The job's persisted priority describes the board at admission. A
    // subsequent priority edit must also affect the routine product ties.
    const currentPriority =
      fresh &&
      item?.priority !== undefined &&
      build.work === "issue" &&
      task.kind === "build"
        ? boardPriority({ Priority: item.priority, Unlocks: item.unlocks ?? 0 })
        : (expiredPriority(task) ?? task.priority);
    const band =
      build.work === "initiative"
        ? Math.max(6, currentPriority)
        : currentPriority;
    return {
      task,
      ...rank,
      ...counts,
      band,
      priority: currentPriority,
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
