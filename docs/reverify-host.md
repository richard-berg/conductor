# Reverify saved commit under the supervisor

This increment implements the [#105](https://github.com/richard-berg/conductor/pull/105)
host contract for the [isolated #40 request](decisions.md#reverify-saved-commit--isolated-40-slice).
The selected installed supervisor owns the resolver and authenticated
local dashboard routes. The dashboard and `decision ISSUE_URL --reverify`
share the same receipt and saved-candidate checks. Installed simulations
remain forbidden.

Run `node --test test/reverify*.test.ts test/writer-admission.test.ts test/release-check.test.ts` with
the pinned Node version. The #38 replay uses a disposable queue, source
tree, Git mirror and checkout. Only the test harness preloads substitutes
for GitHub, image inspection and container commands in its own threads.
The scenario clock advances 127 seconds while a real worker blocks on a
signal. The loopback timings measure the local requests during that stall.
They do not establish production percentiles.

The synthetic base commit uses the same timestamp as the production
archive command. On Git 2.39 the test harness retries an unsupported
`--mtime` only after checking that exact commit time. Production image
fingerprints and approval records are unchanged.

## Supervisor wiring and release requirements

1. Require TUI 2.36's exclusive installed writer admission and #37 sanitized
   shadow qualification first. Keep the #110 simulation checks for source,
   disposable queue and ephemeral port. Add a separate admitted supervisor
   entry point to the same resolver. Never pass the installed host as
   `dashboard`'s simulation argument or select a host from a request.
2. In the active supervisor construct `reverifyHost(q, context)` from
   `src/reverify-host.ts` once with the admitted queue. Use the default worker
   launcher from the same immutable release. Supply a synchronous `context`
   that returns `undefined` on admission loss or an unavailable or mismatched
   `selectedRelease()`. Otherwise return `{ release, delivery: enabled(),
   paused: draining || existsSync(stopFile) || Date.now() >= cutoff }`
   with the selected version and the existing delivery and stop controls.
   Read these again at each call. Do not cache a grant.
3. `supervisorDashboard` binds one installed resolver to the dashboard.
   The listening handler calls `resume()` once at startup. Only a recorded
   receipt can resume automatically. Before the first validation starts,
   the supervisor commits a running receipt and assignment interruption
   fence together. A running receipt becomes reconciling on restart,
   including a crash before the validation worker actually launches.
   Never run startup recovery as a periodic poll. Protocol 1 is advertised
   only while selected. If selection becomes unavailable, authenticated
   `GET /api/v1/requests/{id}` remains available by receipt ID or client
   UUID through the existing resolver. Host, origin and page-token checks
   still apply. Unknown receipts return 404. The supervisor rejects new
   previews and submissions, including submission replays, with 403 while
   unselected. A selected but paused supervisor rejects a new preview
   with 409. An ordinary dashboard has no resolver or receipt route.
4. Track outstanding resolver promises through supervisor drain. Fence new
   effects on release change and keep SQLite open until settlement and
   heartbeat teardown. An uncertain guest outcome or lost worker reply during either validation
   phase or verification moves the operator request to `reconciling` and
   preserves an interruption fence on the assignment. This applies even
   before reservation and after the suite passes. Reservation transfers
   the preflight fence within its transaction. A definite preflight or
   capacity failure releases that request's fence and records its outcome
   and retry eligibility atomically. A definite failed check retains its
   specific remedy. An interrupted reservation or
   uncommitted completion requires inspection of the original job, saved
   commit, run evidence and remaining guest resources. A stale-job hold
   alone cannot clear this fence. This slice has no automatic retry or
   operator clearance for uncertain execution.
5. Keep reservation, local decision checks, receipt transitions and #24
   review registration in the supervisor. The worker receives one checked
   board task and, by operation, its project image approvals or exact saved
   patch. It uses the host mirror, current approved issue and trusted tip,
   prerequisite and image checks, and the existing verifier. Pass the
   same task object to `validate` and `verify` in each resolution. The
   adapter consumes the checked worker and optional engine IDs once.
   Launches use immutable IDs even if a tag moves. Missing image
   tags require separate preparation. A project image approval change
   invalidates the selection even if another image changed. A successful
   draft reservation is still pending publication. Leave actual delivery
   and independent review to their existing owners.

## Receipt progress

The saved-commit page polls the authenticated receipt every two seconds
while verification is recorded or running. A successful operator request
keeps its verification outcome and elapsed time while the page follows a
reserved draft awaiting publication or any queued or running review job.
The page displays the PR link when available and stops polling when neither
condition remains. A failed status read prompts the operator to reload
after the supervisor reconnects. Polling never submits work or grants
publication, review, merge or release permission.

The restart tests cover authenticated lookup during release loss, rejected
writes and fresh confirmation after recovery. The VM test runs the served
page script with a real successful receipt and simulated publication and
review updates.

## Activation checks

Before activation, compare receipts and proposed continuations with current
holds, private work, pauses and uncertain writes. Qualify shutdown, stale
clients and interrupted guest cleanup in the admitted composition. Keep
#21 integration and #22 activation separate.
