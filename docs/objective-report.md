# Historical issue and wait report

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

## Reading the outcomes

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
  `discardedBeforeBuild` is the subset discarded at intake by the benefit
  assessment. Other states provide no rejection verdict. Post-implementation
  rejections and confirmed avoidable escalations remain unknown.

## Reading the waits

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

Run `node --test test/objective-report.test.ts` for the fixed offline replays.
