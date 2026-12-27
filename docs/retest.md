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

Discovery examines up to 100 open PRs, 100 recent PR runs and the latest
20 recovered incidents. A missing PR association, different annotation,
fork or incomplete evidence cannot establish inheritance. At most two
refreshes start per scan. Inspect unknown updates after 30 minutes.
The API cannot pin the base atomically. A moving base invalidates the
result. Verify actual GitHub event delivery, branch permissions and
acceptance of fresh checks on an authorized canary before rollout.
