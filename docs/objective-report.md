# Historical objective, issue and wait report

Use an authorized, consistent, **offline** SQLite backup in a private directory.
The backup must contain the current Conductor tables in a single
`conductor.sqlite` file. Never discard a journal or copy the main file out of
a running WAL database. The CLI refuses snapshots with SQLite sidecars and
opens the supplied file immutable, read-only and query-only. It never starts
the host, initializes tables, looks up credentials or calls GitHub.

```powershell
node src/objective-report.ts --data data/snapshot --from 2026-12-14 --until 2026-12-21
node src/objective-report.ts --data data/snapshot --from 2026-12-07 --until 2026-12-14 --project tactus
```

Dates are midnight UTC, inclusive start and exclusive end. Choose an end
covered by the backup. Compare adjacent equal windows on the same backup.
All times in the JSON are Unix milliseconds or durations in milliseconds.
This is a retrospective reading of surviving records. Later corrections and
mutable rows can change what a newer backup shows about an earlier period.

Keep the output under the same access controls as the input. Project keys
come from the checkout's registration filenames. Issue and PR numbers are
local lookup keys within a project. Match `ref`, `successor` and delivery
`job` by the first 16 hex digits of SHA-256 of the UTF-8 job ID. These are
pseudonyms. Private descriptions, rationale, findings, event text, paths,
names of workers and revision hashes are omitted.

## Rolling seven-day autonomy report

Run `node src/objective-report.ts --data data/snapshot --week-ending 2026-12-28`
to cover December 21 through December 27 UTC. Move the exclusive end date to
roll the window. Add `--project KEY` for one project. The same offline snapshot
requirements apply. This view contains counts and durations only.

- `activity.assignments` counts distinct assignments with an accepted build
  admission by the cutoff and an event, wait or active turn in the week.
  Admissions can predate the week. Successors share the assignment reference.
  Two assignments for the same objective count separately.
- `interventionsPer100Assignments` divides 100 times the number of distinct
  operational operator events by that assignment count. Multiple actions on
  one assignment can put the rate above 100. An assignment request counts
  once on receipt, even across restart or resubmission. Applying an extra
  repair grant carries assistance without another intervention. Exclude duplicate
  receipts, historical assessments and objective attestations. Earlier releases
  may lack assignment request tracking. Actions outside Conductor are unseen.
- `engineeringOnlyMs` counts the union of explicit engineering waits per
  assignment, clipped to the week, excluding time overlapping any other
  recorded cause on that assignment. For example a failed offline build
  can wait for another attempt while an operator question is also open.
  Generic holds without cause evidence supply no engineering duration.
- `conflictRecoveries` counts assignments with a successful recorded recovery
  on a conflict integration attempt. `verificationRecoveries` requires a failed
  offline build check before recovery. Reaching review after verification can
  establish recovery. It does not establish delivery. Each category counts an
  assignment once in the week of success. The categories can overlap. Across
  successes, any assisted recovery takes precedence over unknown, then
  autonomous. Attribution follows the journal rules below.
- `feedback.mergedPRs` counts distinct positive PR numbers with one merged
  delivery dated in the week. Ambiguous groups are excluded. `escapedDefects`
  and `postMergeRegressions` sum the latest [operator observations](operations.md)
  for that cohort, with their own sample counts. Regressions are a subset of
  escaped defects. A red main run alone establishes neither.
- Missing journal, no represented assignments or no feedback samples yield
  null for the corresponding measures. Zeros describe observations within
  coverage. Inspect invalid streams, unknown streams, unknown observations
  and sample counts before comparing weeks. The snapshot may lack entire
  assignments from before recording began.

## Reading the outcome journal

Each project has a separate `outcomes` section. It is null without the v1
journal. The outer `scope`, `unknown`, issue rows and project `totals` describe
the older issue-linked analysis below. Do not add those totals to the journal.

- `records` groups work by its recorded objective stream. Explicit goal steps,
  a finding and its implementation, and reserved successors can share a stream.
  An issue number alone does not join assignments. `objectives` counts admitted
  streams represented by events, waits or running workers in the window.
  `admissions` counts first admissions. Inspect `history`, `attempts`, `prs`
  and `followUps` for the associated evidence and opaque references.
- `completedObjectives` counts distinct streams with a verified completion in
  the window. `completions` counts accepted completion transitions, including
  `repeatCompletions` after explicit reopening. Another admission cannot reopen
  a completed objective. Further qualifying confirmations while completed are
  `duplicateCompletions`. `elapsedMs` sums first admission to the last completion
  for each stream completing in the window. It includes time before the window.
- A recorded merge alone earns no verified completion. Ordinary verification
  needs a linked confirmation matching the latest attempt and candidate in a
  ready, complete or merged state. Incidents require external target-green
  evidence. The authenticated recorder can attest to ordinary verification,
  reopening and maintenance rejection against the current journal head and
  candidate. These observations change metrics only. They do not authorize
  work or reopen an assignment. The local evidence protocol below uses the
  selected supervisor and the existing dashboard control credential.
- `attempts` counts build entries into running. `retries` includes retry and
  resume admissions and running jobs returned to the queue. Repairs, replacements,
  supersessions, duplicate submissions and duplicate merge receipts have
  separate counters. Journal merges count distinct PR numbers per stream.
- `proposals` counts first observations of finding proposals. Rejections are
  dated when recorded, including later changes to discarded. `rejectedBefore`
  requires no admission or implementation evidence. `rejectedAfter` requires
  candidate evidence. An admission without implementation evidence or an
  unconfirmed rejection contributes to `rejectionUnknown`. `rejectedProposals`
  sums the two classified counts. Use all three categories as the denominator
  for rejection-stage coverage. A proposal can predate its rejection window.
- `interventions` counts operational operator facts. Historical objective
  attestations and assessments never count as assistance. Local single-job
  claims, reverification reservations, approval and repair transitions are
  observed inside the corresponding state write. A rolled-back reservation
  contributes nothing. Divide
  `objectivesWithIntervention` by `objectives` for the observed share of
  represented admitted objectives with operator input. `escalations` counts
  distinct human questions and gates opened in the window. `classified` counts
  those with explicit operator assessments by the cutoff. Divide `avoidable`
  by `classified` for confirmed avoidability and report `unclassified` alongside
  it. A quick answer supplies no classification. The authenticated answer can
  include an explicit assessment when resolving a product question.
  Matching assessments through the opening event ID and original question
  reference count once. Disagreement contributes once to both
  `classificationConflicts` and `unclassified`, outside the confirmed
  avoidability denominator. The preview marks the escalation `conflicted`.
  Further assessments are refused. Other objective evidence remains usable.
- `recoveries` counts successful recorded recoveries in the window. It is the
  denominator for `autonomous`, `assisted` and `recoveryUnknown`.
  `failedRecoveries` is separate. Operator participation is tracked per
  assignment from the first observed blocker or failure across retries and
  reporting boundaries. Automatic scheduling after an operator answer can
  therefore be assisted. Missing or external evidence can prevent attribution.
- `completedWaits` counts intervals ending in the window. `openWaits` counts
  those pending just before the cutoff. `ageMs` measures full open age and
  `inWindowMs` clips elapsed time to the selection. Cancellation closes only
  explicitly linked waits on that assignment. Human decisions, queue residence,
  worker availability, external approvals, dependency, engineering, repair,
  CI and integration are separate causes. A claim consuming the final worker
  slot leaves competing capacity waits open. When capacity remains, dispatch
  checks outstanding waits against the newly reserved turn. `causeMs` unions intervals within
  each cause and objective. `blockedMs` unions across causes per objective.
  `overlapMs` is the sum of cause durations less that union. Independent
  objectives can accrue time concurrently.
- `previous` contains totals and grouped pipeline timings for the preceding
  equal-length window when its start is nonnegative. Worker time includes running turns through each cutoff,
  even with no intervening event. See [pipeline timing](timing-report.md).
- Replay orders by stream sequence and collapses identical event IDs.
  `invalidStreams` excludes malformed or conflicting streams across the snapshot.
  `unknownStreams` excludes sequence gaps and time reversals through the cutoff.
  `unknown` counts unusable observations within retained streams. Unrecorded
  events cannot be reconstructed. Zero observed events do not establish that
  none occurred. Earlier installations can lack bindings or confirmation facts.
  Treat references as private pseudonyms, including evidence and release links.

## Recording historical evidence locally

Use `decision PROJECT/JOB --outcome` to inspect the selected supervisor's
current journal head, candidate reference and escalation event IDs. Supply a
full patch SHA-256 for objective evidence or the exact opening event ID for
an escalation assessment. The final argument is the SHA-256 of the private
supporting evidence. Keep that material with the operator. Only opaque
references enter the journal.

```text
decision PROJECT/JOB --outcome verified PATCH_SHA256 EVIDENCE_SHA256
decision PROJECT/JOB --outcome reopened PATCH_SHA256 EVIDENCE_SHA256
decision PROJECT/JOB --outcome rejected PATCH_SHA256 EVIDENCE_SHA256
decision PROJECT/JOB --outcome avoidable EVENT_ID EVIDENCE_SHA256
decision PROJECT/JOB --outcome necessary EVENT_ID EVIDENCE_SHA256
```

Append `--port PORT` for another local dashboard port. Confirm the preview
interactively. The supervisor rechecks the selected release and stream head
inside the write transaction. Refresh after a conflict. A repeated proof or
an already classified escalation is refused. Verification requires an active
ordinary objective and its current ready, complete or merged candidate.
Reopening requires a completed, rejected or retired objective. Rejection
requires an active maintenance objective with candidate evidence. Incident
completion still requires independent external target-green evidence.

An assessment records avoidability only. It leaves the gate or question open.
These commands never answer a product question, change a proposal or job,
queue an attempt, approve a candidate or grant delivery permission. No GitHub
comment, merge or issue state supplies an attestation or classification.

## Reading the issue-linked analysis

- The closest available grouping for this slice is project plus issue across
  `work=issue` builds with matching job identity and a board digest. Diagnostic
  integrations, unlinked assignments and private pilots are outside it.
  One objective can span issues and a single issue can have several assignments.
  The report leaves objective completion and reopening unknown.
- `issues` counts groups represented by period activity, intersecting waits or
  unclassifiable decision streams. Each attempt row identifies a build job.
  `buildAdmissions` uses its first unambiguous queued milestone, even if it
  never ran. `firstAdmissions` uses the earliest across the issue, unknown
  if a member lacks admission. Requeueing the same job adds no admission.
  `coverage` counts snapshot-wide malformed or mismatched records and missing
  admissions separately from period totals.
- `mergedPRs` counts distinct project PR numbers with a merged delivery and a
  matching root, job, head, tree, base, PR and ordered admission, revision and
  delivery timestamps. The clock is the recorded delivery update, which can be
  a remote merge time or local confirmation. Duplicate receipts for the same
  revision and time count once. Missing or conflicting evidence goes to
  `unclassifiedMerges`. A local verification, green CI, closed draft or hold
  earns no merge. `issuesWithMerge` counts issues with any such merge in the
  window. `firstRecordedMerges` credits only the earliest supported merge per
  issue across retained history. `admissionsAfterMerge` flags subsequent work
  without guessing why it resumed.
- Transition counts use exact supervisor reservation messages linking two
  admitted build jobs on the same issue. Each pair counts once at its earliest
  recorded reservation. Infrastructure retries, bounded repairs, replacements
  with supersession receipts, operator resumes and automatic preflight resumes
  are separate. An automatic resume proves autonomous rescheduling only.
  `followUpCount` counts distinct saved private follow-ups at their first
  recorded review round for the root.
- `findings` counts maintenance finding proposals created in the window.
  The legacy `discardedBeforeBuild` field counts members of that creation
  cohort currently marked discarded. Mutable state alone cannot establish
  when rejection occurred. Use the journal for recorded rejection stages
  and confirmed escalation classifications.

## Reading the issue-linked waits

- Queue residence starts at a queued milestone and ends at the adjacent
  running, verifying or held milestone for that job. This can include retry
  backoff. A final queued milestone needs queued or waiting status to age as
  open. Identical history rows collapse. Tied phases, gaps and inconsistent
  endpoints contribute no duration. Check `unknownQueue` on represented jobs.
- Only [v1 decision events](decisions.md) can establish a product-question
  wait. A resolution ends it and a reopening starts a new interval.
  `journalInterventions` counts these two operator transitions in the period.
  Image and external denial observations have counts only. A generic hold or
  a quick approval cannot establish human wait or avoidability.
- Check `unrecordedJournals` and `unclassifiedJournals` against the displayed
  build rows. A journal belongs to an assignment root and its successors
  need not have separate journals. Gaps, invalid links, supersession and known
  scope changes invalidate attribution. Unanswered questions at recorded
  retirement are reported separately and excluded from elapsed time. An
  open age assumes unchanged scope and no unobserved retirement through
  the cutoff. The journal producer is optional. Without usable journals,
  human totals are null. With partial coverage all counts and durations
  describe observed evidence only.
- `completed` counts intervals ending in the window, including at its start.
  `open` counts intervals pending just before its end. An open record carries
  full `ageMs` while `inWindowMs` clips either kind to the period.
  Elapsed totals union intervals per issue, then sum across issues.
  `bothMs` is the intersection of queue and product-question time.
  Use `eitherMs` for combined time without double counting. For example the
  fixture's 79 ms queued and 80 ms pending questions overlap by 50 ms,
  giving 109 issue-ms. Independent issues can wait concurrently.
  CI, worker availability, approval failure, dependency and repair durations
  lack reliable paired endpoints here. They remain unknown.

Run `node --test test/objective-report.test.ts test/outcomes.test.ts` for the
fixed offline replays and producer fixtures.
