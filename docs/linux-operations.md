# Linux operations

Start with [a private operator session](#open-two-private-sessions) for development.
For a service host, qualify the projects, [prepare a fresh installation](#roll-out-and-recover)
and use the [serialized selector](linux-release.md). Keep development checkouts,
credentials and installed state separate. Never run a scheduler from source as a
substitute for an installed release.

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
node --test test/linux-release.test.ts test/python-verification.test.ts
```

For the full [CI check](../.github/workflows/check.yml), use Corepack and
the pnpm version in [package.json](../package.json) with a private store. With
dependency access approved, run `pnpm install --frozen-lockfile --ignore-scripts`
then `pnpm check`. Record failures and skipped platform tests. Require both Linux jobs on the candidate and published commit.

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
demonstrated, keep the service offline. Qualify a dedicated Linux VM with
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
- **Model client.** Run unattended Codex in its own
  [network-isolated namespace](linux-isolation.md#agent-runtime). Use a
  fresh empty home, a per-turn provider connection and at most one job tool.
  The native login and the separate plan grant stay on the trusted host.
- **Offline worker.** Give each build a disposable non-root guest with
  approved local images and scoped files. Keep external networking,
  host sockets, home mounts, credentials and publisher access out.
  Only trusted host code controls containers, checks exported paths and
  verifies the candidate afresh. The builder gets only its job's
  `worker.linux_shell` tool. Reviewers receive read-only evidence.
  Inspect leftover guests by job before cleanup. Hold the job if launch
  or cleanup is uncertain.
- **Publisher.** Keep GitHub reads under the verified read identity.
  Release verification uses a [Conductor-only read token](linux-release.md#authenticate-release-checks)
  issued by the App. A disposable trial needs only public pins and a signed
  short-lived grant.
  Automated writes require the [dedicated GitHub App](operations.md#dedicated-publisher)
  and short-lived repository-scoped tokens. Only the trusted publisher
  should use the App key. Never fall back to an operator token.

Under the service home, Linux uses `~/.local/share/Conductor/codex/LANE/auth.json`
for file-based Codex logins and `~/.local/share/Conductor/publisher/` for
public `app.json` pins. Keep private signing keys outside the service.
See [Linux identity separation](linux-isolation.md). Use owned private directories (0700) and
regular single-link files (0600). Do not transfer Windows credentials or
reuse interactive logins. These paths describe the [current code](../src/host.ts).
They do not provision credentials or isolate processes sharing the UID.

For [read-only monitoring](monitoring.md), keep STOP, intake off and delivery
off. Use the separate reader and meter-only enrollment. No worker, publisher
or desktop login is required.

Keep worker enrollment separate from basic host checks. If approved during the
active campaign, use a trusted paused target and run
`node src/main.ts connect-all` **without** `--resume` and
`node src/main.ts check-routes --all`. Confirm the six distinct authorized
identities, workspaces, quota windows and [spend controls](operations.md#connect-profiles).
These commands use live accounts and can write local state. Keep them out
of offline rehearsals. Use the durable inbox and summaries in [Chrome](#use-chrome-and-read-only-clients). Check Linux session readings separately from historical counters.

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
Preserve `check (ubuntu-24.04)` and `lifecycle (ubuntu-24.04)`, the pinned
workflow on PRs, merge groups and main pushes, and the existing operator
publishing procedure. Keep [protected handoffs](protected-cutover.md)
and [release approvals](release-continuity.md) separate. Qualification
grants no new publication, integration, activation or rollback permission.

## Use Chrome and read-only clients

The installed Linux supervisor can serve its existing dashboard over HTTPS
with client certificates. Chrome needs a trusted server certificate and the
operator's client identity. No Windows daemon, CLI, chat client or credentials
for GitHub or the model providers are needed on the desktop. Keep enrollment,
release selection and recovery on the trusted Linux host.

The existing HTTP administration listener on `127.0.0.1:43127` is still
privileged. Isolate it from other users, untrusted processes, containers
and WSL port forwarding. Never publish, proxy or tunnel that listener.
Use a dedicated host or VM if the loopback trust boundary cannot be enforced.
Expose only the authenticated port on a private address with access restricted
to approved clients. No proxy headers are used.

Without `~/.local/share/Conductor/browser` there is no HTTPS listener.
Prepare the following files in a private staging directory under the service
account. Publish the directory as `browser` before the next controlled start.
The directory must be owned by that account with mode 0700 and each file
regular, private, owned, single-link and mode 0600. Incomplete enrollment
stops startup.

- `server.pem` holds the server certificate with the exact DNS name in the
  subject alternative name and any intermediate certificates.
- `server.key` holds its matching private key. Keep the signing authority's
  key and both client keys outside the supervisor.
- `clients.pem` contains the dedicated client certificate trust chain.
- `access.json` pins the leaf certificate SHA-256 fingerprints as 64 lowercase
  hex digits without separators. The observer is optional and must be distinct.
  Use a private IPv4 bind address, a matching DNS name and an unprivileged
  port other than 43127. Replace the example values before enrollment.

```json
{
  "bind": "192.168.1.20",
  "host": "conductor.example.test",
  "port": 8443,
  "operator": "OPERATOR_CERTIFICATE_SHA256",
  "observer": "OBSERVER_CERTIFICATE_SHA256"
}
```

Verify the enrollment out of band. With STOP in place, confirm the HTTPS
page reports the selected version and commit. Confirm that unknown clients
cannot read the page, an observer cannot load the inbox and a stale control
cannot submit a write. Never bypass certificate validation. Replace pins and
restart under the normal controls for rotation. If a key is compromised block
access immediately, then replace that identity before restoring service.

An observer can only `GET /api/v1/status`. The JSON response contains protocol
version 1, version, commit, paused and aggregate job counts for queued,
running, verifying and held jobs. Counts include historical jobs. There are
no assignment details, credentials, nonces or mutation permissions. A client
with its own observer credentials can check the release as follows.

```bash
curl --fail --cacert server-ca.pem --cert observer.pem --key observer.key \
  https://conductor.example.test:8443/api/v1/status
```

## Record a fresh GitHub baseline

Use an authenticated Linux reader with read access to all registered
repositories, Actions, effective branch rules and the registered boards.
This is separate from the narrowly scoped release reader. From the selected
release, with STOP in place and intake and delivery off, save the discovery
report in a new private file outside the installation.

```bash
umask 077
report=$(mktemp "$HOME/commission.XXXXXXXX")
node src/main.ts commission-preview > "$report"
```

Inspect the entire report and compare it to the offline archive. Check
identities, tips, protections, workflow IDs, PR heads, boards and outstanding
effects. Resolve unexpected results and wait for active queue entries.
Set `reviewed` to the report's reviewed SHA-256 and run
`node src/main.ts commission-seal "$reviewed"`. The command repeats discovery,
requires the same observations and records one baseline in an empty queue.
If GitHub changes, review a new preview. Never edit a baseline in place.

Automatic issue intake in an installed service requires the baseline and a
verified issue creation time after commissioning. Old issues, even if reopened
or relabeled Ready, require an explicit **New work** preview and confirmation.
Check the archive for private restrictions before each adoption. Start with
delivery off. A baseline grants no ownership of any PR, dispatch, retry,
queue change or permission to publish.

## Roll out and recover

1. Disable the previous installation and verify no processes, relaunchers or
   outstanding writes can race the new service. Preserve its private database,
   sidecars, worktrees, Git objects, manifests, artifacts and unpublished work
   together in a verified archive. Keep it offline. Never copy an old queue,
   installation binding, approval or login into a new installation.
2. Qualify the current Linux tools and a separate candidate on disposable
   state. Follow [release selection](linux-release.md). Check the running
   version and commit on the dashboard, one writer and STOP. An empty queue
   and disabled board intake and delivery are the expected starting state.
3. Compare the initial GitHub inventory with the archive. Record uncertain
   effects and private restrictions separately. Old PRs remain under their
   existing owners. An existing Ready label alone cannot authorize a new
   attempt. Keep affected projects paused until reviewed.
4. Enroll approved identities and images separately. Try one explicitly
   authorized private assignment on one qualified project with delivery off.
   Verify the candidate, independent review, receipt and restart. Authorize
   broader intake, draft publication, readiness and integration separately.
5. Verify the next upgrade and recovery from a current Linux backup. Never
   resume an old writer after any change or uncertain effect. Reconcile the
   latest state first. Only the operator can choose rollback.

Record outcomes privately. A signed push and green CI alone never grant
permission to deploy or dispatch.
