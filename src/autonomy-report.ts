import type { DatabaseSync } from "node:sqlite";
import { timestamp, type Window } from "./objective-waits.ts";
import { outcomes, intervention } from "./outcome-replay.ts";
import { reference } from "./outcomes.ts";
import { union } from "./pipeline-report.ts";

const week = 7 * 24 * 60 * 60 * 1000;

// Feedback describes the merged delivery, even if the operator records it
// later. A replacement observation with no regression count leaves it unknown.
export function saveFeedback(db: DatabaseSync, root: string, args: string[]) {
  const [minutes, defects, regressions] = args.map(Number);
  if (
    args.length < 2 ||
    args.length > 3 ||
    args.some((v) => !v.trim() || !timestamp(Number(v))) ||
    (regressions !== undefined && regressions > defects!) ||
    !db
      .prepare("SELECT 1 FROM deliveries WHERE root=? AND stage='merged'")
      .get(root)
  )
    throw Error(
      "Use outcome MERGED_ROOT TOTAL_MINUTES DEFECT_COUNT [REGRESSION_COUNT]",
    );
  db.prepare("INSERT OR REPLACE INTO controls VALUES(?,?)").run(
    "outcome:" + root,
    JSON.stringify({ minutes, defects, regressions }),
  );
}

function feedback(db: DatabaseSync, project: string, w: Window) {
  let mergedPRs = 0,
    ambiguous = 0,
    defectSamples = 0,
    regressionSamples = 0;
  let defects = 0,
    regressions = 0;
  for (const row of db
    .prepare(
      `
    SELECT d.pr, count(*) receipts, c.value
    FROM deliveries d LEFT JOIN controls c ON c.name='outcome:'||d.root
    WHERE d.project=? AND d.stage='merged'
    GROUP BY d.pr HAVING min(d.updated)>=? AND min(d.updated)<?`,
    )
    .iterate(project, w.from, w.until)) {
    if (!timestamp(row.pr) || !row.pr || row.receipts !== 1) {
      ambiguous++;
      continue;
    }
    mergedPRs++;
    if (typeof row.value !== "string") continue;
    let f;
    try {
      f = JSON.parse(row.value);
    } catch {
      continue;
    }
    if (!timestamp(f?.defects)) continue;
    defects += f.defects;
    defectSamples++;
    if (!timestamp(f.regressions) || f.regressions > f.defects) continue;
    regressions += f.regressions;
    regressionSamples++;
  }
  return {
    mergedPRs,
    ambiguous,
    defectSamples,
    escapedDefects: defectSamples ? defects : null,
    regressionSamples,
    postMergeRegressions: regressionSamples ? regressions : null,
  };
}

type Recovery = NonNullable<
  ReturnType<typeof outcomes>
>["records"][number]["recovered"][number];

function recoveryCounts(items: Recovery[]) {
  const assignments = Map.groupBy(items, (item) => item.assignment);
  let autonomous = 0,
    assisted = 0,
    unknown = 0;
  for (const results of assignments.values()) {
    if (results.some((r) => r.attribution === "assisted")) assisted++;
    else if (results.some((r) => r.attribution === "unknown")) unknown++;
    else autonomous++;
  }
  return { assignments: assignments.size, autonomous, assisted, unknown };
}

function activity(db: DatabaseSync, project: string, w: Window) {
  const journal = outcomes(db, project, w);
  if (!journal) return null;
  const conflicts = new Set(
    db
      .prepare("SELECT job FROM integrations WHERE mode='conflict'")
      .all()
      .map((r) => reference(String(r.job))),
  );
  const assignments = new Set<string>();
  const interventions = new Set<string>();
  const recovered: Recovery[] = [];
  let engineeringOnlyMs = 0;
  for (const row of journal.records) {
    const admitted = new Set(
      row.history
        .filter(
          (e) =>
            e.kind === "admission" &&
            e.role === "build" &&
            e.code === "accepted",
        )
        .map((e) => e.assignment!),
    );
    const running = new Set(
      row.attempts
        .filter((a) => a.runningSince?.length || a.openPhases?.length)
        .map((a) => a.ref),
    );
    for (const e of row.history) {
      if (!e.assignment || !admitted.has(e.assignment)) continue;
      if (e.occurred >= w.from || running.has(e.attempt!))
        assignments.add(e.assignment);
      if (e.occurred >= w.from && intervention(e)) {
        interventions.add(
          e.kind === "request" && e.link ? e.assignment + ":" + e.link : e.id,
        );
      }
    }
    for (const [id, waits] of Map.groupBy(row.waits, (x) => x.assignment)) {
      if (!id || !admitted.has(id)) continue;
      assignments.add(id);
      const spans = waits.map((x) => ({
        start: Math.max(x.start, w.from),
        end: x.end ?? w.until,
        cause: x.cause,
      }));
      // Subtract the union of all competing waits from the complete
      // union. Nested and partially overlapping blockers count just once.
      engineeringOnlyMs +=
        union(spans) - union(spans.filter((x) => x.cause !== "engineering"));
    }
    recovered.push(...row.recovered.filter((r) => admitted.has(r.assignment)));
  }
  const n = assignments.size;
  return {
    invalidStreams: journal.invalidStreams,
    unknownStreams: journal.unknownStreams,
    unknownObservations: journal.totals.unknown,
    assignments: n,
    interventions: n ? interventions.size : null,
    interventionsPer100Assignments: n ? (100 * interventions.size) / n : null,
    engineeringOnlyMs: n ? engineeringOnlyMs : null,
    conflictRecoveries: n
      ? recoveryCounts(recovered.filter((r) => conflicts.has(r.attempt)))
      : null,
    verificationRecoveries: n
      ? recoveryCounts(recovered.filter((r) => r.verification))
      : null,
  };
}

export function autonomyReport(
  db: DatabaseSync,
  until: number,
  projects: string[],
) {
  if (!timestamp(until) || until < week) throw Error("Invalid reporting week");
  const w = { from: until - week, until };
  return {
    ...w,
    projects: projects.map((project) => ({
      project,
      activity: activity(db, project, w),
      feedback: feedback(db, project, w),
    })),
  };
}
