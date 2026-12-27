import type { DatabaseSync } from "node:sqlite";

// Use adjacent milestones on the same build. A failed attempt, missing
// transition or saved replay must never lengthen a previous model turn.
export function pilotTiming(db: DatabaseSync, root: string, issue: number) {
  return summarizePilotTiming(pilotTimingRows(db, root, issue));
}

// Keep builds with no history visible to cohort reports. Their placeholder
// rows are not milestones and must not count as incomplete transitions.
export function pilotTimingRows(db: DatabaseSync, root: string, issue: number) {
  return db
    .prepare(
      `
    WITH events AS (
      SELECT j.id, h.at, min(h.phase) phase, count(DISTINCT h.phase) phases,
             count(h.job) markers
      FROM jobs j LEFT JOIN history h ON h.job=j.id JOIN jobs first ON first.id=?
      WHERE j.project='conductor' AND first.project=j.project
        AND json_extract(j.task,'$.kind')='build'
        AND j.id NOT LIKE 'draft-dashboard-%' AND json_extract(j.task,'$.brief.issue')=?
        AND json_extract(j.task,'$.brief.hash')=json_extract(first.task,'$.brief.hash')
      GROUP BY j.id,h.at
    )
    SELECT id, markers, phase, at, phases, lead(phase) OVER w successor,
           lead(at) OVER w finish, lead(phases) OVER w nextCount
    FROM events WINDOW w AS (PARTITION BY id ORDER BY at)
    ORDER BY at
  `,
    )
    .all(root, issue);
}

// Merge in timestamp order only after computing successors within each job.
export function summarizePilotTiming(rows: ReturnType<typeof pilotTimingRows>) {
  const samples = {
    queueToClaim: [] as number[],
    claimToModel: [] as number[],
    modelToVerification: [] as number[],
    verificationToReview: [] as number[],
    verificationToHold: [] as number[],
    savedQueueToVerification: [] as number[],
  };
  let end = 0,
    covered = 0,
    work = 0,
    incomplete = 0;
  for (const {
    markers,
    phase,
    at,
    phases,
    finish,
    successor,
    nextCount,
  } of rows) {
    if (!markers) continue;
    const sample =
      phase === "queued" && successor === "running"
        ? samples.queueToClaim
        : phase === "queued" && successor === "verifying"
          ? samples.savedQueueToVerification
          : phase === "running" && successor === "model"
            ? samples.claimToModel
            : phase === "model" && successor === "verifying"
              ? samples.modelToVerification
              : phase === "verifying" && successor === "review"
                ? samples.verificationToReview
                : phase === "verifying" && successor === "held"
                  ? samples.verificationToHold
                  : undefined;
    if (
      !sample ||
      phases !== 1 ||
      nextCount !== 1 ||
      typeof at !== "number" ||
      typeof finish !== "number" ||
      at < 0 ||
      finish < at
    ) {
      if (
        phases !== 1 ||
        ["queued", "running", "model", "verifying"].includes(String(phase))
      )
        incomplete++;
      continue;
    }
    sample.push(finish - at);
    work += finish - at;
    covered += Math.max(0, finish - Math.max(at, end));
    end = Math.max(end, finish);
  }
  const durations = Object.fromEntries(
    Object.entries(samples).map(([key, ms]) => {
      ms.sort((a, b) => a - b);
      const percentile = (p: number) =>
        ms[Math.ceil(ms.length * p) - 1] ?? null;
      return [
        key,
        {
          samples: ms.length,
          p50Ms: percentile(0.5),
          p95Ms: percentile(0.95),
          totalMs: ms.length ? ms.reduce((a, b) => a + b, 0) : null,
        },
      ];
    }),
  );
  return {
    durations,
    incomplete,
    coveredMs: covered || null,
    overlapMs: covered ? work - covered : null,
  };
}
