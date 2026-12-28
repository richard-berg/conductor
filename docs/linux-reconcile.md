# Private offline reconciliation

Use Node 24.12 or later in a trusted tools checkout. Keep the output private.
Leave both `STOP` files in place on every outcome. A match grants no authority
to start services, run jobs, act on operator requests, retry writes or publish.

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
findings, including overlapping reasons. Only the first 100 appear in
`findings`. `omitted` counts the rest. Inspect the original reports for
details. Preserve failures and repeat staging from verified backups in new
directories if evidence is missing or inconsistent.

The command checks mirror projects, detached worktrees and both directions
of the candidate and partial ref inventory. Published PR heads identify
revision records. A repair can retain a predecessor's published tree.
Local commit and tree comparisons use the available export, review snapshot
and revision pins. `digestOnly` counts snapshots with a patch pin but no
independent SQLite tree or commit pin, including legacy partials. For builds
in `ready` or `review`, a legacy partial alone yields `missing-candidate-record`
even when its patch matches the local delivery digest. The command still
compares the partial ref separately. Empty receipts expect no partial ref.

A private pilot can record an operator merge as `merged` with a null
`deliveries.pr` and no published revision. This produces `missing-publication`.
Keep the hold and inspect the `pilot-merge:<job>` observation separately.
Compare the operator PR, base, head, tree and merge commit on main with the
saved candidate and independent merge evidence.

Queued and waiting jobs need no checkout. Saved snapshots and completed or
reviewed jobs normally do. Recorded predecessors and terminal deliveries
can lack one (`historicalWithoutCheckout`). Historical refs still count.
Inspect `archive/` separately. Quota archives hold the result because their
checkouts are outside companion coverage. Job and `@supervisor` pulses newer
than 90 seconds hold the result. Active work, paused projects, recorded stops,
ambiguous writes, merge reservations and unresolved delivery effects remain
held, including effects inherited from predecessors. Either `feedback-stop:`
or `feedback-incomplete:` alone requires review, as do review stop and
inspection controls.

An `outstanding-retest` identifies a project and PR even without a delivery.
Inspect `submitted`, `pending`, `managed`, `queued` and
`Inspect uncertain refresh or missing checks` receipts. Conductor records
`submitted` before requesting an operator branch update. Expiry releases
capacity while the outcome can remain unknown. Verify the remote outcome
separately before considering any retry.

This is a bounded record comparison. It reads SQLite with `mode=ro&immutable=1`
and checks both pins again afterward. It cannot prove shutdown, backup
completeness or provenance, verify Git objects or working bytes, inspect
archived edits, validate all policy and receipt history, or settle remote
effects. Limits include a 2 GiB database, 16 MiB report, 10,000 entries per
stage root, 200,000 selected rows, 4 MiB per selected field and 128 MiB of
selected values. Never trim evidence to fit.

Run synthetic tests with `node --test test/linux-reconcile.test.ts`.
