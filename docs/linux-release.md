# Linux installation and release selection

**The Linux service requires the host support from [PR #196](https://github.com/richard-berg/conductor/pull/196).**
Verify that the reviewed release includes that support for host tools, Codex
profiles and publisher identity. This also applies to rollback targets.
Installing the bootstrap alone does not provide those capabilities.

**Linux support for private Python verification is also a rollout prerequisite.**
Before cutover, verify on disposable Linux infrastructure that the Python
test guest can read a private worktree created under the service's
`UMask=0077` and run the expected tests. Keep rollout blocked until this
works without relaxing the service umask or exposing private files.

Restrict access to the service's loopback network namespace to trusted
users and processes. The operator and selector must reach the dashboard
in that namespace. Anyone who can reach or impersonate the listener on
`127.0.0.1:43127` can interfere with dashboard operations or handoff.
A private home and a dedicated account do not isolate loopback. Keep
untrusted users, workers and containers out of the namespace and do not
forward the port.

Use a dedicated unprivileged Linux account with a private, canonical home
directory (mode 0700, simple absolute path without spaces), a local filesystem
with working locks and atomic renames, and a persistent systemd user manager.
An administrator must provision the account and arrange lingering if the
service must run after logout. Run the following procedure in that account's
own login session. Use its default user unit search path and a clean, trusted
environment. Do not override HOME, the session bus, Node startup options or
the systemd configuration directories.

| Purpose | Path under the account's home |
| --- | --- |
| Installation, release lock, pointers, approvals and receipts | `.local/share/Conductor` |
| Trusted bootstrap and inventoried releases | `.local/share/Conductor/{bootstrap,releases}` |
| Native logins, optional plan grants and public App pins | `.local/share/Conductor/{codex,plans,publisher}` |
| Queue, STOP, artifacts and supervisor-home.txt | `.local/state/Conductor` |
| User service | `.config/systemd/user/conductor.service` |

Keep these directories outside all worktrees and inaccessible to workers.
The service account, its user manager and host tools are trusted. Anyone
with that account's privileges can replace an approval. Protect the Docker
engine and its credentials accordingly. Use PowerShell Core 7.4 or newer,
Node 24.21.0 at `/usr/bin/node`, Git with public HTTPS access to Conductor,
tar and an independently reviewed local Docker engine and immutable validation
image. Provide the supervisor's tools on `/usr/local/bin:/usr/bin:/bin`.
Provision credentials and any separate project permissions independently.

## Install the trusted bootstrap

From a clean, independently reviewed tools worktree, inspect the deploy
script, installer, bootstrap, [WAL helper](../src/linux-wal.ts), inventory
reader and [unit](../src/conductor.service).
Keep the exact candidate available as Git objects in that repository.
Check the tools checkout, account, environment and binary paths independently.
The tools commit must differ from the release commit.

```sh
umask 077
pwsh -NoProfile -NonInteractive -File ./deploy.ps1 -Install
```

This Linux-only installation step takes the same `deploy.lock` as selection.
It creates private installation directories, installs the reviewed bootstrap
and user unit, reloads the user manager and enables the unit. It never selects
a release, starts the service or creates an approval. A missing state directory
on first install gets an initialized queue with no jobs and STOP present.
If the directory already exists it must contain a regular, single-link
Conductor database. The installer and bootstrap run SQLite's full
`PRAGMA integrity_check`, `PRAGMA foreign_key_check` and read-only schema
checks before each supervisor launch and during installation checks.
A stale index key can hide a project pause from indexed lookups even when
`quick_check` passes. The installer and bootstrap never initialize or
migrate an existing database. The bootstrap pins the table and index
declarations from a fresh queue, including all three outcome tables. Positional
writes require the original column order. A missing outcome table could otherwise
be recreated empty, hiding lost history. Additional optional tables are allowed.
Extra unique indexes on baseline tables are refused because they can change
which rows a write replaces. The pending notices view must expose the expected
columns, though its definition can vary with project registrations.

### Queue recovery checks

SQLite can stop recovery at a damaged write-ahead log (WAL) frame and still
report a healthy database. That can erase a project pause and its operator
request receipt from the recovered view. During startup, release validation and
drain checks, a separate process copies the database and any WAL into a
private temporary directory. Drain checks recheck STOP after inspection. Allow temporary space for both files and the recovered database's
growth. Only the copy undergoes SQLite recovery and checkpointing. This keeps
verification from creating sidecars, changing shared-memory read marks or
releasing a running writer's locks.

SQLite must recover and apply all frames of the current generation. After a
normal WAL restart, older frames can remain beyond the last commit. The helper
checks generation order, salts, commit boundaries and checksum continuity to
distinguish that case from a damaged current transaction. If shared memory
exists, its two WAL index headers must agree with each other and identify the
same committed state as independent recovery. A stable running queue can pass.
Changes during verification, ambiguous tails, rollback journals or conflicting
recovery evidence block startup.

If verification fails, keep STOP present and preserve the database and
sidecars together. Check for concurrent writes and available temporary space.
Retry after writers drain if capture was unstable. Never delete, truncate or
checkpoint a suspect WAL to pass verification. A missing WAL or a clean cut
at a commit boundary without independent evidence can be undetectable.
Reconcile expected pauses and receipts independently before recovery.

Inspect any unexpected binding, bootstrap or unit change. Stop if an existing
state directory has a missing, empty, damaged or incompatible database. Even
equivalent SQL written differently can fail the declaration check. Review schema
changes and update the trusted bootstrap independently before cutover.
Recover partial setup under operator control. Never point a second supervisor
at active state or delete a binding to make a migration pass.

Start with an empty paused installation. Keep earlier state offline for recovery.

Verify registered project guidance against the approved revisions. The
installer supplies no profiles, App keys or local guidance overrides.

## Authenticate release checks

Use the trusted tools checkout and the `devcontainer-agent` GitHub App.
Verify the App installation includes `richard-berg/conductor`. Adding a
repository to an installation extends its existing permissions and needs
an independent decision. The [release reader](../src/release-reader.ts)
checks the pinned App, account, installation and repository. It requests
only Contents and Actions read access to Conductor and accepts the implicit
Metadata read permission. It rejects extra grants. Signed main and both
jobs on one push attempt remain required. No personal GitHub CLI login is
needed for the selector. Other supervisor operations have their own
[enrollment requirements](linux-operations.md#separate-the-service-operator-workers-and-publisher).

On the trusted release issuer account, use the [App configuration format](operations.md#dedicated-publisher) with a dedicated issuer key. Keep automated publication on its own UID with its own key.
The verifier mints a fresh read token at each check. Keep the installation
ID in the private configuration. Only the trusted issuer needs the App key.

For a disposable trial under a separate UID, provision the same three pins
in `~/.local/share/Conductor/publisher/app.json` without any private key.
Create `~/.local/share/Conductor/release-reader/`. Its presence requires a
signed trial grant and disables local issuance. Use owned private directories
(0700) and regular single-link files (0600) for both locations.

1. On the trusted issuer, derive the public key with
   `openssl pkey -in ~/.local/share/Conductor/publisher/private-key.pem -pubout`.
   Independently verify and pin that public PEM as `release-reader/public-key.pem`
   under the trial installation. Recheck it on rotation.
2. Immediately before validation, run `node src/release-reader.ts --issue`
   from the trusted issuer's reviewed tools with stdout connected directly to
   a private authenticated pipe. Receive it under the trial UID in a new
   private temporary file in `release-reader/`, then rename it to `grant.json`
   on success. Never display, log, commit or forward the bearer to a guest.
   Keep it outside the checkout and installation archives. Remove it after
   use. GitHub's [installation token](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-an-installation-access-token-for-a-github-app)
   expires after one hour. Refresh before repeating a long validation.
3. In the trial tools checkout run `node src/release-policy.ts "$MAIN_SHA"`.
   Check the reported push run and attempt independently. An invalid,
   missing or expired credential blocks release checks. A successful read
   cannot create an approval or change the active version.

## Stage and select

Follow the [independent approval procedure](release-continuity.md#independent-approval).
The Linux approval file is `$HOME/.local/share/Conductor/release-approval.txt`.
The operator writes one exact line for the intended action. Use full lowercase
hashes and the successful main push run ID and attempt.

```text
stage 1511736007 main TOOLS_SHA MAIN_SHA sha256:IMAGE_DIGEST RUN_ID/ATTEMPT
```

From the same trusted worktree, with the reviewed SHA and immutable image ID
in shell variables, run

```sh
pwsh -NoProfile -NonInteractive -File ./deploy.ps1 -ApprovedCommit "$MAIN_SHA" -ImageId "$IMAGE_ID" -StageOnly
```

Staging checks published main, workflow evidence, approval, raw Git blobs,
and verification inputs. Tests run offline in the pinned guest.
The host checks inventory and queue integrity. Staging grants no rollback
eligibility and leaves the binding, service and current selection untouched.
Linux rejects ordinary host validation, including for legacy rollbacks.

Keep STOP present and wait for running and verifying jobs to finish. Inspect
other writers, watchdogs and integration reservations. After independent
activation approval replace `stage` with `activate` for the exact reviewed tuple.
Run the command again without `-StageOnly`. It builds and validates a new
archive under the lock. The [final rechecks](release-continuity.md#selection-and-recovery)
include the loaded user service and installed bootstrap. The selector binds
state to the absolute installation path, records a pending receipt, replaces
`current.txt` atomically and finalizes the receipt. It requests an idempotent
service start. An active bootstrap waits for the prior scheduler to release
the dashboard, then verifies the next selection before launching it. The Linux
supervisor forwards that release over IPC and stays alive until its scheduler
and outstanding watchdogs finish. Verify this support in every selected release,
including rollback targets.

The lock covers confirmation of the **writable** dashboard at
`http://127.0.0.1:43127/state?minutes=60` with the selected version and exact
commit. Independently check those fields and the pause before any separately
authorized resumption. Selection leaves STOP in place.

## Operator recovery

With `KillMode=mixed`, systemd can kill remaining processes when the bootstrap
exits. If verification rejects a replacement, the new supervisor exits, or the
service receives a stop request, the bootstrap waits for surviving supervisors
before exiting. A stop request goes to the active supervisor and prevents a new
launch. The journal reports the wait. The service can still appear active
without a writable dashboard, and failure restart waits for the drain. The
unit's 100-minute stop timeout still applies to a service stop.

Keep STOP present. A failed dashboard confirmation can leave the new selection
in effect. With `Restart=on-failure` and `RestartSec=60`, systemd can retry
the current pointer 60 seconds after a failed exit. Inspect the user manager
and journal before intervening.

```sh
systemctl --user status conductor.service
systemctl --user show conductor.service -p ActiveState -p SubState -p Result -p MainPID -p NRestarts
journalctl --user -u conductor.service
```

`activating/auto-restart` means a retry is pending even if `MainPID=0`.
Check surviving processes, the binding, pointer, manifest, inventory and
receipts. Only a matching current pointer proves replacement. Do not restart
the unit during handoff, manually edit the pointer or promote a pending receipt.

Before rollback, wait for the selector to exit. Use
`systemctl --user stop conductor.service` to cancel a pending retry or
request a graceful stop if the service is running. Allow the drain to finish.
Investigate any failure and correct its cause before using
`systemctl --user reset-failed conductor.service` if needed. Recheck for
`inactive/dead`, no pending restart, no surviving supervisors, watchdogs or
other writers, no running or verifying jobs and no outstanding integration
reservations. If the drain is uncertain or queue integrity fails, keep STOP
in place and halt recovery. A release rollback cannot repair the queue.

Only the operator may reselect the interrupted version or roll back to a
compatible previously selected isolated release. Use the serialized selector
below with the same trusted tools and the exact recorded image available
locally. Validate first, then select only if validation succeeds and the
service remains stopped and drained. Let the selector start the service.

```sh
pwsh -NoProfile -NonInteractive -File ./deploy.ps1 -Rollback "$VERSION" -StageOnly
pwsh -NoProfile -NonInteractive -File ./deploy.ps1 -Rollback "$VERSION"
```

The selector completes a matching interrupted receipt on a selecting invocation.
It applies the bootstrap's receipt and inventory checks before guest validation
and again before replacing the pointer. A rollback target must have a single
regular, single-link receipt. Duplicate selected and pending receipts, symlinks
and hard links block rollback. The selector also checks drain and handoff again.
Rollback preserves the queue and external results. Never restore an older queue
to reconcile an interrupted release.

The synthetic tests in `test/linux-release.test.ts` and
`test/release-isolation.test.ts` exercise local controls with simulated remote,
guest and service responses. Before cutover exercise the actual user manager,
guest, restart, drain, recovery and dashboard on disposable Linux infrastructure.
