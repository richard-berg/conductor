# Offline Windows state import

Use Node 24.12 or later from the repository root. The command builds a
**paused, private staging directory**. It grants no authority to start a
service, issue credentials, dispatch jobs, process operator requests, retry
remote writes, publish a candidate or merge a PR. Leave both STOP files in
place. Keep the original Windows data and Git material for reconciliation.

## Prepare the input

1. Arrange an operator-controlled shutdown. Require a regular `STOP` file in
   the Windows data directory, drain jobs and replays, and stop the supervisor,
   dashboard, CLI writers and all other users of this state. Allow at least
   90 seconds for heartbeats to age out. STOP alone cannot prove quiescence.
2. Use an offline, consistent, read-only snapshot of that directory including
   `conductor.sqlite` and any `conductor.sqlite-wal`. Keep the original names.
   Never assemble files from different moments. A missing WAL can look like a
   valid older database. The importer cannot detect an omitted file or recover
   commits absent from the supplied snapshot.
3. Pre-screen the snapshot for secrets, including database content and free
   pages, logs, payloads, filenames and archives. Keep credential stores,
   publisher keys, user profiles and host configuration outside the input.
   The tool has limited checks for common credential filenames, key headers,
   token formats and assignments. It cannot establish the absence of arbitrary,
   encoded or embedded secrets. Do not use unscreened exports.
4. Use trusted local filesystems with no concurrent changes, network drives,
   bind mounts, redirections or untrusted writers. Supply canonical absolute
   paths without trailing separators. The destination must be unused, outside
   the source and outside all live service paths. Its parent must already
   exist. Use an owner-only parent and restrictive inherited ACLs on Windows.
   Node cannot enforce Windows ACLs. On Linux use a private parent and retain
   owner-only permissions on transfer. Allow space for two databases, WAL
   recovery, the artifacts and report. Use the same Node build version on both
   ends where possible.

## Run and validate

For example, after making the offline Windows snapshot available locally on
Linux, run

```sh
node src/linux-state.ts import /mnt/offline/windows-data /srv/private/stage-001
```

Alternatively, stage on Windows before private transfer using PowerShell

```powershell
node src/linux-state.ts import 'D:\offline\windows-data' 'D:\private\stage-001'
```

Import includes a validation pass. Exit 0 prints JSON with `paused` set to
`true`, `authority` set to `none` and a 64-character `manifestSha256`. Retain
that digest separately through a trusted channel. Keep all output private.
For transfer, preserve the complete tree, including empty directories, file
bytes and names. Ensure Linux directories are mode 0700 and files 0600.

Before adding anything to the stage, verify on Linux with the original pin.
For example, with the digest in `MANIFEST_SHA256`, run

```sh
node src/linux-state.ts validate /srv/private/stage-001 "$MANIFEST_SHA256"
```

Validation reads the sealed report and stage, verifies the pin and complete
inventory, and independently repeats the SQLite checks. It requires no source
access. A digest computed afresh from the transferred report provides no
independent evidence. The report is unsigned. Keep the original successful
output and report together with the migration records.

## What to reconcile

The stage is the data directory. `linux-state.json` is the private report.
Its paths are relative to the source or stage and use forward slashes.

- `source` contains SHA-256 and byte counts for the input database, WAL when
  present, STOP and supported artifacts. Artifact entries include their
  destination in `target`. `output` lists the directories and hashes every
  staged file except the separately pinned report. STOP is newly written.
- `conductor.sqlite` is a standalone SQLite backup in DELETE journal mode.
  The source is opened only as ordinary files. SQLite opens a private scratch
  copy, rebuilds shared memory, reads committed WAL frames and backs up the
  resulting database. `walFrames` records the recovered frame count. It must
  account for every frame in the supplied WAL. A hot rollback journal,
  unrecognized sidecar, incomplete frame or unrecovered suffix blocks import.
  The WAL checks cannot prove export completeness.
- `records` gives integrity and foreign key results plus counts and ordered
  SHA-256 digests for every ordinary rowid table, including the schema,
  controls, jobs, deliveries, pauses, merge entries and optional tables such
  as `new_work`, `work_inputs`, `product_requests_v1` and outcome history.
  Each digest covers column names, rowids, storage types and values. The
  importer compares the recovered input with the backup. It requires
  `jobs`, `controls` and `deliveries` and rejects virtual tables, WITHOUT
  ROWID tables and shadowed rowids. It does no schema upgrade.
- `records.requests` separately fingerprints receipt, request and pending
  control keys and values. The record counts flag held jobs and deliveries,
  ambiguous controls and matching deliveries (including earlier revisions and
  recorded predecessors, counting each delivery once), freezes, pending and paused
  assignments, and publishing, merging or sync stages with potentially
  unconfirmed effects. These categories can overlap. Inspect the actual
  records, queued work and pending requests privately before any later
  decision. Retain every hold. No effect was checked against a remote,
  settled or replayed. Historical approvals, routes, paths, receipts and
  queue entries retain their bytes and have no new authorization.
- `windowsPathRows` per table estimates rows containing drive or UNC paths in
  text. It can miss paths or flag ordinary prose. The importer never
  resolves or rewrites embedded references, profile homes or historical paths.
  Review host dependencies and missing artifacts separately.
- `runs/`, `archive/` and `quota-*/run/` retain supported regular evidence
  files. `evidence/manifests/` preserves private work orders and approvals
  away from their active location. Known top-level evidence, including
  `delivery`, `board-builds`, `recovery-policy.json`, backlog, usage caches,
  worker log, morning report and project `.last` files, goes under
  `evidence/`. Nothing installs a supervisor binding or enables a switch.
- `excluded` lists omitted entries and reasons. A directory entry covers
  its whole subtree without traversing it. Review credential risks, links,
  special files, host-only files, other databases, nonportable names and
  unsupported paths against the original. SHM is disposable. Linked required
  files, path collisions and unexpected SQLite sidecars fail the import.
  File timestamps, owner, ACLs, alternate streams and other filesystem
  metadata are outside the artifact comparison.
- `holds` always requires operator review. The Git companion owns separate
  recovery of objects, refs and worktrees. This command leaves `repos/`,
  `work/` and archived checkout trees absent. Complete state validation
  **before** companion changes. The sealed inventory rejects additions,
  including Git directories. Retain `linux-state.json` and the pin unchanged
  alongside the companion report. Preserve a sealed copy for repeat validation.

## Failure and crash behavior

Exit 2 indicates usage error. Exit 1 indicates a failed check or I/O failure.
Paths and payloads are suppressed in CLI errors. The importer checks for
running or verifying jobs, replaying deliveries and recent pulses. It
compares two source inventories including file identities, sizes, change
times and supported hashes. This detects drift without locking the source.
It cannot exclude races on a mutable or hostile filesystem.

If import reports an incomplete or unverified WAL, preserve the database
and WAL together. A legitimate WAL reset can leave older frames at the end.
A damaged commit can also change a frame salt and cause SQLite to silently
recover only earlier commits. The importer rejects both cases. Do not delete,
truncate or checkpoint the suspect WAL to make the check pass. Reconcile the
latest expected commits against independent records. Obtain a fresh offline
snapshot from a verified source after a clean shutdown and retry in a new
directory. A reset with no leftover frames can pass the check.

The stage is created exclusively. STOP is the first file. Scratch files and
partial copies stay inside the new directory. Files are flushed and the
report is renamed into place last. Linux also flushes directories. Windows
directory-entry durability depends on the filesystem. A crash can leave an
empty directory, scratch files, an incomplete report or even a complete
report without a successful validation receipt. Treat any failed or
interrupted stage as private and unusable. Keep it isolated, check the
original source and retry into a different new directory. There is no
resume, automatic cleanup of failed stages, live cutover or rollback.

Run the synthetic tests with `node --test test/linux-state.test.ts`.
