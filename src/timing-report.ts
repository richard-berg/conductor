import { existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { pilotTimingRows, summarizePilotTiming } from "./pilot-timing.ts";

export function timingReport(db: DatabaseSync, issues: readonly number[]) {
  const selected = new Set(issues);
  if (!selected.size || issues.some((n) => !Number.isSafeInteger(n) || n < 1))
    throw Error("Expected positive issue numbers");

  const rows: ReturnType<typeof pilotTimingRows> = [];
  let missingPilots = 0;
  for (const issue of selected) {
    const root = "pilot-dashboard-" + issue;
    const pilot = pilotTimingRows(db, root, issue);
    // The root must itself match the project's build and brief filters.
    if (!pilot.some((row) => row.id === root)) {
      missingPilots++;
      continue;
    }
    for (const row of pilot) {
      if (!Number.isSafeInteger(row.at) || !Number.isSafeInteger(row.finish))
        row.finish = null;
      rows.push(row);
    }
  }

  // Pool actual intervals, never issue percentiles or per-issue unions.
  const start = (at: unknown) => (typeof at === "number" ? at : 0);
  rows.sort((a, b) => start(a.at) - start(b.at));
  const { durations, ...coverage } = summarizePilotTiming(rows);
  const builds = Map.groupBy(rows, (row) => row.id);
  const contributors = new Map<string, number>();
  let withoutHistory = 0,
    withoutSamples = 0;
  for (const events of builds.values()) {
    if (!events.some((row) => row.markers)) withoutHistory++;
    const timing = summarizePilotTiming(events);
    if (timing.coveredMs === null) withoutSamples++;
    for (const [phase, stats] of Object.entries(timing.durations))
      if (stats.samples)
        contributors.set(phase, (contributors.get(phase) ?? 0) + 1);
  }
  return {
    requestedPilots: selected.size,
    missingPilots,
    buildJobs: builds.size,
    withoutHistory,
    withoutSamples,
    ...coverage,
    durations: Object.fromEntries(
      Object.entries(durations).map(([phase, stats]) => {
        const jobs = contributors.get(phase) ?? 0;
        return [
          phase,
          {
            ...stats,
            p95Ms: stats.samples >= 20 ? stats.p95Ms : null,
            jobsWithSample: jobs,
            jobsWithoutSample: builds.size - jobs,
          },
        ];
      }),
    ),
  };
}

function offlineReport(folder: string, issues: number[]) {
  const file = join(folder, "conductor.sqlite");
  // Immutable SQLite reads avoid creating WAL sidecars, but would silently
  // ignore uncheckpointed changes. Require a standalone offline snapshot.
  if (existsSync(file + "-wal") || existsSync(file + "-journal"))
    throw Error("Expected a standalone snapshot");
  const db = new DatabaseSync(pathToFileURL(file).href + "?immutable=1", {
    readOnly: true,
  });
  try {
    db.exec("PRAGMA query_only=ON; BEGIN");
    return timingReport(db, issues);
  } finally {
    db.close();
  }
}

if (import.meta.main) {
  const [flag, folder, ...args] = process.argv.slice(2);
  if (
    flag !== "--data" ||
    !folder ||
    !args.length ||
    args.some((i) => !/^[1-9]\d*$/.test(i) || !Number.isSafeInteger(Number(i)))
  ) {
    console.error(
      "Usage: node src/timing-report.ts --data DIRECTORY ISSUE [ISSUE ...]",
    );
    process.exitCode = 1;
  } else {
    try {
      console.log(
        JSON.stringify(offlineReport(folder, args.map(Number)), null, 2),
      );
    } catch {
      console.error(
        "Cannot read timing evidence. Supply a standalone offline conductor.sqlite snapshot.",
      );
      process.exitCode = 1;
    }
  }
}
