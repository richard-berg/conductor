# Reverify saved commit under the supervisor

This increment implements the [#105](https://github.com/richard-berg/conductor/pull/105)
host contract for the [isolated #40 request](decisions.md#reverify-saved-commit--isolated-40-slice).
The installed dashboard still rejects simulations. No installed route,
scheduler entry, CLI command or legacy writer changes here.

Run `node --test test/reverify*.test.ts test/release-check.test.ts` with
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

## Wiring in a later PR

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
3. Bind one resolver's `preview`, `submit` and `lookup` to the authenticated
   #105 dashboard handlers. Retain protocol, UUID, origin, selector and
   body checks. Advertise protocol 1 only after admission. Call `resume()`
   once at startup under that ownership before accepting new work. A
   recorded receipt can resume preflight. A running receipt becomes
   reconciling. Never run startup recovery as a periodic poll.
4. Track outstanding resolver promises through supervisor drain. Fence new
   effects on release change and keep SQLite open until settlement and
   heartbeat teardown. A lost guest launch or stop confirmation, lost
   verifier reply, interrupted reservation or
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

Before activation, compare receipts and proposed continuations with current
holds, private work, pauses and uncertain writes. Qualify shutdown, stale
clients and interrupted guest cleanup in the admitted composition. Keep
#21 integration and #22 activation separate.
