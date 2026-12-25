# Project integrations

The [registry](../src/registry.ts) lists the enrolled projects, review focus,
autonomy, test floors and required checks. Review the
[onboarding steps](../README.md#onboarding-a-project) before adding a project.

## Board build scope

- Honest Onions and Tactus use Ready status and Agent executor on their
  GitHub Project boards.
- MondaySync and Cantori use an explicit `Ready` issue label. The absence of
  a board grants no approval by itself.

All four default to Managed. See [project autonomy](../README.md#project-autonomy)
and [publication decisions](../README.md#publication-decisions). Product
ownership and temporary exclusions belong on the issue or board. Specific
implementation files are selected in the isolated checkout.

## Branch rules

[MondaySync](https://github.com/richard-berg/monday-to-azure/rules/30410758)
and [Cantori](https://github.com/richard-berg/cantori-attendance/rules/30410767)
require up-to-date PRs, linear history and GitHub Actions checks named
`lint`, `typecheck` and `test` on main. GitHub enforces full commit pins
for Actions. The diagnostic also checks that default workflow tokens have
read access only and cannot approve PRs. Python workers can reuse a reviewed
local image across main revisions if both requirements files have identical
Git entries. Changed dependency inputs require a new reviewed image.

The app restrictions in [Honest Onions](https://github.com/richard-berg/honest-onions/rules/30337307),
[Tactus](https://github.com/richard-berg/tactus/rules/30337313),
[MondaySync](https://github.com/richard-berg/monday-to-azure/rules/30410760)
and [Cantori](https://github.com/richard-berg/cantori-attendance/rules/30410768)
cover branch creation, updates and deletion outside the existing
`refs/heads/renovate/**` exception. That naming exception applies to any
writer. Treat Renovate branches as untrusted. Before optional App installation, the only exempt actor is the
repository admin role. This applies to future admins too. GitHub
[skips that rule and its bypass event](https://github.blog/changelog/2025-09-10-github-ruleset-exemptions-and-repository-insights-updates/)
for the exempt role. Keep this ruleset separate from the `main` rulesets.
Those still require a PR, checks from GitHub Actions and linear history, and
prevent deletion and force pushes. They have no bypass list.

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
  fallback or the Honest Onions private export. Keep Tactus database tests on a
  dedicated runner with its own Docker engine. Never pass the host Docker socket
  into an agent workspace.
