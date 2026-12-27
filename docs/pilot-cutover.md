# Directed pilot qualification

These are disposable scenarios for #7, #21 and #41. They do not commission a live assignment or authorize integration or release.

## Private recovery

`test/directed-repair.test.ts` starts a private #7 assignment and completes two ordinary correction reservations. The second writer saves its export before verification finishes. An unrelated #28 change advances the fixture repository. The queue restarts and the production reconciliation loop discovers the interrupted export, reserves the replay and verifies the unchanged patch on the new base.

The fixture supplies repository and validation I/O. It applies the regression from the sealed patch to a detached baseline checkout, checks for the specific missing-heading assertion during refresh, then applies the complete patch and repeats the regression. The refresh implementation is synthetic. Production dashboard behavior, reviewed-image eligibility and live currentness checks require separate qualification. The production queue owns the replay budget, integration record, repair count and review transitions. Scripted specialist results supply independent review inputs. The final reviewer either approves the private candidate or records unresolved adjudication. A separate failing-check case must remain held without review. Both private snapshots must retain their exact commits, trees and patches after restart. Repeated reconciliation must not create another writer, replay or publication.

## Correction limits

A private dashboard assignment has two ordinary corrections. Exhausting them with unresolved structured findings requires independent adjudication. The inspection result cannot authorize another writer. A legacy panel cannot supply the missing decision.

`test/extra-repair.test.ts` exercises the existing operator-authorized exception for an unpublished approved board issue. The grant records the held job, patch, board decision and feedback read during authorization. The existing command does not bind the request to specialist reports displayed before submission. It permits one additional correction. The original grant cannot fund another writer. This scenario does not establish an equivalent permission for a directed assignment without a board entry.

The extra-repair case in `test/directed-repair.test.ts` exercises a directed assignment without a board entry or PR. After two corrections an independent reviewer confirms that only the repair budget prevents another attempt. The dashboard submits the displayed choice and the CLI repeats it. Both receive the same receipt. The third correction saves a different patch and is interrupted during verification. After the unrelated #28 commit and restart, the production reconciler replays that patch in a fresh checkout. The regression fails on the new base and passes on the replay. The consumed grant remains bound to the prior findings. One replay and fresh reviews produce one local outcome, with no further model turn, approval, PR or discussion write.

Run `node --test test/directed-repair.test.ts test/assignment-control.test.ts` for this rehearsal and refusal cases involving changed requirements, changed bytes, a veto or competing assignment. The test submits requests at the shared assignment interface and substitutes the issue and repository observations. It supplies no installed qualification record.

## Draft qualification

`test/directed-lifecycle.test.ts` distinguishes private execution from a fresh dashboard draft admission. The live admission permits one correction. Successful check observation cannot replenish that allowance or authorize readiness, merge or release.

`test/directed-draft.test.ts` separately exercises the lower-level receipt protocol with two independently supplied correction decisions. Both updates must preserve the original draft, branch and revision history. This fixture does not increase the live dashboard allowance.

## Remaining cutover gates

Before retiring the current publication exception, qualify the selected installation against the [protected handoff gates](protected-cutover.md), including stale evidence, duplicate submission and clean refresh. Verify the exact candidate against trusted current checks and protected integration with separate operator authorization. Confirm a real checked PR and the deployed SHA separately. Keep release activation and rollback under the existing operator controls.
