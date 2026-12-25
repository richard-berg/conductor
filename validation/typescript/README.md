# Honest Onions offline builds

Start with a reviewed commit in Conductor's bare Git cache. The example
[recipe ordering task](../../onions-topo-order.json) pins the first supported
revision. Check that the pinned commit still matches upstream before queuing.

Use PowerShell 7.4+, Docker Desktop in Linux mode, Git, tar and the Dev Container
CLI. Run the following from Conductor after reviewing the dependency changes.

```powershell
$job = (Get-Content -Raw ./onions-topo-order.json | ConvertFrom-Json)[0]
./validation/build.ps1 -Project honest-onions -Base $job.base
./validation/start.ps1 -Project honest-onions -Worktree watch-honest-onions-68ac5f1fba655381 -Test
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

For a new task, list each existing TypeScript source file under
`packages/engines/src/{core,render,scale,schedule}/` or new
`packages/engines/test/<name>.test.ts` file explicitly. Cook mode also supports
the body of `edgeAmount` and existing named engine imports in
`apps/api/src/routes/cooks.ts`, plus new `apps/api/test/<name>.test.ts`
files. Existing tests,
scripts, manifests, fixtures and schema files cannot be exported. Queue a
reviewed JSON array with `node src/main.ts add FILE.json`. The scheduler uses
the local image for that exact commit. [Automatic board builds](../../README.md#automatic-board-builds)
use fixed local scopes and a verified main revision. They require new tests.

The worker runs `pnpm verify`. Conductor exports only the listed files,
records the patch, then runs `pnpm verify --all` in another fresh worker.
For regression jobs a separate worker restores the original production
files and runs the new tests. Vitest must report an assertion failure.
All seven checks must pass. Missing steps, cached summaries, changed golden
files or nonzero exit status hold the job. Include the relevant engine source
in `reviewSources` for test-only jobs so the reviewer sees the implementation
without giving the build permission to change it. Check the supervisor's
`data/runs/<id>/tests.log` and the independent review before using a patch.
No task publishes changes.

Run `node validation/typescript/smoke.ts` against the pinned example image and
audit worktree to check session isolation, new test export and rejection of a
linked directory. This uses no model calls.
