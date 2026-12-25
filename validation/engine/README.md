# Offline Tactus database tests

Use Docker Desktop in Linux mode on x86-64 with working KVM in the Linux
backend, PowerShell 7.4+, Git, tar, Node and the Dev Container CLI. The
worker and launcher have separate memory limits of 10 GiB and 5 GiB. The
VM has 4 GiB and four virtual CPUs. There is no fallback to a desktop daemon
for database tests.

## Prepare and test

Review the pinned Tactus revision and dependencies in the local bare cache.
Run the following from Conductor. The build uses the network to fetch the
toolchain, Linux packages, npm dependencies and PostgreSQL. The smoke test
uses the existing audit worktree for this revision and makes no model calls.

```powershell
$job = (Get-Content -Raw ./tactus-uuid-range.json | ConvertFrom-Json)[0]
./validation/build.ps1 -Project tactus -Base $job.base
node validation/engine/smoke.ts
```

The build checks the image digest in Tactus's Testcontainers setup against
`postgres.sha256`. A change requires reviewing the upstream pin and updating
the local digest. The guest image carries the verified OCI index and Linux
amd64 layers so the guest can resolve the pinned image without a registry.
The Node image uses the frozen workspace lockfile with install scripts disabled.

## Isolation

The unprivileged devcontainer receives only a Git archive, preinstalled
dependencies, and approved candidate files. It has no external network,
Docker Desktop socket, KVM device, credentials or host bind mounts. The
supervisor starts a separate, read-only QEMU launcher in that worker's
network namespace. Only the trusted launcher receives `/dev/kvm`.

The worker has full control of its disposable guest Docker engine. Treat
everything in the guest as untrusted. The guest has no shared folders,
persistent disks or default route. [QEMU restricted user networking](https://www.qemu.org/docs/master/system/invocation.html)
forwards the engine API on port 2375 and database ports 52000–52063 on
the job's loopback interface. These ports have no host publication. Never
attach this launcher to a shared network. The Docker API is unauthenticated
within that one job.

[Testcontainers configuration](https://node.testcontainers.org/configuration/)
points to that private engine and disables Ryuk. Conductor destroys the whole
VM when the session ends. The launcher also has a 50-minute lifetime limit.
If the supervisor is interrupted, inspect `docker ps --filter label=conductor.engine`.
The label value is the full owning worker ID. Confirm the job is inactive
before stopping its launcher and worker.

## Job scope

[The example task](../../tactus-uuid-range.json) permits an edit to
`packages/synthetic/src/random.ts` and one new test. Existing TypeScript tests,
dependencies, harness code, schema and migrations cannot be exported.
Use `node src/main.ts add FILE.json` only for reviewed tasks on current main.

The allowed source modules under `packages/synthetic/src/` are `random.ts`,
`generate.ts`, `shape.ts`, `calendar.ts`, `validate.ts` and `stages/rsvps.ts`.
Each job selects a subset. New files must be top-level `*.test.ts` files in
that package's source directory. Explicit coverage jobs can pass source files
to the reviewer through `reviewSources` without granting export permission.
For a newer verified main, automatic intake can reuse the local dependency
image of a reviewed build only if all install inputs, archive attributes and
`packages/test-db/src/global-setup.ts` match. The database pin must still
match the local engine.

With `regression` enabled, Conductor starts a second worker, restores the
original source in that worker and runs only the new tests. A failed assertion
must be present in `before.log`. An unavailable engine or empty suite fails
this check. A fresh worker then runs `pnpm verify` for the changed packages
and their dependents. Conductor checks all five steps and compares the
resulting file bytes to the exported patch. Review sees that evidence.
The Tactus worker and verifier allow 18 minutes for this command, including
the reference seed cases whose individual limits are 180 and 720 seconds.
This does not certify the entire monorepo. The pre-push command remains
`pnpm verify --all`. No Conductor job pushes or merges.
