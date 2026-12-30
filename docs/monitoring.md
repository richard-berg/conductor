# Monitor with dispatch paused

Use the [selected Linux release](linux-release.md) and an authenticated
[operator browser](linux-operations.md#use-chrome-and-read-only-clients).
Installation, selection, enrollment and starting observations are separate
operator decisions. Keep the original installation offline. Start from fresh
state without importing a database, old queue or prior authority.

Review [who can use each credential and where it is stored](trust-and-storage.md)
before choosing sources. Meter-only Codex enrollment stores reusable logins.

## Choose what to observe

Run the following checks as the dedicated service user in the selected release
before enrollment. Require STOP, board builds off, delivery off, no running
or verifying jobs, no outstanding writers and the intended release. If any
check fails, keep the installation stopped and investigate.

```sh
umask 077
node src/main.ts status
test -f "$HOME/.local/state/Conductor/STOP"
```

Enroll any subset of the sources below. During setup leave polling off.
For the GitHub, OpenRouter and environment settings use a private
`~/.local/share/Conductor/monitor/` directory owned by the service, mode
0700. Use service-owned single-link regular files, mode 0600, and trusted
parent directories. Install fresh credentials through a private provisioning
channel. Keep keys out of shell arguments, logs, source trees, worker images
and browser responses. Never import a developer's login, publisher key,
release grant or interactive GitHub CLI configuration.

### GitHub

Use a dedicated read-only GitHub App. Disable webhooks. Install on just the
registered repositories across the three owners. Give repository read access
to Contents, Issues, Pull requests, Checks, Commit statuses and Merge queues,
plus implicit Metadata. No write, board, organization or user permissions are
needed. Review the installations separately. Save the App's PEM key as
`reader.pem` and the reviewed pins as `app.json`. Replace the illustrative
IDs and slug with the actual App and installation IDs.

```json
{
  "appId": 123,
  "slug": "example-conductor-reader",
  "installationId": 456,
  "organizations": {"honest-onions": 789, "tactus-project": 1011}
}
```

The reader verifies each installation and requests a short-lived token scoped
to one registered repository. Only native targets request queue access. The
only repository operations are GraphQL queries. **Project status** shows
registered targets, open issues and PRs, default branch and PR head check
rollups, draft and conflict state, native queue positions and local reservations.
A rollup can be unknown. It does not establish that all required CI passed.
The route comes from registration. A local reservation describes this
installation only. Outside PRs are never inferred to be admitted. The
inventory neither commissions a baseline nor invokes board intake, repair,
handoff reconciliation, planning or integration.

A failed or inconsistent read leaves the last observation marked stale. Check
the App pins and access, GitHub availability and any repository transfer. A
moving tip or paginated list can require another pass. Each repository is
sampled separately. A missing reading leaves counts unknown.

### Codex Business headroom

For the fresh service only, confirm device authentication is permitted by
the workspace. In a trusted interactive service terminal run

```sh
node src/main.ts connect-meters
```

Complete the displayed device flow in the browser for each authorized
identity. Keep the one-time codes private. Check each account, workspace,
tier and actual reset windows before confirming its slot. Expect four
Premium weekly meters and two Standard weekly and five-hour meters.
Repeat the same command after interruption. Valid bindings are skipped.
The six Codex homes remain private to the service. These are real logins.
The meter-only policy limits Conductor, not the underlying account's powers.

The wizard keeps every dispatch route disabled and refuses a running timer,
an enabled route, board intake or delivery. It starts no model turns.
`check-routes` reports dispatch profiles and is unsuitable for verifying
meter-only enrollment. Inspect **Token activity** for six meter-only
slots, remaining percentages, UTC resets, verification times and failures.
Readings expire after two minutes or at a window reset. An identity mismatch
keeps the last verified observation. Stop polling before using
`node src/main.ts disable LANE` to withdraw a meter. Revoking the login
is separate. Reserve `connect` and `connect-all` for separately approved
worker enrollment.

### OpenRouter

Create a new **Read Only**, workspace-scoped management key for the intended
workspace. Save its single line as `openrouter.key`. No inference key is
needed. Verify the scope in OpenRouter before installing it. The collector
can only query the fixed [analytics endpoint](https://openrouter.ai/docs/api/api-reference/analytics/query-analytics-data).
Workspace coverage depends on the key's scope and can exclude legacy
unassigned traffic. Compare the workspace panel with provider totals.

The collector refreshes recent settlements, rebuilds 30 days daily and
compares the full request list to an independent aggregate query. Truncated
intervals split. Failed reads preserve verified counters. Rotation starts
a new history for the new key. Charts count matched Pi generations once.
Unmatched requests have unknown clients. Local records missing a usable
generation ID cannot be reconciled reliably. Aggregate discrepancies are
shown separately.

### Developer environments

Run the exporter **inside** each participating Linux environment as its
developer, using reviewed code and the pinned Node version. Keep containers,
mounts and Docker daemons unchanged. The service consumes counters only.
It never mounts developer homes, contacts Docker or obtains developer keys.
No Windows process is required.

1. Choose a short lowercase environment alias, e.g. `dev`. On the Linux
   receiving host have an administrator create a root-owned, non-writable
   parent `/var/lib/conductor-usage` with traversal access and a directory
   per alias. Each alias directory must be owned by its separate unprivileged
   producer UID, group-readable and traversable by a dedicated service reader
   group, mode 2750. Restrict group membership to the service. The setgid bit
   keeps reports in that group. Do not grant producer access to service state.
2. Put the expected aliases and numeric producer UIDs in the service's
   private `monitor/sources.json`, for example
   `{"dev":1002,"product-container":1003}`. Use the receiving host UIDs.
   The service UID and root cannot be producers.
3. Under the developer's own login, run `node src/usage-export.ts dev`.
   For a project-exclusive environment append its registration name to
   assign that project. Omit it on a multi-project host. Schedule that same
   command every five minutes using the developer's own timer, with absolute
   paths and the same session roots. For an isolated environment with no
   shared drop, `node src/usage-export.ts --stdout [PROJECT]` emits the same
   report to a pipe. Use an approved authenticated one-way transfer under
   the separate producer account. Write a private temporary file in its
   alias directory, set mode 0640 and rename to `usage.json` on success.
   Never grant a remote developer a service shell or modify a running
   devcontainer to expose a home directory.
4. Verify all three rows per environment under **Token activity**. Check
   timestamps and record counts. Missing directories, invalid reports,
   future timestamps or exports older than ten minutes indicate gaps.
   Activity covers recognized JSONL counters from Claude Code projects,
   Pi sessions and interactive Codex rollouts including archives. The
   exporter honors CLAUDE_CONFIG_DIR, PI_CODING_AGENT_DIR and CODEX_HOME.
   It excludes Codex exec rollouts to avoid duplicating Conductor jobs.
   A fresh scan cannot prove all sessions were recorded or parsed. Treat
   these counters as self-reported diagnostics. They never inform routing.
   Keep reports below 16 MiB per environment.

Claude subscription limits are independent of token counts. Optionally
configure the developer's [Claude Code status line](https://code.claude.com/docs/en/statusline)
to invoke `/usr/bin/node /absolute/reviewed/src/usage-export.ts --claude-status`
with its normal JSON stdin. Integrate with any existing status line without
logging its input. The helper displays usage and saves only the timestamp,
percentages and resets from the optional five-hour and seven-day windows
in the developer's private Conductor usage directory. The next export carries
this sample. It may be unavailable, stale or expired. This is the last
reported value in that environment, never a background subscription poll
or an estimate derived from local tokens. Multiple environments may share
a subscription. Never add their percentages.

## Start and stop observations

After separate approval, with STOP still present and both switches off,
run in the selected release

```sh
node src/main.ts monitor on
node src/main.ts status
```

Expect paused monitoring, board intake and delivery off, no assignments or
jobs created, and the same STOP file. The scheduler checks Codex meters and
imports environment reports every minute. It polls GitHub and OpenRouter
every five minutes. It starts only these readers while monitoring. The web
dashboard refuses writes. The observer certificate still sees only aggregate
status. The release and pause bind the opt-in. A restart on that same release
and pause retains it. A new stop or selection requires fresh consent.
The campaign cutoff still applies.

- `node src/main.ts stop` ends observation and leaves dispatch paused.
  Ordinary pauses during operation allow existing work to finish.
- `node src/main.ts emergency-stop` writes STOP independently of the job
  database and signals cancellation of **all scheduled commands**, including
  readers. Watchdogs check once per second and terminate their verified
  Linux process groups. The dashboard stays available for inspection.
  Check surviving processes and notices. Neither stop can recall a sent
  request, undo an external effect or guarantee cleanup of a detached
  process or container. Independent developer timers are outside the service.
  Reconcile every interrupted operation before any further action.

Never remove STOP or enable intake or delivery for monitoring. To rotate a
credential, stop observations, wait for readers to exit, revoke the old
credential and replace its file privately. Require a fresh successful reading
after the next approved monitoring start.
