# Private offline reconciliation

Use Node 24.12 or later in a trusted tools checkout. Keep the output private.
Leave both `STOP` files in place on every outcome. A match grants no authority
to start services, run jobs, act on operator requests, retry writes or publish.
Every report has `paused: true` and `authority: "none"`. Even a matched backup
can contain work that Conductor would refuse to admit.

1. Stop and drain writers and replays. Preserve independent backups from
   one point in time. Complete [state validation](linux-state.md) and
   [repository staging](linux-repositories.md) in **separate** directories.
   Require a previously integrity-checked, standalone DELETE-mode SQLite
   backup. Never point this command at live data or remove a WAL to pass it.
2. Use the trusted SHA-256 of `conductor.sqlite` from the validated state
   report's **output** inventory. Separately retain the SHA-256 of the exact
   `repositories.json` bytes when the companion finishes. The manifest pin
   and the companion's `sourceSha256` cover different material. Do not derive
   trust by hashing the received files. Use lowercase hex.
3. Use disjoint canonical absolute local paths on immutable storage without
   links, mount aliases or concurrent changes. Keep the roots and files
   owner-only. Verify Windows ACLs separately. Run offline with both pins.

```sh
node src/linux-reconcile.ts /srv/private/state-01 /srv/private/repos-01 \
  "$DATABASE_SHA256" "$REPOSITORIES_SHA256"
```

| Exit | Interpretation |
| --- | --- |
| 0 | `matched` means the compared evidence agrees. Keep the stages isolated. |
| 2 | `held` means discrepancies or outstanding holds require private review. |
| 1 | Invalid, unsafe or unsupported evidence or invocation. Treat interruptions and absent results as failures too. |

Keep the JSON with the migration records outside both stages. `holds` counts
findings, including overlapping reasons. `holdsByReason` gives counts for
every observed reason across the full comparison. Its values sum to `holds`.
It contains only fixed reason codes and counts, with no targets or payloads.
Only the first 100 findings appear in `findings`. `omitted` counts the rest.
Inspect the original reports for details. Preserve failures and repeat staging
from verified backups in new directories if evidence is missing or inconsistent.

## Repository and job evidence

The command checks mirror projects, detached worktrees and both directions
of the candidate and partial ref inventory. Published PR heads identify
revision records. A repair can retain a predecessor's published tree.
Local commit and tree comparisons use the available export, review snapshot
and revision pins. `digestOnly` counts present snapshots with a patch pin but
no independent SQLite tree or commit pin, including legacy partials. Missing
refs contribute to `expectedSnapshots` and produce holds. For builds
in `ready` or `review`, a legacy partial alone yields `missing-candidate-record`
even when its patch matches the local delivery digest. The command still
compares the partial ref separately. Empty receipts expect no partial ref.

Legacy integrations with mode `revised` retain their predecessor links,
digest checks and any ambiguity. Every such record produces a
`legacy-revised-integration` hold. Review it independently. The mode
cannot prove a replay, authorize a retry or retire a checkout.

A structured build receipt in state `partial` can include `remove`. When
present, it must be a nonempty array of unique, nonempty path strings, each
listed exactly in `paths`. Empty and failed receipts cannot include it.
Every valid removal inventory yields `partial-removal` for the job, even
when the patch matches or the job is closed. No receipt clears this hold.
Review the original deletion list against the saved patch and assignment
privately. The companion digest alone cannot establish which files were
deleted. The report omits the paths.

Two historical conditions always hold the comparison. No clearance receipt
can remove either finding. Preserve the original evidence for private review.

- `legacy-audit-delivery` identifies a held audit job that is both the root
  and current job of a held delivery in its project. The delivery must have
  a digest and a published PR. The revision must match the root, job, base,
  head, tree and PR. The comparison still checks feedback and restrictions.
  The audit supplies no build pins and cannot claim a candidate ref.
  An optional `partial:<job>` control must contain exactly the delivery
  digest as 64 lowercase hexadecimal characters. A structured receipt or
  different digest fails validation. This control requires a checkout and
  a `refs/conductor/partial/<job>` snapshot in the same project. The ref
  must name the snapshot commit. The PR head identifies the revision and
  may differ from that local commit. The comparison independently checks
  the snapshot's parent against the job base, its patch against the digest
  and its tree against the revision. Missing evidence and discrepancies
  add holds. A match leaves the audit held and does not count as `digestOnly`.
- `missing-revision-job` identifies an absent job on a revision whose head
  differs from the recorded head of a held delivery for that root. The
  comparison checks the revision fields and counts the row. Ambiguity still
  propagates to the current job. The missing job's base and tree cannot be
  verified against a build. A missing job on the recorded head, a delivery
  without a head or a malformed job ID fails validation in this case.

A private pilot can record an operator merge as `merged` with a null
`deliveries.pr` and no published revision. This produces `missing-publication`.
Keep the hold and inspect the `pilot-merge:<job>` observation separately.
Compare the operator PR, base, head, tree and merge commit on main with the
saved candidate and independent merge evidence.

Queued and waiting jobs need no checkout. Saved snapshots and jobs in
`ready`, `review` or `complete` normally do. The count
`historicalWithoutCheckout` includes missing checkouts for jobs with
`jobs.status = 'closed'`, recorded predecessors and terminal deliveries.
Historical refs and independent holds still count. Inspect `archive/`
separately. Quota archives hold the result because their checkouts are
outside companion coverage.

Unpublished attempts can lack revision rows. The comparison recognizes two
exact host reservations in `events` for a predecessor A and successor B.

| Event job | Exact detail |
| --- | --- |
| B | `Bounded repair of A` |
| A | `Infrastructure retry B reserved without another repair` |

Both jobs must be builds in the same project with the same issue (using
`task.issue`, then `task.brief.issue`, or absent on both). B must follow A
in `jobs.rowid` order. An inconsistent reservation yields
`invalid-reservation` and supplies no link. Similar messages, job names
and a shared issue alone establish nothing. For A → B → C, an
`ambiguous:B` control holds C as `unconfirmed-predecessor` even if the
delivery records only root A and current job C. B can lack its checkout.
The link neither clears a held job nor permits a retry.

## Persisted restrictions checked offline

The following checks use only the pinned backup. A finding requests private
review. It neither changes a restriction nor queues work.

| Evidence | When it holds the comparison |
| --- | --- |
| Job and project state | A job is `running`, `verifying` or `held`, a job or `@supervisor` pulse is newer than 90 seconds, or a project is paused. |
| Validation image | A queued build has a `blocked:<job>` control, even without a delivery. A stale control on a waiting or finished job does not count. No image is probed. |
| Delivery and filing | A delivery is `held`, `image-wait`, `replaying`, `publishing`, `merging` or `sync`, a proposal is `filing`, or a merge reservation remains. |
| Unconfirmed effects | `ambiguous` or `ambiguous-notice` exists. Uncertainty from these controls, reservations and unconfirmed publication, merge or sync propagates to recorded successors. |
| Stop controls | Any `freeze`, `veto`, `rejected`, `review-hold`, `review-stop`, `maintenance-hold`, `ci-stop`, `feedback-stop`, `feedback-incomplete`, `assignment-pause`, `assignment-cancel`, `assignment-pending` or `inspection` control exists. This conservative check does not evaluate review exceptions or inspection confirmations. |
| Head feedback | `feedback:<root>` equals that delivery's recorded PR head. A previous head alone does not count. |
| Discussion feedback | For the same delivery root, a discussion outcome is `feedback` and either the kind is `review` or the actor is the operator. This survives head changes. Publisher receipts, approvals and commands do not qualify. The comparison skips comment bodies. |

Each `external-denial` represents one open incident. The command replays
`decision_events_v1` by assignment and sequence for supervisor `merge-denied`
observations, then reads `denial-event:<root>:<id>` controls in SQLite rowid
order. A `clearance checked` receipt must identify an open incident for the
same project, root and operation. It removes only that incident from the
comparison. A new attempt, head or PR approval clears none. This also covers
issue publication before a job exists. Inconsistent histories fail the
comparison. Findings identify the root without printing incident IDs,
reasons or receipt payloads.

An `outstanding-retest` identifies a project and PR even without a delivery.
Inspect `submitted`, `pending`, `managed`, `queued` and
`Inspect uncertain refresh or missing checks` receipts. Conductor records
`submitted` before requesting an operator branch update. Expiry releases
capacity while the outcome can remain unknown. Verify the remote outcome
separately before considering any retry.

`jobs`, `controls` and `deliveries` are required. Older schemas can lack the
other tables, including `events`, `discussion` and `decision_events_v1`.
Missing optional tables supply no evidence. A present table must expose the
stored columns used by its checks. Event details must be text within the
field limit, even before filtering by reservation prefix. A clearance with
no corresponding incident still fails.

## Limits

Assess live eligibility separately. Only the listed restrictions affect this
comparison. In particular, decision replay uses `product-question` and
`image-missing` entries for journal consistency without deciding whether they
block an attempt. The command does not reconstruct versioned product feedback
and its clearances, review findings, approvals, repair budgets, recovery
permissions (including `single` and `replace-wait`), queue rejections or
ejections, or current policy, capacity and remote checks. It does not
authenticate receipts or verify external clearance.

This is a bounded record comparison. It reads SQLite with `mode=ro&immutable=1`
and checks both pins again afterward. It cannot prove shutdown, backup
completeness or provenance, verify Git objects or working bytes, inspect
archived edits, validate all policy and receipt history, or settle remote
effects. Limits include a 2 GiB database, 16 MiB report, 10,000 entries per
stage root, 200,000 selected rows, 4 MiB per selected field and 128 MiB of
selected values. Never trim evidence to fit.

Run synthetic tests with `node --test test/linux-reconcile.test.ts`.
