# Honest Onions offline builds

For routine validation use the [onboarding trial](../../docs/operations.md#onboarding-a-project).
The focused isolation test below uses an existing local audit worktree.

Use PowerShell Core 7.4+, a dedicated Linux Docker Engine, Git, tar and the Dev Container
CLI. Run the following from Conductor after reviewing the dependency changes.

```powershell
$worktree = 'watch-honest-onions-68ac5f1fba655381'
$sha = git -C "data/work/$worktree" rev-parse HEAD
./validation/build.ps1 -Project honest-onions -Base $sha
node validation/typescript/smoke.ts $worktree
```

Only image preparation needs network access. The build context contains the
trusted Dockerfile, workspace manifests, workspace settings and lockfile.
The image pins Node 26 on Debian and pnpm 12.11.2. Dependency installation
uses the frozen lockfile with scripts disabled. The esbuild and Linux
embedded PostgreSQL setup scripts run in a separate offline step.

Each session gets a fresh Git archive and a local baseline for `origin/main`.
No remote or workstation Git metadata is installed. Everything runs as
`nobody`, with a read-only root, no capabilities, no host mounts and no
external networking. The workspace is 2 GiB of executable temporary storage
for source, dependencies and test executables. The container has an 8 CPU
quota and a 10 GiB memory limit. The launcher disables automatic dependency
reinstallation in the temporary home after copying the prebuilt tree.

[Product work](../../docs/operations.md#project-autonomy) selects related files inside
the worker. Conductor exports named files and verifies the exact patch in
a fresh worker with `pnpm verify --all`. All seven checks must pass. Missing
steps, cached summaries or a nonzero exit hold the job. Match the current
golden-file notice against the host export, including existing tests, fixtures
and reference data. Review changes against the product contract. A missing
or inconsistent notice holds the job.
Fixed paths and baseline regression tests apply to legacy work orders.

The isolation test checks new test export and rejection of a linked
directory. It makes no model calls and never publishes.
