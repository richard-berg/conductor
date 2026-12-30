# How Conductor drives product work

The [operator guide](docs/operations.md) covers enrollment, starting and stopping, project autonomy, and diagnostics.

**Eligible changes can move from the board through CI to a squash merge.** GitHub Project status `Ready` signals intake. SQLite job status `ready` records local approval. The separate delivery stage records publication, CI and merge. Required specialist reviews and deployment remain independent.

```mermaid
flowchart TD
    Timer["Linux systemd user service"] --> Cycle["Selected Node supervisor"]
    Cycle --> Planner["Daily read-only strategy and operator goals"]
    Planner -->|explicit bounded goal| Queue
    Cycle --> Capacity["Check reserve every five minutes"]
    Capacity -->|below target threshold| Reserve["Read-only discovery planner"]
    Reserve -->|host checks mandate and evidence| Queue
    Capacity --> Report
    Planner -->|suggestion| Report
    Cycle --> Board["Approved board and labeled issues"]
    Cycle --> Watch["Watch selected main changes across four repos"]
    Board --> Queue[("SQLite queue")]
    Watch --> Queue
    Local["Operator-approved task files"] --> Queue
    Queue --> Route["Select an eligible native Codex profile"]
    Route --> Build["Build in an offline Linux devcontainer"]
    Route --> Audit["Read-only audit"]
    Audit --> Report["Local findings"]
    Build --> Verify["Validate exports and rerun checks in fresh Linux"]
    Verify -->|pass| Panel["Independent tests and specialist reviews"]
    Panel -->|clear| Queue
    Panel -->|blocked| Held
    Panel -->|concrete scoped correction| Repair
    Route --> Review["Independent review of patch and evidence"]
    Review -->|approve| Ready["Local patch ready"]
    Verify -->|fail| Held["Hold for inspection"]
    Review -->|operator needed| Held
    Build -->|blocked| Held
    Ready -->|authorized to submit| PR["Publish exact tree to a Conductor PR"]
    PR --> CI["Check current head, rules, CI and main"]
    CI -->|main moved| Refresh["Replay sealed patch on new base"]
    Refresh -->|clean| Verify
    Refresh -->|unpublished conflict| Resolve["Resolve only conflicting files"]
    Resolve --> Verify
    CI -->|R3| Held
    CI -->|protected and green| Merge["Normal squash merge"]
    CI -->|operator needed| Held
    Review -->|actionable changes| Repair["Two ordinary repairs, four total at most"]
    CI -->|repairable failure| Repair
    Repair -->|fresh build| Queue
    Repair -->|exhausted| Held
    Held --> Inbox["Private operator inbox"]
```

## Who decides what

| Stage                                                                 | Harness and model                                     | Authority                                                                                   |
| --------------------------------------------------------------------- | ----------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| [Intake](src/intake.ts), [watch](src/watch.ts), [queue](src/state.ts) | Node.js, TypeScript, SQLite, Git and GitHub CLI       | Select and recheck work, pin the base, validate paths and reserve capacity. Control authority stays on the host. |
| [Planner](src/planner.ts) | Native Codex, `gpt-6.3-astra`, `xhigh` | Read-only exploration and proposals. Host checks every step against the operator's goal. |
| Build                                                                 | Native `codex exec`, `gpt-6.3-astra`, issue attempts `medium` → `xhigh` → `max`, other builds `xhigh`         | One job-specific `worker.linux_shell` tool. Edits and tests in the Linux guest.             |
| [Export](src/linux.ts) and [verification](src/projects.ts)            | Host code and clean Linux test processes              | Check scope and actual test outcomes independently of the builder's claims.                 |
| Review                                                                | New native Codex session, same model, `xhigh`         | Supplied diff, selected base sources, evidence and untrusted builder report. Pinned source reader only.      |
| [Specialists](src/quality.ts) | Independent Codex sessions, same model, `xhigh` | Pinned source reader, with the diff withheld from the test author. |
| Audit                                                                 | New native Codex session, same model, `high`          | Read-only source bundle and findings. No tools or automatic fixes.                          |
| Publication                                                           | [Host publisher](src/publisher.ts) and GitHub Actions | A project can have one active integration at a time. Automatic merges require protected CI.             |

[Launch settings](src/host.ts) request Fast through December 31, 2026 Eastern, then the default tier. Sessions are ephemeral, with no subagents, memory reads, web search, host shell, apps or plugins. A structured verdict is required. A fresh review means independent context. It can use the same subscription and model as the builder, so correlated mistakes remain possible.

## What enters the queue

- **Issues.** [Intake](src/intake.ts) verifies the board or label approval, ownership, blockers, assignment and competing PRs. The host hashes the requirements and rechecks eligibility throughout delivery. GitHub receives no claim.
- **Objectives and tasks.** Operators can set an objective and a maximum number of independent steps, or provide a fixed legacy work order. [Project autonomy](docs/operations.md#project-autonomy) controls the work Conductor may initiate.
- **Audits.** A scan refreshes roughly every 30 minutes. Verified owner-attributed main changes in selected paths can trigger at most one audit per project per day. Examples include the Honest Onions deployment runbook, Tactus synthetic generator, Monday roster reconciliation and Cantori notifications. Findings stay in the report.

Each job starts with a fresh pinned checkout. Earlier ready patches do not accumulate into a private integration branch. A newer main may invalidate in-flight work or require reconciliation of previously approved patches.

## Routing six subscriptions

The [router](src/router.ts) selects one verified native profile for a turn.
Its login stays with the host quota probe. The [isolated client](src/agent-turn.ts)
has a fresh empty home. A [host relay](src/plan-bridge.ts) authenticates
streaming model requests with a separately consented ChatGPT grant.
See the [trust boundaries and enrollment procedure](docs/linux-isolation.md#agent-runtime).
No API key or desktop fallback is available.

1. Probe available native profiles in parallel via Codex app-server. Check Business login, enrolled identity fingerprint and fresh usage windows. Four Premium profiles have weekly meters. Both Standard profiles also have five-hour meters. A changed identity, unknown window or reading older than two minutes disqualifies a profile.
2. Take the highest-priority eligible job, honoring explicit pins. Prioritize board work ahead of reserve planning. By default, promote an issue one priority level if it is the last open dependency of another same-repository board item. At equal priority, prefer the issues with the most distinct downstream dependents in the latest intake graph. Break remaining ties at positive priority by project recency, then queue order. Urgent reviews and repairs with equal impact use FIFO ordering. The [opt-in impact trial](docs/operations.md#comparing-impact-scheduling) shares [ranking and explanations](src/ranking.ts) across intake, dashboard preview and worker claims. The queue stores the rollout choice separately from permissions. Score profiles by usable weekly headroom. Give Standard a [five-hour preference](docs/operations.md#current-execution-decision) when that window is plentiful, plus weight for approaching resets and weekly capacity that could be lost by waiting. Estimate each Standard profile's exchange rate between windows from its last seven days of paired deltas. Recompute the ordering with current reservation floors inside the SQLite claim transaction.
3. [Route by live quota](src/policy.ts). A provider limit or an empty window excludes a profile. Among available profiles, prefer one that can finish the job. Estimate costs from the 75th percentile of up to 30 recent observations for this profile, project and job kind. Defaults are three weekly percentage points and fifteen five-hour points. Estimates, pacing and the ten-minute allowance for meter lag affect ranking only. A verified limit after a completed turn allows normal verification to continue. An interrupted turn without a result can [return to the queue](docs/operations.md#current-execution-decision) after confirmed exhaustion. Workspace spending controls are separate.
4. SQLite atomically reserves a profile for each model turn and checks [overlapping work](src/risk.ts). Four model jobs can run together in any combination of roles. Approved work takes the first compatible slot. [Weighted maintenance](src/capacity.ts) uses remaining capacity. Product builds serialize per repository. Legacy tasks with disjoint fixed paths can overlap. Different base revisions, shared contracts and R3 work serialize. Tactus runs one heavy worker at a time. After export and a usage check, the profile can be reused during verification. The scheduler limits combined running and verifying jobs to seven. Reviews and specialists take priority.

## Autonomy and review

| Level | Work | Highest automatic action |
| --- | --- | --- |
| R0 | Planning, specialist checks and audits | Record findings or submit a bounded proposal |
| R1 | One supported TypeScript test | Merge after independent approval and protected CI |
| R2 | Other supported routine changes | Merge with required specialist evidence, final approval and protected CI |
| R3 | Sensitive paths or changes such as authorization | Security review required. Routine product work can earn clearance for the verified patch. |
| R4 | Production access, irreversible operations or unresolved decisions | Stop before execution |

The host checks the objective, exported files and edited lines for protected changes. For R3 product work, both host screening and a final independent low-risk approval must cover the exact job and patch digest. Existing holds, protected boundaries and explicit reviewer escalations persist across retries. The [planner](src/reserve.ts) selects evidence from the pinned revision. It has no publication credentials.

Production changes get a blind challenge test in a disposable guest. The author sees the original requirements and base. The host keeps the test separate from the exported patch. Architecture review starts at R2, security at R3 and performance review is triggered by the objective. The final reviewer waits for each assigned specialist, gets their reports and can explore the same pin. Specialists can veto. A blocked challenge or failed test requires inspection. When every assigned specialist has returned and there are concrete corrections with no veto, the supervisor combines the findings and uses the same repair limit as CI and final review. A verified candidate may already have a draft PR. Unresolved findings block readiness and merge.

Legacy [operator manifests](docs/operations.md#operator-approved-work) retain their original file and publication constraints. New work can span related files. [Publication decisions](docs/operations.md#publication-decisions) separate local implementation, permission to open a PR and authority to merge.

## Project adapters

[Registrations](projects/) supply repository identity, default branch,
work intake, guide hashes, verification and delivery settings. The
[GitHub adapter](adapters/github.ts) discovers candidate settings. The
[onboarding command](src/onboarding.ts) proposes an observer registration
and can exercise an approved image without dispatching a model.
[Execution adapters](adapters/) provide trusted commands and interpret
evidence. Scheduling, autonomy, review, credentials and publication remain
shared. A repository cannot supply host commands through its registration.

## How product instructions stay scoped

The [prompt builder](src/host.ts) runs from Conductor. The [guide selector](src/instructions.ts) supplies the TypeScript project's shared rules and domain guide. Builds and reviews also receive test guidance and, for Honest Onions, engine conventions. The [read-only source bundle](src/response.ts) excludes raw agent guides. Python jobs receive the reviewed `AGENTS.md` for their project. Conductor checks its digest before each turn and leaves operator-only README procedures out of the source bundle.

Python verification requires at least 30 MondaySync or 40 Cantori tests with no skips. The historical test helper grants apply only to legacy fixed-scope work. Product reviewers assess changes to tests against the original contract.

Each project supplies its own guidance directly. Register the reviewed files using LF-normalized SHA-256 hashes from the exact upstream revision. Missing or changed guidance holds the job before launch. When changing guidance, review the effect on authority, verify the new hashes and update the registration in the same rollout. Retain older pins only for guidance still suitable for outstanding assignments.

Conductor owns assignment selection, delegation, review and publication. The worker has a real shell and can see tracked files in its guest. The request to ignore other workflow prompts is behavioral. Isolation, tool selection, export checks and independent verification enforce the actual boundaries.

## Execution and verification

Linux owns scheduling, credentials, Git caches, Docker lifecycle and artifacts. Writes require the [separate publisher](docs/linux-isolation.md#independent-publisher) and a dedicated App. No operator fallback is available. Protect the host code and SQLite state. The worker receives no GitHub credentials or desktop checkout. The model service receives prompts, code and tool results. Both the model client and the execution guest lack external networking.

Each build uses a disposable non-root [Linux container](validation/start.ps1) with the pinned archive, local dependencies, no external network and no host Docker socket. Tactus uses a dedicated disposable [Linux VM](validation/engine/README.md) for Testcontainers. The builder lists changed paths in its result. The [host](src/scope.ts) resolves file types and creation flags against the Git tree and rejects traversal, ambiguous names and landed migration edits. Only named regular UTF-8 files cross back. The host reconstructs the patch and verifies it in a fresh environment.

- For defects the builder must demonstrate a baseline failure and passing fix to the reviewer. Legacy regression tasks additionally replay tests on the original code. All candidates require independent verification and review.
- Honest Onions runs `pnpm verify --all`. Tactus runs `pnpm verify` for changed packages and dependents. Python uses `python -m unittest`. These local checks do not cover every GitHub gate.

## Delivery and repair

The [delivery controller](src/delivery.ts) records a digest of the verified patch in the same transaction as the build outcome. The reviewer must explicitly identify a low-risk approval or actionable repair. Unsettled product choices, changes to trust or authority, external effects and material commitments require operator intervention. Independent reviewers handle routine engineering within those limits. This classification relies on model judgment in addition to fixed file and workflow constraints.

The host reconstructs the approved Git tree from the pinned base and sealed patch using a temporary index. It checks file names, types and modes, then creates a unique branch under `conductor/`. GitHub's commit mutation must see the expected branch head and return the expected tree. A board PR links its issue. Only that exact PR is exempt from duplicate detection during a repair. A local task needs explicit publication authorization. Both Python repos support approved issue intake and the same automated delivery path. Their protected CI runs Ruff, mypy and the full offline test suite on Python 3.13.

The integration process rechecks pending PRs independently of builders. When main advances, [reconciliation](src/reconcile.ts) checks eligibility and dependencies again. It tries the sealed patch on a fresh pin, reruns verification and requires fresh specialist and general approval. When a direct replay fails, [Git three-way replay](src/replay.ts) uses the original sealed tree, the old base and the new base. For unpublished conflicts the host keeps the clean files and exports only Git's conflicting paths from the worker. Conflict resolution has a separate budget of two turns per base and six per delivery. New replay attempts stop at 12 attempts or six hours. A GitHub conflict holds only the affected PR, releases queued reviews and preserves the branch and repair budget. Other CI continues. A replacement needs fresh verification and review. A clean published refresh uses a [head-checked branch update](https://docs.github.com/en/rest/pulls/pulls#update-a-pull-request-branch), verifies both parents and the reviewed tree, and waits for CI again.

[Proactive maintenance](docs/operations.md#maintenance-consent) defaults to off. A planner finding alone cannot authorize a build. Eligible changes open as drafts after local verification and safety checks. SQLite records published revisions, App reviews and operator commands. Review jobs wait until the host confirms the draft. Only explicitly public fields can become review comments. The host anchors findings to added lines, posts other findings in the review summary and keeps private evidence local. Repairs append to the same branch. After approval, only recorded App threads without human replies can be resolved automatically.

A changed head, owner, body, labels, tree, missing discussion entry or unrecognized automation stops progression. Human feedback is untrusted input. Only the pinned operator can issue commands. During reconciliation GitHub can still report a PR's recorded previous base. The host verifies the current main separately and checks the synchronized head against both parents and the expected tree. Merge checks always require the current base.

Required checks must be unique successes from GitHub Actions. Tactus permits the expected optional Semgrep skip and one exact neutral Grype report from GitHub Advanced Security about the scheduled `image-rescan` configuration. That report must have no annotations, must reference this PR and must accompany a unique passing Actions `image` check. Unknown results stop delivery. Repeated identical check failures suspend new PRs in the affected project.

Unresolved CI times out after six hours. The controller rechecks protections, eligibility, PR and main before a [head-bound squash merge](https://docs.github.com/en/rest/pulls/pulls#merge-a-pull-request). It verifies the resulting parent and tree. GitHub does not accept an expected base in this call, so a simultaneous main update can be detected after the merge. Inspect an alert before taking further action. No automatic rollback or deployment command runs. Existing repository workflows can deploy a merged change.

A concrete review objection or a failed test, typecheck, lint or format check can enqueue a new build. Both share two ordinary corrections after the initial build. [Independent review progress](src/repair-budget.ts) can authorize one more at a time on verified low-risk drafts. The ceiling of four includes operator grants. CI cannot extend the budget. [Effort selection](src/delivery.ts) uses the delivery's correction count for issue work. Replaying a patch or resolving a merge conflict leaves that count unchanged. CI feedback includes bounded source annotations where available. The original objective stays fixed. New product builds can adjust their file set during repair. Legacy grants retain their original bounds. The new build receives the prior patch and feedback as untrusted data, reruns verification, and must earn a fresh approval. CI repairs append to the same PR with a head check. Other failures, exhausted attempts and ambiguous writes stop for inspection. The SQLite inbox records the handoff even when Windows suppresses notifications.

## Waiting, failures and handoff

The [systemd service](src/conductor.service) starts the
[trusted launcher](src/linux-launch.ts), which checks the binding, inventory,
receipt and queue before starting the [supervisor](src/supervisor.ts).
The [scheduler](src/scheduler.ts) releases the dashboard and queue on replacement so the launcher can start the selected release while earlier children finish under their original watchdogs. Independent children handle discovery, planning, integration, reconciliation and individual jobs. The model limit is 40 minutes and the worker watchdog allows 85 minutes including validation. The [operator dashboard](http://127.0.0.1:43127) shows the current release, phase, capacity, decisions and outcome metrics. The campaign stops accepting work at midnight Eastern on February 23, 2027. A pause stops new turns and lets active work finish.

- **Queued** work waits for eligible capacity, Docker and a matching local image. Dispatch does not install dependencies or buy capacity.
- **Held** records a failed or rejected attempt. Check delivery status for an active repair before intervening. A held delivery needs operator inspection. Interrupted model jobs are held on recovery after 90 minutes. An unchanged exported patch held before review can be reverified locally. A failed verification cannot authorize publication.
- **Ready** work has a Git commit at `refs/conductor/builds/<id>` in its project repository, verification evidence in `tests.log` and, where applicable, `before.log`, and a review in `data/runs/<id>-review/result.md`. Check current main and overlapping patches before publication. The local review does not satisfy Tactus post-merge deep review obligations.
