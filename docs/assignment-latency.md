# Assignment responsiveness qualification

Run from a private development worktree using Node 24.21.0. The fixture uses a disposable queue, an ephemeral loopback dashboard, synthetic tasks and injected observations. It never needs an installed release, model credentials, GitHub access or changes to the operator's stop file.

```powershell
node --test test/assignment-control.test.ts test/assignment-latency.test.ts test/project-control.test.ts
$env:CONDUCTOR_ASSIGNMENT_QUALIFY = '1'
try { node --test test/assignment-latency.test.ts }
finally { Remove-Item Env:CONDUCTOR_ASSIGNMENT_QUALIFY }
```

The ordinary run is a short regression check. The qualification run holds a verifier and an integration read for at least 127 seconds, represents a stalled model with a reserved running job, and pauses the simulated supervisor. It exercises 100 pause/resume pairs per local surface while the operations remain blocked. It also checks inspection, cancellation, lost acknowledgement, duplicate submissions, restart, stale protocol and token, offline refusal and SQLite contention.

## Measurement boundaries

| Sample | Start and end | Target |
| --- | --- | --- |
| Receipt transaction | Server entry to submission through SQLite commit, including local admission and deduplication | Report separately |
| Dashboard HTTP | POST through decoded receipt, excluding the preceding preview | p95 at most 500 ms as a transport regression check |
| Dashboard acknowledgement | Foreground click through a paint opportunity with the receipt or refusal in the status area | p95 at most 500 ms |
| CLI | Submission through client return, excluding operator input | p95 at most 1 s |
| Dashboard state | Loopback GET through decoded state | Report separately |

Healthy local paths target p99 below 2 seconds. The test reports nearest-rank percentiles, maximums and sample counts in milliseconds. Keep single samples and small smoke runs distinct from qualification distributions. Record timeouts, unknown outcomes and refusals separately. A missing acknowledgement is never a successful latency sample.

`Server-Timing` reports the local receipt operation. The receipt creation timestamp precedes commit. Neither timestamp measures later eligibility checks, worker reservation, verification or delivery. A recorded correction fences the prior result immediately. Pause, resume and cancellation commit their local effects with their receipts. An already submitted external write still requires reconciliation.

## Foreground browser check

During the qualification run, open only the printed disposable dashboard URL. It selects a separate synthetic assignment. Keep the tab visible and repeatedly select Pause and Resume after each refreshed preview. Use the browser Performance panel or inspect the following entries in its console before the fixture closes.

```js
for (const name of ["assignment-acknowledged", "assignment-refused"]) {
  const samples = performance.getEntriesByName(name, "measure").map(e => e.duration).sort((a,b) => a-b);
  const p = fraction => samples[Math.ceil(samples.length * fraction)-1];
  console.log(name, {n:samples.length, p95:p(.95), p99:p(.99)});
}
```

The page scrolls the acknowledgement into view and checks that its status text fits inside the visible viewport on both animation frames. Hidden, offscreen and replaced messages do not count. Exercise a refusal from a control below the fold and confirm that the status becomes visible. Check visibility in a browser trace as well. Collect at least 100 foreground acknowledgements for the percentile comparison. Record the browser version, sample counts, missing samples and observed values privately. HTTP measurements alone cannot establish click-to-visible latency.

## Execution and recovery

The scheduler already launches integration separately. A process serving a dashboard leaves assignment processing to that child. Before a consequential read the processor reserves the assignment in a short transaction. A concurrent pass skips the reservation. After the read it checks ownership, expiry, assignment and project control generations, selected release, pending receipt, decision revision and existing eligibility gates before applying local effects. An observed supervisor stop advances a durable generation. A read that observes a pause loses ownership for the remainder of that pass. Changes to the STOP directory also invalidate observations conservatively, including unrelated directory changes. Directory timestamps alone cannot prove that no stop occurred between scheduler ticks. A crash or a busy reservation cleanup can delay another observation of the same request until the 12-minute integration watchdog interval expires. Cleanup matches the exact reservation token and cannot reverse a committed receipt. The pending correction continues to block obsolete delivery throughout that wait.

The fixture checks one application and one scripted worker for the deduplicated queued correction. It checks zero repair charges and no delivery progression for the cancelled draft. It does not exercise a real model, remote write, installed launcher or GitHub review ingestion. Measure GitHub submission-to-ingress delay and ingress-to-durable-evidence separately when qualifying that path. No inbound command, cutover permission or release grant changes here.

## Results

On December 27, 2026 the Windows qualification of #166 (f8bb693c3fa6b78ae5476800091df005714ae24d) used Node 24.21.0 and headless Edge 159.0.4402.78. The simulated stall lasted 127.29 seconds. Browser instrumentation collected all 100 acknowledgements at p95 58.1 ms, p99 350 ms and maximum 704.5 ms. A stale cancellation showed a refusal. The same run measured p95 of 237.1 ms for 204 dashboard HTTP samples, 12.3 ms for 200 CLI samples, 234.9 ms for 205 receipt transactions and 16.1 ms for 100 state reads.

The measured p95 values met the local targets. The browser measurement covers the page's visibility and animation frame checks. It cannot establish physical display latency, behavior on the installed service or GitHub ingress timing.
