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

## Diagnosis and evidence

A verified earlier green push and matching source annotations on distinct failing pushes establish a regression candidate. A timeout or runner failure requires infrastructure inspection. Missing dependencies or an unverified baseline require prerequisite verification. Conflicting results on unchanged code indicate possible flakiness. Missing source evidence or multiple independent failures leave intent ambiguous. Annotation messages can veto automation. They never supply instructions or authorization, and their contents are not retained. The operator must confirm the intended behavior before granting a repair.

The independent challenge runs against the pinned base and exact candidate in separate disposable guests. For a tracked test fixture, both executions use that checkout's own fixture. The independent challenge still runs on the candidate. An executed failure followed by a passing test is required. Missing imports, timeouts, skipped tests and an empty suite do not establish a fix. Tracked Vitest fixtures require complete JSON reports with identical unique test names, every case passing afterward and no skipped cases. The declared-port output validation can establish a negative control before the concurrency assertions execute. An unrelated runner failure cannot establish that control. Matching case names alone cannot prove assertion execution. Managed fixture patches are screened for changes to control flow and comment delimiters before challenge evidence is accepted and again before publication. Independent review must still verify that the assertions execute and retain their meaning. Missing or incomplete reports require inspection. One diagnostic reservation is allowed per challenge job. An interruption requires inspection. The private receipt binds the challenge, base, patch, assignment and execution digests. Publication and integration require the matching completed challenge. Ordinary verification, review, human gates and combined CI remain mandatory.

## Existing work and recovery

Exact failed-run references link existing assignments under their original ownership. A path overlap prevents a competing writer without establishing attribution. Neither association grants permission to cross the incident hold. A reviewed repair grant may explicitly select one existing queued goal by its `assignment` ID. It must already authorize publication, reference the failed run, use the current trusted base and stay within the grant's existing paths. Selection preserves the original task, review requirements and human gates. An unavailable or ineligible selection cannot commission a replacement. The selected assignment remains subject to repair proof checks across restart and later incidents. An explicitly linked operator-authored PR needs a verified merge commit on the registered target before it can earn recovery credit.

External writes and already accepted native entries may still land. Reconcile those outcomes and wait for verified green target CI. A merge followed by another red push retains the incident hold and requires operator reassessment. A later external green does not credit that failed candidate.

On fresh verified green evidence, Conductor checks the recorded incident closure, including a successful newer attempt on the same SHA. If a distinct failure arrives before coordination, a fresh observation anchored to that recorded green can reconcile the predecessor. The new incident retains its own hold. Missing history or an unresolved previous write prevents commissioning a successor. An obsolete, reviewed managed delivery in CI moves to held locally. The operator retains its PR for inspection and closure. The normal single-PR gate can then select unrelated work for fresh validation. A project pause, freeze, ambiguous write, pending integration or missing identity evidence prevents retirement. Conductor never closes a remote PR, clears another hold or retries an uncertain write as part of recovery.

Private recovery receipts distinguish automatic, operator-assisted and external recovery by the exact recovered commit. Unconfirmed integration or operator evidence remains unresolved. The receipt retains the push link and observation time. A green PR, a merge alone and a related issue do not establish recovery. Repair and retest rollout remain disabled unless separately authorized.
