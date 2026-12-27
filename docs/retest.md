# Retesting after target recovery

The optional retest policy on a protected project has two independent
switches, managed and operatorUpdates. Leave both disabled until an
operator authorizes that class of branch update and checks workflow trust.
No permissions follow from PR authorship alone. Inspect main-health for
status. A managed CI-only hold returns to the existing moving-base path,
including current-policy checks, verification and new review. Other holds
and approval requirements stay intact.

For an owner-authored PR without a delivery, match the repository, PR,
head, tested base and source annotation digest of the failed required job.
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
The API cannot pin the base atomically. A moving base invalidates the
result. Verify actual GitHub event delivery, branch permissions and
acceptance of fresh checks on an authorized canary before rollout.
