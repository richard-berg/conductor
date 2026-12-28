# Linux operations and migration rehearsal

On Linux you can open
[private operator sessions](#open-two-private-sessions) without a queue
or service. For migration, [prepare the host](#prepare-a-clean-linux-host),
[qualify each project](#qualify-each-project) and
[rehearse offline transfer](#rehearse-offline-transfer). Review the
[recovery decision](#roll-out-and-recover) before any live switch.

**Stop before installation.** Confirm the selected revision includes
the serialized Linux deployment procedure from [PR #194](https://github.com/richard-berg/conductor/pull/194).
Keep the [Windows procedure](operations.md) in effect on Windows. Do not
start a scheduler from source to stand in for an installed release. Leave
startup settings, tasks, services, credentials and live state unchanged
during basic qualification.

## Prepare a clean Linux host

Use a disposable Linux host, VM or dedicated WSL2 distribution. Work as an
unprivileged user with a private home. Use the native Linux filesystem for
tools, sessions, temporary files, SQLite and Git. Avoid Windows drive mounts,
network shares, shared homes and links. Check case sensitivity, executable
bits, ownership, SQLite locking and space for backups, both stages, images
and fresh workers. Keep loopback private, including access from Windows.

Start in a trusted Conductor checkout at a reviewed GitHub main commit.
For WSL2, first [confirm the distribution and version](#test-wsl2-residency).
Use Bash, coreutils, util-linux, a patched Git 2.31+ at `/usr/bin/git` and
the Linux Node version pinned in [`.node-version`](../.node-version). Verify the
selected binaries and filesystem before proceeding. Git 2.31 is the
operator launcher minimum. The repository staging tests also require
`git repack --cruft` support. Connected TypeScript qualification also needs
`git archive --mtime` support, as checked below.

```bash
umask 077
id
pwd -P
findmnt -T "$HOME"
df -h "$HOME"
command -v bash node git
node -p 'process.platform + " " + process.version'
/usr/bin/git --version
bash Start-Agent.sh --help
```

Expect `linux` and the pinned version, currently `v24.21.0`. For checks
that write, use a fresh private checkout with its own unused `data/`,
private `TMPDIR` and no service credentials. Run these synthetic checks
from its root. They require no package install. Stop if any check fails.

```bash
node --test test/operator-session.test.ts test/linux-host.test.ts test/writer-admission.test.ts
node --test test/linux-state.test.ts test/linux-repositories.test.ts test/python-verification.test.ts
```

For the full [CI check](../.github/workflows/check.yml), use Corepack and
the pnpm version in [package.json](../package.json) with a private store. With
dependency access approved, run `pnpm install --frozen-lockfile --ignore-scripts`
then `pnpm check`. Record failures and skipped platform tests. A Linux
pass leaves Windows coverage outstanding.

Keep a private record per run under ignored
`data/archive/linux-qualification/RUN/` in a dedicated rehearsal checkout.
Record the tools commit, host and tool versions, commands, exit codes,
expected and observed results, unresolved holds and decisions. Keep raw
reports, hashes and logs private and back them up independently. Never
include secrets in the record. Keep work orders in `data/manifests/`.
Store backups and stages outside checkouts and service directories.

## Open two private sessions

Use the operator's Linux account with trusted shell startup files, Git
configuration and GitHub HTTPS access. Configure a credential helper for
private repositories. A client inherits the operator's environment, so
remove unrelated secrets. In **two separate terminals**, start from the
same trusted Conductor root. Run the first command in A and leave it open
while running the second in B.

```bash
# Terminal A
bash Start-Agent.sh --project conductor --mode shell
```

```bash
# Terminal B
bash Start-Agent.sh --project conductor --mode shell
```

For two Codex chats, use `--mode codex` in place of `--mode shell` in
each command with the Linux Codex CLI installed and signed in. The launcher
applies the [Fast cutoff](../AGENTS.md#codex-launches). For another project
use its [registration key](../projects/) and place its registered checkout
beside Conductor under the exact folder name, including `MondaySync` for
`monday-to-azure`. For preparation without a client, run
`bash Start-Agent.sh --prepare-only` instead. This creates a new session
and releases its lock. Use [resume](#recover-a-session) to start work.

Save each reported ID, path, branch, base and HEAD privately. In each new
shell check the following against that session's report.

```bash
pwd -P
git rev-parse --show-toplevel --git-dir
git branch --show-current
git rev-parse HEAD refs/conductor/base
git status --short
```

Expect distinct `~/.conductor-sessions/ID/PROJECT-ID` roots with their own
Git directories and `agent/ID` branches. Each clean HEAD must match its own
pinned GitHub main. Use separate dependencies, ports, volumes and temporary
files. A launcher lock coordinates clients under one UID. It cannot isolate
untrusted code. No assignment is queued. Synchronize through GitHub only,
subject to the existing publication rules. Managed sessions never deploy.

### Recover a session

Exit A normally, leaving B alone. From the trusted root set `id` to A's
32-character ID. Use the original project key. After the resumed client
exits, run the second command only when considering retirement.

```bash
bash Start-Agent.sh --project conductor --resume "$id" --mode shell
bash Start-Agent.sh --project conductor --check-retirement "$id"
```

Resume preserves edits and descendant commits and opens a new client.
Recheck ownership, base, HEAD and changes. It does not reconnect a model
conversation or refresh GitHub. Before any authorized PR update verify the
remote head against the last published SHA. If interrupted, preserve
`owner.json`, the `active` lock and all files. Check for surviving clients
and background work. Never steal a lock, reset a checkout or reuse a
partial preparation. If ownership is unclear, stop and investigate.
The [retirement check](linux-operator-sessions.md#check-before-retiring)
compares local state with GitHub and removes nothing. Verify inactivity,
publication and backups independently.

## Test WSL2 residency

Choose a clean distribution with Linux tools, a private native home and
no Conductor startup configuration. From PowerShell on Windows, record
the WSL version and confirm the distribution shows version 2.

```powershell
wsl.exe --version
wsl.exe --status
wsl.exe --list --verbose
```

Set `$Distro` to the exact distribution name and `$Operator` to your
unprivileged Linux username. Enter with
`wsl.exe --distribution $Distro --user $Operator --cd ~`. Check the init
system with `ps -p 1 -o comm=`. Where systemd is already in use, inspect
`systemctl is-system-running` and `systemctl --failed`. Investigate failures
without enabling or changing units. A running systemd unit alone does
not guarantee WSL residency.

For a manual trial, set `$Distro` again in a dedicated Windows terminal and
set `$Keeper` to an unprivileged Linux username without service secrets.
Keep this single foreground command open.

```powershell
wsl.exe --distribution $Distro --user $Keeper --cd / --exec /usr/bin/sleep infinity
```

This external client only keeps a Linux process open. It starts no
Conductor process, monitors nothing and cannot recover after logout or
reboot. Leave Task Scheduler, startup folders, WSL configuration, systemd
and service restart settings alone. Close your other clients and editors
in the trial distribution for the idle test. Keep a separate Windows
terminal for observation.

1. Use `wsl.exe --list --running` **before** entering the distribution
   again. An in-guest probe can start a stopped distribution and mask a
   failure. Record any unexpected exit and its `$LASTEXITCODE` in the
   foreground terminal.
2. While running, check `ps -C sleep -o user,pid,etime,args` and
   `cat /proc/sys/kernel/random/boot_id` inside Linux. Record process
   continuity through idle, screen lock and sleep/wake. A shared WSL kernel
   can keep its boot ID across a distribution restart. Inspect `journalctl -b`
   privately where available. Verify the actual workload separately.
3. End the trial with Ctrl+C in the foreground terminal and confirm that
   process exits. Other clients may keep WSL running. Rehearse loss of the
   client and a cold distribution start on disposable infrastructure.
   If residency fails, record the last known process, distribution status
   and logs before restarting. Avoid global WSL shutdown on a shared host.

### Full restart acceptance

Require a separately authorized **full Windows restart** for WSL2, a
host and guest restart for a VM or a host reboot for native Linux.
Reopening a shell or restarting just WSL or the service cannot pass.
Record the pre-restart state and evidence of a new host boot. On Windows,
check `wsl.exe --list --running` before any guest probe. Record whether
sign-in was required and every manual action, including restarting the
foreground command. If unattended operation is required, demonstrate it
without sign-in or manual help under a separately approved startup design.

Use the reviewed `docs/linux-release.md` in that revision for installation,
separate staging and activation approvals, and controlled recovery.
Rehearse with a disposable paused installation first. Require all of the
following after restart and again after a supervisor interruption.

- Verify the expected service UID, home, selected release, inventory,
  state binding and one scheduler. Confirm a competing scheduler is
  refused even on another port. Leave the [SQLite lease](../src/supervisor-lease.ts)
  in place. Its filename alone says nothing about ownership.
- Confirm an advancing supervisor pulse. Check the trial dashboard's
  private loopback `/state` response for the expected version, commit and
  `paused` set to true. Check `STOP`, run `node src/main.ts status` from
  the selected release and inspect the [inbox](inbox.md). Require no
  dispatch or GitHub writes. Verify queue contents, holds and receipts.
- Repeat worker isolation, cleanup and [local control checks](assignment-latency.md).
  Record observed availability and recovery times, missing evidence and
  failures. Do not infer readiness from a responsive port.

If lifetime, isolation, restart or required virtualization cannot be
demonstrated, keep Windows in place. Qualify a dedicated Linux VM with
persistent native storage and an independently managed lifecycle from
scratch. Repeat the same gates, including nested virtualization where
needed. A VM alone does not qualify the host.

## Separate the service, operator, workers and publisher

- **Operator.** Use the interactive account for private sessions and
  decisions. Keep it separate from the supervisor's OS account, writable
  queue, installation, model profiles and publisher keys. Check other
  local users and WSL forwarding before trusting a loopback endpoint.
- **Service.** Plan a dedicated non-root UID with a canonical, owned
  `HOME`, private temporary storage and `umask 077`. Check the
  [host paths](../src/host-paths.ts) and [filtered environment](../src/policy.ts).
  Tool lookup uses the Node executable directory and
  `/usr/local/bin:/usr/bin:/bin`. Verify native `git`, `gh`, `codex`,
  `pwsh` (7.4+), `tar`, Docker and the Dev Container CLI there as needed.
  Shell aliases, Windows tools and forwarded tokens cannot establish
  service readiness. Treat Docker control as privileged.
- **Offline worker.** Give each build a disposable non-root guest with
  approved local images and scoped files. Keep external networking,
  host sockets, home mounts, credentials and publisher access out.
  Only trusted host code controls containers, checks exported paths and
  verifies the candidate afresh. The builder gets only its job's
  `worker.linux_shell` tool. Reviewers receive read-only evidence.
  Inspect leftover guests by job before cleanup. Hold the job if launch
  or cleanup is uncertain.
- **Publisher.** Keep GitHub reads under the verified read identity.
  Automated writes require the [dedicated GitHub App](operations.md#dedicated-publisher)
  and short-lived repository-scoped tokens. Only the trusted publisher
  should use the App key. Never fall back to an operator token.

Under the service home, Linux uses `~/.local/share/Conductor/codex/LANE/auth.json`
for file-based Codex logins and `~/.local/share/Conductor/publisher/` for
`app.json` and `private-key.pem`. Use owned private directories (0700) and
regular single-link files (0600). Do not transfer Windows credentials or
reuse interactive logins. These paths describe the [current code](../src/host.ts).
They do not provision credentials or isolate processes sharing the UID.

Keep enrollment separate from basic host checks. If approved during the
active campaign, use a trusted paused target and run
`node src/main.ts connect-all` **without** `--resume` and
`node src/main.ts check-routes --all`. Confirm the six distinct authorized
identities, workspaces, quota windows and [spend controls](operations.md#connect-profiles).
These commands use live accounts and can write local state. Keep them out
of offline rehearsals. Linux uses the durable inbox and summaries without
Windows desktop alerts. Check Linux session readings separately from
historical Windows counters. Windows DPAPI OpenRouter collection is disabled
on Linux.

## Qualify each project

Use the [registrations](../projects/) and [adapter commands](../adapters/execution.ts)
at the reviewed revision. For each row verify the source, guidance hashes,
approved install inputs and immutable image IDs. Require a fresh offline
build, restricted export, independent verification, review and cleanup.
Record each result separately. Keep untested or failed projects paused.

| Project | Eligible source | Offline verification | Required Actions checks |
| --- | --- | --- | --- |
| [monday-to-azure](../projects/monday-to-azure.json) | Ready label | `python -m unittest`, at least 30 tests | lint, test, typecheck |
| [cantori-attendance](../projects/cantori-attendance.json) | Ready label | `python -m unittest`, at least 40 tests, synthetic data only | lint, test, typecheck |
| [beancount-household](../projects/beancount-household.json) | Ready label | `python -m pytest`, at least 150 tests, synthetic data only | lint, test, typecheck |
| [honest-onions](../projects/honest-onions.json) | Ready board item with Agent executor | [`pnpm verify --all`](../validation/typescript/README.md), full workspace and fixture evidence | typecheck, lint, test, fixtures, format, action-pins, docker |
| [tactus](../projects/tactus.json) | Ready board item with Agent executor | `pnpm verify`, changed workspace and [isolated database engine](../validation/engine/README.md) | typecheck, lint, test, format, action-pins, migrations |

Require the Python floors without skips. For Tactus prove working KVM on
the target, a disposable VM and Docker engine per worker, and both pinned
image digests for PostgreSQL and Garage. Run the [engine smoke test](../validation/engine/README.md)
and verify guest cleanup. Only the trusted launcher receives `/dev/kvm`.
Hold Tactus if any check fails. Never substitute a shared daemon.

With existing approved full `sha256:` image IDs, local Docker access and a
private temporary directory, run the [synthetic Python trial](../validation/python/README.md#native-linux-verification-trial)
on the Linux trial host.

```bash
node validation/python/linux-verification.ts "$MONDAY_IMAGE_ID" "$CANTORI_IMAGE_ID"
```

Require the intended baseline failures and candidate passes. This exercises
the verifier only. It leaves the real suites, other projects, replay and
image approval unproven.

Before checking Honest Onions or Tactus or preparing their images, verify
the archive capability in a trusted Conductor checkout. Use the service
account and the search path from [host filtering](../src/host.ts) with
the pinned `/usr/bin/node`. This checks the same timestamp used for
[image fingerprints](../src/intake.ts).

```bash
(
  set -e
  export PATH=/usr/bin:/usr/local/bin:/bin
  command -v git
  git --version
  git archive --format=tar --mtime=2000-01-01T00:00:00Z \
    --output=/dev/null HEAD -- package.json
)
```

Require exit code zero. If unsupported, provision a compatible Git before
continuing. The [test fixture fallback](reverify-host.md) is unavailable
for real approvals.

Before any connected trial, compare the canonical repository name, owner,
repository ID and Actions workflow ID with the [reviewed identity](../src/repository-identity.ts)
and project registration. Stop on redirects or mismatches. An organization
move requires its own reviewed registration, App installation and
[queue qualification](native-queue.md) before admission. Never apply the
personal Tactus route to an organization repository.

Before a connected Honest Onions trial, confirm the selected release
includes [exact registered repository matching](https://github.com/richard-berg/conductor/pull/209).
Stop if that change is absent. Never substitute a personal owner for the
registered organization.

For an authorized connected trial, use a separate trusted private checkout
with fresh disposable data and a dedicated Docker engine. Set `project`
to one key above and `repository` to its registered `OWNER/REPOSITORY`.
These [diagnostics and trials](operations.md#onboarding-a-project) read
GitHub and can write local state. Run each separately. Check for a paused
queue with board builds and delivery off before proceeding.

```bash
node src/main.ts stop
node src/main.ts status
node src/main.ts check-github
node src/main.ts check-project "$project"
```

The first project check can populate the mirror and report a missing image.
Set `sha` to the independently reviewed full main commit from the check.
If image preparation is authorized, review dependencies and recipes before
allowing network access. For Beancount Household use
`node src/main.ts prepare-image "$project" "$sha"`. The other four
registrations use [legacy recipes](../validation/build.ps1) through
`pwsh -NoProfile -File validation/build.ps1 -Project "$project" -Base "$sha"`.
Only after separate image approval, record it in the disposable queue
with `node src/main.ts approve-image "$project" "$sha"`. Recheck the
tip and eligibility before running the trial. Stop on drift.

```bash
node src/main.ts check-project "$project"
node src/main.ts onboard "$repository" --trial
```

Inspect `trial.result`, `data/runs/trial-*/tests.log` and every reported
failure. A passing export cannot clear a failed protection check. Retain
[branch rules](projects.md#branch-rules), exact reviewed heads,
[independent approval gates](operations.md#publication-decisions) and
required checks. Reverify and review changed revisions. Preserve
[managed integration](integration.md) for the three Python projects. Keep Tactus
paused if its registration or integration route differs from GitHub. Honest Onions retains its
[native queue](native-queue.md), group checks, CLA and thread resolution.

Conductor itself remains [directed](projects.md#conductor-dashboard-pilot).
Preserve `check (ubuntu-24.04)` and `check (windows-2025)`, the pinned
workflow on PRs, merge groups and main pushes, and the existing operator
publishing procedure. Keep [protected handoffs](protected-cutover.md)
and [release approvals](release-continuity.md) separate. Qualification
grants no new publication, integration, activation or rollback permission.

## Rehearse offline transfer

Start with synthetic state. For a separately authorized stopped export,
follow [state preparation](linux-state.md#prepare-the-input). Keep a
regular `STOP`, drain jobs and replays, stop all writers including automatic
relaunchers, and verify that heartbeats have aged out. A pause alone
does not stop writers. Preserve one immutable, restorable snapshot
including the database and any WAL, artifacts, `repos/` and
`work/`. Inventory archived worktrees and external evidence separately.

Screen all contents for secrets before transfer. Exclude credentials and
host configuration. Transfer privately, preserving names, bytes, modes
and empty directories. Compare against an independent source inventory.
Use an offline Linux host and trusted tools. Set `backup` to the
read-only snapshot and `run` to an existing private parent outside it.
Use canonical absolute paths without links or trailing slashes. Both
destinations must be unused. Run one step at a time.

1. [Import state](linux-state.md) and retain the successful receipt and
   `manifestSha256` through an independent trusted channel.

   ```bash
   node src/linux-state.ts import "$backup" "$run/state"
   ```

2. Set `MANIFEST_SHA256` to that original pin. Validate the sealed copy
   on Linux, including after any transfer. Never derive the expected pin
   from the received report.

   ```bash
   node src/linux-state.ts validate "$run/state" "$MANIFEST_SHA256"
   ```

3. [Stage Git evidence](linux-repositories.md) separately from the same
   snapshot. If an independently trusted `sourceSha256` exists for this
   exact inventory, append `--expect-sha256 "$SOURCE_SHA256"`.

   ```bash
   node src/linux-repositories.ts --offline-backup "$backup" --stage "$run/git"
   ```

Keep all `STOP` files. Do not combine stages, move rebuilt Git paths,
point a service at either stage or copy a supervisor binding. Treat
interruptions, missing receipts, nonzero exits and discrepancies as holds.
Repository exit 2 can leave partial evidence. Preserve it and retry only
in new destinations. Never truncate a suspect WAL or reset a dirty tree.

- Require `paused: true` and `authority: none`. Compare
  `state/linux-state.json` with independent records for WAL recovery,
  integrity, row counts and digests, receipts, pauses, freezes, pending
  requests, assignments, deliveries and merge reservations. Account for
  exclusions, Windows paths and archived manifests. Preserve every hold.
- Compare `git/repositories.json` against the backup and state in both
  directions. Match mirrors, refs, partial edits, candidate base, commit,
  tree and patch digest, job IDs, detached HEADs, saved indexes and working
  files. Investigate missing objects, untracked changes and orphan links.
- Reconcile ambiguous requests and remote effects separately against
  authorized observations of GitHub. Never replay an uncertain write.
  Where available, run the [offline comparison](https://github.com/richard-berg/conductor/pull/206)
  on the two stages using independently retained pins. Even a match leaves
  operator reconciliation outstanding.

## Roll out and recover

Keep Windows authoritative through synthetic trials, restore drills,
independent review and restart qualification. Before any switch require
the merged Linux service procedure, a tested recovery plan, separate
operator approval and a fresh reconciled stopped snapshot. Prevent every
Windows writer and automatic restart path from accessing live state or
issuing remote writes before admitting a Linux writer.

### If the switch fails

- **Before the first live Linux write**, isolate Linux and retain the
  evidence. Prove that live state is unchanged and that Linux caused no
  remote effects. The operator can then return to the original Windows
  installation while paused, check selection, state and remote outcomes,
  and decide whether to resume.
- **After a live write or if uncertain**, keep Windows stopped. Even a
  paused supervisor can write a pulse or migrate a database. Stop new
  work, preserve the latest state and logs, and reconcile receipts, jobs,
  artifacts and remote effects. Recover on Linux or rehearse an explicitly
  approved reverse migration from the latest consistent state. Never
  resume a stale Windows copy. Selecting older code cannot undo writes.

### Expand and retire

1. On the approved sole writer, verify the paused installation first.
   Admit one authorized private assignment on one qualified project with
   delivery off. Inspect verification, review, holds and recovery. Expand
   by project only after evidence review. Decide recurring dispatch, draft
   publication, readiness and merge separately under existing policy.
2. Retire the old installation only after restart, restore, isolation and
   project checks pass, outstanding work is accounted for and the operator
   approves retirement. Preserve backups, audit history and recovery tools.
   Review obsolete credentials and startup paths separately. Keep Windows
   guidance and CI until a proven replacement is explicitly approved.
