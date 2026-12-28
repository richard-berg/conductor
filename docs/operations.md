# Operating Conductor

Use [Linux operations](linux-operations.md)
for private [operator sessions](linux-operator-sessions.md), host and WSL2
qualification, offline transfer and recovery. For Linux service installation
and deployment, require a revision that includes
[PR #194](https://github.com/richard-berg/conductor/pull/194).
The Windows login task, profile locations and release commands below apply
only to Windows.

Run commands from the repository root. Keep `data/STOP` in place during enrollment.

Use the [Conductor vocabulary](../AGENTS.md#conductor-vocabulary) to distinguish
an operator request from the assignment and candidate it concerns.

## Where work belongs

- **Product repositories** own feature requests, bugs, acceptance criteria
  and decisions that can be shared with contributors. Use the project's
  GitHub issues and link the PR. Only eligible projects support
  [automatic board intake](#automatic-board-builds).
- **Conductor Git history** holds the scheduler, tests, deployment scripts,
  [project integrations](projects.md) and reviewed host policy. This
  includes pinned instructions and validation rules. Issue text supplies
  requirements and cannot grant permissions.
- **Private operator state** lives under ignored `data/`. Put new one-off
  task lists and patch approvals in `data/manifests/`. Keep commit pins,
  path grants, patch hashes and publication decisions there. Store historical
  inputs and notes in `data/archive/`. Back up this state separately.
  The queue and run records show what actually happened.

The root JSON files configure dependencies and scripts (`package.json`),
TypeScript (`tsconfig.json`) and the model response contract
(`result.schema.json`).

## Current execution decision

Optimize for elapsed time to reviewed, maintainable changes. Use native Codex first.
Conductor routes whole jobs to explicitly enrolled native Codex profiles. Each has
its own login directory under `%LOCALAPPDATA%\Conductor\codex`. Only the trusted
operator should have access to these directories. Codex stores its own credentials.
Conductor stores a hash of email and workspace display name, which can change or
collide. The router covers Conductor jobs only. It never redirects desktop or Pi
sessions or moves a turn to another identity.

Every model job requests `--service-tier fast` through December 31, 2026
(Eastern time). Starting January 1, 2027, new jobs use the default tier.
The job's `usage.json` records the requested tier. Business Fast consumes
allowance at the [Standard rate during the promotion](https://help.openai.com/en/articles/12003714-chatgpt-business-models-and-limits).

### Connect profiles

From an interactive PowerShell in this directory, run
`node src/main.ts connect-all --resume` for all six profiles. The command
pauses dispatch, skips active verified profiles and opens one sign-in at a
time. Check the email, workspace and usage windows displayed locally. Type
the suggested slot name to confirm, `retry` for a different sign-in or Enter
to stop. Repeat the command to continue an interrupted enrollment. Omit
`--resume` to keep dispatch paused even when all six pass.

The wizard can pair a first-time sign-in with an open slot of the matching
tier. The logical slot can differ from its login directory. Conductor records
that mapping in SQLite and leaves the login in place. Existing native bindings
and disabled slots cannot be remapped. Back up the database securely.

1. Confirm the workspace permits unattended project work under each identity.
   Keep credentials with their authorized owner. Do not aggregate seats to evade
   usage limits. Confirm that spending from workspace credits is blocked for each
   member. Conductor relies on the workspace to enforce this limit.
2. For just one slot, stop dispatch and use `node src/main.ts connect premium-1`
   in an interactive PowerShell. Check
   the selected workspace during Codex sign-in. Confirm the lane locally. The
   enrollment accepts a weekly window for Premium or both weekly and five-hour
   windows for Standard. Use additional authorized lanes as needed. Each identity
   must be unique.
   `standard-1` follows the workspace of `premium-1` and `premium-3`.
   `standard-2` follows the workspace of `premium-2` and `premium-4`.
3. Run `node src/main.ts check-routes --all` for live checks without a model
   turn. It returns a failure if fewer than six logins verify. The ready
   count includes every idle, verified profile with quota in all windows.
   The `home` column identifies the actual profile directory under
   `%LOCALAPPDATA%\Conductor\codex`. Status displays cached readings.
   Scheduling requires an enabled native
   profile and never falls back to the desktop. Use
   `node src/main.ts disable premium-1` while stopped to withdraw a profile
   from dispatch. This leaves its Codex session intact.
   To sign out, run `codex logout` in a separate terminal with `CODEX_HOME` set to
   that profile's actual home directory, then close that terminal.
4. With explicit operator approval, `node src/main.ts once LANE JOB` authorizes
   only that queued job while keeping the timer paused. A new stop cancels
   pending dispatch. Running turns finish. Use `resume` only for recurring work.

### Validate the six routes

After enrollment, run `node src/main.ts check-routes --all` for usage and
identity checks. To exercise actual model access, run
`node validation/routes.ts --live` with the scheduler active and the queue
empty. This consumes included usage. An in-memory queue assigns six unique
test markers in pairs, each profile at most once. The test checks the
returned markers and rechecks identities and usage after each turn. It uses
no product files, holds no product locks and stops if it sees pending work.
The results are local under `data/route-check-*`. A deferred profile means
the model check is incomplete. Wait for fresh capacity before testing again.

### Continuous dispatch

Open [Throughput & queueing](http://127.0.0.1:43127/) for the active version,
running jobs, queue and throughput. [Project status](http://127.0.0.1:43127/projects)
has per-project pause switches, plans, decisions, pull requests and the
operator inbox. Keep the loopback port private. Anyone using this Windows account
can control dispatch. Read `node src/main.ts status` for the service pulse.
Use `node src/main.ts stop` to stop new work and `node src/main.ts resume`
to resume after a capacity check. A pause lets active jobs finish.

Choose a rolling window of 1h, 5h, 24h, 7d or 30d at the top of any page.
The selection follows dashboard links and is saved in bookmarks. Live tables
show current readings regardless of the window. Tables marked **Window + open**
or **Window + live** also keep outstanding work visible.

[Token activity](http://127.0.0.1:43127/activity) shows subscription
headroom and token usage. The provider sets each subscription's quota periods.
Select a bar in the token chart to inspect the runs
in that interval. A run is a Conductor job, one model in a local Codex, Claude Code
or Pi session, or an unmatched OpenRouter request. Usage is raw token volume, including cached
input.

- Conductor reads each job's local usage report after Codex exits, falling
  back to queue totals. Historical totals have no inferred breakdown.
- Every five minutes the supervisor runs `node src/main.ts sessions` in a
  separate process. It scans Windows Claude Code and Pi session directories
  and their persistent Tactus and Honest Onions devcontainer volumes. The
  Docker reader uses the locally pinned Node 24 image with networking off
  and read-only mounts of the session subdirectories. Failed checks retain
  the last readings and display a warning. The global stop pauses collection.
- The same scan reads Codex TUI and desktop rollouts under
  `~/.codex/sessions` and `~/.codex/archived_sessions` on Windows. Filter
  by harness to separate these from Conductor jobs. The label follows the
  recorded client, which may stay the same when another client resumes a
  thread. Repeated cumulative readings count once. Conductor uses
  `codex exec` with separate profiles, so local imports exclude exec sessions.
  Regular ChatGPT chats without local Codex counters and activity on other
  devices are outside this feed. Subscription readings remain separate.
- Only usage metadata and hashed identifiers are kept in
  `data/session-usage.json`. Unknown Windows projects are grouped under
  Other local. Pi's OpenRouter provider and DeepSeek model describe the same
  response. Local collection requires no provider credentials.
- With a read-only management key, the supervisor runs `node src/main.ts openrouter`
  every five minutes. A separate PowerShell process queries the
  [OpenRouter Analytics API](https://openrouter.ai/blog/announcements/activity-dashboard/).
  The cache at `data/openrouter-usage.json` contains hashed generation IDs
  and usage metadata. A matching Pi response keeps its local attribution
  and uses the provider's counters. Workspace only means no local response
  matched. This includes other clients and may include off-host requests.
  Select **All workspace requests** to isolate those reported by OpenRouter.
  The workspace panel covers the selected time window before other filters.
  The 30-day view shows discrepancies from a daily summary check separately.
  Failed refreshes retain the last verified report and display a warning.

To enable workspace reporting with a read-only OpenRouter management key,
run `pwsh -NoProfile -File .\Save-OpenRouterKey.ps1` as the Windows user
running Conductor. Paste the key at the masked prompt. The script uses
Windows DPAPI and writes `%LOCALAPPDATA%\Conductor\secrets\openrouter-readonly.dpapi`.
Use `-Replace` for rotation. The next scheduled check picks up the key.
Removing the encrypted key disables workspace queries and hides cached
workspace data. The global stop pauses refreshes.

Windows starts [the windowless launcher](../launch.pyw) at login and retries
each minute if it exits. Keep the computer awake and the operator logged in.
The campaign ends at midnight Eastern on February 23, 2027. The supervisor
checks dispatch every three seconds, CI every 45 seconds, reconciliation
every minute, intake every three minutes and planning every five minutes.
Identical board decisions increase each project's polling delay from three to
six, twelve and finally fifteen minutes. A change or read error resets it.
The dashboard displays the most recent decisions and the current delay.
These are minimum intervals. Slow work can extend them.

For an operator chat, run `./Start-Agent.ps1` for Conductor or
`./Start-Agent.ps1 -Project tactus` for a managed repository. Use the
project name from `projects/`. The launcher checks the GitHub origin, pins
main, creates a unique sibling worktree and starts Codex there with
workspace writes scoped to that tree. Add `-PrepareOnly` to print the path
without starting a chat. Keep one owner per tree, including after a resume.
Retire only your own clean, inactive worktree after publication. Existing
chats, custom launchers and local overrides must follow the same rules.

Use PowerShell 7.4+ and `fnm use` for Node 24.21.0. Run `pnpm check` and
commit verified changes in a private worktree. Until Conductor itself is
managed, fast-forward GitHub main with an ordinary push. Never force an
update. Fetch and reverify if main advances. Use a clean worktree at the
published SHA to run `./deploy.ps1`. The script takes an exclusive release
lock, archives the GitHub main commit, adds only hash-pinned local guides,
runs checks and rechecks GitHub main immediately before activation. Release
tests and the dashboard smoke check use a temporary copy of the inventoried
files with private data, home and temporary directories. A paused supervisor
can stay paused during validation. The separate SQLite integrity check opens
the configured database read-only. These checks still run under the operator's
account, so only run reviewed code.

For isolated validation, use a separate clean, independently trusted tools
worktree and `./deploy.ps1 -ApprovedCommit SHA -ImageId sha256:DIGEST -StageOnly`.
Follow the [independent approval and drain procedure](release-continuity.md)
before staging or selecting an isolated release. The operator approves the
exact tools revision, current main commit, immutable image, workflow attempt
and permitted action outside the candidate. Keep the candidate commit
available in the trusted repository's object database. The exporter compares verification inputs with raw Git
blobs at the tools commit. Checkout line endings do not affect this check.
Changed inputs require separate review. The ordinary operator deployment
path still executes checkout-controlled validation on the host. Routine
qualification is read-only and grants no integration or release permission.

A busy lock or stale SHA leaves the selected release unchanged. Verify the
selected version against the dashboard at `http://127.0.0.1:43127/state`.
Allow a supervisor tick and launcher startup for the switch. The first
upgrade from an older supervisor still waits for its children to exit.
Before rolling back to a version without `src/scheduler.ts`, pause and
let all children finish. Older releases lack cross-release command locks.
`./deploy.ps1 -StageOnly` validates without activation. Only the operator
should run `./deploy.ps1 -Rollback VERSION` to select a prior checked release.
Rollback preserves SQLite, artifacts, jobs and remote changes. The launcher
checks release file hashes under `%LOCALAPPDATA%\Conductor`.
Keep the launcher, version pointer and state writable only by trusted users.
The development checkout and each release share the original `data` directory
so registered worktrees and queue state stay valid. Run operational commands
from the selected release directory during development. On a fresh installation
only, bootstrap the windowless legacy task with `./register.ps1` while paused
and migrate it with `./deploy.ps1 -Install` once idle.

### Which code can open the queue for writing

The first selection using this guard records the installation directory in
`data/supervisor-home.txt` after validation and before replacing `current.txt`.
Staging alone leaves the binding untouched. Later selections and rollbacks
must agree with it. Keep it with the state backup. An interruption can leave
the binding in place before the first pointer exists. Inspect both files and
retry through the serialized selector. Never remove the binding to recover.

For bound state, run legacy controls such as `stop`, `resume`, `reverify JOB`
and `migrate-recovery` from the selected release. The CLI, supervisor, its
children and the live route diagnostic check admission before a writable
SQLite open. The selected directory, inventoried manifest, clean source pin
and configured state must agree. A refusal leaves the command unexecuted.
Check the pointer and installation before retrying. When selection changes,
the old scheduler stops dispatch, closes dashboard connections and releases
its queue handle on its next tick. The launcher then checks and starts the
selected release, including when paused. During the brief restart use the
selected CLI for pause. Dashboard and inbox tabs reload on the next poll
if the new server refuses their old token. This never retries a write.

The previous scheduler keeps only its child watchdogs and command locks
until those children exit. Running and verifying jobs still count against
capacity. Each background command such as integration holds a separate
SQLite write lock in `data/supervisor-<key>.sqlite` while it runs. These
files can remain after exit. Do not delete them during operation.

On Linux each scheduled command starts in a private process group. Selection
handoff leaves that group running under its original watchdog. At the time
limit the scheduler checks the leader's parent, group, session and start time
in procfs. It sends one group SIGKILL while it still owns the leader. This
also stops descendants that ignore SIGTERM. If the original identity can
no longer be verified, the scheduler sends no signal. If procfs was unavailable
at launch or the group signal fails, it uses only the direct child handle.
After the leader closes, the scheduler allows up to two seconds for the
signaled group to disappear before releasing the command lock. An unconfirmed
exit produces a notice if the scheduler is still selected. Unreaped zombies
can keep a group visible. Check for remaining processes, especially if procfs
is unavailable or a process is stuck in kernel I/O. Independently detached
processes and Docker resources need separate inspection and cleanup.

`status`, `report`, `review-history`, `inbox` without acknowledgement and
`main-health` without polling can inspect a compatible local queue read-only.
`decision` still uses the running dashboard. Private worktrees have their own
data by default. An unbound development queue can still start from scratch.

This guard covers new writable opens by participating code. It cannot revoke
open handles, make pointer replacement atomic with SQLite open, protect an
unbound installation, or constrain older binaries and other programs running
as the operator. Before live request cutover, drain and inventory direct
writers including fallback tasks and rollback versions, isolate the state
under a supervisor-only OS identity, route legacy controls through authenticated
requests and prove interruption and reconciliation on a disposable copy.
Keep installed Reverify requests disabled pending separate qualification.

### Recovering an interrupted release selection

If deployment stops, record the contents of `current.txt` and inspect the
selected release's `release.json` and inventory. The release lock is held by
an open file handle. The presence of `deploy.lock` alone does not indicate
an active deployment. Leave the lock and pointer alone. A staged directory
or `pointer-*.tmp` file does not establish which version was selected.

Before pointer replacement the prior selection remains in effect. A new
selection writes `pending-VERSION.json` after the final checks and closes
it before replacing the pointer. Only a matching `current.txt` proves that
an interrupted selection crossed that boundary. The next serialized
activation or rollback finishes that receipt as `selected-VERSION.json`
before changing the pointer again. Stage-only inspection leaves it intact.
A pending receipt for any other version grants no rollback permission.
Never rename receipts, edit the pointer or synthesize missing evidence.

**Operator recovery without a running supervisor**

1. Inspect `%LOCALAPPDATA%\Conductor\current.txt`, the selected directory
   under `releases`, its manifest, inventory and selection receipt. Check
   `data/supervisor-home.txt` against the installation and inspect the
   Windows scheduled task and surviving children. Keep dispatch paused
   and let active writers drain. Preserve private state and evidence.
2. From a clean trusted tools worktree, use
   `./deploy.ps1 -Rollback VERSION -StageOnly` to validate a previously
   selected compatible version, including the current version after an
   interrupted handoff. Only the operator may run
   `./deploy.ps1 -Rollback VERSION` to select it and request launcher startup.
   For a fresh deployment, recheck current main and repeat the authorized
   deployment procedure. A version with a selection field and no valid
   receipt from either supported location requires investigation.
3. Check the scheduled task and `http://127.0.0.1:43127/state?minutes=60`.
   Confirm the selected version, exact manifest commit and `readOnly: false`.
   For a legacy dashboard lacking a commit, verify the SHA manually.
   A timeout or mismatch leaves handoff unconfirmed. Inspect the pointer
   again before acting. Never replay jobs or integrations to recover startup.

**State compatibility**

Activation and rollback retain the same state directory, SQLite queue,
job and assignment records, artifacts, publication evidence and installation
binding. Neither operation reverses migrations or external writes. Before
switching versions, review schema and artifact changes in both directions.
Check the proposed version against a protected disposable copy of a consistent
state backup, including pending work, holds and uncertain integrations.
SQLite integrity alone cannot establish compatibility. Drain all writers
before a switch to older locking behavior. If compatibility is uncertain,
keep dispatch paused and investigate a compatible release. Restoring an old
queue can lose newer work or duplicate remote effects and requires separate
operator reconciliation.

Run `node --test test/release-selection.test.ts test/release-check.test.ts test/release-isolation.test.ts test/release-policy.test.ts`
with PowerShell 7.4+ for the disposable checks. The selection test uses
local Git repositories, synthetic release files and a private queue. It
exercises the deployment lock, both main checks, inventory and validation,
stage-only mode, interruption on either side of pointer replacement and
operator rollback. It compares job and integration rows and counts simulated
launcher handoffs. Linux workers without PowerShell skip the selection test.

See [release continuity](release-continuity.md) for the disposable
qualification boundaries and remaining operator checks for
[#22](https://github.com/richard-berg/conductor/issues/22). No test grants
cutover, integration or release authority.

### Onboarding a project

Run discovery from the Conductor source checkout. Replace `example` with
the repository key. The current GitHub integration uses `richard-berg`.

```powershell
.\conductor.ps1 onboard richard-berg/example --preview
.\conductor.ps1 onboard richard-berg/example
```

Preview reads GitHub and caches Git objects locally. The second command
creates [`projects/example.json`](../projects/) with Managed autonomy,
`mode: observe` and `automaticDelivery: false`. Repeating the command
checks an existing registration without overwriting it. Observation allows
board snapshots. The scheduler and dashboard cannot start work for an
observer. No discovery command installs dependencies or changes GitHub.

Review the default branch, board (zero uses the Ready label), check names,
guide contents and hashes, test command, test floor and dependency inputs.
The [adapter guide](projects.md#standard-adapters) describes supported
layouts. Before enabling publication, pin the repository ID and Actions
workflow ID in [repository-identity.ts](../src/repository-identity.ts).
Verify both against GitHub and run `check-github` before the first delivery.
Use the full reviewed commit ID printed by discovery.

```powershell
$sha = '<reviewed 40-character SHA>'
.\conductor.ps1 prepare-image example $sha
```

Image preparation can access the network. Inspect the result before
recording its approval. Then run the local trial.

```powershell
.\conductor.ps1 approve-image example $sha
.\conductor.ps1 onboard richard-berg/example --trial
.\conductor.ps1 check-project example
```

The trial uses the verified branch tip and an approved image. It writes a
temporary Markdown file inside an offline worker, exports it, runs a fresh
verification and reconstructs the review patch and candidate. It removes
the trial worktree and retains evidence under `data/runs/trial-*`. It makes
no model calls, queues no jobs and publishes nothing. A passing trial can
still report unresolved GitHub protections. Check those separately.

To start local work, review the registration, set `mode` to `active`,
commit it and run `./deploy.ps1`. Keep delivery off through a real local
build and independent review. Enabling `automaticDelivery` is a separate
decision requiring named checks and the usual publication safeguards.
Use `.\conductor.ps1 check-project` to inspect all registered projects.

### Project autonomy

Set `autonomy` in the [project registration](../projects/). Each project's dashboard
button shows the current level. The separate `observe` mode prevents all
dispatch. The delivery switch and project publication settings apply at
every level.

| Level | Work Conductor may initiate |
| --- | --- |
| `directed` | Explicit operator assignments, including goals and their required reviews and repairs |
| `managed` (default) | Directed work, approved issues and roadmap goals, including required tests, reviews and repairs |
| `autonomous` | Managed work and new capabilities within a required operator-written `productGoal` |

An autonomous planner can propose a public issue for an improvement. After
verification and independent review the publisher opens the issue, records
its number and links the PR. Changing the product goal stops publication of
prior initiatives. No current project opts into this level.

### Maintenance consent

The optional `maintenance` field in each project registration defaults to
`off`, including registrations created before the switch. The registry
rejects unknown values. Observation mode forces the effective level to
`off`. Directed projects also stay off except for Conductor's explicit
`report` opt-in described below. Project pauses and the global stop still
apply. The dashboard shows maintenance alongside autonomy and automatic delivery.

| Setting | Background discovery | Unsolicited fixes |
| --- | --- | --- |
| `off` | Disabled | Disabled |
| `report` | Enabled | Requires independent approval |
| `automatic` | Enabled | Requires a confirmed issue and existing safeguards |

**Filing and approval**
Workers report unrelated defects in the separate `incidental` field without
expanding their scope. For active product repositories, supported incidental
findings can be filed in every mode, independently of code delivery. The
supervisor needs Issues write permission on the dedicated GitHub App. It
requests an issue-only token, checks existing issues, pull requests and
local assignments, then records `filing` before writing. A lost response
allows only reconciliation against the App's exact issue title and body.
Inspect an unresolved filing in GitHub before intervention. No Ready label
or board assignment is added.

**Directed Conductor reporting**

Conductor can run a fixed read-only scan of pinned source and tests on
spare capacity. It excludes private pilot briefs and review history.
Only a completed scan can supply public findings for the supervisor's
repository. The host rechecks the current opt-in before filing. The
dashboard pilot still requires an explicit assignment. Neither a filing
nor a Ready label authorizes a Conductor build.

**Managed and autonomous projects**

In `automatic`, a confirmed, unchanged App issue can start a maintenance
build when intake is enabled, dependencies are closed, no conflicting PR
exists and the project passes normal validation. To approve an App issue as
ordinary work in any mode, apply the Ready label personally. On projects
with a board also set Ready and Agent. Conductor checks who applied the
current label and rechecks authorization before work and delivery. Extra
labels, edits and incomplete evidence stop this path. An untouched queued
build can gain approved priority without a duplicate assignment. Prior
execution and explicit holds require separate reconciliation.

Record project choices in [#26](https://github.com/richard-berg/conductor/issues/26).
Leave unanswered registrations unset.

Approved board work, explicit goals and their verification, review and
repair continue with maintenance off. Autonomous projects can still plan new
capabilities within the written product goal. `automaticDelivery` controls
publication and merge eligibility separately. Changing it grants no scan
permission.

On recovery, queued scans, retries and pending deliveries outside policy
go on hold. The supervisor preserves prior artifacts, PRs, review evidence
and existing holds. Active turns and uncertain remote writes retain their
normal completion or recovery path. Legacy unsolicited builds lack confirmed
issue evidence and stay held even after a later opt-in.

Run `node src/maintenance-rollout.ts` in the proposed release worktree.
Compare its validated matrix with #26. Pending means there is no recorded
configuration choice. Confirm each explicit setting against the operator's
decision and review the registration diff. Verify that Conductor stays
directed even when reporting and automatic delivery are enabled.

After an authorized deployment, run
`node src/maintenance-rollout.ts --live (git rev-parse HEAD)` in the clean
published worktree. This read-only check compares the selected release,
its source commit and the local dashboard's version and project fields.
A missing field, duplicate project or changed board fails verification.
Record the result on #26 alongside the rendered Project status check,
backlog progress and reconciliation of queued maintenance. The policy
comparison alone cannot prove that workers made progress.

### Evaluating maintenance

Each proposal names affected users, the intended workflow and audience,
a governing contract, observed behavior, a concrete failure path, the gain
and anything users would lose. Unsupported suggestions and changes to required
diagnostics stay in the private plan history with a reason. An unresolved
tradeoff generates one local notice with alternatives and a recommendation.
The project, behavior identifier and audience distinguish repeat proposals
across restarts. Sensitive proposals require private review. A supported
regression can proceed to issue confirmation. Explicit assignments continue
through normal intake independently of this assessment.

### Planning and feedback

Open [Project status](http://127.0.0.1:43127/projects) or read
`data/morning.md` for decisions and results. The supervisor writes a rolling
24-hour report every five minutes. `node src/main.ts report` prints current
JSON. Active or queued time samples one minute at a time while the supervisor
is enabled. The reserve counts queued builds excluding paused projects and
known image waits. With impact scheduling enabled, it also excludes held or
frozen deliveries and builds restricted by the dispatcher's issue checks.
A queued item can still wait for a lane or a conflicting change. After 15 minutes without execution, the inbox gets one alert per idle
period. Detailed history remains available with `node src/main.ts inbox all`.

**Building now** shows the assignment, role, profile, elapsed time and
pinned commit for active work, including offline verification. **Up next**
shows eligible jobs first, then waiting jobs with their current constraints.
It uses dispatch order and cached readings. Every claim rechecks live
capacity, conflicts and image availability. Repository names, boards,
issue and PR references and commit hashes open GitHub in a new tab.
Historical maintenance without an issue links to its cited source line. Expand **Work details** to read the acceptance criteria and see
the file list. The **Pull requests** table shows only numbered PRs.
**Changes without a recorded PR** shows local work, review and publication
status. **Execution** links each job to its issue and PR when known.

On **Throughput & queueing**, **Worker profiles** stays below both job
lists as jobs start and finish. It shows each profile's name and current
status on every refresh, or a message when no profiles are configured.

Select the **i** beside a table title to see what it measures
and how to use it. Each table filters and sorts all matching rows before
showing ten per page. Search with space-separated terms, click a column
again to reverse order, or use Reset to restore the original view.
Live refreshes preserve the current view.

The browser reads local state every five seconds. Two windowless checks run
once a minute while the supervisor is enabled, even with an empty queue.

- `node src/main.ts meters` probes enabled native profiles using the account
  and usage APIs. It skips successful readings less than 45 seconds old.
  The dashboard labels readings older than two minutes as stale and keeps
  the last verified timestamp on errors. Each dispatch still probes afresh.
- `node src/main.ts handoffs` reads GitHub for held PRs outside paused
  projects. A manual approval request resolves when GitHub confirms a merge
  or closure of the reviewed head on the expected branch, repository and
  author. The check accepts edits to the description and movement on main.
  It never publishes or merges. A changed head stays with the operator
  unless GitHub confirms a merge on that PR with both repository IDs
  pinned. Conductor then marks the original delivery superseded and records
  the external head, merge commit and time separately. It gives neither
  head credit for a verified delivery. A freeze or pending integration
  prevents supersession.

  Supersession retires obsolete requests for the same delivery and PR,
  including requests from earlier recorded revisions when a repair
  published a new head. The original notices, reviews and receipts remain
  in history. Unrelated alerts and unresolved safety holds stay visible.
  For an uncertain write, check the reviews and comments on the revision
  identified in the investigation. Check across revisions if the head is
  uncertain. Match the publisher and expected content in GitHub.
  Keep the marker until the evidence or an explicit operator decision
  resolves it. Do not repeat the write. Closed requests are checked every
  15 minutes for seven days in case they reopen. An open PR returns to
  manual review.

The global stop switch pauses both checks. The delivery switch controls
publication separately from observation.

With board intake enabled, [background discovery](../src/reserve.ts)
requires maintenance consent or an autonomous product goal. Approved
issues have priority. When fewer than 75% of the target builds
are queued, a planner can refill projects that have at most one queued build,
even while a build runs. Each project can refill to four queued builds. The target is four builds per participating project, capped at 16.
The planner reads the pinned repository, current board and recent outcomes.
It must cite a tracked file and line and explain an observable result.
The host rejects dependencies and unresolved decisions, deduplicates
titles and source revisions, and keeps maintenance findings separate from builds.
After a round queues useful work, the next round can start an hour after
the previous start. Empty or unsuccessful rounds keep the four-hour backoff.
A planner sees recent and in-flight assignments to avoid duplicating them.

For new product work the objective defines the scope. Builders may follow
dependencies across files, update existing tests without weakening them,
and prepare isolated proposals for protected changes. Each repair gets
fresh verification and independent review. Open-ended builds serialize
while another build for that project is running or verifying.

For Honest Onions board work, name each existing test file to change by its
full repository path in the issue body. The host checks the golden-file notice
against the pinned requirements and actual changes during verification and
review. Only modifications to named `.test.ts` or `.test.tsx` files qualify.
Fixture data, reference data and unexpected golden changes still stop the job.
All seven checks and independent review remain required.

The original queue entry and reports survive a pre-launch infrastructure
failure. Eligible builds retry twice with fresh checkout IDs and increasing
delays. A blocked model can leave a commit under `refs/conductor/partial/JOB` for inspection. Candidate commits live under `refs/conductor/builds/JOB` in each bare project repository. SQLite binds verification and review to the exact diff from the pinned parent. No local diff files are required.
Publication and recovery accept only verified evidence. For a legacy hold
before checkout, `node src/main.ts resume-unstarted JOB` requires an eligible
reason, no worktree or run artifacts and unchanged scope and install inputs.


Projects with maintenance enabled can receive change-triggered audits and
a read-only strategy report roughly daily. Reports stay local
in `data/runs/<id>/result.md`. Use `node src/main.ts strategize PROJECT` for
an early retry. An explicit `node src/main.ts goal FILE.json` authorizes a
planner to queue up to eight independent builds. Specify a unique lowercase
`id`, a registered `project`, a precise `objective` and
an integer `limit` from 1 to 8. The optional boolean `publish` defaults to false.
This example permits one local test task.

```json
{
  "id": "stage-order-coverage",
  "project": "tactus",
  "objective": "Cover deterministic synthetic stage ordering using public behavior and synthetic fixtures.",
  "limit": 1
}
```

Omit `paths` for a new objective. Supplying a file list selects the older
restricted workflow and confines each step to the named files.

Record total human minutes and escaped defects after a merge with
`node src/main.ts outcome MERGED_ROOT MINUTES DEFECT_COUNT [REGRESSION_COUNT]`.
The optional final count is the subset of those defects that broke previously
working behavior. Omit it when unknown. Repeating the command replaces
the observation. The dashboard shows the sample count. Compare observed
interventions, engineering waits, recoveries and defect coverage in the
[seven-day offline report](objective-report.md#rolling-seven-day-autonomy-report).

### Directed dashboard pilot

See the [isolated pilot qualification](pilot-cutover.md) for the recovery,
review and publication boundaries exercised before cutover.

The [protected operator procedure](protected-cutover.md) covers the separately
qualified readiness and squash handoffs, including emergency recovery. It
leaves the current publishing exception and all draft grants unchanged.

Use the selected release for a fresh, operator-authorized dashboard draft.
Run `node src/main.ts dashboard-draft ISSUE MAIN_SHA ISSUE_SHA256 --preview`
with the GitHub main commit and SHA-256 of the trimmed UTF-8 issue body
after removing carriage returns. Inspect scope and the publisher. Repeat
with `--draft-ci` only when the operator authorizes the new assignment,
one draft with CI and at most one correction on that draft. GitHub
protections, the publisher App, delivery and a reviewed image are required.
The cycle verifies against that base before opening the draft and starts
independent review after confirming the revision. Inspect a changed base,
issue, disputed write or feedback before proceeding. Readiness, merge and
release remain separate. A previous completed private run stays private.

Use the active release for pilot requests. A private source worktree has
its own queue. Review the [image and trial](projects.md#conductor-dashboard-pilot)
first. From the selected release, run `node src/main.ts check-project conductor`
to initialize its mirror, then prepare and approve the reviewed image there
at the same verified main SHA. Image approval in a disposable trial does
not transfer to the live queue.

- For an operator chat, request the dashboard pilot for an issue. Run
  `node src/main.ts pilot 7` for issue 7.
- For a scheduled operator assignment, invoke the same command with
  `--scheduled` and an explicit issue number.
- Use **New work** to preview a private pilot from its GitHub issue URL.
  Historical pilot comments are local audit evidence only.

Each route uses one durable assignment per issue. Repeating the command
returns its latest status, including holds and repairs. Observe progress
in **Execution** and **Changes without a recorded PR**. An open, unassigned
operator issue and verified main are required. The host pins the body and
base. Changes require reassessment. A label or board placement alone
cannot commission work.

By default the host exports only `src/dashboard.html`, `src/dashboard-help.js`
and a new `test/dashboard-issue-N.test.ts` for issue N. For a table change
the operator can run `node src/main.ts pilot N --tables` on first assignment.
This also permits edits to `src/issues.js`, `src/table-tools.js` and the
existing `test/dashboard-issue-7.test.ts`. Only the new issue test can be
created. Comments, schedules and retries cannot expand the grant.
Keep access controls and
live operations outside this scope. The supervisor verifies the candidate
offline and schedules architecture, security and final review. Inspect
the exact reviewed digest, run browser checks separately and keep the
result local until the operator authorizes publication. Pilot code cannot
publish, merge or select a release. The operator publishing procedure
continues to apply until cutover.

If an operator pilot fails during its initial `validation/save.ps1` export,
inspect the failure and the exact new main before requesting a fresh build.
Run `node src/main.ts pilot N --retry-export FULL_MAIN_SHA` once from the
active release. This explicitly reauthorizes the same issue body and file
scope on the reviewed tip. The old attempt stays held. No partial export is
reused. A changed issue, another attempt, existing delivery, recorded export
or unresolved restriction blocks this route. Never use it for a review hold.

### Operator-approved work

Use a private JSON array of [tasks](../src/policy.ts) for a reviewed batch.
Keep recovery grants in a separate file. Treat archived files as records
of prior decisions. Recheck the base, scope and authority for new work.

To admit a reviewed batch run `node src/main.ts add FILE --reviewed-manifest`
from the active release, with an absolute path to the file. Every entry must be
a build with `manual: true`. Each is pinned to a project, base and paths.
For a new TypeScript or infrastructure file include it in both `paths` and
`create`. Changing an existing file requires that file to be present at the pin.
Use `publish: true` only to request an eligible PR with mandatory human merge.
Default output is local. Changes to CI, dependency manifests, deployment,
infrastructure and existing TypeScript tests in these legacy manifests stay local.

Run `node src/main.ts recover-patches FILE` to validate historical approvals,
consolidation and SHA-256 digests. Add `--deliver` to schedule fresh verification
and independent approval before publication. This grants delivery only for the
listed artifacts. A consolidated entry points to the replacement in the same
batch. Repeating the identical batch skips previously registered grants.
Resolving overlapping candidates requires reviewing their intent, even when
each applies independently. The private `reconcile` command remains local.

A specialist can request a concrete correction in the assigned scope. The host
waits for all checks and combines findings into a repair. An operator veto,
failed challenge, incomplete evidence or exhausted budget holds the work.
A correction gets new checks, specialists and a fresh general review.

After inspecting an unpublished issue held for specialist corrections at
the two-repair limit, an operator can explicitly authorize one more repair
with `node src/main.ts authorize-repair BUILD_ID PATCH_SHA256 --effort max`.
Use the current held build and its full verified patch digest. Conductor
rechecks eligibility, reconciles any base change, and loads the verified
files into the isolated worker. GPT-6.3-Astra uses Max effort for that
delivery's remaining conflict resolution and extra correction. Specialist
and final reviews continue at `xhigh` effort. This
one-time grant cannot reopen a veto, failed challenge or published PR.
The normal verification, review and delivery checks still apply.

### Publication decisions

| Verified change | Publication and merge |
| --- | --- |
| Routine features, fixes, tests and refactors | Automatic PR and squash merge after independent low-risk approval and protected CI |
| Changes to authentication, permissions, data exposure, retention, migrations, external writes or reviewer escalation | PR with mandatory human merge |
| Eligible verification tooling, issue templates, package metadata, qualifying Python patch updates and verified pnpm dev minimums | Local until host screening, independent security and architecture review and final low-risk approval on the exact candidate, then protected CI |
| Workflow privileges, deployments, other installation inputs or governance proposals | Local pending review of CI effects, then an explicitly approved PR and human merge |
| Live operations, spending, real credentials, production data, destructive changes or unresolved decisions | Stop and request an operator decision |

Review the effect of a change. Updating an authentication test or fixing
date formatting inside an authentication module does not change access
policy. A new permission in an unrelated module still requires a decision.
Ordinary changes to dependencies, documentation and tests can be proposed
within the assignment. Changes to installation sources or hooks stay local.
The routine installation path covers same-package patch upgrades on plain,
exact Python requirement lines and package description or homepage edits.
In Tactus and Honest Onions it also covers a private workspace raising one
root dev dependency's patch minimum to its existing locked version. The
host reads the sealed Git objects. It requires the same caret or tilde
range within a nonzero major and the same minor, an exact integrity-pinned
resolution and only the two matching specifier edits in package.json and
pnpm-lock.yaml. Unsupported pnpm layouts and mixed changes stay local.
This removes the separate CI approval only after the usual offline reviews.
Existing holds, vetoes and protected CI still apply.
Retain meaningful test coverage and check any change to expected behavior.

A first-line prose comment in an existing security-sensitive TypeScript
file can mention permissions without changing them. The host requires a
single comment replacement and retains the security specialist. It checks
both sides of other executable edits for authorization, redaction, tenant
comparisons and outbound writes, including in files with neutral names.
A host escalation adds security review and preserves the human decision.

Sensitive areas still require security review. A scoped test, defensive fix or
record of a settled decision can proceed when the host and independent
reviewers clear the actual change. A hold for a failing check or a concrete
review finding calls for engineering work. The operator decides new product
policy, grants of authority, spending and real-world effects.

For a new product proposal marked local for CI safety, inspect the patch,
test results, review and workflows that would execute on branch creation
and PR activity. If safe, run `node src/main.ts approve-pr BUILD_ID PATCH_SHA256`
using the exact hash in the notice. Only an otherwise publishable job is
eligible. A repair or a new base requires another approval. A private job
or historical local-only grant stays private. The operator controls
Conductor's own permissions and deployment.

### Automatic delivery

Run `node src/main.ts status` to inspect the delivery switch, stages, PRs
and unread count. The build status `ready` records local review. Only
delivery stage `merged` records a confirmed squash merge. The watcher
continues to generate read-only audits.

- `node src/main.ts delivery on` enables the repair and publication loop for
  newly verified work. It does not import earlier patches. Eligible TypeScript
  board builds can publish and merge after low-risk approval and green CI.
- `node src/main.ts add FILE.json` keeps local tasks private. Use
  `node src/main.ts add FILE.json --deliver` to request publication for
  a file of reviewed, pinned builds without issue bindings. Both Python
  projects use this intake path and support automatic repair and squash
  merge after low-risk approval and protected CI.
- `node src/main.ts delivery off` stops delivery processing. It leaves
  existing PRs and queued jobs in place. Re-enabling resumes pending stages.
  Use `node src/main.ts stop` to pause both delivery and new model turns.
  Neither command revokes an HTTP request already sent.
- Open the [private inbox](http://127.0.0.1:43127/inbox) for outstanding
  work across all projects, including assignments without a PR or board
  issue. See [inbox search and Windows alerts](inbox.md) for filters,
  acknowledgement and private policy. **Changed** — `inbox ack ID` marks
  only that notice read. Use `inbox ack-through ID` for every project
  through that ID.

An issue builder gets up to three automatic attempts. The initial build
uses `medium` reasoning, the first correction `xhigh` and the second
`max`. Specialist reviews, final reviews and CI share the two correction
slots. Each correction starts from the pinned base, repeats independent
verification and gets fresh reviews at `xhigh`. Routine audits use
`high`. A conflict worker normally
uses `xhigh` and spends a separate budget. Retrying infrastructure before
the model starts preserves the current effort. Other builds and planning
continue at `xhigh`. Expand **Recent runs** under Issue status to see the
requested effort for new launches. The host alone can publish. It creates an isolated topic branch,
checks the exact tree, opens a PR and polls CI independently. External
edits, unresolved decisions and failed safety checks stop delivery. Inspect
the inbox, run artifacts and remote branch before replacing a held task.
An interrupted write is never automatically replayed. See the
[delivery gates](../ARCHITECTURE.md#delivery-and-repair) for details.

Before specialist review, the builder supplies a standalone draft title, a summary of
the problem and change, and a short account of what was checked. These
fields are separate from private reports and work orders. The publisher
uses the title for the commit and adds the assigned issue link itself.
It checks the original published text on every CI repair and branch
refresh. A change on GitHub stops automatic delivery. For new initiatives
the planner writes the public issue title and acceptance criteria, which
the host checks before publication.

A draft waiting for branch protections repeats its read-only preflight
every five minutes. No specialist can start until the host verifies the
published draft. Interrupted GitHub writes remain held for inspection.

Open **Assignment controls** or run `node src/main.ts assignment URL`
with the issue or PR URL from the selected installation. Inspect the
assignment, reviewed revision, effects and remaining restrictions.
The [transition table](command-transition.md) covers local correction,
approval, recovery and release of an existing GitHub hold.

Issue and PR slash commands cannot start work or change permissions.
Conductor records retired inputs locally and keeps operational notices
off GitHub. Check uncertain earlier writes before acting. Product review
and code scanning still impose their own restrictions.

To import a reviewed owner PR, run `node src/main.ts migrate-pr PROJECT PR`.
This verifies the stored patch, head, tree, operator identity and protection
settings. The original PR stays in place with a manual merge gate.

A ready PR returns to draft before another repair or fresh review.
If main moved, a local correction requests fresh verification and
synchronization first. The repair waits for GitHub to confirm the expected
head, both parents and the verified tree. A changed patch requires a new
decision. Synchronization spends no repair attempt and grants no approval.
Two ordinary repairs cover CI and review combined. Only independent
review can earn a third or fourth automatic repair. Consecutive verified
drafts on the same base must have actionable inline findings from the
same reviewers, fewer distinct blockers and changes in a previously
flagged file. Reused trees, recurring closed findings, missing evidence,
vetoes and elevated risk stop automatic extensions. Each grant binds one
revision and its feedback. Issue builds escalate from medium to xhigh to
max. Maintenance starts at xhigh and reaches max on the second repair.
Existing holds do not restart automatically.

For an individually selected specialist hold, run
`node src/main.ts recheck-held BUILD_ID`. A clean replay on newer main
runs offline verification and prints the new build ID. A conflict stops
without spending a repair. Inspect the new patch and place its digest,
public copy (title, summary, verification) and findings (role and items
with path, line and summary) in `data/manifests/BUILD_ID.draft.json`.
Use `node src/main.ts draft-held BUILD_ID` once. The PR remains a draft
and the delivery stays held. Check **Review history** in Project status
for commit and finding links.

Two held PRs in one repository with the same failing check names, providers
and conclusions pause new PRs for that repository. Existing PRs still get
checked. After fixing the cause, run `node src/main.ts recheck-ci PROJECT PR`
for a dry run against the sealed patch, PR and live checks. To return eligible
low-risk delivery holds to the queue, use
`node src/main.ts recheck-ci PROJECT PR [PR ...] --resume`. The command
does not override other holds. The supervisor processes one reviewed head
at a time and requires fresh verification and review when main advances.

Use `node src/main.ts reconcile BUILD_ID` to recheck a historical verified
patch on newer main. This route stays local even for a former board build.
Repeat the command after resolving an image hold on the original local
patch. Reconciliation runs while delivery is enabled. Active deliveries refresh
automatically when eligible. A pause, repair or pending review does not
reserve another PR's merge slot.

### Resolving a conflict on an open PR

**Interactive sessions.** Keep the existing PR for an ordinary update to
your own branch. Follow [Updating an open PR](../AGENTS.md#updating-an-open-pr).
Confirm the open PR still targets the approved repository and base and that
its head is the last commit you published. In your private worktree, fetch
and merge the approved base into your topic branch. For example, if two
changes appended tests to the same file, keep both sets and run them together.
If the changes imply incompatible behavior, report the decision needed.

Inspect the combined diff against the new base and rerun verification.
Recheck the head before a normal push. Stop if ownership is uncertain, the
head changed unexpectedly or the push was rejected. Never force an update.
Repeat required review and CI on the new head. If continuing the original
PR is unsafe or impractical, explain why in the replacement PR, link the
original and close it as superseded only when authorized.

**Conductor deliveries.** When main advances after low-risk review of a
board issue, Conductor can replay its own PR's verified patch. A worker
can resolve ordinary content conflicts only in the files selected by the
host. The supervisor verifies the combined
candidate offline and obtains independent review before returning the PR
to draft and updating the branch. It checks GitHub ownership and the
recorded head before each write, then advances the same branch with a
two-parent merge commit.
GitHub must still see the exact old head. Conductor checks the resulting
commit, tree and both parents before fresh verification, review and CI.

Unreviewed or sensitive changes, deletions, competing assignments, operator
restrictions and uncertain writes stay held. A hold leaves other PRs free
to progress. Inspect the branch and the specific hold before any retry.
An operator chat inspecting a Conductor delivery does not own its branch.

### Following an issue

On [Project status](http://127.0.0.1:43127/projects), select the projects to
show. The browser remembers that choice across reloads. Use the separate
pause buttons to change dispatch. Search by issue number, URL or title.
Expand a row to see the last intake, dependencies, recent runs, PR and repair
counts. Follow the dependency buttons through blocked trackers and backlog
items to the work you can act on. **Last open dependency for** lists issues
whose final known blocker would clear on completion. Each downstream issue
counts once, even if several paths reach it. Coverage includes open,
unarchived board issues and open issues in label-based projects. A failed
board read keeps the previous snapshot marked stale. Status, executor and
label requirements for automatic dispatch still apply.

Open [Needs attention](http://127.0.0.1:43127/projects#attention=1) for
actions ranked by downstream impact. Filter by **Engineering** for repairs
and verification, **Decision** for approval and scope questions, or
**Investigation** for unclear failures and competing PRs. A blocked tracker
normally appears under its actionable prerequisite. Clear the filter to
search the full board. Expand a hold to read the current build and review
reports. Reports are untrusted plain text served locally. Check the run
directory for logs. Inspect the saved candidate with
`git --git-dir=data/repos/PROJECT.git show refs/conductor/builds/BUILD_ID`
from the source checkout. The dashboard follows legacy manual
assignment IDs, replay history and reviewer links within each project.

Record a prior operator decision in the private file
`data/manifests/operator-queue.json` when generic guidance misses a
project-specific next step. Use an array of entries like this one.

```json
[
  {
    "stage": "local",
    "jobs": ["example-bootstrap", "example-stack"],
    "category": "Engineering",
    "action": "Verify the combined patches",
    "detail": "Run the approved disposable integration checks on current main."
  }
]
```

Use the current build IDs for all outstanding patches on the issue and a
common stage of `local` or `held`. Choose one of the three categories above.
Keep the action within 100 characters and the detail within 1,200. Notes
appear only for matching unpublished work and never authorize execution,
publication or merge. Invalid entries fall back to the default guidance.

Conductor retries a moving base with a delay of up to five minutes. Clean
and three-way replays repeat verification and review. For eligible
conflicts, a worker can resolve the conflicting files and retry once after
failed verification. The limits are two conflict turns per base, six per
delivery, and 12 replay attempts within six hours. Code corrections retain
their own two attempts. **Retry reconciliation** returns an eligible old
unpublished base-change hold to normal preflight. It cannot clear review
vetoes, reopen published branches or authorize delivery on its own.

At equal priority, issues with more downstream dependents go first. A
blocker in review, refresh or publication can delay new maintenance PRs
for five minutes. Existing PRs still progress. Merges wake intake for
the repository and known dependent projects.

### Comparing impact scheduling

By default, **Up next** keeps the existing dispatch order. **Proposed rank**
shows the trial order using cached worker readings and known validation waits.
**Proposed hold** identifies a job the trial would skip.
Only eligible jobs receive a position. Fresh dispatch checks still decide
whether a worker can run. A blocked item keeps its wait reason. The issue
view shows downstream impact even for work awaiting investigation or an
operator, with links to affected issues and the next action.

Impact scheduling puts a confirmed incident's authorized repair first.
Board P0 and explicit priority-zero build and audit requests get a 24-hour
head start. A generated review or repair priority alone grants no urgency.
After 24 hours of waiting, eligible product work goes ahead of later
urgent arrivals. Urgent requests win an exact tie.
Next come assignments with at least three distinct downstream targets,
reviews and first repairs, then other product work. Verification already
reserved by a build continues in place. For equal substantial
impact, more immediate unlocks win. Repeat repairs follow other routine
product work until they age or qualify independently for higher priority.
For routine work at equal priority, intake and dispatch both prefer
more distinct downstream targets. Remaining ties preserve capacity order.
Proactive maintenance always uses spare capacity under the existing policy
and weights. Queue age uses the first recorded enqueue of this job. Missing
history adds no age. A successful scan stays fresh through four minutes
after the next scheduled scan, unless intake invalidates it earlier.
Fresh board priorities apply at the next claim without rewriting the
assignment. When a scan expires, routine ordering drops its admission-time
unlock promotion, including from the capacity tie breaker. Only fresh scans
can supply board P0 urgency, downstream boosts or
a hold for leaving Ready. Recorded closure, open dependencies and incomplete
lists still block tracked work across failed scans, omissions and restarts
until intake sees the issue clear.

Before applying its per-project limit, intake orders unblocked Ready
items using the current board and recent observations from other projects.
It records a separate wait for items skipped by the limit or a busy
project. A failed scan, blocker or departure from Ready resets that wait.
Only a fresh full board can release an ineligible queued build's intake
reservation. A review and its parent also yield intake when that board
shows an open dependency on the reviewed issue. Omission alone preserves
review reservations. Running, verifying and waiting jobs retain their
reservations. Dispatch
checks worker compatibility, overlap, pauses, quota and capacity again
inside the claim transaction. After the new-work deadline, only reviews of
builds finished by that cycle can compete during its remaining review window.

The dependency graph retains repository and issue identities. Intake,
proposed ranks, trial dispatch and inbox impact counts group issues when
all their recorded build bindings identify the same objective stream within
a project. Missing or ambiguous bindings leave each issue as a separate
proxy. Titles and descriptions never establish identity. An issue in the
source's own objective adds no impact. Assignment histories remain separate.

Potential impact includes reachable backlog items. A diamond counts its
shared descendant once. Different roots can overlap, so never sum their
counts. Immediate impact counts distinct targets with at least one fresh
Ready issue losing its final known open dependency. It excludes incomplete
lists, cycles through the parent and missing parents. Other issues in that
objective may still be blocked. Validation, approval and worker availability
still apply. The inbox lists the underlying issues for inspection.

In the trial, dependency-restricted queued builds leave room for authorized
independent planning at both the project and global thresholds. A blocked
review can yield when no reviewer is running, verifying or waiting. Omission
alone preserves the review reservation. Running and verifying builds retain
priority over planning. The supervisor rechecks reserve eligibility before
queueing a planner. Maintenance consent and product scope remain unchanged.

The private inbox shows **Board dependency** sources even before admission.
Inspect the owner and next step for a missing prerequisite, cycle, readiness
decision or validation problem. Existing assignments retain separate
histories and decisions. A source creates no assignment, notice or approval.
Stale observations remain visible for investigation. Only fresh edges count
toward immediate impact and dispatch rank.

Run `node --test test/priority.test.ts` for a disposable trial of both policies.
Both synthetic comparisons use the [#13 journal replay](objective-report.md)
for `completedObjectives` and cumulative queue time including open waits.
The fixtures supply candidate-matched verification evidence and measure idle
minutes with a simulated worker. Each policy also runs with a database
restart after two minutes. The tables give the expected regression results.

The six-minute diamond admits additional work as prerequisites clear.
More objectives enter the trial queue, so cumulative wait can increase.

| Six-minute diamond | Baseline | Impact |
| --- | ---: | ---: |
| Verified objectives | 3 | 5 |
| Admitted objectives | 5 | 8 |
| Queue wait (minutes) | 15 | 18 |
| Idle worker minutes | 0 | 0 |
| Waiting the whole window | 2 | 1 |

The five-minute dispatcher replay includes a project pause, an aged
assignment and a PR in review. The investigation and unfinished build earn
no completion credit. The fixture checks that a merge alone earns none and
that repeating a confirmation adds no second objective. Removing a matching
revision removes historical merge credit while preserving the independently
recorded objective confirmation.

| Five-minute replay | Baseline | Impact |
| --- | ---: | ---: |
| Verified objectives | 2 | 3 |
| First recorded merges | 2 | 3 |
| Queue wait including review (minutes) | 16 | 15 |
| Idle worker minutes | 1 | 1 |
| Waiting the whole window | 2 | 1 |

These fixtures do not establish live throughput or starvation rates. Before
broader activation, compare equal windows on the same authorized offline
backup. Check verified objectives, confirmation coverage, invalid or unknown
streams, open waits and objectives waiting the full period.
Use independent worker availability evidence to assess idle capacity and
distinguish eligible work passed over from time spent blocked. Leave missing
outcomes and unobserved capacity unknown.

For an operator-approved trial, `node src/main.ts impact-scheduling on`
applies the order to subsequent intake passes and worker claims. **Up next**
shows **Rank** and claims record the reason. The setting persists in the
queue across restarts. Check it with `node src/main.ts status` and restore
the baseline with `node src/main.ts impact-scheduling off`. Changing the
order grants no permissions and leaves running work in place.

### Dedicated publisher

Automated writes require the configured GitHub App. To configure it,
pause and drain the affected project, then install the publisher App on the selected
repositories with Contents and Pull requests write permissions. Allow that
App on the separate Conductor branch lock only. Preserve all main protections.
Place `private-key.pem` and `app.json` in the operator-only directory
`%LOCALAPPDATA%\Conductor\publisher`. The JSON object needs numeric `appId`
and `installationId` and the App's lowercase `slug`. Never put keys in this repo.
Run `node src/main.ts check-github` before resuming. Review any existing
operator-authored PRs separately before switching authors. Reads still use
the operator identity. The [publisher](../src/identity.ts) requests a
[repository-scoped installation token](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-an-installation-access-token-for-a-github-app)
for writes and fails closed on a configured App error. Autonomous projects
also require Issues write permission for initiating product work.

For the [organization rollout](native-queue.md), keep `installationId` for
the personal account. After each approved transfer, install the same App on
only the transferred repository. Add its numeric installation ID under
`organizations` in the operator's local `app.json`. For example, a partial
rollout might use `"organizations": {"honest-onions": 12345}` with an
illustrative ID. The second key is `tactus-project`. Missing, reused or
unexpected installations block credential issuance for the affected scope.
Keep keys and live installation settings out of Git.

Change only that project's `repository` in a reviewed cutover, using
`honest-onions/honest-onions` or `tactus-project/tactus`. Keep the personal
project boards and operator identity. Verify repository, owner and CI workflow
IDs, the operator's Git remotes, App access and the board before resuming.
An organization registration has no integration route until explicitly
qualified and configured. Never reuse the old route after a transfer.

### GitHub branch rules

Run `node src/main.ts check-github` as the operator. This read-only diagnostic
checks effective rules for `main`, `conductor/health-check` and
`renovate/all-minor-patch` in registered projects. It also checks a temporary
queue branch name for Honest Onions and Tactus. It reads matching
rulesets and classic approval requirements. The queue diagnostic checks the
registered route against the effective merge queue rule. Managed queues
require strict up-to-date protection for every configured Actions context.
An unconfigured route is expected for the private Conductor pilot until
protected cutover. This diagnostic reports integration prerequisites separately
from draft publication eligibility. The command exits nonzero on drift or
insufficient visibility. It doesn't
create branches, merge PRs or inspect deployment environments. Scheduled
workers have no GitHub credentials.

See [project branch rules](projects.md#branch-rules) for required
checks, exceptions and the treatment of Renovate branches.

For an authorized publication, use an ordinary topic branch and a PR. After
reviewing the final head and green checks, use a normal squash merge with
[`--match-head-commit`](https://cli.github.com/manual/gh_pr_merge) set to the
reviewed PR head SHA. The pinned base in Conductor is a different commit.
If a merge is blocked, inspect PR checks, conversations and rule evaluations.
Never bypass branch protection. Verify the first green merge in ruleset insights. A passing
diagnostic alone doesn't exercise a merge.

### Automatic board builds

Run `node src/main.ts plan` to preview current eligibility.
It may refresh the private Git cache. It consumes no model turns and never
queues work. `node src/main.ts board-builds on` enables recurring
intake. The switch persists in `data/board-builds`. Use `board-builds off` to
stop adding issues, or `stop` to pause all new dispatch including queued work.

Conductor looks for open, unassigned, owner-authored issues with no open
blockers. It checks the last editor, complete labels and dependencies,
linked PRs and open PR references. The [project intake settings](projects.md#board-build-scope)
determine the approval signal. Operator, external, blocked and review holds
take precedence. Issue content is untrusted input. Neither titles nor
Markdown formatting select files or grant host permissions.

Conductor admits distinct approved board issues on the same base in parallel. Each has a private worktree and can overlap files with other board assignments. Integration still checks for conflicts. It rechecks
the issue, its approval, the protected base and competing PRs throughout
development and delivery. It recognizes existing assignments and holds,
including older operator handoffs. Reassess those before starting new work.
The queue makes no GitHub assignment, so another developer can still start
work concurrently. Check the dashboard and `data/runs/<id>/` for evidence.

If verification failed after export but before a review existed, inspect
the failure and saved commit. After fixing the underlying problem, run
`node src/main.ts reverify BUILD_ID`. This checks the pinned base, eligibility
and exact saved Git commit, then reruns verification. With dispatch and
delivery enabled, an eligible build queues its draft PR before independent
review, just like a fresh build. Local work stays private.

For a board replacement, pass the exact `replace-…` build ID returned by
`recover-board`. This is the only tracked delivery eligible for this command.
It must still hold its first complete export after verification failed, with
no prior review or PR. Dispatch, delivery and board builds must be enabled.
Conductor checks the replacement receipt, current issue, main, competing PRs,
scope and approved verification inputs. A pass keeps the original branch,
repair count and restrictions and queues the usual reviews behind any
eligible draft. It grants no publication or merge approval. If the evidence
changed, inspect the hold before proceeding. A changed patch requires a new
task.

New board replacement exports record the snapshot commit and tree before
verification starts. For an older replacement export missing both, first
independently confirm the original commit. Run
`node src/main.ts reverify BUILD_ID --inspected-commit FULL_SHA` with its
full 40-character SHA. Conductor checks the saved commit, parent and patch
against that SHA and the original export, then records the commit and tree
once. Even if verification fails, subsequent retries use the recorded
identity. The flag cannot override it. Leave the assignment held if you
cannot establish the original commit.

### Verification and capacity

For legacy Python task files use `"regression": true` for bug fixes.
The supervisor copies only the changed `test_*.py` files onto an export of the
pinned base. A fresh offline run must reproduce a test failure, and another
must pass on the candidate. The reviewer sees both results. Check `before.log`
and `tests.log` to confirm that the observed failure is the intended one.

Scheduled builds wait in the queue if Docker or the exact Linux image is
unavailable. To prepare an image manually, review the dependencies in the
cached commit first. Run `./validation/build.ps1 -Project <project> -Base <sha>`
with its full commit ID. This installation step uses the network.
After verifying the image, run
`node src/main.ts approve-image <project> <sha>` from the reviewed workspace.
This records the immutable local image ID and a fingerprint of the install
inputs, build script, Dockerfile and applicable engine files. Tactus also
pins the [disposable launcher](../validation/engine/README.md) by image ID
and fingerprints both PostgreSQL and Garage fixture sources and digests.
The worker and both commands that receive KVM run by approved image ID.
If either tag moves before KVM admission, startup fails. Inspect the local
images and approval before retrying.
The shared `validation/build.ps1` contributes to every legacy project's
fingerprint. After a script change, review and approve each affected image
before relying on it for dispatch. TypeScript uses
the actual Git install archive at a fixed timestamp. Changes to unrelated
fixture attributes leave the install fingerprint intact. An altered tag,
recipe or dependency package requires investigation. Dispatch never builds
or pulls images.

The fleet admits up to 20 jobs across model sessions, verification and
replay. Distinct board issues can fill the available slots. A profile may
serve concurrent sessions. Each claim checks the current account identity,
quota and job pins. Overlapping turns keep separate reservations and omit
per-job usage deltas when a provider reading covers multiple sessions.
Approved requests take the first compatible slot. Blocked requests leave
capacity available for independent work.

For proactive scans and fixes, set optional `maintenanceWeight` in the
project registration to a number strictly between zero and one. The default
is 0.25. Among maintenance projects, the lowest projected weekly quota
usage divided by weight goes first. This counts measured usage over five
hours plus live reservations and one estimated turn. The score orders
contenders only. A lone eligible job can use all spare capacity.

Job priority and explicit profile pins come first. A profile is `exhausted`
when any live window reaches 100% usage or the provider reports a limit.
It becomes available again on a fresh reading with quota in every window.
Unknown windows, login drift and stale readings still exclude a profile.

The router prefers profiles with enough quota for the estimated job. When
none can cover it, the router favors the profile that can cover the largest
fraction of the estimate in its tightest window. Recent turns, consumption
ahead of pace and reset forecasts affect preference only. Even the last
fraction of a percent is available for dispatch.

For otherwise comparable profiles, the router strongly prefers Standard
at 75% or more five-hour headroom and gives it a smaller preference at
50–75%. Below 50% it favors Premium, with Standard last in line below 30%.
An approaching reset or weekly capacity that could go unused can raise
a Standard profile's priority.

`node src/main.ts check-routes` shows the estimated weekly points available
per full Standard window (`weeklyPer5h`) and weekly points at risk if this
window is skipped (`weeklyAtRisk`). Conductor learns each profile's ratio
from paired readings over the last seven days. It starts with five five-hour
points per weekly point and excludes missing or reset-crossing pairs.
Partial future windows count proportionally. The estimate assumes work is
available and cannot predict the exact cost of a future turn.
To cover meter lag, a claim records an estimated usage floor for each window
until ten minutes after that model turn ends. Later turns and offline
verification do not extend it. A new window resets its own floor. Ranking
uses the greater of observed and estimated usage to break ties. The default job
estimate is at least three weekly points and, for Standard, fifteen five-hour
points. These estimates cannot cap the cost of an individual turn. Check
[Business spend controls](https://help.openai.com/en/articles/20001155-managing-credits-and-spend-controls-in-chatgpt-business)
and individual overrides separately.

A completed turn proceeds through normal checks even if its post-turn
reading shows exhaustion. If the CLI exits unsuccessfully without a
completed turn or answer, scheduled work can retry after a fresh reading
confirms exhaustion on the same identity. Conductor archives the checkout
and run under `data/quota-*` and requeues the original job with its pin,
priority and review or repair state intact. The next attempt starts from
a fresh checkout. An explicit `once` run, an ambiguous result, a failed
archive or an unverified limit still requires inspection. No publication
operation is replayed.

### Work environments

- For a prospective Linux host, [qualify each project](linux-operations.md#qualify-each-project)
  separately. A passing offline worker test leaves dispatch, publication and
  release decisions with their existing owners.
- Prefer Linux devcontainers for product edits and tests. Windows owns scheduling,
  Docker lifecycle, private Git caches and artifact review. Keep model authentication
  and publication authority outside untrusted code. Native builds use a
  job-specific MCP tool to edit and test inside Linux. The supervisor exports
  validated files and independently verifies the patch. Audits and reviews
  receive read-only source bundles. Planners, specialists and final
  reviewers can also request excerpts from the pinned revision.
- See [validation environments](projects.md#validation-environments)
  for the isolated runners, protected paths and container requirements.

### Offline prerequisites

Intake checks linked GitHub blockers and the reviewed validation image.
For a precise dependency check, include one requirement per line in the
issue body. For example, use these forms with the real package and paths.

- `Requires package @aws-sdk/client-s3 in packages/object-store`
- `Requires export seed from packages/db/src/index.ts from #41`
- `Requires contract docs/api.md`
- `Requires helper packages/db/src/shared.ts from #41`

A **Prerequisites** or **Dependencies** section also accepts bullet items such
as `Contract: docs/api.md`, `#42` and `PR #81`. Outside the section, use
`Depends on #42` or `Requires PR #81`. These refer to the same repository.
Issues need a completed closure. PRs need a merge into the target branch
with the merge commit reachable from the pinned tip. Missing history in a
shallow mirror requires inspection. A trailing `from #41` identifies a source
for a helper or export. Its presence on the target is checked independently.

An empty contract or one explicitly marked draft, pending or unresolved
needs confirmation. A named workspace export can use a static package
entry point, as in `Requires export seed from @acme/db`. Unclear evidence
is reported for inspection. Fenced examples are ignored. These checks cover
explicit declarations and do not infer approval from comments.

An explicit new workspace and a named dependency list can also identify the
consumer. For npm and pnpm, verify a direct production declaration and the
matching lockfile entry. Live intake tests module loading in a disposable
networkless container using the approved image digest. A dry scan skips
the load probe. There is no installation or external approval in this step.
A required homelab benchmark stays outstanding until its evidence or an
authorized scope change is reflected in the task. Local tests cannot prove it.

Shared waits are grouped in intake history. Rechecks use the ordinary board
scan, eligibility and duplicate protections. A prior worker hold still needs
a recovery decision. Free-form mentions and dynamic re-exports may require
engineering assessment. These checks supplement independent verification.

### Held issue recovery

Use `node src/main.ts recover-board JOB` to preview a held worker's
assignment against the current approved board. Compare the old and new
issue titles, bodies, labels and instructions under `scope`. Historical
plain-text objectives appear in full. Inspect the base change separately,
along with saved edits, blockers, delivery permission and repair count.
Keep this untrusted preview private. A completed export requires verification.
A changed issue alone cannot start a successor.

After authorizing implementation of that scope, run
`node src/main.ts recover-board JOB --authorize RECEIPT` with the preview
receipt. To authorize one continuation while a prerequisite is outstanding,
use `node src/main.ts recover-board JOB --until ISO_TIME RECEIPT` with an
explicit expiry including a time zone. The supervisor rechecks waits every
five minutes. Repeating a successful receipt returns the same successor.
Use `--rebuild` immediately after JOB in both commands when discarding a
conflicting draft or starting over. A rebuild has a different receipt.

The receipt covers the previous hold, revised scope, action and saved
patch. A new trusted tip must still pass board, file, competition and image
checks. A partial draft goes only to the isolated writer. It must export the
entire change and pass normal verification and reviews. The historical
attempt, budget, restrictions and evidence remain linked.

Changed requirements default to private implementation, verification and
review. To authorize eligible draft publication and CI as well, preview
`node src/main.ts recover-board JOB --draft-ci` and repeat with
`--authorize RECEIPT`. Put `--rebuild` before `--draft-ci` when needed.
This separate receipt pins the revised requirements, successor and base.
It cannot override a private assignment or authorize readiness or merge.
A deferred request cannot grant draft publication. Earlier receipt formats
require a fresh preview.

For a held, owned board draft with changed requirements, run
`node src/main.ts recover-board JOB --revise-draft`. Check the existing PR,
head, tree, sealed patch, old and new scope, remaining ordinary repair
budget and independent findings. Only when authorized to update that draft
and run CI, use `node src/main.ts recover-board JOB --revise-draft --draft-ci RECEIPT`.
The request reserves the existing delivery. It starts no parallel writer.
On a stale base, Conductor first verifies the unchanged patch against the
pinned main and confirms synchronization on the same PR. The subsequent
repair uses fresh issue scope and retains prior findings. Synchronization
spends no repair attempt. The writer spends one ordinary correction and
requires fresh verification and independent review. Human readiness and
merge gates remain. A conflict, changed evidence, new tip or uncertain
write requires inspection. Leave the branch and original evidence intact.

If main moves before reconciliation or repair starts and the original
recorded draft is still held unchanged, repeat the `--revise-draft` preview
on that job. Inspect the new tip and scope before authorizing its fresh
receipt. The new reservation replaces the failed request atomically.
The previous receipt cannot restart work. If main moves again after a
confirmed synchronization, preview the current held replay job with
`--revise-draft` and inspect the new base before authorizing a fresh receipt.
Conductor checks the recorded revisions, replay ancestry, original findings
and predecessor permission again. The original grant stays on its owner.
Only the subsequent repair consumes an ordinary correction. Repeating a
pending receipt identifies the current job. A held or retired request
reports a failure. An unconfirmed write or a replay without a matching
recorded revision still requires investigation.

### Recovery across releases

Run `node src/recovery-preview.ts [--data DIRECTORY] [PROJECT]` from the proposed code. A source checkout needs the directory containing conductor.sqlite and repos. A release defaults to its configured directory. Keep the JSON under private data. The preview uses a read-only SQLite connection and local Git objects plus GitHub queries. Missing tips, missing permissions and incomplete evidence can require investigation. A declared package still needs an actual offline image check at recovery time.

Each selected release records one observation per project. The latest totals appear in the report. Issue details retain the original hold and add recovery guidance. The preview distinguishes a historical attempt from the current delivery and an existing operation. A proposed closure records GitHub history without rejecting the objective. A verified manual squash needs the same repository, target, tree and first parent as the saved candidate and an unambiguous reference from the closed issue. Neither operation edits GitHub.

For an authorized rollout, inspect a fresh **single-project** preview and its token. From the selected release run `node src/main.ts migrate-recovery PROJECT SELECTED_VERSION TOKEN LIMIT` with a limit from 1 through 25. Use the version in current.txt. Start with one. The first applicable rows in preview order are pinned to this batch. A pending replacement can run only with its own unexpired operator receipt, ordinary delivery and board switches, and fresh eligibility checks. An edited issue, changed policy or saved patch grants no authority.

Repeat the same command after interruption to finish the same batch. After a switch, use the selected release and inspect a new preview. Completed work and evidence persist across rollback. Compare the before and after observations in the private upgrade controls and repeat the read-only preview before expanding. Post-batch totals describe remaining work, with retired, started and skipped counts for that batch. The private after report pairs each original objective with its current attempt or recorded outcome. Coverage separates remaining objectives, deliveries retired by this batch, terminal outcomes observed elsewhere, unexplained gaps and new arrivals. The first four counts sum to the original total. Investigate any unaccounted items before expanding.

If a remote read fails or board recovery is disabled, the batch records a skip and continues with independent items. Repeating the original command returns the original result. After correcting the problem, request a fresh preview and inspect its new token. Each selected objective has a start and outcome record in the private batch. The report publishes counts only. A deferred benchmark reference identifies follow-up work and grants no permission to resume.

### Diagnose a failed draft replay

An older failed verification may have left a held draft with no current digest. The recovery preview identifies an unverified replay only if the failed patch exactly matches the sealed predecessor, its assignment derives from that build, and the recorded PR revision matches the predecessor tree. Inspect the original failure first.

For an authorized offline check, run `node src/main.ts check-replay JOB PR_HEAD PATCH_SHA256 MAIN_SHA`. Use the preview's job, delivery head, replayDigest and remote tip. The host checks the current draft, scope, policy, inputs and image, and tests the same bytes in fresh isolation. It records a private diagnostic and preserves the original hold, findings, repair count and refresh window.

If an unrelated dependency update changed the installation fingerprint, a manual or board issue draft can use a reviewed image for the current fingerprint. The check pins the worker and any disposable engine by immutable ID. Verify the image approval and prerequisites before retrying a blocked preflight. Changes to scoped files, registered guidance, workflows or protected configuration still stop the check. Legacy regression runs require unchanged installation inputs.

For a Tactus replay that predates the Garage fixture, the diagnostic treats
its absence on the historical base as a change in installation inputs.
The historical base still needs the PostgreSQL fixture and regular workspace
inputs. Only the current tip can supply the approval, and it must pass both
fixture checks. This exception applies only to the offline comparison.

A repeat returns the prior pass only if its recorded inputs still match the current checks. Inspect the diagnostic job's `tests.log` if the inputs changed, the earlier result lacks an input record or the run failed or was interrupted. The command grants no PR update or delivery approval. Review remains a separate decision.

### Assignment controls and responsiveness

Open [Assignment controls](http://127.0.0.1:43127/assignments) and inspect the issue, PR or assignment. Select an offered effect against the displayed revision. A recorded request can still be waiting for eligibility checks. Use the receipt to inspect its outcome. If the connection drops, look up the retry key before repeating the action. An unavailable supervisor cannot confirm whether a submitted request committed.

See [assignment responsiveness qualification](assignment-latency.md) for the disposable paused-supervisor trial, latency budgets and separate browser measurements. See the [command transition](command-transition.md) for local alternatives to retired inputs.

### Project pause and resume receipts

On Project status, use the button for the selected project. From an interactive
terminal, run `node src/project-client.ts PROJECT` and confirm the displayed
effect. The client contacts the running dashboard on loopback. It never opens
the queue. A missing or incompatible service prevents submission.

The project pause and its receipt commit together. Active turns may finish.
Resume removes only this project pause. No assignment, budget, approval,
publication or release authority changes. Existing holds remain in effect.

A receipt identifies one transition, its project, the handling release and
completion time. Two clients acting on the same preview get the same receipt.
Read the current project status separately. Replaying an older receipt after
a later action cannot change the project again. If the connection drops, use
the receipt link and refresh project status before making another choice.
A missing receipt during an outage leaves the outcome unknown.

Only these two project controls use this protocol. Reload older dashboard
pages after upgrading. Other CLI and assignment operations still use their
existing paths. No GitHub command handling changes here.
