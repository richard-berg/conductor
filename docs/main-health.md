# Target health

Run `node src/main.ts main-health` for local evidence or add `--poll`
to check due targets with read-only GitHub requests. Discovery checks
oldest due targets first within a 20 second window, even without an open
PR. A confirmed required job failure holds unrelated Conductor integrations
on that repository and branch when automatic delivery is enabled. The
operator gets one local notice per incident. No repair, retest, publication
or change to existing approvals follows from this observation.

The registry branch, pinned repository ID, workflow ID, push event, SHA
and attempt bind each run. Recovery requires all configured jobs to pass
on one successful attempt at the current tip. A complete jobs response
from an older workflow or partial rerun can still confirm a failure in a
required job, even if other jobs were absent. Retry truncated failed
responses before counting the attempt as observed.
Honest Onions skips Docker on pushes. A scheduled deployment cannot clear
a failure. Register repository and workflow IDs in repository-identity.ts
and the branch's push jobs in watch-main.ts. Missing pins are reported.

Each poll reads the latest 100 runs and revisits unfinished attempts.
After downtime the watcher can scan one additional page per pass back
to its saved cursor and inspect up to four historical attempts per pass.
The cursor tracks discovery. Unfinished attempts keep their run ID, SHA
and attempt number across restarts, even after they leave the latest 100.
Up to two of the four historical reads rotate through those absent from
the listed pages. A known gap or incomplete failure still delays recovery.
Check GitHub separately for deleted runs, history beyond the API window
or reruns outside the recent window. A partial rerun, missing or skipped
job, cancellation, stale response or failed read cannot clear a hold.
Inspect the reported reason and next check if uncertainty persists.

Both queue modes recheck the hold at admission and when reserving the
write. External merges and already submitted writes can still land. Inspect
the reported reservation on GitHub, including native queue entries. Never
repeat an uncertain write. Only a complete successful push on the current
tip releases this hold. Other pauses and review requirements remain in
force. Affected PRs are waiting or in-flight deliveries, without attribution
of the failure to their authors.

The incident key includes the required job and, where available, a digest
of structured source annotation locations. Without annotations this groups
at job granularity. This grouping alone cannot identify a cause or authorize
a repair. The SQLite incident_history table retains closed incidents and
the green evidence. No raw logs, titles or messages are ingested.

The inbox groups the registered target's incidents under one **Target
health** item. Open it in **Investigate** for the owner, next action,
hold scope, tip, next check, affected PRs and links to failed attempts
and the last verified green push. Acknowledging a notice leaves an open
incident visible. After recovery, **History** retains the failure and
recovery evidence. The earliest and latest failures follow push and
attempt order. If an earlier matching failure arrives late, the original
observation still sets the incident age and identity for notices and
managed recovery.
