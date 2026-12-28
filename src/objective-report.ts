import { autonomyReport } from "./autonomy-report.ts";
import { outcomes } from "./outcome-replay.ts";
import { reference as ref } from "./outcomes.ts";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import {
  decisions,
  elapsed,
  queueWaits,
  timestamp,
  type Milestone,
  type Wait,
  type Window,
} from "./objective-waits.ts";

// Restrict public identifiers to checked-in project keys and positive numbers.
// Raw job IDs can include private labels. Use stable local lookup references.
const projects = readdirSync(new URL("../projects/", import.meta.url))
  .filter((name) => /^[a-z][a-z0-9-]{0,35}\.json$/.test(name))
  .map((name) => name.slice(0, -5))
  .sort();

const number = (n: unknown): n is number => timestamp(n) && n > 0;
const sha = (s: unknown) => typeof s === "string" && /^[a-f0-9]{40}$/.test(s);
const jobKey = /^[a-z0-9-]{1,80}$/;
type Build = {
  id: string;
  issue: number;
  requirements: string;
  base: string;
  status: string;
  admitted: number | null;
  history: Milestone[];
};
type Delivery = {
  root: string;
  job: string;
  stage: string;
  updated: number;
  pr: number | null;
  head: string | null;
  tree: string | null;
  base: string | null;
  created: number | null;
  observedClosed: number | null;
};

function evidence(db: DatabaseSync, project: string, w: Window) {
  const inside = (at: unknown) => timestamp(at) && at >= w.from && at < w.until;
  const builds = new Map<string, Build>();
  const groups = new Map<number, Build[]>();
  const coverage = {
    invalidJobs: 0,
    missingAdmission: 0,
    unmatchedDeliveries: 0,
  };
  const milestones = db.prepare(`SELECT at,
    CASE WHEN max(phase='queued') THEN 'queued' ELSE min(phase) END phase,
    count(DISTINCT phase) + max(phase IS NULL) phases
    FROM history WHERE job=? GROUP BY at ORDER BY at`);
  for (const row of db
    .prepare(
      `SELECT id,status,task FROM jobs j WHERE project=?
    AND NOT EXISTS(SELECT 1 FROM integrations WHERE job=j.id AND mode='diagnostic')
    ORDER BY id`,
    )
    .iterate(project)) {
    let task;
    try {
      task = JSON.parse(String(row.task));
    } catch {
      coverage.invalidJobs++;
      continue;
    }
    if (task?.kind !== "build" || task.work !== "issue") continue;
    if (
      typeof row.id !== "string" ||
      !jobKey.test(row.id) ||
      task.id !== row.id ||
      task.project !== project ||
      !number(task.issue) ||
      typeof task.boardDigest !== "string" ||
      !/^[0-9a-f]{64}$/.test(task.boardDigest)
    ) {
      coverage.invalidJobs++;
      continue;
    }
    const history = milestones.all(row.id) as Milestone[];
    const first = history[0];
    const admitted =
      first?.phase === "queued" &&
      first.phases === 1 &&
      history.every((r) => timestamp(r.at))
        ? first.at
        : null;
    if (admitted === null) coverage.missingAdmission++;
    const b: Build = {
      id: row.id,
      requirements: task.boardDigest,
      issue: task.issue,
      base: task.base,
      status: String(row.status),
      history,
      admitted,
    };
    builds.set(b.id, b);
    if (!groups.has(b.issue)) groups.set(b.issue, []);
    groups.get(b.issue)!.push(b);
  }

  const deliveries = new Map<string, Delivery>();
  let unclassifiedMerges = 0;
  const byPR = new Map<number, Delivery[]>();
  for (const d of db
    .prepare(
      `SELECT d.root,d.job,d.stage,d.updated,d.pr,d.head,d.tree,
      v.base,v.created,CASE WHEN d.stage='held' AND s.state='closed' AND s.checked=s.verified
      AND s.checked>=max(v.created,d.updated) THEN s.checked END observedClosed
    FROM deliveries d LEFT JOIN revisions v ON v.root=d.root AND v.job=d.job
      AND v.head=d.head AND v.tree=d.tree AND v.pr=d.pr
    LEFT JOIN pull_status s ON s.job=d.job WHERE d.project=? ORDER BY d.root`,
    )
    .all(project) as Delivery[]) {
    if (builds.has(d.root) || builds.has(d.job)) {
      if (
        !builds.has(d.root) ||
        builds.get(d.root)?.issue !== builds.get(d.job)?.issue
      )
        coverage.unmatchedDeliveries++;
      else deliveries.set(d.root, d);
    }
    if (
      d.stage === "merged" &&
      inside(d.updated) &&
      !number(d.pr) &&
      (builds.has(d.root) || builds.has(d.job))
    )
      unclassifiedMerges++;
    if (
      d.stage === "merged" &&
      number(d.pr) &&
      timestamp(d.updated) &&
      d.updated < w.until
    ) {
      if (!byPR.has(d.pr)) byPR.set(d.pr, []);
      byPR.get(d.pr)!.push(d);
    }
  }

  // Look back before the window. A second merged PR for one issue isn't
  // another first merge. Conflicting receipts cannot select an owner.
  const merges = new Map<string, number>();
  let duplicateReceipts = 0;
  for (const rows of byPR.values()) {
    const d = rows[0]!;
    if (!rows.some((r) => builds.has(r.root) || builds.has(r.job))) continue;
    if (
      !rows.every((r) => {
        const b = builds.get(r.job);
        const root = builds.get(r.root);
        return (
          deliveries.has(r.root) &&
          b &&
          root &&
          b.issue === builds.get(d.job)?.issue &&
          sha(r.head) &&
          sha(r.tree) &&
          r.head === d.head &&
          r.tree === d.tree &&
          sha(r.base) &&
          r.base === b.base &&
          r.base === d.base &&
          root.admitted !== null &&
          b.admitted !== null &&
          root.admitted <= b.admitted &&
          timestamp(r.created) &&
          r.created <= r.updated &&
          r.updated === d.updated &&
          b.admitted <= r.created
        );
      })
    ) {
      if (rows.some((r) => inside(r.updated))) unclassifiedMerges++;
      continue;
    }
    if (inside(d.updated)) duplicateReceipts += rows.length - 1;
    merges.set(d.root, d.updated);
  }

  return {
    builds,
    groups,
    coverage,
    deliveries,
    merges,
    duplicateReceipts,
    unclassifiedMerges,
  };
}

// Only exact supervisor messages paired with an admitted successor establish
// a reservation. Deduplicate before slicing so adjacent reports agree.
function reservations(
  db: DatabaseSync,
  project: string,
  w: Window,
  { builds, deliveries }: ReturnType<typeof evidence>,
) {
  const superseded = db.prepare("SELECT value FROM controls WHERE name=?");
  const actions = new Map<
    string,
    Map<string, { kind: string; at: number; successor: string }>
  >();
  for (const row of db
    .prepare(
      `SELECT e.job,e.detail,e.time FROM events e JOIN jobs j ON j.id=e.job
    WHERE j.project=? AND e.time<? AND
      (e.detail GLOB 'Recovered unstarted board build as *' OR
       e.detail GLOB 'Operator resumed blocked board build as *' OR
       e.detail GLOB 'Infrastructure retry *' OR e.detail GLOB 'Bounded repair of *' OR
       e.detail GLOB 'Operator authorized * as *')
    ORDER BY e.time,e.job,e.detail`,
    )
    .iterate(project, w.until)) {
    const detail = String(row.detail);
    // resumeBoard records the reservation SHA here. refreshBrief can later
    // repin the same successor without changing its identity or requirements.
    const resume =
      /^(Recovered unstarted board build|Operator resumed blocked board build) as ([-a-z0-9]+) on [a-f0-9]{40}$/.exec(
        detail,
      );
    const retry =
      /^Infrastructure retry ([-a-z0-9]+) reserved without another repair$/.exec(
        detail,
      );
    const repair = /^Bounded repair of ([-a-z0-9]+)$/.exec(detail);
    const replace =
      /^Operator authorized (?:continue-partial|rebuild) as ([-a-z0-9]+)$/.exec(
        detail,
      );
    const prior = builds.get(repair?.[1] ?? String(row.job));
    const next = builds.get(
      repair
        ? String(row.job)
        : (resume?.[2] ?? retry?.[1] ?? replace?.[1] ?? ""),
    );
    if (
      !prior ||
      !next ||
      prior === next ||
      prior.issue !== next.issue ||
      !timestamp(row.time) ||
      prior.admitted === null ||
      next.admitted === null ||
      prior.admitted > next.admitted ||
      (!replace && prior.requirements !== next.requirements) ||
      next.admitted > row.time ||
      (resume &&
        (next.id !== prior.id + "-resume" ||
          prior.id !== "board-" + project + "-" + prior.issue ||
          !deliveries.has(prior.id))) ||
      (replace && superseded.get("superseded:" + prior.id)?.value !== next.id)
    )
      continue;
    const kind = retry
      ? "infrastructureRetry"
      : repair
        ? "repair"
        : replace
          ? "superseded"
          : resume?.[1]?.startsWith("Operator")
            ? "operatorResume"
            : "automaticResume";
    if (!actions.has(prior.id)) actions.set(prior.id, new Map());
    const records = actions.get(prior.id)!;
    if (!records.has(next.id))
      records.set(next.id, { kind, at: row.time, successor: ref(next.id) });
  }

  return actions;
}

function projectReport(db: DatabaseSync, project: string, w: Window) {
  const inside = (at: unknown) => timestamp(at) && at >= w.from && at < w.until;
  const data = evidence(db, project, w);
  const {
    builds,
    groups,
    coverage,
    deliveries,
    merges,
    duplicateReceipts,
    unclassifiedMerges,
  } = data;
  const actions = reservations(db, project, w, data);
  // Apply the cutoff only to safe integer timestamps. SQLite sorts text
  // after numbers, so a plain comparison can hide a malformed resolution.
  const journal = db
    .prepare(
      "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='decision_events_v1'",
    )
    .get()
    ? db.prepare(`SELECT DISTINCT sequence,id,CASE WHEN json_valid(record) THEN json_extract(record,'$.event') END event
        FROM decision_events_v1 WHERE project=? AND root=?
        AND CASE WHEN NOT json_valid(record) THEN 1
          WHEN json_type(record,'$.event.occurred')='integer'
            THEN json_extract(record,'$.event.occurred') NOT BETWEEN ? AND ?
          ELSE 1 END ORDER BY sequence`)
    : null;
  const revision = db.prepare(
    "SELECT 1 FROM revisions WHERE root=? AND job=? AND created<=?",
  );
  const superseded = db.prepare("SELECT value FROM controls WHERE name=?");
  const followUps = db.prepare(`SELECT count(*) n FROM (
    SELECT c.name, min(json_extract(r.value,'$.at')) AS firstSeen
    FROM controls r JOIN json_each(CASE WHEN json_valid(r.value) THEN r.value END,'$.decision.followUps') f
    JOIN controls c ON c.name=?||f.value
    WHERE r.name GLOB ? AND json_valid(r.value) AND json_extract(r.value,'$.pin.root')=?
    AND json_type(r.value,'$.at')='integer'
    GROUP BY c.name HAVING firstSeen>=? AND firstSeen<?)`);
  const issues = [];
  for (const [issue, jobs] of [...groups].sort(([a], [b]) => a - b)) {
    const confirmed = jobs
      .flatMap((j) => (merges.has(j.id) ? [merges.get(j.id)!] : []))
      .sort((a, b) => a - b);
    const admissions = jobs.map((j) => j.admitted);
    const firstAdmission = admissions.every(timestamp)
      ? Math.min(...admissions)
      : null;
    const attempts = [];
    for (const b of jobs) {
      if (b.admitted !== null && b.admitted >= w.until) continue;
      const d = deliveries.get(b.id);
      const replaced = !!superseded.get("superseded:" + b.id);
      const retired =
        d && ["merged", "closed", "superseded"].includes(d.stage)
          ? d.updated
          : (d?.observedClosed ?? null);
      const queue =
        b.admitted === null
          ? { waits: [], unknown: 1 }
          : queueWaits(
              b.history,
              !replaced &&
                retired === null &&
                ["queued", "waiting"].includes(b.status),
              w,
            );
      const entries = journal?.all(
        project,
        b.id,
        w.until,
        Number.MAX_SAFE_INTEGER,
      );
      const scopeChanged =
        d && builds.get(d.job)?.requirements !== b.requirements;
      const decision =
        entries?.length &&
        !replaced &&
        !scopeChanged &&
        (retired === null || timestamp(retired))
          ? decisions(
              entries as Parameters<typeof decisions>[0],
              project,
              b.id,
              (id, at) => {
                const job = builds.get(id);
                return (
                  !!job &&
                  job.issue === issue &&
                  job.requirements === b.requirements &&
                  job.admitted !== null &&
                  job.admitted <= at &&
                  (id === b.id || id === d?.job || !!revision.get(b.id, id, at))
                );
              },
              retired,
              w,
            )
          : null;
      const waits: Wait[] = [...queue.waits, ...(decision?.waits ?? [])];
      const transitions = [...(actions.get(b.id)?.values() ?? [])].filter((t) =>
        inside(t.at),
      );
      const followUpCount = Number(
        followUps.get(
          "review-follow-up:" + b.id + ":",
          "review-round:" + b.id + ":*",
          b.id,
          w.from,
          w.until,
        )?.n,
      );
      const mergedAt = merges.get(b.id) ?? null;
      if (
        !waits.length &&
        !transitions.length &&
        !followUpCount &&
        !inside(mergedAt) &&
        !b.history.some((r) => inside(r.at)) &&
        !inside(retired) &&
        !Object.values(decision?.counts ?? {}).some(Boolean) &&
        !inside(d?.created) &&
        !(entries?.length && !decision)
      )
        continue;
      attempts.push({
        ref: ref(b.id),
        admitted: b.admitted,
        delivery:
          d && timestamp(d.created) && d.created < w.until && number(d.pr)
            ? { pr: d.pr, job: ref(d.job), mergedAt }
            : null,
        transitions,
        followUpCount,
        waits,
        unknownQueue: queue.unknown,
        journal: decision
          ? decision.counts
          : entries?.length
            ? "unclassified"
            : "unrecorded",
        unansweredAtRetirement: decision?.unclassified ?? null,
      });
    }
    if (!attempts.length) continue;
    const waits = attempts.flatMap((a) => a.waits);
    issues.push({
      issue,
      firstAdmission,
      firstRecordedMerge: confirmed[0] ?? null,
      mergedPRs: confirmed.filter(inside).length,
      admissionsAfterMerge: admissions.filter(
        (at) =>
          at !== null && inside(at) && confirmed.length && at > confirmed[0]!,
      ).length,
      elapsed: elapsed(
        waits,
        w,
        attempts.some((a) => typeof a.journal !== "string"),
      ),
      attempts,
    });
  }
  const attempts = issues.flatMap((i) => i.attempts);
  const waits = attempts.flatMap((a) => a.waits);
  const transitions = attempts.flatMap((a) => a.transitions);
  const count = (kind: string) =>
    transitions.filter((t) => t.kind === kind).length;
  const hasJournal = attempts.some((a) => typeof a.journal !== "string");
  const spans = issues.map((i) => i.elapsed);
  const sum = (field: keyof ReturnType<typeof elapsed>) =>
    spans.reduce((n, i) => n + (i[field] ?? 0), 0);
  const findings = db
    .prepare(
      `SELECT id,state FROM proposals WHERE project=? AND created>=?
    AND created<? AND id GLOB 'finding-*'`,
    )
    .all(project, w.from, w.until)
    .filter((r) => /^finding-[0-9a-f]{30}$/.test(String(r.id)));
  return {
    project,
    outcomes: outcomes(db,project,w),
    coverage,
    totals: {
      issues: issues.length,
      firstAdmissions: issues.filter((i) => inside(i.firstAdmission)).length,
      buildAdmissions: attempts.filter((a) => inside(a.admitted)).length,
      issuesWithMerge: issues.filter((i) => i.mergedPRs).length,
      firstRecordedMerges: issues.filter((i) => inside(i.firstRecordedMerge))
        .length,
      mergedPRs: issues.reduce((n, i) => n + i.mergedPRs, 0),
      duplicateReceipts,
      unclassifiedMerges,
      retries: count("infrastructureRetry"),
      repairs: count("repair"),
      superseded: count("superseded"),
      automaticResumes: count("automaticResume"),
      operatorResumes: count("operatorResume"),
      journalInterventions: hasJournal
        ? attempts.reduce(
            (n, a) =>
              typeof a.journal === "string"
                ? n
                : n + a.journal.resolved + a.journal.reopened,
            0,
          )
        : null,
      unclassifiedJournals: attempts.filter((a) => a.journal === "unclassified")
        .length,
      unrecordedJournals: attempts.filter((a) => a.journal === "unrecorded")
        .length,
      unknownQueue: attempts.reduce((n, a) => n + a.unknownQueue, 0),
      findings: findings.length,
      discardedBeforeBuild: findings.filter((r) => r.state === "discarded")
        .length,
      queueMs: sum("queueMs"),
      productQuestionMs: hasJournal ? sum("productQuestionMs") : null,
      eitherMs: sum("eitherMs"),
      bothMs: hasJournal ? sum("bothMs") : null,
      completed: waits.filter((t) => t.end !== null).length,
      open: waits.filter((t) => t.end === null).length,
    },
    issues,
  };
}

export function objectiveReport(db: DatabaseSync, w: Window, project?: string) {
  if (
    !timestamp(w.from) ||
    !timestamp(w.until) ||
    w.until <= w.from ||
    (project !== undefined && !projects.includes(project))
  )
    throw Error("Invalid report selection");
  return {
    from: w.from,
    until: w.until,
    scope: "issue-linked builds",
    unknown: [
      "objectiveCompletion",
      "objectiveReopening",
      "avoidableEscalations",
      "rejectedAfterImplementation",
      "ciMs",
      "workerAvailabilityMs",
      "externalApprovalMs",
      "dependencyMs",
      "repairMs",
    ],
    projects: (project ? [project] : projects).map((p) =>
      projectReport(db, p, w),
    ),
  };
}

if (import.meta.main) {
  try {
    const [data, folder, mode, ...args] = process.argv.slice(2);
    const weekly = mode === "--week-ending";
    const [from, end, until, filter, project, ...extra] =
      weekly ? [undefined, undefined, ...args] : args;
    if (
      data !== "--data" ||
      !folder ||
      (!weekly && (mode !== "--from" || end !== "--until" || !from)) ||
      !until ||
      (filter !== undefined &&
        (filter !== "--project" || !project || !projects.includes(project))) ||
      extra.length
    )
      throw Error();
    const date = (s: string) => {
      const n = Date.parse(s);
      if (new Date(n).toISOString() !== s + "T00:00:00.000Z") throw Error();
      return n;
    };
    const w = { from: weekly ? 0 : date(from!), until: date(until) };
    const file = join(folder, "conductor.sqlite");
    if (["-wal", "-shm", "-journal"].some((ext) => existsSync(file + ext)))
      throw Error();
    const db = new DatabaseSync(pathToFileURL(file).href + "?immutable=1", {
      readOnly: true,
    });
    try {
      db.exec("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; BEGIN");
      const report = weekly
        ? autonomyReport(db, w.until, project ? [project] : projects)
        : objectiveReport(db, w, project);
      console.log(JSON.stringify(report, null, 2));
    } finally {
      db.close();
    }
  } catch {
    console.error(
      "Expected a complete offline snapshot and a valid UTC window.\nUsage: node src/objective-report.ts --data DIRECTORY (--from YYYY-MM-DD --until YYYY-MM-DD | --week-ending YYYY-MM-DD) [--project KEY]",
    );
    process.exitCode = 1;
  }
}
