# Target health

Run `node src/main.ts main-health` for local evidence or add `--poll`
to check due targets with read-only GitHub requests. Discovery checks
oldest due targets first within a 20 second window. No delivery, repair,
public comment, hold or notification is authorized by observation.

The registry branch, pinned repository ID, workflow ID, push event, SHA
and attempt bind each run. Require all configured jobs on that attempt.
Honest Onions skips Docker on pushes. A scheduled deployment cannot clear
a failure. Newly registered targets need a pin in watch-main.ts.

The initial scan covers 20 pushes. Later polls look back up to 100
pushes for missed failures, four failed runs per pass. For longer outages
or deleted history, inspect GitHub separately. A rerun with partial job
coverage stays uncertain. Only a current green result clears incidents.
A changing tip, API outage or mismatched job identity requires a new read.
Check access and the workflow if uncertainty persists past the next poll.

The incident key includes the required job and, where available, a digest
of structured source annotation locations. Without annotations this groups
at job granularity. This grouping alone cannot identify a cause or authorize
a repair. The SQLite incident_history table retains closed incidents and
the green evidence. No raw logs, titles or messages are ingested.
