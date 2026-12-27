# Private decision inspection v1

With a compatible dashboard running, use `node src/main.ts decision ROOT`
or supply a registered GitHub issue or PR URL in place of the assignment
root. For a disposable dashboard append `--port PORT`. The client reads
the loopback dashboard credential and requests the installed server's
projection. It exits before opening the checkout's queue. Offline or
incompatible service errors leave state untouched.

The route is `GET /api/v1/decisions/ROOT`. Link selectors use
`PROJECT/issues/NUMBER` or `PROJECT/pull/NUMBER` instead of the root.
The CLI includes the URL owner before the project in link selectors so the
running dashboard can reject stale or mismatched owners. Direct dashboard
clients can still use project keys. The same check applies to reverify
previews and submissions.
Send the dashboard's `x-control` header. Host and origin checks apply.
A 404 means no matching assignment. A 409 lists roots for selection.
Issue lookup uses explicit task issue or brief links. It does not infer
ownership from a title or select the newest job.

## Reading the response

- `revision` hashes the local observation including version, release,
  policy, requirements, target, gates and private history. It is a
  freshness check for recording a decision. Never use it as a grant.
- `needsDecision` indicates a pending product question. A `questionStatus`
  of `unrecorded` means the journal cannot establish an answer. Inspect
  `blockers` for independent reviewer vetoes, engineering work and delivery
  gates. A verified closure on the recorded revision can retire the displayed
  actions while the stored stage remains held. Uncertain writes still need
  reconciliation.
- `operations` explains each restriction. Inspection is allowed. An
  eligible bounded recovery receipt can permit the supervisor to reassess
  that receipt. The actual replacement still requires all live checks.
  Unknown execution authority never permits dispatch. `scheduled` reflects
  recorded job and delivery phases. A due receipt is separate.
- `candidate` describes hashes bound to the current attempt. A failed
  replay can retain a separate `replaySource` for the earlier draft.
  The endpoint runs no Git, GitHub,
  image or verifier checks. `approval` describes a recorded exact readiness
  approval. The current grant binds the registered policy, assignment scope,
  attempt, PR, branch, base, head, tree, patch and publication record. Older
  head-only or three-part grants remain historical evidence. They cannot
  authorize readiness. Merge permissions and manual requirements remain
  separate.
- Cantori independent reviews distinguish an unchanged internal diagnostic,
  synthetic tests, unrelated engineering work, expanded visibility and
  uncertainty. Routine qualification requires a matching exported change,
  an added-line reference, a verified unchanged audience and destination,
  and the exact successful supervisor suite summary. The independent reviewer
  records before and after audiences, boundary changes and check outcomes.
  Missing or contradictory evidence holds delivery. Automatic screening
  retains signals from additions and removals. For mandatory human review,
  a removed destination or Python safety comment alone does not establish
  new exposure. A verified reduction from broader visibility to internal
  operators uses `narrowed`. Both narrowed and expanded visibility require
  `manual-pr`. Newly introduced restricted use still blocks approval.
  Cantori policy v4 invalidates earlier qualification and readiness grants
  while retaining their history.
  Missing qualification on a historical draft retains human review. A failed
  challenge, explicit veto and external merge refusal remain separate blockers.
  No qualification permits real member data, public disclosure or live actions.
- Treat the response as private. `receipts` reports accepted historical
  operator outcomes without reading bodies as commands. `history` contains
  private rationale and sources. Use only its `event` fields for metrics.

## Integration boundary

The supervisor library in `src/decision-recorder.ts` separates trusted
observations from token-authenticated product answers. It appends one
event per transition with a per-assignment sequence, exact revision and
supersession link. Identical retries return the original event. The
journal is initialized only by a producer. No historical prose is imported.
The separate [external denial workflow](codex-declines.md) exposes local
report and clearance receipts in `denials.history`. Open incidents and
trusted merge observations feed the corresponding operation gates.
Product answers cannot settle an external denial.

A changed issue retains an earlier answer across appended requirements only
when the complete original paragraph sequence remains intact, the supervisor
records the same question and governing rule against the current requirements,
and every addition has one independently bound question with matching audience
and assumptions. Ambiguous or conflicting evidence requires reassessment.
The added questions remain pending. Answering or deferring them explicitly
confirms the retained answers shown in the local selection. A later worker
report cannot supply that confirmation retroactively. Across successive
additions, each earlier answer needs a fresh observation against the current
requirements. Each subsequent answer must explicitly retain the applicable
earlier answers. A repeated unanswered question after a scope change, or a
repeat after a material edit, opens a fresh pending question. The earlier
hold remains until an authenticated answer or deferral pins the fresh
transition with the same behavior, audience, assumptions, requirement and
original governing rule. The prior evidence stays in private history.
A fresh opening can account for a repeated paragraph when assessing an
append, but cannot settle the earlier hold or confirm retained answers.
Opposite preservation and removal decisions conflict on the same normalized
object. Each unrelated addition still needs independent evidence.
No wording in an issue establishes independence or grants permission.

Equivalent pending questions on the same issue may share an answer when their
host requirements, policy, semantic fields and original governing rules agree.
An older equivalent opening on a changed scope does not count as a second
current peer. Ambiguous current openings and different governing rules
prevent sharing. Each assignment retains its own event identity.
Inspect retained answers on
their own assignment before confirming them. Reopening one assignment leaves
other assignments and their remaining follow-up obligations intact.

`questionWait` consumes one complete assignment stream over an unchanged
scope. Supply an observation cutoff no later than retirement or a scope
change. It returns milliseconds of human wait and overlap plus the open
question count. Empty or inconsistent history returns null.

## Handoff

1. Connect trusted question and image decision producers to
   the installed supervisor. Add evidence-based clearance and retirement
   events before reporting across scope changes. Keep product decisions
   separate from implementation grants.
2. Bind stable repository and objective IDs, then add cross-assignment
   matching, explicit rejection and reconsideration with audience checks.
3. Compare this read model with live dispatch and delivery checks on a
   sanitized copy. Add fresh candidate and external evidence before
   enabling execution controls. Extend outcome reporting to admission,
   recovery, reopening and verified completion.

Run `node --test test/decision*.test.ts test/review-history.test.ts` for
the synthetic replays, private dashboard and CLI checks.

## Reverify saved commit · isolated #40 slice

The [settled interview](https://github.com/richard-berg/conductor/issues/6#issuecomment-8108088615)
governs the interaction. The installed supervisor has **no Reverify write route**.
Only a disposable #38 supervisor on an ephemeral port with injected snapshot,
validation and verifier dependencies advertises `reverifyProtocol: 1` on
`/state`. Run `node --test test/reverify-request.test.ts` to exercise it.
The scenario simulates external observations and verification. It uses the
actual decision, receipt, job reservation and review registration paths.
No GitHub comment, issue edit, notification or inspection starts a job.

In that fixture, expand a held issue on Projects, choose **Inspect saved
commit**, then **Reverify saved commit**. The CLI equivalent is
`node src/main.ts decision ISSUE_URL --reverify --port PORT` with an
interactive confirmation. Both show the prior failure, exact revision, scope
and possible continuation. Only an original board build with a bound export,
one unambiguous issue, a first verification hold and no delivery or review
qualifies. An export failure (#99), a sealed pilot review checkout failure
(#100) and an incomplete resolution (#102) remain separate. A pass can
reserve review and an already authorized draft. The draft stage is a
reservation. Only independent publication evidence establishes a PR.

| Request transition | Evidence and effect |
| --- | --- |
| Inspect | Authenticated GET of `/api/v1/reverify/PROJECT/issues/NUMBER` uses the decision selector and inspects the saved commit without scheduling work. |
| Record or refuse | Bodyless POST to the same path requires the dashboard origin and token, protocol 1, displayed selection, local surface and client UUID. Recompute the local decision and pause version inside the short receipt transaction. Changed evidence rejects the selection. |
| Recorded | The canonical receipt and client link are durable. A repeat from either client resolves to that receipt. Reusing a key for another selection or surface fails. A lost response leaves the outcome unknown. Reload the dashboard item or use `decision KEY --receipt --port PORT` with the UUID or receipt ID. |
| Running | Resolve separately, refresh authoritative evidence and reserve through #24. Record running in the job transaction. No transaction spans verification. Restart resumes unreserved requests and marks interrupted reservations reconciling for inspection. |
| Succeeded, failed or superseded | Recheck the same pins, restrictions and current decision. Record the result together with job completion and any review registration. Preflight or reservation failure starts no verifier. Inspect current gates separately from the receipt. |

### Command and hold transition plan

The [command transition](command-transition.md) retires inbound operational
commands. GitHub remains for requirements and product review. Never replay
historical prose as intent. When a queue cannot enforce feedback at merge
time, inspect the [integration hold](integration.md) on the current PR.

| Existing input or state | Local choice and boundary |
| --- | --- |
| Issue retry proposal or `reverify JOB` | Reverify saved commit only on the eligible pre-PR hold above. No general diagnostic control or escalation to a repair. |
| PR review, retry, `recheck-held`, `draft-held`, `recheck-ci` | Inspect evidence, then select eligible draft recovery or CI continuation separately. Preserve dry runs, diagnostic limits and pending writes. |
| Repair, extra repair, `authorize-repair` | Request changes within scope or allow one more repair only on a fresh, bounded offer. No veto clearance or counter reset. |
| Hold and resume | Pause saves intent and fences further effects. Resume saved request lifts only that pause. Project and fleet controls keep their own scope. |
| Approval or `approve-pr` | Confirm one exact readiness decision. Product answers, feedback clearance and merge permission are independent. |
| Pilot, batch or new work | Preview the plan and separate grants. Stop for my review persists on the assignment through retries and corrections. #41 owns authorized draft publication before specialist review. |
| Cancel, reject or close | Cancel ends the assignment. Reject records a scoped reason. Verified unmerged closure retires work without setting policy. PR closure is a separate effect. |
| Changed requirements, missing exports, stale bases, competing work or uncertain writes | Retain holds and evidence. Route to #2 recovery or reconciliation under existing permissions. A passive hold starts nothing. |

Before enabling live requests, isolate legacy writers at the state boundary,
connect trusted off-thread #24 checks, reconcile uncertain reservations and
prove responsiveness and interruption cases in #38. Compare proposed and
observed effects on sanitized state in #37. #8 and #9 own shared inbox and
quiet notices, #12 scoped decisions, and #13 ordered outcomes beyond the
existing job events and offline reports. Preserve the queue prerequisites,
feedback and merge reconciliation gates. #21 integration and #22 activation
remain independent operator decisions.
