# Moving operational requests to local controls

Operational commands in issue and PR comments are retired in this revision. The comparison tool below remains read-only. Deployment is a separate operator decision.

Start from **Assignment controls** on the dashboard or give the interactive assignment CLI an issue or PR URL. Choose the intended assignment when several share a source. Inspect its candidate, scope, remaining allowance, independent restrictions and offered effects. A recorded request is separate from queued work and a completed outcome.

## Transition table

| Existing input or condition | Local treatment and limits |
| --- | --- |
| PR `/conductor review` | Read existing evidence. No general Check only action. Release inspection stop is a consequential action on a reviewed candidate and is never a substitute for reading evidence. |
| PR `/conductor retry` | Retry an eligible held owned PR. Inspect draft refresh, CI recheck and possible redraft effects first. |
| PR `/conductor repair` | Request changes with explicit correction text under the ordinary allowance. Choose Stop for my review when needed. Review any draft update or conversion before selecting. |
| PR `/conductor repair +1` | Allow one more repair only when offered for the exact candidate and findings. No independent verification, publication, merge or release grant. |
| PR `/conductor hold` and `/conductor resume` | Pause remaining assignment work or resume that saved assignment pause. Resume cannot remove an independent hold. **Release GitHub hold** requires the recorded operator pause on the current PR head. Inspect unmatched freezes separately. |
| PR `/conductor approve` | Approve readiness for the displayed reviewed draft only. Review any simultaneous release of the inspection stop. Human merge and feedback gates remain. |
| Issue `/conductor pilot dashboard` | Use New work to preview admission of the private pilot. An existing assignment cannot commission another pilot. |
| Proposed issue retry and existing pre-PR reverify | Use the separate Reverify action on an eligible saved candidate. A PR retry cannot stand in for verification of saved private bytes. |
| Private #7 after two ordinary repairs | An independently adjudicated budget-only hold can offer one extra repair. Keep the candidate private. A pending dispute, veto or ceiling prevents the grant. No automatic conversion of a historical request. |
| Verification-only, diagnostic or dry-run intent | Preserve its original stopping point. Never infer permission to continue into delivery. |
| Submitted or uncertain write | Reconcile the existing effect. Only stop remaining work where offered. Never replay the write. |
| Existing veto, reviewer hold, rejection, denial, failed verification, missing evidence or exhausted allowance | Inspect the specific blocker and owner. Preserve evidence and counters. No implicit clearance or repair. |
| Paused assignment | Resume only its saved request or cancel remaining work. Other restrictions survive. |
| Closed, merged, cancelled or superseded assignment | Inspect history. Preserve actual failures, charges and decisions. Closure alone creates no rejection policy. |
| Cancel, reject and PR closure | Cancel ends remaining assignment work and retains history. Reasoned rejection and owned PR closure are separate decisions. Neither is implied by cancellation. |

## Private qualification

Use the offline test harness with a sanitized disposable in-memory Queue. Load the existing private upgrade preview for the selected release and project, together with the corresponding queue evidence. Set SQLite query-only mode before calling `commandTransition`. The comparison refuses file-backed databases and writable connections. It never calls upgrade observation, migration, ingress processing, assignment submission or execution. There is no live command or dashboard route for it.

Supply separately captured unprocessed inputs for an explicit inclusive cutover interval. Preserve authentic metadata, item identity and PR head. Mark coverage complete only after accounting for the entire interval. Never extract intent from stored discussion text. Keep the input, opaque references and report private. An absent or incomplete capture leaves boundary coverage unknown.

Review the following together.

- Upgrade coverage distinguishes matching attempts, moved attempts, missing subjects and additional assignments outside the recovery inventory. Missing observations and unavailable projections require investigation.
- Assignment categories overlap. Each shows assignment counts, authenticated historical receipt counts, current offers and detected unsafe offers. The dashboard and CLI consume the same production preview. Counts represent choices, not executions.
- Historical outcomes retain their head relationship. An earlier approval is never a current grant. Repair and review outcomes alone cannot establish the original command or stopping point.
- Pending inputs show recognized legacy verbs, possible local counterparts and differences. Unknown, conflicting, stale and unsupported inputs remain for private inspection. Recorded IDs are excluded. Pilot admission evidence must match the Conductor issue's admission key and comment source. An outside-interval copy cannot consume an in-window ID. Conflicting captures of that ID remain visible as one unknown input regardless of capture order. No pending input is replayed or converted into a request.
- Any unauthorized escalation requires investigation. Zero detected escalations is necessary but insufficient for cutover. Resolve coverage gaps and prove no duplicate effects, lost edits or repeated settled decisions separately.

## Limits of the comparison

The PR recognizer establishes syntax and operator identity. The comparison cannot prove that a legacy handler would have executed a command under all historical conditions. It compares fresh recognition and authenticated recorded outcomes with current production offers. It cannot establish remote ownership, live policy, candidate bytes, discussion completeness or an unobserved external outcome. The shared preview does not prove client rendering or execution parity.

For deployment, inspect the target installation's unprocessed interval and independent freezes. Preserve diagnostic limits and legacy direct-writer isolation. New work, Reverify, rejection and feedback reconciliation have separate eligibility checks. The [responsiveness trial](assignment-latency.md) covers a disposable supervisor. No live queue migration, change to integration permissions or deployment is implied by these results.
