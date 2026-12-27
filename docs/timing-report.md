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

These pilot clocks cannot establish a critical path, worker utilization,
human waits, review duration, CI, polling or integration latency. A hold
alone does not identify a failure cause. This report adds no instrumentation
or scheduling changes.

## Comparing outcome journal pipeline timings

The separate [objective report](objective-report.md) exposes `outcomes.pipeline`
for recorded attempts grouped by work type and outcome at the cutoff.
`durations` uses complete samples ending in the selected window. A sample
crossing the start contributes its full duration to that distribution.
`attemptsWithSample` and `attemptsWithoutSample` describe coverage within
that group. `repeats` counts samples beyond the first per contributing attempt.
The same nearest-rank rules and 20-sample p95 threshold apply.

`workerMs` measures worker time inside the window, including turns still
running at the cutoff. Open starts appear in `runningSince` and do not create
finished samples. A turn running from 150 to 250 contributes 50 ms to each
of [100,200) and [200,300). Its single 100 ms duration sample belongs to the
second window. Concurrent workers contribute independently. A running state
without a later transition is assumed to persist through the cutoff.

Pipeline `coveredMs` unions clipped intervals per attempt and sums those
unions. `overlapMs` includes nested operations. `parallelReviewMs` is the
sum of specialist durations less their union per attempt. Inclusive clocks
must not be added to their nested phases to estimate wall time. The synthetic
pipeline fixtures in `test/outcomes.test.ts` exercise these calculations.
They provide no production performance measurements.



### Compare adjacent windows

Use a single consistent snapshot with both windows present. Set the start
of the current window to the canary boundary. The report also evaluates
the preceding window of the same duration at its own cutoff. Within each
project match `outcomes.previous.pipeline` to `outcomes.pipeline` by
`work` and `outcome`. Ordering can change. An absent group supplies no
baseline. Compare elapsed percentiles, checkout sample counts, failures,
missing attempts, worker occupancy and review paths. A turn still running
at the boundary contributes occupied time to both windows as applicable.
Only the window containing its end gets a completed sample.

Check `previous.totals` alongside `totals` for completed objectives, elapsed
time, worker time, reopenings, failed recoveries and duplicates. Inspect
each window's unknown streams and the snapshot's invalid streams. An
empty window cannot establish stability. Reopenings alone cannot prove
or exclude a regression. Review incident evidence separately. Keep release
mix, project mix and observation coverage comparable. Only aggregates from
the earlier window are included.

## Reading production clocks

Checkout includes the detached worktree and its ownership checks. Preflight
covers brief refresh and the initial current-base and recovery checks.
Provisioning ends when the build guest calls its worker callback. Startup
ends at the first model startup signal. A rejection before that signal is a
startup failure. A successful turn without the signal contributes only an
`unsplitModel` sample. Export and the post-turn meter probe have separate
clocks. Worker occupancy includes these operations and any unmeasured gaps.
Offline checks sit inside verification. Saved verification can skip the
worker entirely. A timer failure cannot authorize a retry.

`openPhases` counts unfinished intervals at the cutoff. They contribute to
clipped coverage without supplying completed durations or failures. Expiry
counts describe observed timeout dispositions, including stale heartbeat
recovery. A clock running past a threshold alone supplies no expiry event.
The heartbeat expiry origin is the reservation start, not the last pulse.

CI measures residence in the CI stage outside observed integration
serialization and dependency blocks. A reservation or another selected PR
starts `serialization`, attributed to the integrator. An observed main
recovery block or publication dependency starts `dependency`. A clear
observation or delivery transition ends that segment. These clocks use
scheduler observation times. They cannot establish when a remote check
finished between polls. Older history without observations retains the
inclusive CI stage duration. Publication waits can also precede CI.
`poll` is nested work and can overlap any of these intervals.

`reviewCriticalPath` measures verification release to final disposition
when the required recorded specialist branches have completed. `toJoin`
ends at the last specialist completion. `lastBranchWait` and
`lastBranchRun` divide that branch's elapsed time. The remaining components
are handoff and final review. Without specialists the join occurs at release.
Missing or unfinished recorded dependencies suppress the path sample.
A specialist admission or status change during final review invalidates
that attempt's pending path, even if the specialist finishes again before
final disposition. The observed handoff and final review durations remain
available separately. A fresh final review can establish a new path.
This is a review dependency path within an attempt. It cannot establish a
cross-project issue dependency graph or prove objective completion.

## Reproduce the measurements privately

Run the normal outcome tests first. The dashboard, issue, stale-base,
repair, failure and retry fixtures use synthetic time and test accounting,
including parallel specialists and restart. Run the opt-in benchmark from
the supervisor's isolated source checkout in PowerShell.

```powershell
$env:CONDUCTOR_TIMING_BENCH = '1'
try {
  node --test --test-name-pattern='local timing microbenchmark' test/outcomes.test.ts
} finally {
  Remove-Item Env:CONDUCTOR_TIMING_BENCH -ErrorAction SilentlyContinue
}
```

The benchmark alternates the original three read-only Git coordinate
queries with one combined query, checking equal results every time. The
separate detached-branch check remains mandatory in production. No result
is cached. A second comparison measures ten uninstrumented effects against
ten real timer writes per sample in a private scenario database. Callback
latency includes the synchronous work before the event loop can resume.
Record the runtime, Git version, platform and storage conditions alongside
private results. Repeat on an idle host. Treat differences within run-to-run
variation as inconclusive. The benchmark excludes cloning, checkout creation,
model execution, real CI and network access.

Before any separately approved canary, retain a comparable baseline for a
small dashboard assignment and a larger issue-backed assignment. Stratify
by outcome and include stale bases, repairs, failures and retries. Compare
checkout and total elapsed distributions, sample coverage, completed
objectives, worker time, reopenings, regressions and operator callback
latency. Inspect missing samples and changes in review or CI evidence.
Revert the batching change through the normal reviewed release process if
coordinate checks disagree, responsiveness or delivery regresses, or the
benefit is not reproducible. Model execution, offline suites and serialized
integration remain candidates for measurement. No canary or activation is
part of this change.
