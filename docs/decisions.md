# Private decision inspection v1

With a compatible dashboard running, use `node src/main.ts decision ROOT`
or supply a registered GitHub issue or PR URL in place of the assignment
root. For a disposable dashboard append `--port PORT`. The client reads
the loopback dashboard credential and requests the installed server's
projection. It exits before opening the checkout's queue. Offline or
incompatible service errors leave state untouched.

The route is `GET /api/v1/decisions/ROOT`. Link selectors use
`PROJECT/issues/NUMBER` or `PROJECT/pull/NUMBER` instead of the root.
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
  approval. Merge permissions and manual requirements remain separate.
- Treat the response as private. `receipts` reports accepted historical
  operator outcomes without reading bodies as commands. `history` contains
  private rationale and sources. Use only its `event` fields for metrics.

## Integration boundary

The supervisor library in `src/decision-recorder.ts` separates trusted
observations from token-authenticated product answers. It appends one
event per transition with a per-assignment sequence, exact revision and
supersession link. Identical retries return the original event. The
journal is initialized only by a producer. There is no new write route.
No historical prose is imported. No scheduler or delivery control is changed.

`questionWait` consumes one complete assignment stream over an unchanged
scope. Supply an observation cutoff no later than retirement or a scope
change. It returns milliseconds of human wait and overlap plus the open
question count. Empty or inconsistent history returns null.

## Handoff

1. Connect trusted question, image and external decision producers to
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
