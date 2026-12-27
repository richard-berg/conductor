# Retesting after target recovery

The optional retest policy on a protected project has two independent
switches, managed and operatorUpdates. Leave both disabled until an
operator authorizes that class of branch update and checks workflow trust.
No permissions follow from PR authorship alone. Inspect main-health for
status. A managed CI-only hold returns to the existing moving-base path,
including current-policy checks, verification and new review. Other holds
and approval requirements stay intact. An exact reviewed CI stop may
coexist with a recorded human merge requirement (`human:<root>` set to
`required`). Recovery keeps that requirement, invalidates the prior readiness
approval and leaves manual builds excluded. A reviewed draft remains subject
to its separate readiness gate. Recovery grants no repair, readiness or merge
authority.

For an owner-authored PR without a delivery, match the repository, PR,
head, tested base and source annotation digest of the failed required job.
The diagnostic digest covers the complete sorted set of failure annotations,
including source path, line, title and nonempty message, with CRLF normalized.
Only the digest is retained. Routine Actions exit-code summaries at `.github`
with an empty or `Run` title contribute no evidence. They may accompany source
diagnostics but cannot qualify alone. Missing diagnostics, other unsupported
failure locations, a full annotation page and legacy location-only hashes
cannot qualify a PR.
Distinct messages at one location remain distinct failures.
Never use a workflow rerun to change the base. An authorized branch update
uses the expected head, then needs a new two-parent commit and required
Actions checks on that head from a PR run against the recovered tip.
A successful validation confers no delivery or enqueue permission.

Discovery pages through open PRs and examines recorded incident history.
When the recent workflow page is full, discovery narrows the lookup to
the exact head. A missing PR association, different annotation, fork or
incomplete evidence cannot establish inheritance. At most two refreshes
start per scan, with two active reservations per project. After 30 minutes,
unresolved reservations release capacity and require inspection. Their
receipts still prevent duplicate updates across target advances. Legacy
receipts without proof protect their original head while allowing independent
assessment of a different head.
Before reporting a fresh failure, discovery confirms the latest exact-head
run, attempt and completed conclusion. A subsequent successful attempt or
newer run for the same candidate and recovered tip can settle that receipt
only after the required Actions checks count on the candidate. External PRs,
changed candidates and previously resumed deliveries receive a read-only
receipt update. An unchanged managed head can resume once under current
managed authority if its original reviewed hold, source attempt, delivery
identity and independent gates still match. The transaction invalidates the
old readiness approval and preserves the human merge requirement. A later
hold or a legacy failure receipt without a hold binding requires inspection.
No follow-up submits another branch update or consumes a repair attempt.

## Qualification

Offline qualification exercises push observation, recovery scheduling and
follow-up polling in both queue modes with synthetic GitHub responses. It
covers the operator PR, a managed CI hold, existing fresh checks, a conflict,
an unrelated failure and a fork. Managed replay qualification supplies the
offline replay handoff and exercises revision recording through `finishSync`,
then checks that review and human merge requirements survive reconciliation.
Production enrollment is disabled by default and requires a separate
[local recovery policy](recovery-policy.md). Offline evidence cannot establish
live event delivery or branch permissions.

The API cannot pin the base atomically. A moving base invalidates the
result. Verify actual GitHub event delivery, branch permissions and
acceptance of fresh checks on an authorized canary before rollout.
