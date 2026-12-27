# Compare recorded pilot build phases

Use this offline report for a selected set of Conductor dashboard pilots
(#42). It pools the build milestones used by the [single-pilot report](review-convergence.md#measure-a-directed-trial)
from #88. For example, run the following from the source checkout with a
private, consistent SQLite backup in `data/pilot-snapshot/conductor.sqlite`.

```sh
node src/timing-report.ts --data data/pilot-snapshot 7 31 34 35
```

Use a standalone snapshot that will stay unchanged throughout the read.
Never point this at a running installation or copy just the main file of
an active WAL database. The CLI opens the snapshot read-only and immutable
in one query-only transaction. It refuses a companion WAL or rollback
journal. If either exists, obtain a consistent backup. Keep the originals
intact. A missing file, unreadable schema or invalid argument fails the
command without printing a partial report.

The JSON contains only counts and durations under fixed keys. It omits
issue and job identifiers, raw timestamps, paths, hashes, briefs, reasons,
review text and operator notes. Small groups can reveal individual timings.
Keep inputs and reports private. No worker, supervisor or GitHub access
is needed.

## Read the denominators first

- `requestedPilots` counts distinct positive issue numbers. `missingPilots`
  counts selections without a matching original dashboard build. Only
  Conductor builds with the same issue and brief hash as that root qualify.
  A retry or refreshed base can have a different job ID.
- `buildJobs` counts matching jobs, including those `withoutHistory`.
  `withoutSamples` includes those jobs and any others with no usable interval.
  `incomplete` counts ambiguous timestamp groups and unmatched phase starts
  under #88's rules. One job can have several incomplete starts and still
  contribute other phases.
- Each duration has `samples`, `jobsWithSample` and `jobsWithoutSample`.
  Samples count observed transitions. A requeued job can contribute twice.
  Absence can mean a skipped phase, another branch, an unfinished attempt or
  missing history. A saved recheck can legitimately skip the model.

| Duration | Adjacent markers on one build job |
| --- | --- |
| `queueToClaim` | queued → running |
| `claimToModel` | running → model |
| `modelToVerification` | model → verifying, including launch and handoff |
| `verificationToReview` | verifying → review |
| `verificationToHold` | verifying → held |
| `savedQueueToVerification` | queued → verifying |

Markers are ordered by recorded time within a job. Exact duplicates count
once. Conflicting phases at one time block both adjacent intervals. No gap
is filled from another job, the current clock or a later retry.

`totalMs` sums observed durations for that phase. `p50Ms` and `p95Ms`
use the nearest rank across all individual samples. Empty phases have null
times. Below 20 samples p95 is null because its rank would always select
the maximum. A single observation equals its own p50. Retry-heavy pilots
have more weight, and repeated samples can be correlated.

`coveredMs` is the union of measured intervals across all selected builds.
`overlapMs` is the sum of phase totals less that union. Three simultaneous
jobs add two extra milliseconds per covered millisecond. Both fields are
null without intervals. In the synthetic retry test, 225 ms of samples cover
170 ms with 55 ms of overlap. The 20 ms gap between runs is excluded.

These clocks cannot establish a critical path, worker utilization, human
waits, review duration, CI, polling or integration latency. A hold alone
does not identify a failure cause. Project outcome accounting remains with
#13. This report adds no instrumentation or scheduling changes.
