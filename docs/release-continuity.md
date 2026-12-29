# Isolated release continuity

Use only the [Linux selector](linux-release.md) with a separately reviewed tools
revision. Keep the current publishing exception until protected cutover.
Routine qualification remains read-only and has no delivery or release switch.

## Independent approval

Use a separately reviewed clean tools worktree. Verify its actual contents,
Git configuration, host tools, local Docker engine, immutable image and
installed launcher independently. Keep the operator's installation and
approval file outside the candidate and inaccessible to workers. The trusted
Linux service account and installation permissions are part of this boundary.
A process already running as that account can change the approval file.

Use the [scoped App reader](linux-release.md#authenticate-release-checks) for
GitHub evidence. Keep the trial verification key independent of the short-lived
grant. Neither a signed grant nor the App's publishing authority grants
permission to stage or activate.

After reviewing the exact candidate, including supervisor, validation,
permissions, deployment, migrations and other authority changes, the operator
may provision `~/.local/share/Conductor/release-approval.txt` as a regular,
single-link UTF-8 file without a BOM. Use one line with single spaces.

```text
stage 1511736007 main TOOLS_SHA MAIN_SHA sha256:IMAGE_DIGEST RUN_ID/ATTEMPT
```

Use lowercase full hashes and the successful push workflow's numeric run ID
and attempt. `stage` permits isolated validation only. An independent decision
with `activate` in the first field permits staging and selection of this exact
tuple. Replace or withdraw the record when the decision changes. It remains
valid for repeated operator invocations on the same tuple until withdrawn.
The script never creates this approval. A PR approval, review verdict, image
argument or successful workflow alone cannot substitute for the record.

Stage with `./deploy.ps1 -ApprovedCommit SHA -ImageId sha256:DIGEST -StageOnly`.
The trusted exporter reads raw Git blobs. Candidate tests run in the offline
guest with disposable state. The host checks the inventory and SQLite
integrity separately. Review the candidate test diff independently because a
candidate can change its own tests. A passing guest cannot establish safety
or authorize the candidate.

## Selection and recovery

Keep dispatch paused with `data/STOP` present. Let running and verifying jobs
finish. Inspect outstanding writers, integration reservations, watchdogs and
older launchers. Resolve incompatible writers before proceeding. The selector
checks the pause and active job rows twice for isolated selection. It refuses
busy state and never completes jobs, resumes dispatch or repairs integrations.
These read-only observations cannot exclude a concurrent direct writer.

After independent activation approval, omit `-StageOnly`. Under the release
lock the selector checks current main, the verified push attempt and approval,
then validates the archive. It rechecks the tools revision and workflow
attempt before the final main query. After that query it checks the tools
revision, installed launcher action and inventory, then rechecks independent
activation approval and drained state before binding state and recording
the selection receipt. No remote read intervenes before pointer replacement.
The lock remains held through confirmation of the writable dashboard version
and SHA. A changed workflow attempt requires fresh approval. A stale main
requires a fresh candidate assessment.

If handoff fails, keep dispatch paused. Inspect the pointer, receipt,
manifest, binding, scheduled task and surviving children. Follow
[operator recovery](operations.md#recovering-an-interrupted-release-selection).
Only the operator may reselect the interrupted version or roll back to a
previously selected compatible version. Isolated rollback retains the recorded
image and requires drained state. It never substitutes a fresh candidate or
restores an older queue. Legacy rollback requirements still apply.

## Disposable qualification

The release isolation suite uses a private installation and SQLite queue.
It exercises missing, stage-only, mismatched and withdrawn approval, changed
tools and workflow attempts, stale main, an invalid launcher action, busy
jobs and a lost pause. It also changes approval, pause state, tools and
inventory during the final main query and requires refusal before pointer
replacement or launcher startup. A second PowerShell process invokes the selector while
the winner is confirming handoff. Another process terminates immediately after
pointer replacement. Operator recovery finishes the matching receipt and
returns to a prior version while retaining an additional queued job.

The integration fixture interrupts a separate process during reconciliation
of an already landed synthetic squash. Reopening the private snapshot must
retain the reservation. Read-only reconciliation then records one result and
one notice across repeated restarts. Missing protected evidence remains a
refusal before any remote read.

These tests use simulated remote responses and launcher operations. They
exercise the current queue implementation and compatible synthetic versions.
They do not prove compatibility of arbitrary historical binaries, a real
systemd restart, a live dashboard SHA, remote exactly-once execution,
power-loss durability or exclusion of main movement after the last read.
Before cutover, independently exercise the reviewed image and actual launcher
with disposable infrastructure, rehearse both schema directions on an
approved protected backup and verify the separate writer-isolation and
request-admission requirements. Keep live release authority and installed
request permissions unchanged.
