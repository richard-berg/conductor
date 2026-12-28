# Offline Tactus PostgreSQL and Garage tests

Use Docker Desktop in Linux mode on x86-64 with working KVM in the Linux
backend, PowerShell 7.4+, Git, tar, Node and the Dev Container CLI. The
worker and launcher have separate memory limits of 10 GiB and 5 GiB. The
VM has 4 GiB and four virtual CPUs. There is no fallback to a desktop daemon
for Testcontainers.

## Prepare and test

Review the pinned Tactus revision and dependencies in the local bare cache.
Use an isolated Conductor trial workspace with its own cache and queue.
The build uses the network to fetch the toolchain, Linux packages, npm
dependencies, PostgreSQL and Garage. Review the resulting worker and
launcher before recording approval in that workspace.

```powershell
$worktree = 'watch-tactus-<first 16 hex digits of the reviewed revision>'
$sha = git -C "data/work/$worktree" rev-parse HEAD
node adapters/engine.ts
./validation/build.ps1 -Project tactus -Base $sha
# After reviewing both images
node src/main.ts approve-image tactus $sha
node validation/engine/smoke.ts $worktree
```

The smoke test uses the existing audit worktree and opens the trial queue
read-only to check the approval. It cannot create or repair a tag, queue
work or approve an image for production. It makes no model calls.

The build and intake require one exact quoted image reference per fixture
in the pinned Tactus tree. Comments are ignored. A URL inside a string
cannot hide another reference on the same line.

| Tactus fixture | Image | Local digest |
| --- | --- | --- |
| `packages/test-db/src/global-setup.ts` | `postgres:17-alpine` | `postgres.sha256` |
| `packages/object-store/src/fixtures/garage.ts` | `dxflrs/garage:v2.6.0` | `garage.sha256` |

Review any upstream change before updating a pin. `node adapters/engine.ts`
prints both references and the launcher tag. Its suffix is the SHA-256 of
the lowercase PostgreSQL and Garage hex digests joined by a colon, in that
order, without a newline. The `conductor-engine:pg-garage-stream-<hash>` tag leaves
the PostgreSQL-only launcher available to earlier releases.

The guest carries the original registry manifests and Linux amd64 layers.
At boot, containerd imports both archives locally into the guest's `moby`
namespace. Startup checks both exact references before handing the engine
to the worker. The smoke test runs Garage's version command with pulls
disabled and exercises PostgreSQL role tests. Qualify the entire workspace
separately with `pnpm verify --all` in a fresh offline worker.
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
forwards the engine API on port 2375 and fixture ports 52000–52063 on
the job's loopback interface. These ports have no host publication. Never
attach this launcher to a shared network. The Docker API is unauthenticated
within that one job.

The guest's socat relay waits up to the launcher lifetime for a reply
after the client closes its input. A shorter half-close timeout can
silently truncate Docker exec output, including a PostgreSQL dump.
The smoke test requires all 128 KiB from a delayed command in the guest.
Rebuild and independently approve the new launcher before running Tactus.
Keep the previous tag and image for older releases. Existing approvals
do not authorize a different image ID.

[Testcontainers configuration](https://node.testcontainers.org/configuration/)
points to that private engine and disables Ryuk. Conductor destroys the whole
VM when the session ends. The launcher also has a 50-minute lifetime limit.
If the supervisor is interrupted, inspect `docker ps --filter label=conductor.engine`.
The label value is the full owning worker ID. Confirm the job is inactive
before stopping its launcher and worker.

## Job scope

[Product work](../../docs/operations.md#project-autonomy) selects related files inside
the worker. Fixed paths and baseline regression tests apply to legacy work
orders. For routine onboarding use the [local trial](../../docs/operations.md#onboarding-a-project).

For a newer verified main, automatic intake can reuse a reviewed image only
if the install inputs, applicable archive attributes, both fixture blobs and
engine inputs match. [Image approval](../../docs/operations.md) records the
immutable worker and combined launcher IDs. Builds, baseline checks,
candidate verification and challenges launch workers by the approved ID.
Before granting KVM, the supervisor checks the running worker against that
ID and checks both tags against the approved pair. A mismatch stops startup.
Both the device group probe and the VM use the approved launcher ID, so
a later tag change cannot redirect either command.

With `regression` enabled, Conductor starts a second worker, restores the
original source in that worker and runs only the new tests. A failed assertion
must be present in `before.log`. An unavailable engine or empty suite fails
this check. A fresh worker then runs `pnpm verify` for the changed packages
and their dependents. Conductor checks all five steps and compares the
resulting file bytes to the exported patch. Review sees that evidence.
The Tactus worker and verifier allow 18 minutes for this command, including
the reference seed cases whose individual limits are 180 and 720 seconds.
This does not certify the entire monorepo. The pre-push command remains
`pnpm verify --all`. The smoke test never publishes.
