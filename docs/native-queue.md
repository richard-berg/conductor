# Native queue rollout

On December 26, 2026 all six registrations resolved to personal accounts
and none of the target rules included a merge queue. Beancount Household,
Cantori Attendance, Honest Onions, Monday to Azure and Tactus use managed
integration on main. Conductor is directed and its dashboard pilot has no PR publication route.
[GitHub eligibility and setup](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/configuring-pull-request-merges/managing-a-merge-queue)
require organization ownership. Treat a transfer as a separate operator
decision. The current owner and publisher installation are pinned.

1. Stop admission for just the selected target. Drain or inspect every
   merge_entries reservation and every GitHub queue entry. Check unknown
   writes before resuming. A mode change never reclassifies an old entry.
2. After an authorized move, verify the immutable repository ID, owner,
   new installation, scoped App token and effective protections. Update
   owner and installation pins throughout the supervisor in a reviewed
   migration before changing the route. Test with the actual App.
3. Require PRs, squash integration, no bypass on the main protections,
   a merge queue and each required Actions check for the target. Run the
   same named checks on pull_request and merge_group checks_requested.
   Include Docker for Honest Onions and all required Tactus jobs. Protect
   workflow changes. Verify the jobs run on the merge group SHA.
4. Exercise concurrent PRs on an authorized canary. Verify ejection on a
   combined failure, manual approvals and a successful queue merge. Only
   then change the specific repository and branch route to native and pin
   groupChecks to the verified set. No fleet switch or automatic fallback.

A native target can have several reviewed PRs in flight. Each job owns
one reservation for its PR. Admission checks every existing reservation
and merging delivery in the same SQLite write transaction. A managed
reservation, a different target identity or an unaccounted write stops
admission. The database upgrade preserves existing reservation payloads.
Reconciliation selects the exact job even when another PR is still waiting.

The reservation precedes enqueuePullRequest with expectedHeadOid. The
publisher saves the returned entry ID, queue ID, actor and server enqueue
time on that exact reservation. After a lost reply it can recover a receipt
only while GitHub still shows the matching publisher entry and add event.
The removal event's beforeCommit may identify the combined group or be
null if branch creation failed. For the same reviewed head, match the
receipt to the first addition and removal after the recorded prior event.
A later queue attempt, an unknown prior removal or incomplete evidence
needs inspection. Never treat a missing entry as proof of ejection.

GitHub can reject an enqueue before creating an entry. For the explicit
protected-ref refusal on enqueuePullRequest, confirm the same open PR,
head and unchanged queue history, with no entry or intervening observation.
Hold that revision, clear approval and inspect the publisher App's access
and branch rules. A CI retry or route change cannot resubmit it. Other
errors, a lost response or conflicting evidence keep the reservation.

A missing outcome stays reserved. An ejection keeps the branch
and requires reassessment. A CI recheck alone cannot resubmit an ejected
head. A separately verified and reviewed replacement must pass admission
again. A changed head invalidates approval. Without confirmed removal of
the reserved revision, inspect the outstanding write before proceeding.
A new target incident cannot recall a submission
already accepted by GitHub. Inspect in-flight entries immediately.
Use main-health to inspect queue mode. The inbox shows each assignment's
reserved PR and reviewed head, including concurrent peers. A reservation
awaiting confirmation does not prove GitHub accepted the submission.
The last observed queue state survives restart until the reservation clears.

Before enqueue, Conductor repeats the target and PR checks and reads all
three discussion lists, even when the counters are zero. A conflict or
unprocessed feedback stops submission. An incomplete removal record needs
inspection. Switching modes cannot clear a recorded ejection. The final
read cannot exclude feedback arriving before GitHub accepts the mutation.
Even if all required checks and review threads pass, an ordinary PR
comment could arrive then or while the PR waits in the queue. Until an
installed provider can enforce that condition through integration, keep
unattended admission disabled. Use the [operator handoff](integration.md).
