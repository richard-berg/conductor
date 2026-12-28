# Managed integration

Each registered project has one target branch. Conductor admits at most
one reviewed, ready PR for that target after existing approval and policy
checks. A second project can proceed independently. A moving base returns
to the normal draft refresh path with its bounded refresh budget. Every
replacement must earn verification, review and CI for its own revision.

If main moves while CI or admission is reading a ready PR, confirm that
movement independently on the trusted target. A late PR base change must
match the new target. Keep the PR in CI until the next poll can check its
head, scope, discussion and conflicts again and convert it to draft. Only
a confirmed conversion clears readiness approval and starts bounded replay.
A second inconsistent base, an unexpected edit or a conflict stops the
write. An uncertain conversion requires operator inspection before retry.

The PR head must already contain the latest target. Its tree is therefore
the combined tree. Re-read required GitHub Actions results on that exact
head and require strict up-to-date checks in the effective ruleset in
addition to the existing no-bypass rules audit. The squash API compares
the expected head. GitHub must reject a target advance after our final
read through [strict protection](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches).
Conductor cannot protect against an administrator removing rules during
submission or prevent unrelated external writes.

Immediately before managed submission, read the PR, issue comments,
inline comments and reviews again, even when the counters are zero.
Missing, edited, unprocessed or incomplete discussion stops the write.
The reservation transaction checks recorded feedback again. A new head
does not clear an operator comment or a review recorded as feedback.
There is no automatic clearance based on a later reply or approval.

The final discussion read is the cutoff for ordinary PR comments. It
includes the issue comments endpoint even when GitHub reports zero.
A new ordinary comment after that read is follow-up work. It cannot
independently stop a remote write or authorize a repair.

Before that read, both routes require GitHub to enforce resolution of
review threads through merge. Conductor checks the effective branch rules
and the active repository ruleset for the registered target. Missing
resolution, a bypass, a different repository or an unreadable ruleset
holds the PR for operator integration. Keep branch safeguards in place
until the result is confirmed. This check does not authorize a new route,
waive an existing review requirement or enable the Conductor self-cutover.

The reservation records digests of the published discussion and the
reviews, inline comments and command-only posts. While waiting, a change
limited to ordinary comments generates a follow-up notice. Changed reviews,
commands, missing protection or incomplete reads invalidate local approval
and require inspection. Verify withdrawal on GitHub if still queued. On
confirmation, changed or unreadable discussion triggers a notice unless
the same change was already reported. A confirmed merge is recorded once.
Older reservations and protected manual handoffs retain their previous
policy. An operator can inspect the PR directly at any time.

When the final preflight reaches this gate, Inbox records which queue
stopped and the reviewed revision. No admission or merge was submitted.
Open the PR and check the current head, base, required checks, feedback,
review decisions and permissions. Follow the repository's protected
operator workflow if authorized. Recheck the
effective rules before reassessing a held candidate.

On 2026-12-26 the effective checks were strict for Beancount, Cantori
and Monday. Personal Tactus still needs strict checks for unattended managed
merges. Honest Onions uses the [native queue](native-queue.md) to test the
combined revision. A missing required protection holds the reviewed PR.
The Conductor registration permits automatic delivery. Its directed pilot
assignments remain local until protected PR cutover. No rule changes or
transfers are part of this implementation.

The delivery transition and merge_entries reservation commit together
before the GitHub write. A lost reply leaves the target reserved. The
next poll reads the PR and verifies identity, head, parent and tree. Both
an acknowledged squash and a recovered one must be reachable from the
target before the reservation clears. A later push is fine if the squash
is still an ancestor. Missing or unavailable proof keeps the reservation.
Inspect the PR, target history and App activity. Never retry a write on
the strength of a timeout. A notice is emitted once per uncertain job.
