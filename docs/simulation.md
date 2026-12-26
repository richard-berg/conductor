# Supervisor simulation

Import `scenario` from `test/scenario.ts` inside a Node test and call
`const s = scenario(t)`. See `test/main-health.test.ts`. Run a single
replay with `node --test test/main-health.test.ts`. The normal Windows
and Linux checks discover every top-level `test/*.test.ts`.

* Pass `s.q` and `s.now` to production code. Advance milliseconds with
  `s.advance(ms)`. Call `s.restart()` and read `s.q` again to simulate
  process loss (including rollback of an unfinished transaction).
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
