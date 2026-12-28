# Disposable Python devcontainers

Use PowerShell 7.4+, Docker Desktop in Linux mode, Git, tar and the Dev Container CLI.
The launcher expects a trusted Conductor worktree under `data/work` and the existing
validation image tagged with that exact commit. It never builds or pulls an image.
Run the launcher as the owner of the worktree. Reject unexpected Git ownership.

From the Conductor root, run the test suite in a fresh container with automatic cleanup.

```powershell
./validation/start.ps1 -Project monday-to-azure -Worktree monday-review -Test
./validation/start.ps1 -Project cantori-attendance -Worktree cantori-baseline -Test
```

For an interactive engineering session, omit `-Test`. The container starts with
the committed source plus tracked edits to existing top-level Python files.
It excludes untracked files, desktop settings and Git metadata. The checkout
and temporary directory are memory-backed. The root filesystem is read-only.
The container has no external network, Docker socket, or agent credentials.

```powershell
$id = ./validation/start.ps1 -Project monday-to-azure -Worktree monday-review
docker exec -it -w /source $id sh
docker exec -w /source $id python -m unittest
$candidate = ./validation/save.ps1 -Container $id -Files monday_fns.py,test_end_to_end.py
Get-Content "$candidate/base.txt"
git diff --no-index -- data/work/monday-review/monday_fns.py "$candidate/monday_fns.py"
```

Review every exported file before applying changes. A diff returns 1 for differences.
Run the existing read-only verification on the reviewed candidate before integration.
Once the export is confirmed, run `docker stop --timeout 2 $id`. Stopping destroys
all edits in the session. No automatic publication or recovery is provided.

The trusted Windows supervisor runs these commands. Keep Docker control and model
credentials outside the worker. Native builds launch the same environment with
a dedicated MCP stdio server. Its only tool sends scripts over stdin to a fixed
Linux container. The server refuses non-isolated containers. For each enrolled
Python build, Conductor supplies a temporary Codex CLI configuration that approves
only `worker.linux_shell`. It grants no approval to other tools or sessions. The
Windows shell and unified execution tools stay disabled. Command text goes to
the fixed container over stdin. Only session IDs, times and exit status are
recorded in `data/linux-worker.jsonl`. Scripts and output are omitted from that log.

Run `node validation/python/smoke.ts` with the Monday review worktree and pinned
image available. This checks CLI config parsing, the stdio protocol, a disposable
edit, the test suite, restricted export and cleanup without sending a model request.

## Native Linux verification trial

On a private Linux trial host with Git, Node 24 and local Docker access, supply
the existing approved Monday and Cantori validation image IDs in that order.
Each must be a full `sha256:` ID. Use a private temporary directory.

```sh
node validation/python/linux-verification.ts "$MONDAY_IMAGE_ID" "$CANTORI_IMAGE_ID"
```

The trial sets its process umask to `0077` and creates temporary synthetic
repositories. It expects one specific regression failure on each baseline
and a passing candidate, checks both output streams and host permissions,
then removes its temporary directories. It uses no product checkout, queue,
build, pull or network service. It exercises the verifier directly and does
not test approval, replay orchestration or the real project suites.

On Linux, verification sends only regular stage-zero index entries from the
scoped checkout, reading their bytes from the candidate or baseline export.
The index must fit in 16 MB and have UTF-8 paths without control characters,
backslashes, colons or traversal. Links and submodules are unsupported.
File contents are limited to 128 MiB in total. The guest needs a 256 MiB
tmpfs at `/source` owned by UID and GID 65534. The guest can change the
permissions of its own disposable copy. No host checkout is mounted.
Output beyond the 16 MB capture limit cannot establish verification.
Windows verification retains its read-only bind mount.
