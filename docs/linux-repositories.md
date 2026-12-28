# Offline Linux repository staging

Use this companion alongside the offline SQLite and state copy. It stages
Git evidence only. It never opens the queue, copies a supervisor binding,
contacts a remote, queues work, changes an assignment, or authorizes delivery.
Every result stays stopped, including a clean result.

## Run from a trusted tool checkout

Use Node 24.12 or newer and an up-to-date system Git at `/usr/bin/git`.
Use an unprivileged account on an offline Linux host. Provide an immutable,
private backup of one stopped point in time. Prefer a read-only mount.
The backup must contain `repos/PROJECT.git` bare mirrors and a `work/`
directory with zero or more `ID` checkouts. Keep the entire original backup.

Supply absolute normalized paths, without a trailing slash. Choose an unused
destination outside the backup under an existing private parent. Keep both
paths and their ancestors free from symlinks, mount aliases and concurrent
writers. The tool rejects links and device changes under the input directories.
It cannot detect every bind mount, stop another writer, or determine whether
an arbitrary directory is really an offline backup.

```sh
node src/linux-repositories.ts \
  --offline-backup /mnt/offline/conductor-data \
  --stage /srv/private/rehearsal-01
```

The command creates a new directory with mode 0700, writes `STOP` first,
and never merges into an existing destination. Use a separate new directory
for each rehearsal. To require the exact source inventory from an independently
trusted rehearsal, append `--expect-sha256 HEX` with its lowercase 64-digit
`sourceSha256`. A mismatch holds the copy before any repository is imported.
Without a trusted digest, verification establishes internal consistency and
copy fidelity only.

| Exit | Meaning |
| --- | --- |
| 0 | All supported Git evidence staged. Keep `STOP` in place. |
| 2 | Held. Review `repositories.json` and preserve the backup. Some files may have been copied. |
| 1 | Invalid invocation, unsafe roots or fatal failure. Treat any output as incomplete. |

Treat interrupted runs, absent reports and failures as held. Never run a
supervisor against a staging directory. The new gitfiles contain absolute
staging paths. Moving the directory breaks them. Stage again at a new path
if needed. There is no activation, binding or rollback step in this tool.

## Review the private report

- `sourceSha256` covers both input trees, including ignored metadata. The
  tool walks `repos` then `work` depth first with names sorted by JavaScript
  string order. It hashes UTF-8 JSON arrays of relative slash path, file
  SHA-256, byte count and owner execute bit, one per line. Directories use
  an empty hash and two zeroes. Each imported file is hashed again on disk.
  Per-repository and per-worktree `filesSha256` values cover the respective
  copied input subsets, excluding freshly generated metadata. The inventory
  records each directory's range in that same walk. Staging scans only the
  relevant subtrees for each mirror, checkout and registration.
- For every mirror compare the project, bare HEAD, shallow boundaries and
  refs with the independent backup inventory. For `refs/conductor/builds/ID`
  and `refs/conductor/partial/ID` compare the reported base, commit, tree and
  `patchSha256` with the corresponding offline candidate or partial records.
  Patch digests follow the UTF-8 diff convention in `src/candidates.ts`.
  Git versions and attributes can affect diffs. Treat any disagreement or
  missing expected ref as a hold, even on exit 0.
- Compare every linked project's ID and detached HEAD with the job and
  pinned base in the state copy. Check both directions for missing records.
  This tool has no knowledge of the expected project list, job identities,
  trusted candidate digests or permissions in SQLite.
- A linked checkout uses a freshly generated HEAD index. The original index
  stays separately in `indexes/ID` with its SHA-256 in the report. Review
  `indexChanged` for staged changes or index flags. Intent-to-add holds the
  worktree even when the file is empty in both HEAD and the working copy.
  The tool counts modified files, missing files, executable-mode changes
  and untracked files against the raw HEAD tree.
  This includes ignored files and line-ending differences. It preserves
  working bytes without checkout, filters, reset or cleanup. Any differences
  hold the result. Review the saved index before interpreting staged-only
  work. Do not assume that a staged edit appears in the new working files.
- Review every `holds` target. A malformed link, attached HEAD, missing
  object, unexpected worktree operation or orphan registration requires
  investigation. The tool never follows an old pointer. It compares the
  drive-qualified Windows or absolute POSIX path strings in both directions.
  Only drive-qualified Windows pointers accept backslash separators.
  The tool holds the worktree without writing a new gitfile if a POSIX
  pointer contains a backslash, the roots differ or `commondir` differs
  from `../..`. Archived quota worktrees outside `work/` require separate
  reconciliation.

## Coverage and limits

The tool copies loose objects and complete packs, including unpublished and
unreachable objects, plus loose and packed refs and shallow boundaries.
It checks ref inventories, runs strict full Git object verification and
checks detached HEAD and saved index connectivity separately. Shallow history
ends at its recorded boundaries. Disconnected objects remain subject to
future Git pruning. Keep the immutable backup and avoid maintenance on staged
evidence.

For Git cruft packs the tool copies `objects/pack/pack-<40 lowercase hex>.mtimes`
byte for byte alongside its matching `.idx` and `.pack`. All three contribute
to the mirror digest. It checks the version 1 SHA-1 header, one timestamp per
packed object, the pack name and checksum, and the sidecar checksum. It runs
`git index-pack --verify` on the staged pack to check the index against the
objects. An orphaned, malformed or inconsistent set holds the mirror and
prevents relinking its worktrees. These checks cannot establish the historical
accuracy of the timestamps. Keep the original backup even after a clean run.

Git runs only against rebuilt bare metadata with an isolated environment,
disabled hooks and transports, and no source config. Remote definitions,
credentials, hooks, reflogs, auxiliary caches and old administrative files
are excluded. An empty `branches/` directory from older Git templates is
ignored. Any entry inside it holds the mirror. The original bytes remain in
the backup. No Git command runs from a copied checkout. Treat all copied
content as untrusted and keep reports, indexes and working files private.

Supported inputs use SHA-1 Git objects, conventional files-based refs,
ordinary full indexes with checksums and regular files. Alternates, grafts,
replacement refs, partial clone packs, unsupported ref formats, nested
repositories, submodules in a checkout, symlinks, hardlinked files, special
files and ambiguous names can cause holds. Unsupported or invalid items may
remain only in the backup. Git warnings, five-minute command timeouts and
indexes, packed refs, shallow files or command output exceeding 64 MiB also
hold the run. Plan disk
space for a full private copy and memory for the inventory. Use a trusted
patched Git and OS isolation when inspecting untrusted backups.

Run the focused synthetic tests with `node --test test/linux-repositories.test.ts`
using Git with `repack --cruft` support.
The CLI requires Linux. The tests can exercise the staging functions with
disposable repositories on Windows using Git for Windows in its default
Program Files location. Repeat on Linux before relying on a rehearsal.
