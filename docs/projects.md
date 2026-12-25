# Project integrations

The [registry](../src/registry.ts) lists the enrolled projects, review focus,
allowed reliability work, test floors and required checks. Review the
[onboarding steps](../README.md#onboarding-a-project) before adding a project.

## Board build scope

- Honest Onions covers engine amounts, recipe graph ordering, scheduling,
  rendering, shopping lists, allergens and recipe or interface diffs.
  Cook mode permits a limited amount helper change and a new API test.
- Tactus covers synthetic IDs, validation, stage ordering, shape, calendar and
  RSVP generation in foundations. Sensitive data, infrastructure, audience
  work and unresolved operator decisions stay out of automatic builds.
- MondaySync and Cantori continue to use local task files.

The [intake rules](../src/intake.ts) map eligible issues to paths.
Tactus #129 remains operator-owned. The [reliability planner](../src/reserve.ts)
also supports projects without a board.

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
- [Honest Onions](../validation/typescript/README.md) supports pinned TypeScript
  engine changes, the cook amount helper and new tests. A fresh devcontainer reruns the full
  repository checks before independent review. Existing tests are protected.
- [Tactus](../validation/engine/README.md) runs Testcontainers against a disposable
  Linux VM per worker. Only selected synthetic modules and new synthetic tests
  can be exported. Keep existing tests and protected paths unchanged.
- Tactus and Honest Onions use their own Linux volumes. Treat their existing
  interactive containers as privileged. For unattended work, use separate clones
  without personal auth volumes, VS Code credential forwarding, paid-provider
  fallback or the Honest Onions private export. Keep Tactus database tests on a
  dedicated runner with its own Docker engine. Never pass the host Docker socket
  into an agent workspace.
