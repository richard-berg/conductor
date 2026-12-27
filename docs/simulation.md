# Supervisor simulation

Import `scenario` from `test/scenario.ts` inside a Node test and call
`const s = scenario(t)`. See `test/main-health.test.ts`. Run a single
replay with `node --test test/main-health.test.ts`. The normal Windows
and Linux checks discover every top-level `test/*.test.ts`.

* Pass `s.q` and `s.now` to production code. Advance milliseconds with
  `s.advance(ms)`. Call `s.restart()` and read `s.q` again to simulate
  process loss (including rollback of an unfinished transaction).
  The test context binds Date.now to the same clock for persisted events,
  notices and job history. Use one scenario per test and avoid concurrent
  tests in the same process. I/O timers still run normally.
* Use `s.repo().commit(label, ...parents)` for deterministic empty Git
  commits and a moving main ref. Each repository has its own directory.
  Use the returned git function for file trees, topic refs or conflicts.
* Inject a fake endpoint or worker. Queue `s.reply(channel, value, delayMs)`
  and read `s.take<T>(channel)` for the first available response. Script
  duplicates explicitly. Missing responses throw. Pass an Error to simulate
  an outage. Call `s.effect(kind, payload)` before losing a write response
  and assert exact `s.effects` alongside database rows after restart.
* Only use synthetic data. Inject every external dependency, including
  clocks. The helper does not sandbox arbitrary production entry points.
  Never import the CLI or use a real publisher, credentials, workers,
  installed state or sleeps. The last 32 steps appear in test diagnostics.
  Actual GitHub rule enforcement still needs an authorized canary.

Use `s.reply(jobId, "held")` or `s.reply(jobId, "complete")` and
`await s.workers(limit)` for scripted worker outcomes on two synthetic
profiles. This runs dispatch, scheduling, capacity, reservation and finish
against the scenario database. Pass an image-readiness predicate as the
second argument to simulate an unavailable prerequisite. Inspect the
worker effects for the selected lane, job and base. See scenario.test.ts
for the pre-publication recovery and duplicate pilot events.

For a lost squash reply, reuse `managedCandidate(s)` from
`test/managed-incident.ts`. In `test/integration.test.ts` the replay queues
the open PR before `send()` changes it. Each `s.reply` saves a snapshot,
so a delayed open response can arrive between duplicate merged responses.
A temporary SQLite trigger aborts the merge notice insert during
`reconcileEntry`. Restart drops the trigger. Check that the same candidate
remains reserved while another project runs, then confirm that retrying
reconciliation records the merge once without another GitHub write.

Other examples include pilot.test.ts (#7 interrupted by #28 and #29),
harness.test.ts (Cantori #46), integration.test.ts and main-health.test.ts
(Honest Onions #600 and #624), retest.test.ts (#636), replacement.test.ts
(Tactus #71) and prerequisites.test.ts (#122 and #150).
