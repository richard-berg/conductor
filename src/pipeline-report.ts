import { codes, phases, type Phase } from "./outcomes.ts";
import type { Window } from "./objective-waits.ts";

export type Span = {
  start: number;
  end: number;
  phase: Phase;
  attempt: string;
  failed: boolean;
};
export type Attempt = {
  ref: string;
  work: string;
  outcome: string;
  admitted: number;
  finished: number | null;
  samples: Span[];
  runningSince?: number[];
  openPhases?: { phase: Phase; start: number }[];
  expiries?: { code: (typeof codes.expired)[number]; at: number }[];
  reviewPaths?: {
    ready: number;
    lastStart: number | null;
    joined: number;
    finalStart: number;
    end: number;
    failed: boolean;
  }[];
};

export function union(spans: { start: number; end: number }[]) {
  let through = 0,
    total = 0;
  for (const { start, end } of spans.toSorted((a, b) => a.start - b.start)) {
    total += Math.max(0, end - Math.max(start, through));
    through = Math.max(through, end);
  }
  return total;
}

function stats(samples: number[]) {
  samples.sort((a, b) => a - b);
  const rank = (p: number) =>
    samples[Math.ceil(samples.length * p) - 1] ?? null;
  return {
    samples: samples.length,
    totalMs: samples.length ? samples.reduce((a, b) => a + b, 0) : null,
    p50Ms: rank(0.5),
    p95Ms: samples.length >= 20 ? rank(0.95) : null,
  };
}

// Parallel reviews join at the last completion. Worker turns and verification
// are inclusive clocks. Never add their nested operations to wall time.
export function pipeline(attempts: Attempt[], w: Window) {
  const groups = Map.groupBy(attempts, (a) => a.work + "/" + a.outcome);
  return [...groups.values()].map((rows) => {
    const completed = rows
      .flatMap((a) => a.samples)
      .filter((s) => s.end >= w.from && s.end < w.until);
    const durations = Object.fromEntries(
      phases.map((phase) => {
        const spans = completed.filter((s) => s.phase === phase);
        const contributing = new Set(spans.map((s) => s.attempt)).size;
        return [
          phase,
          {
            ...stats(spans.map((s) => s.end - s.start)),
            attemptsWithSample: contributing,
            attemptsWithoutSample: rows.length - contributing,
            failures: spans.filter((s) => s.failed).length,
            repeats: spans.length - contributing,
          },
        ];
      }),
    );
    // Open worker turns contribute to occupancy through the cutoff without
    // creating a completed duration, failure or percentile observation.
    const all = rows
      .flatMap((a) => {
        const running: Span[] = (a.runningSince ?? []).map((start) => ({
          start,
          end: w.until,
          phase: "workerTurn",
          attempt: a.ref,
          failed: false,
        }));
        const open: Span[] = (a.openPhases ?? []).map(({ phase, start }) => ({
          phase,
          start,
          end: w.until,
          attempt: a.ref,
          failed: false,
        }));
        return [...a.samples, ...running, ...open].map((s) => ({
          ...s,
          start: Math.max(w.from, s.start),
          end: Math.min(w.until, s.end),
        }));
      })
      .filter((s) => s.end >= s.start);
    const workers = all.filter((s) => s.phase === "workerTurn");
    const byAttempt = Map.groupBy(all, (s) => s.attempt);
    const coveredMs = [...byAttempt.values()].reduce(
      (n, spans) => n + union(spans),
      0,
    );
    const reviews = [...byAttempt.values()].map((spans) =>
      spans.filter((s) => s.phase === "specialist"),
    );
    const panelMs = reviews.reduce((n, spans) => n + union(spans), 0);
    const paths = rows.flatMap((a) =>
      (a.reviewPaths ?? [])
        .filter((p) => p.end >= w.from && p.end < w.until)
        .map((p) => ({ ...p, attempt: a.ref })),
    );
    const expiries = rows.flatMap((a) =>
      (a.expiries ?? []).filter((e) => e.at >= w.from && e.at < w.until),
    );
    const sum = (spans: Span[]) =>
      spans.reduce((n, s) => n + s.end - s.start, 0);
    return {
      work: rows[0]!.work,
      outcome: rows[0]!.outcome,
      attempts: rows.length,
      elapsed: stats(
        rows.flatMap((a) =>
          a.finished !== null && a.finished >= w.from && a.finished < w.until
            ? [a.finished - a.admitted]
            : [],
        ),
      ),
      coveredMs: all.length ? coveredMs : null,
      overlapMs: all.length ? sum(all) - coveredMs : null,
      parallelReviewMs: sum(reviews.flat()) - panelMs,
      // The last required branch determines the join. Other branches can
      // overlap its queue and execution, so never sum their worker clocks.
      reviewCriticalPath: {
        ...stats(paths.map((p) => p.end - p.ready)),
        attemptsWithSample: new Set(paths.map((p) => p.attempt)).size,
        failures: paths.filter((p) => p.failed).length,
        toJoin: stats(paths.map((p) => p.joined - p.ready)),
        lastBranchWait: stats(
          paths.flatMap((p) =>
            p.lastStart === null ? [] : [p.lastStart - p.ready],
          ),
        ),
        lastBranchRun: stats(
          paths.flatMap((p) =>
            p.lastStart === null ? [] : [p.joined - p.lastStart],
          ),
        ),
        handoff: stats(paths.map((p) => p.finalStart - p.joined)),
        final: stats(paths.map((p) => p.end - p.finalStart)),
      },
      expiries: Object.fromEntries(
        codes.expired.map((code) => [
          code,
          expiries.filter((e) => e.code === code).length,
        ]),
      ),
      openPhases: Object.fromEntries(
        phases.map((phase) => [
          phase,
          rows.reduce(
            (n, a) =>
              n +
              (phase === "workerTurn" ? (a.runningSince?.length ?? 0) : 0) +
              (a.openPhases ?? []).filter((s) => s.phase === phase).length,
            0,
          ),
        ]),
      ),
      workerMs: workers.length ? sum(workers) : null,
      durations,
    };
  });
}
