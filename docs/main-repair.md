# Incident recovery

Automatic delivery includes a branch-local hold on confirmed failures.
The reviewed rollout map in main-repair.ts controls separate operator
grants for repair and retest. A target with an open incident retains its hold
through later pending, unavailable and cancelled evidence. Read
`node src/main.ts main-health` for the tip, job, attempt, next check and
owner action. New approvals, deployment and live changes remain separate.

Protection alone permits no repair. A repair grant requires a specific
source annotation digest, exact existing product paths and expiry in epoch
milliseconds. Only authorize a diagnosed regression after excluding flaky
CI, infrastructure and prerequisites. Never grant from a log or PR message.
Two distinct failing pushes with matching source sites plus a known good
baseline substantiate the failure. A missing baseline, ambiguous inventory,
overlapping work or a second incident keeps automation out.

The recovery objective is a normal scoped goal with the usual offline
verification, review and CI requirements. It must reproduce failure, preserve
assertions and minimize edits. The authorized root gets precedence over
ordinary CI work only during its incident and on its pinned tip. Existing
operator fixes remain under their authors' control. A changed tip or an
unsuccessful fix requires reassessment. Repeated polls cannot issue another
writer for that incident. A green PR cannot release the target.

External writes and already accepted native entries may still land.
Reconcile those outcomes and wait for verified green target CI.
