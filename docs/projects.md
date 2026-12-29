# Project integrations

The [project registrations](../projects/) list the enrolled projects, review focus,
autonomy, test floors and required checks. Review the
[onboarding steps](operations.md#onboarding-a-project) before adding a project.

## Updating registered guidance

After independent review of a same-repository product PR, keep it open at
the reviewed head. In a clean private Conductor worktree run the following
with the full reviewed SHA. Save the proposal separately from the registration.

```powershell
node src/guide-proposal.ts PROJECT PR REVIEWED_HEAD > proposed.json
```

The command reads GitHub and prints a proposed project registration. It reports
the base, head, Git blob IDs and normalized hashes on stderr. An explicit SHA
binds the comparison. It does not prove approval. Compare the evidence with
the independent review and inspect the upstream guide diff, including any
changes in authority. Require an explicit owner decision for new authority.
Never accept a hash from a worker or a stale review.

Submit just the verified registration change in a separate reviewed Conductor
PR. Re-run the command against the same head before merging. Confirm the
selected release accepts both sets of guides before the product PR lands.
A new head needs another review. Keep the overlap until the product change
has landed and older work has drained. Release selection remains separate.

For a squash merge, append `--retire QUEUE_SNAPSHOT` with a fresh private
SQLite backup of the authoritative queue. The proposal removes only the
predecessor hashes when the registered guides on main match the PR and
the snapshot shows no outstanding work. Older attempts without a direct
terminal delivery record also prevent automatic retirement, even when a
successor has landed. A stale or unrelated snapshot
cannot establish this. Check again before accepting the retirement PR.
Keep the pins if the queue, review, or deployment state is uncertain.

## Standard adapters

Each filename is a lowercase repository key with up to 36 letters, digits
and hyphens, starting with a letter. The [loader](../src/registry.ts)
validates registrations before scheduling. The local `folder` labels
session usage. Workers use separate bare mirrors and disposable worktrees.
Product decisions belong in the product repository. Review any proposed
`AGENTS.md`, roadmap or requirements guide before accepting its hash.
Guide checks normalize CRLF. All projects use the reviewed upstream Markdown
directly. Pin each guide from the reviewed Git blob. A worktree copy or local
replacement cannot substitute for a different upstream guide.

| Layout | Image inputs | Verification |
| --- | --- | --- |
| Python 3.13 | Optional root `requirements.txt` and `requirements-dev.txt`, binary wheels only | `python -m unittest` or `python -m pytest`, with `minimumTests` and no skips. The image includes Git |
| Node 26 with npm | `package.json` and `package-lock.json` | `npm run verify` or `npm run test` |
| Node 26 with pnpm | `package.json` with a pinned pnpm version and `pnpm-lock.yaml` | `pnpm run verify` or `pnpm run test` |

The [discovery adapter](../adapters/discovery.ts) reports workflows and
devcontainer files for review. The [image builder](../adapters/images.ts)
uses named Git blobs and disables Node installation scripts. It never runs
a product Dockerfile. The host fixes the [suite arguments](../adapters/execution.ts).
For a standard Node project the exit status of the selected script is
the evidence. Confirm the script actually runs meaningful checks before
enabling work. A changed install plan or input invalidates the approval.

Custom workspaces, services, native builds or other package managers may
need a reviewed execution adapter. Existing registrations retain their
approved recipes in `validation/build.ps1`. The [workspace checks](../adapters/workspaces.ts),
[legacy work orders](../adapters/historical.ts) and
[CI exceptions](../adapters/review.ts) cover existing special cases.
New projects cannot select another project's legacy profile.

## Board build scope

- Honest Onions and Tactus use Ready status and Agent executor on their
  GitHub Project boards.
- MondaySync, Cantori and Beancount Household use an explicit `Ready` issue
  label. The absence of a board grants no approval by itself.

These five projects default to Managed. See [project autonomy](operations.md#project-autonomy)
and [publication decisions](operations.md#publication-decisions). Product
ownership and temporary exclusions belong on the issue or board. Specific
implementation files are selected in the isolated checkout.

### Moving a Beancount test

As a standalone assignment a regular module in `tests/test_*.py` can
move to another unused name in the same directory. Keep every byte and
use the normal deletion plus creation inventory. The host checks both
names for callers on the pinned base and again at reconstruction. It
compares every passing pytest ID in separate baseline and candidate
guests, allowing only the module path to differ. A lost case, changed
upstream source, ambiguous destination, protected control or missing
evidence stops the move. A standalone test deletion remains ineligible.

## Conductor dashboard pilot

The [Conductor registration](../projects/conductor.json) is restricted to
`richard-berg/conductor` on `main`, with directed autonomy. A selected supervisor can queue a fresh, explicitly authorized dashboard
draft or a private [dashboard pilot](operations.md#directed-dashboard-pilot).
The project allows automatic delivery, but every pilot assignment remains
local. Its grant excludes publication. Read-only maintenance reports can
file issues without initiating builds. The generic discovery command
still reserves this name. The [operator publishing procedure](operations.md)
remains in effect until protected PR cutover.

The [CI workflow](../.github/workflows/check.yml) runs `pnpm check` on
Linux with read-only contents access. The pilot needs read
access to issues, comments, metadata, contents and branch rules.
The separate reporting path needs Issues write permission for the App.
It requests an issue-only token. The pilot does not require write access
to contents or PRs. Branch protections and code publication permissions
remain separate cutover requirements.

Use a private source worktree with its own empty `data/` and a verified,
owner-authored GitHub main commit. Run the following with Node 24.21.0,
a native Linux Docker engine, the Dev Container CLI and GitHub CLI available. Inspect the
guidance pin and install inputs before approving the image in this private
queue. Stop if the tip changes.

```powershell
$sha = git rev-parse HEAD
node src/main.ts check-project conductor
node src/main.ts prepare-image conductor $sha
node src/main.ts approve-image conductor $sha
node src/main.ts onboard richard-berg/conductor --trial
```

The first diagnostic initializes the private Git mirror and reports the
missing image. The image uses a digest-pinned Node 24.21.0 base, the
reviewed package manager and frozen lockfile. The offline trial exports
one temporary Markdown file, runs the compiler and Node tests in a fresh
worker, and reconstructs the candidate for review. The lifecycle job verifies installation and recovery separately. Check `trial.result` and the run's `tests.log`.
Unmet branch rules still produce a nonzero diagnostic exit even when
the trial passes. A passing trial grants no dispatch or release authority.

## Branch rules

[MondaySync](https://github.com/richard-berg/monday-to-azure/rules/30410758),
[Cantori](https://github.com/richard-berg/cantori-attendance/rules/30410767)
and [Beancount Household](https://github.com/richard-berg/beancount-household/rules/30453054)
require up-to-date PRs, linear history and GitHub Actions checks named
`lint`, `typecheck` and `test` on main. GitHub enforces full commit pins
for Actions. The diagnostic also checks that default workflow tokens have
read access only and cannot approve PRs. Python workers can reuse a reviewed
local image across main revisions if both requirements files have identical
Git entries. Changed dependency inputs require a new reviewed image.

[Honest Onions](https://github.com/honest-onions/honest-onions/rules/30337307)
and [Tactus](https://github.com/tactus-project/tactus/rules/30337313)
require dependency PRs from a fork. Use [Forking Renovate](https://github.com/apps/forking-renovate).
The working branch lock covers local `renovate/**` refs.
It excludes only `refs/heads/main` and `refs/heads/gh-readonly-queue/main/pr-*`
so GitHub can create temporary refs and land a passing queue entry. Treat
temporary refs as untrusted. Any writer can use those names. Keep repository
write access limited to Richard and the publisher App. Review new writers
and Apps before granting access because they could enqueue eligible PRs.
The diagnostic checks effective branch rules. Audit writers separately.

The app restrictions in [MondaySync](https://github.com/richard-berg/monday-to-azure/rules/30410760),
[Cantori](https://github.com/richard-berg/cantori-attendance/rules/30410768)
and [Beancount Household](https://github.com/richard-berg/beancount-household/rules/30513733)
cover branch creation, updates and deletion outside the existing
`refs/heads/renovate/**` exception. That naming exception applies to any
writer. Treat Renovate branches as untrusted.

Only the repository admin role and the configured publisher App may bypass
the working branch lock. The role includes future admins. GitHub
[skips that rule and its bypass event](https://github.blog/changelog/2025-09-10-github-ruleset-exemptions-and-repository-insights-updates/)
for exempt actors. Keep this ruleset separate from the `main` rulesets.
Those still require a PR, checks from GitHub Actions and linear history, and
prevent deletion and force pushes. They have no bypass list.

## File removal in managed work

For in-scope source or documentation removal, a builder reports the original path
with `before` set to `DELETE` and `after` empty. A rename pairs that removal with
a write to the destination. A missing file alone never authorizes removal.

The host checks the pinned regular file, the guest's deletion and the complete
Git patch. Verification repeats the removal in a fresh environment. Reviewers
see the old and new paths separately. A changed source on main stops replay.
Managed operator goals need a planner-assigned proposal ID. Main recovery,
including an existing assignment selected for recovery, cannot remove files.
This protocol also excludes migrations, tests, sensitive controls and manual
jobs. Cantori still requires audience evidence on an added line, so a deletion
without additions cannot qualify. See [the eligibility check](../src/scope.ts).

## Validation environments

- [Python devcontainers](../validation/python/README.md) support offline development
  and tests for MondaySync and Cantori. Export before stopping. Keep independent
  verification in a fresh, read-only container.
- [Honest Onions](../validation/typescript/README.md) runs pinned TypeScript
  builds across the workspace. A fresh devcontainer reruns the full
  repository checks before independent review. Keep existing test coverage intact.
- [Tactus](../validation/engine/README.md) runs Testcontainers against a disposable
  Linux VM per worker. Protected changes require review. Preserve existing test contracts.
- Tactus and Honest Onions use their own Linux volumes. Treat their existing
  interactive containers as privileged. For unattended work, use separate clones
  without personal auth volumes, VS Code credential forwarding, paid-provider
  fallback or the Honest Onions private export. Keep Tactus PostgreSQL and
  Garage tests on a dedicated runner with its own Docker engine. Never pass
  the host Docker socket into an agent workspace.
