# Specialist review replay for #36

Run `node --test test/review-convergence.test.ts test/review-history.test.ts`
from the repository root. The [fixture](../test/review-convergence.test.ts)
uses synthetic evidence and disposable SQLite databases. Both the replay
and the [supervisor](../src/review-history.ts) use the same
[decision policy](../src/review-convergence.ts).

## Comparison

For the same scripted findings, the baseline feeds specialist correction
requests into the legacy `resolvePanel` and `repair` paths. The new path
also gets structured classifications and explicit resolution evidence.
This tests routing given those inputs. It does not measure reviewer accuracy.

| Synthetic #7 candidate                                         | Legacy routing      | Structured specialist decision                 |
| -------------------------------------------------------------- | ------------------- | ---------------------------------------------- |
| Ineffective filter test and disappearing inbox, reported twice | Repair              | Repair two distinct defects                    |
| Both fixes demonstrated, new empty-table regression            | Repair              | Repair the regression                          |
| Regression fixed, duplicate pagination hardening requests      | Held at two repairs | Require final review and defer pagination once |

The historical pilot took eight repairs and operator intervention. Neither
automatic path issues eight repairs. The test checks six additional synthetic
snapshots separately. The last routes the stale-controls and pagination
cases to follow-up (#34 and #35) and treats the column-position assumption
as advice. The order is illustrative. No elapsed-time saving is inferred.

## Stopping rule

- A current acceptance failure, material regression or invalid essential
  test blocks. A veto, safety concern, incomplete panel or missing evidence
  holds the candidate. A missing finding alone never closes a prior blocker.
- A pre-existing defect outside scope or optional hardening gets one follow-up
  per stable ID. Minor maintenance gets advice. Dismissal requires an explanation
  of why there is no credible path.
- Request at most two ordinary product repairs. After a repair, require evidence
  that at least one prior blocker closed. Conflicting assessments of a blocker,
  reopening, no verified progress or exhausting the allowance with blockers
  remaining ends the writer loop with one independent adjudication request.
  A clean panel still requires final independent review.

## Integration boundaries

Reviewers receive the original brief, current candidate and verification.
On later passes they also see open IDs, bounded history and changed diff
sections with before and after excerpts. The blind challenge only sees
requirements and original source. Its test must still pass. Specialists
cannot see each other's answers until the panel finishes.

The host binds each decision to the root assignment, build, base, verified
patch digest, head and shared repair count. Specialist inputs and decisions
are committed with job outcomes. A duplicate panel returns the saved
decision. A mixed legacy and structured panel stops for inspection.
Old panels retain their original gate. No historical approvals are inferred.

A stalled panel uses its mandatory final reviewer as adjudicator. If the
first dispute arises in final review, the supervisor archives the run and
queues one fresh independent review of the same build. Approval requires
current resolution evidence for every open ID. A remaining dispute or veto
holds the delivery and raises one private operator notice. Human approval,
publication restrictions, CI and the delivery repair counter still apply.
A clean base refresh or a harness correction consumes no product repair.

## Private evidence

Use `node src/main.ts review-history ROOT` on the supervisor to inspect
private decisions and follow-ups. Treat reviewer text as untrusted.
A follow-up is a local record keyed by objective and finding ID. It grants
no authority to file a public issue or commission maintenance. Only public
findings with actionable line evidence can enter PR review. The report
counts decisions, objectives, repair requests, adjudications, holds and
new follow-ups in its reporting window. A request alone spends no repair.

The directed #31 pilot requires separate authorization and a verified
release. Compare its repair count, time to first verified patch, time to
review decision, operator interventions and follow-ups with #7. Keep
automatic publication off for this pilot.

## Measure a directed trial

Run `node src/pilot-report.ts --data DIRECTORY 7 31 34 35` with the directory
containing conductor.sqlite. This opens one read-only snapshot, including
when called from an isolated source checkout. No worker or GitHub access
is needed. The report excludes briefs, reviewer text and operator notes.

Measure elapsed milliseconds from the first queued event on the original
build. An infrastructure retry can own the delivery and review history
while the original admission still starts the clock. Ambiguous deliveries
stop the report. The first verified result is the first build transition
into review.
The final review clock requires a terminal independent review or adjudication
on the current delivery, with matching build, base, patch, head and repair
count. The approval field refers only to that review. It grants no rights.
A missing time or count means there is insufficient recorded evidence.
A missing admission can also mean the issue has never run.

Writer jobs count distinct builds reaching model execution. Reverification
on a fresh base can reach review without another writer. Repairs come from
the delivery counter. Count adjudications and private follow-ups separately.
Compare the stage and linked PR with GitHub and the recovery preview.
Record human intervention, rendered checks, merge and deployment separately.
A local approval alone cannot establish delivery or unattended operation.

Build timing uses adjacent milestones on one job, in timestamp order.
Exact duplicate markers count once. A missing successor, conflicting
phases at one timestamp or an unexpected transition increments the
incomplete count. Empty samples have null durations. Percentiles use the
nearest rank. Model time includes launch and handoff to verification.
Verification ending in a hold is separate from verification reaching
review. A saved recheck can skip both claim and model execution.

Covered milliseconds count the union of measured intervals across builds.
Overlap is the sum of job durations less that union. This leaves gaps
between attempts unclassified. These measures cannot identify operator
waits, time spent on independent reviews or a full delivery critical path.
