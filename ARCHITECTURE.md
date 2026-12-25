# How Conductor drives product work

This describes the Windows installation on December 24, 2026. The [operator guide](README.md) covers enrollment, starting and stopping, supported paths, and diagnostics.

**Eligible changes can move from the board through CI to a squash merge.** GitHub Project status `Ready` signals intake. SQLite job status `ready` records local approval. The separate delivery stage records publication, CI and merge. Required specialist reviews and deployment remain independent.

```mermaid
flowchart TD
    Timer["Windows login and one-minute watchdog"] --> Cycle["Windowless Node supervisor"]
    Cycle --> Planner["Daily read-only strategy and operator goals"]
    Planner -->|explicit bounded goal| Queue
    Cycle --> Capacity["Check reserve every five minutes"]
    Capacity -->|below 12| Reserve["Read-only reliability planner"]
    Reserve -->|host checks paths and conflicts| Queue
    Capacity --> Report
    Planner -->|suggestion| Report
    Cycle --> Board["Eligible issues on two TypeScript boards"]
    Cycle --> Watch["Watch selected main changes across four repos"]
    Board --> Queue[("SQLite queue")]
    Watch --> Queue
    Local["Operator-approved task files"] --> Queue
    Queue --> Route["Select an eligible native Codex profile"]
    Route --> Build["Build in an offline Linux devcontainer"]
    Route --> Audit["Read-only audit"]
    Audit --> Report["Local findings"]
    Build --> Verify["Export approved paths and rerun checks in fresh Linux"]
    Verify -->|pass| Panel["Independent tests and specialist reviews"]
    Panel -->|clear| Queue
    Panel -->|blocked| Held
    Panel -->|concrete scoped correction| Repair
    Panel -->|ordinary adjacent file| Assessment["Independent scope review"]
    Assessment -->|approved| Repair
    Assessment -->|unresolved| Held
    Route --> Review["Independent review of patch and evidence"]
    Review -->|approve| Ready["Local patch ready"]
    Verify -->|fail| Held["Hold for inspection"]
    Review -->|operator needed| Held
    Build -->|blocked| Held
    Ready -->|authorized to submit| PR["Publish exact tree to a Conductor PR"]
    PR --> CI["Check current head, rules, CI and main"]
    CI -->|main moved| Refresh["Replay sealed patch on new base"]
    Refresh -->|clean| Verify
    Refresh -->|unpublished conflict| Repair
    CI -->|R3| Held
    CI -->|protected and green| Merge["Normal squash merge"]
    CI -->|operator needed| Held
    Review -->|actionable changes| Repair["Two shared repair attempts"]
    CI -->|repairable failure| Repair
    Repair -->|fresh build| Queue
    Repair -->|exhausted| Held
    Held --> Inbox["Local inbox and silent Windows notification"]
```

## Who decides what

| Stage                                                                 | Harness and model                                     | Authority                                                                                   |
| --------------------------------------------------------------------- | ----------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| [Intake](src/intake.ts), [watch](src/watch.ts), [queue](src/state.ts) | Node.js, TypeScript, SQLite, Git and GitHub CLI       | Select and recheck work, pin the base, choose paths and reserve capacity. Control authority stays on the host. |
| [Planner](src/planner.ts) | Native Codex, `gpt-6.3-astra`, `xhigh` | Read-only exploration and proposals. Host checks every step against the operator's goal. |
| Build                                                                 | Native `codex exec`, `gpt-6.3-astra`, `xhigh`         | One job-specific `worker.linux_shell` tool. Edits and tests in the Linux guest.             |
| [Export](src/linux.ts) and [verification](src/projects.ts)            | Host code and clean Linux test processes              | Check scope and actual test outcomes independently of the builder's claims.                 |
| Review                                                                | New native Codex session, same model, `xhigh`         | Supplied diff, selected base sources, evidence and untrusted builder report. Pinned source reader only.      |
| [Specialists](src/quality.ts) | Independent Codex sessions, same model, `xhigh` | Pinned source reader, with the diff withheld from the test author. |
| Audit                                                                 | New native Codex session, same model, `high`          | Read-only source bundle and findings. No tools or automatic fixes.                          |
| Publication                                                           | [Host publisher](src/publisher.ts) and GitHub Actions | A project can have one active integration at a time. Automatic merges require protected CI.             |

[Launch settings](src/host.ts) request Fast through December 31, 2026 Eastern, then the default tier. Sessions are ephemeral, with no subagents, memory reads, web search, host shell, apps or plugins. A structured verdict is required. A fresh review means independent context. It can use the same subscription and model as the builder, so correlated mistakes remain possible.

## What enters the queue

- **Boards.** Honest Onions and Tactus each admit up to two independent issues per pass. Intake checks ownership and edits, open status, Ready and Agent fields, labels, blockers, assignment, checklist and competing PRs. It excludes pre-briefed issues, provided test contracts and unsupported areas. Local code maps supported work to paths and checks. The issue supplies requirements and cannot grant capabilities. Board work is revalidated around each turn. GitHub receives no claim, so a human can still start the same work.
- **Local tasks.** A reviewed JSON task pins a project and main revision. This is the build route for MondaySync and Cantori and supports targeted TypeScript work outside automatic board selection.
- **Audits.** A scan refreshes roughly every 30 minutes. Verified owner-attributed main changes in selected paths can trigger at most one audit per project per day. Examples include the Honest Onions deployment runbook, Tactus synthetic generator, Monday roster reconciliation and Cantori notifications. Findings stay in the report.

Each job starts with a fresh pinned checkout. Earlier ready patches do not accumulate into a private integration branch. A newer main may invalidate in-flight work or require reconciliation of previously approved patches.

## Routing six subscriptions

The [router](src/router.ts) selects a native `CODEX_HOME` for an entire turn. There is no subscription proxy, API-key fallback or need to assign projects to seats. Desktop sessions are outside this scheduler.

1. Probe available native profiles in parallel via Codex app-server. Check Business login, enrolled identity fingerprint and fresh usage windows. Four Premium profiles have weekly meters. Both Standard profiles also have five-hour meters. A changed identity, unknown window or reading older than two minutes disqualifies a profile.
2. Take the highest-priority eligible job, honoring explicit pins. Prioritize board work ahead of reserve planning. Promote an issue one priority level if it is the last open dependency of another same-repository board item. At equal positive priority, prefer the project served least recently at that priority, then use queue order. Urgent reviews and repairs retain FIFO ordering. Score profiles by usable weekly headroom. Give Standard a [five-hour preference](README.md#current-execution-decision) when that window is plentiful, plus weight for approaching resets and weekly capacity that could be lost by waiting. Estimate each Standard profile's exchange rate between windows from its last seven days of paired deltas. Recompute the ordering with current reservation floors inside the SQLite claim transaction.
3. Apply [pacing and reserve](src/policy.ts) in every window. Allow for the 75th percentile of up to 30 recent observations for this profile, project and job kind. Default estimates are three weekly percentage points and fifteen five-hour points. Keep a 15% reserve. Estimated usage remains a floor until ten minutes after completion to cover meter lag. Other clients and unusually expensive jobs can still exhaust capacity. Workspace spending controls are separate.
4. SQLite atomically reserves a profile for each model turn and checks [overlapping work](src/risk.ts). Four model jobs can run together, with ceilings of three builds, two reviews and two audits including specialists. Two builds on separate files and areas of one repo can overlap. Different base revisions, shared contracts and R3 work serialize. Tactus runs one heavy worker at a time. After export and a usage check, the profile can be reused during verification. The scheduler limits combined running and verifying jobs to seven. Reviews and specialists take priority.

## Autonomy and review

| Level | Work | Highest automatic action |
| --- | --- | --- |
| R0 | Planning, specialist checks and audits | Record findings or submit a bounded proposal |
| R1 | One supported TypeScript test | Merge after independent approval and protected CI |
| R2 | Other supported routine changes | Merge with required specialist evidence, final approval and protected CI |
| R3 | Sensitive paths or changes such as authorization | Submit an authorized, cleared PR and wait for human merge |
| R4 | Production access, irreversible operations or unresolved decisions | Stop before execution |

Risk classification adds constraints to existing project and path rules. A higher level never opens an unsupported path. Reviewers escalate uncertainty. The daily planner uses pinned source, board excerpts and local history. [Explicit goals and the approved reliability catalog](README.md#planning-and-feedback) can create work from planner output. The scheduler binds each choice to its own paths, limits and delivery permissions. The daily strategy report remains advisory.

Production changes get a blind challenge test in a disposable guest. The author sees the original requirements and base. The host keeps the test separate from the exported patch. Architecture review starts at R2, security at R3 and performance review is triggered by the objective. The final reviewer waits for each assigned specialist, gets their reports and can explore the same pin. Specialists can veto. A blocked challenge or failed test requires inspection. When every assigned specialist has returned and there are concrete corrections with no veto, the supervisor combines the findings and uses the same repair limit as CI and final review. The uncorrected version never reaches publication.

[Operator manifests](README.md#operator-approved-work) extend supported paths only for named work. These builds are always at least R3. A pinned issue supplies context, never authority. Before a first checkout the host may move a pending issue slice to a verified main revision when its target files and install inputs are identical and the image is ready. The issue body hash must still match. Changed product instructions still require inspection. CI and infrastructure drafts cannot publish. They run in the offline guest with the same file and mode restrictions as ordinary edits.

## How product instructions stay scoped

The [prompt builder](src/host.ts) runs from Conductor. The [guide selector](src/instructions.ts) supplies the TypeScript project's shared rules and domain guide. Builds and reviews also receive test guidance and, for Honest Onions, engine conventions. The [read-only source bundle](src/response.ts) excludes raw agent guides. Python jobs receive the reviewed `AGENTS.md` for their project. Conductor checks its digest before each turn and leaves operator-only README procedures out of the source bundle.

Python verification requires at least 30 MondaySync or 40 Cantori tests with no skips. The publisher checks the reconstructed patch for removals from existing test files and changes to `fake_cloud.py` or `setup_webhooks.py`. The two [approved test helper replacements](src/publisher.ts) have exact before and after text checks and require human merge. Other removals and service double edits stop publication. Code owners receive review requests for protected paths. Required checks and host-side controls enforce delivery independently of code-owner notifications.

The [scoped copies](instructions/) support the pre-migration files on [Tactus main](https://github.com/richard-berg/tactus/tree/2a41ddfba5c54bc2a39d7eb2fcde6d59e5d906d5) and [Honest Onions main](https://github.com/richard-berg/honest-onions/tree/cce7e45e38fba7fe9722dcd66d33ae86ab53e589). The selector recognizes the old file by content hash or accepts the identical scoped replacement, normalizing line endings. Unknown selected guidance holds the job before model launch. Review the changed rules and update the selector when that happens. Once the product changes land, retire the corresponding compatibility copies in favor of reviewed upstream guides.

The standalone driver retains its own Claude and Pi instructions. Conductor never invokes it. The worker has a real shell and can see tracked files in its guest. The request to ignore other workflow prompts is behavioral. Isolation, tool selection, export checks and independent verification enforce the actual boundaries.

## Execution and verification

Windows owns scheduling, credentials, Git caches, Docker lifecycle and artifacts. The host publisher can use a [dedicated App](README.md#dedicated-publisher). Without configuration it uses the operator's GitHub CLI identity. Protect the host code and SQLite state. The worker receives no GitHub credentials or desktop checkout. The model service receives prompts, code and tool results. Only the execution guest is offline.

Each build uses a disposable non-root [Linux container](validation/start.ps1) with an archive of the pinned commit, local dependencies, no external network and no host Docker socket. Tactus uses a dedicated disposable [Linux VM](validation/engine/README.md) for Testcontainers. Only approved files cross back. Existing TypeScript tests are protected on ordinary jobs. Explicitly listed changes to such files require a local proposal. Python tasks can name existing production and test files.

- Automatic production changes must demonstrate a real regression assertion on the unmodified base with the new test, then pass on the patch. For TypeScript regression jobs a prewarmed baseline and separate clean candidate can run in parallel. Test-only tasks and deliberately scoped maintenance tasks have their own evidence requirements.
- Honest Onions runs `pnpm verify --all`. Tactus runs `pnpm verify` for changed packages and dependents. Python uses `python -m unittest`. These local checks do not cover every GitHub gate.

## Delivery and repair

The [delivery controller](src/delivery.ts) records a digest of the verified patch in the same transaction as the build outcome. The reviewer must explicitly identify a low-risk approval or actionable repair. Architecture decisions, sensitive data, security, ambiguous requirements and other high-impact changes require operator intervention. This classification relies on model judgment in addition to fixed file and workflow constraints.

The host reconstructs the approved Git tree from the pinned base and sealed patch using a temporary index. It checks file names, types and modes, then creates a unique branch under `conductor/`. GitHub's commit mutation must see the expected branch head and return the expected tree. A board PR links its issue. Only that exact PR is exempt from duplicate detection during a repair. A local task needs explicit publication authorization. Both Python repos use local task intake and the same automated delivery path. Their protected CI runs Ruff, mypy and the full offline test suite on Python 3.13.

The integration process rechecks pending PRs independently of builders. When main advances, [reconciliation](src/reconcile.ts) checks eligibility and dependencies again. It tries the sealed patch on a fresh pin, reruns verification and requires fresh specialist and general approval. It can try three new bases. A conflict on unpublished work consumes a repair attempt. Published conflicts stop. A clean published refresh uses a [head-checked branch update](https://docs.github.com/en/rest/pulls/pulls#update-a-pull-request-branch), verifies both parents and the reviewed tree, and waits for CI again.

A changed head, owner, body, discussion, labels, external review or tree holds the delivery. During reconciliation GitHub can still report a PR's recorded previous base. The host verifies the current main separately and checks the synchronized head against both parents and the expected tree. Merge checks always require the current base.

Required checks must be unique successes from GitHub Actions. Tactus permits the expected optional Semgrep skip and one exact neutral Grype report from GitHub Advanced Security about the scheduled `image-rescan` configuration. That report must have no annotations, must reference this PR and must accompany a unique passing Actions `image` check. Unknown results stop delivery. Repeated identical check failures suspend new PRs in the affected project.

Unresolved CI times out after six hours. The controller rechecks protections, eligibility, PR and main before a [head-bound squash merge](https://docs.github.com/en/rest/pulls/pulls#merge-a-pull-request). It verifies the resulting parent and tree. GitHub does not accept an expected base in this call, so a simultaneous main update can be detected after the merge. Inspect an alert before taking further action. No automatic rollback or deployment command runs. Existing repository workflows can deploy a merged change.

A concrete review objection or a failed test, typecheck, lint or format check can enqueue a new build. Both share a budget of two attempts. CI feedback includes bounded source annotations where available. The original task and allowed paths remain fixed. The new build receives the prior patch and feedback as untrusted data, reruns verification, and must earn a fresh approval. CI repairs append to the same PR with a head check. Other failures, exhausted attempts and ambiguous writes stop for inspection. The SQLite inbox records the handoff even when Windows suppresses notifications.

## Waiting, failures and handoff

The [scheduled task](deploy.ps1) requires a logged-in operator and awake machine. The windowless [launcher](launch.pyw) checks file hashes before starting the [supervisor](src/supervisor.ts). Independent children handle discovery, planning, integration, reconciliation and individual jobs. The model limit is 40 minutes and the worker watchdog allows 85 minutes including validation. The [operator dashboard](http://127.0.0.1:43127) shows the current release, phase, capacity, decisions and outcome metrics. The campaign stops accepting work at midnight Eastern on February 23, 2027. A pause stops new turns and lets active work finish.

- **Queued** work waits for eligible capacity, Docker and a matching local image. Dispatch does not install dependencies or buy capacity.
- **Held** records a failed or rejected attempt. Check delivery status for an active repair before intervening. A held delivery needs operator inspection. Interrupted model jobs are held on recovery after 90 minutes. An unchanged exported patch held before review can be reverified locally. A failed verification cannot authorize publication.
- **Ready** work has a patch in `data/runs/<id>/changes.patch`, verification evidence in `tests.log` and, where applicable, `before.log`, and a review in `data/runs/<id>-review/result.md`. Check current main and overlapping patches before publication. The local review does not satisfy Tactus post-merge deep review obligations.
