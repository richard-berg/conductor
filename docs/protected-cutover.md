# Protected Conductor handoffs

## Current boundary

Cutover remains disabled by default. Keep the current publishing exception until the operator separately approves cutover. This procedure adds no scheduled promotion, GitHub mutation, automatic approval, issue command, new repair budget, release permission or deployment. It does not enable installed Reverify or retire existing controls. An operator must qualify the selected release independently of the candidate.

## Qualification

Use the installed supervisor's trusted home, the parent of `releases`, outside every candidate and worktree. Only the operator and trusted supervisor may access its `protected-operator` directory. Check the Linux access permissions, installation binding, inventory, release selection, GitHub identity and isolation of all workers before using this protocol. Keep the operator key out of source, command arguments, environment variables, reports and browser storage. Use a password manager to generate and retain a random 32-byte key represented as 64 lowercase hexadecimal characters. Trust only the installed loopback dashboard and reviewed CLI. Remove the qualification file to disable further requests. A previously performed GitHub action still requires investigation.

No qualification files ship with the repository. The operator must independently verify every prerequisite and supply `qualification.json` plus one private `GATE.json` record per gate. Use compact UTF-8 JSON with no duplicate or extra fields. Each record contains exactly `gate`, `operator`, `repository`, `release`, `passed` and `record`. Use the gate name, numeric operator and repository IDs, the installed clean source SHA, boolean true and a nonempty private account of the actual rehearsal and its evidence. Record the SHA-256 of each complete file including any final newline. The supervisor checks the bindings and bytes. The operator remains responsible for the truth and sufficiency of the evidence.

The qualification object contains exactly `protocol` equal to 1, `purpose` equal to `manual-protected-handoffs`, `version` equal to the selected release directory name, `operatorKey` and `policy`. The policy contains exactly `operator` equal to 23229242, `repository` equal to 1511736007, `branch` equal to `main`, `release` equal to the clean installed source SHA, `mode` equal to `managed`, `automaticApproval` equal to false, `expires` as a future Unix millisecond timestamp and `evidence`. Evidence maps each of these eight names to its file digest.

| Gate | Evidence the operator must inspect |
| --- | --- |
| directedPilot | Directed assignment, private verification, publisher isolation and independent approval |
| otherRepositoryQueue | Applicable managed queue safeguards demonstrated on another repository |
| privateReplay | Reproduce #7 during an authorized repair with an unrelated change like #28 and a restart. Verify unchanged bytes, fresh tests and reviews, preserved repair count, one outcome and no publication |
| extraRepair | One separately approved bounded extra repair through the supported local workflow. Reject stale and duplicate grants and preserve the grant across a clean base refresh |
| publishedReplay | Separately authorized draft replay, exact new base and head, checks and repeated review |
| concurrency | Concurrent operator sources, a changed main, failed combined checks and conflict isolation with unrelated progress |
| restart | Interrupted admission, observation and integration without duplicate remote effects |
| offlineRecovery | Operator-only repair and recovery rehearsal with the supervisor unavailable |

A missing, changed, linked, expired or malformed file disables admission. Do not fabricate evidence to enable a trial. Use disposable fixtures before any live authorization.

## Check the verification inputs

Before authorizing a protected handoff, inspect the qualified release's `.github/workflows/check.yml`, `.node-version`, `package.json`, `pnpm-lock.yaml` and `tsconfig.json`. Confirm that the workflow runs the pinned verification suite. The supervisor compares each file's Git blob and mode in the exact candidate tree with that release. A changed input needs separate review and qualification. An incomplete tree cannot establish a match.

Both jobs must report the GitHub Actions runner group and the `ubuntu-24.04` label.
Require one successful `Run pnpm check` step in the check job and one successful
`Verify Linux release lifecycle` step in the lifecycle job on the same pinned PR attempt.
Review the actual workflow and command if GitHub changes these fields. Squash confirmation repeats the checks against the originally qualified release even after a supervisor replacement.

## Operator requests

Open the Conductor PR from the inbox or visit `http://127.0.0.1:43127/protected` and enter its number. Alternatively use `node src/main.ts decision https://github.com/richard-berg/conductor/pull/NUMBER --protected` from a trusted interactive terminal. Authenticate with the operator key. The client signs the exact loopback request and never sends the key. Inspect the release and `installedCommit` separately from `candidate.commit`. Verify the assignment, job, PR, node, base, head, tree, patch, review and CI evidence. Save the request UUID before confirming. A preview grants nothing. Each selection expires within five minutes and belongs to one supervisor process, source, action and revision.

1. For a reviewed, held draft, authorize manual readiness only. Wait for the new receipt and the next whole second. Recheck the PR, topic, head and main in GitHub. Personally mark that exact draft ready before expiry. Do not use an App, a comment, an automated action or an unconditional GraphQL request.
2. Inspect again and confirm the observed readiness event. The supervisor requires the pinned timeline followed by one operator readiness event, unchanged head and checks, current main, original candidate and independent approval. It also accepts identified review requests and text-free human approvals submitted on the exact head at or after readiness when the review list and timeline agree. These events grant no authority. New evidence invalidates an outstanding preview. Changes requested, review text, dismissed approvals and unexplained activity require investigation. Ambiguous timestamps, incomplete history, changed checks or feedback leave the reservation unresolved. The assignment stays held after confirmation.
3. Inspect again and separately authorize manual squash. The managed reservation now waits for the operator. After the next whole second, recheck protection, approval, checks and both refs. Before expiry personally run `gh pr merge NUMBER --repo richard-berg/conductor --squash --match-head-commit FULL_REVIEWED_HEAD`. Never request bypass or auto-merge. Stop if main or the head changed.
4. Inspect again to confirm the observed squash. The supervisor checks the operator, PR node, timing, reviewed head, checks, single parent, exact tree and reachability on main. It records one merged result. A replacement or renewed qualification requires a fresh authenticated confirmation preview. The saved qualification authenticates only the original reservation and its original deadline. The selected release must independently pass every current gate. An older reservation without saved qualification can be checked only while its original policy still matches. Preserve unresolved evidence for operator investigation. Deployment and rollback remain separate operator decisions under the serialized release procedure.

GitHub can return an empty `pull_requests` array for a workflow run after a squash. The supervisor requires one exact PR link through squash authorization. During confirmation only, it can use the reserved link when that array is empty. It still requires the original workflow, run, attempt, jobs and checks plus the independent PR and merge evidence above. Missing or contradictory fields, multiple links or a rerun leave the reservation unresolved.

Use the request UUID in the dashboard or `node src/main.ts decision UUID --protected` after a lost response. A historical receipt describes the recorded decision only. Never repeat a remote action because a receipt is missing. A stale selection requires a fresh inspection. Do not poll through a disagreement, clear controls, edit the queue, override a denial or infer permission from a draft grant. If a handoff expires without trustworthy attribution, leave it reserved for operator investigation.

## Emergency repair with the supervisor down

1. Only the operator may invoke this procedure. Confirm the outage and stop competing dispatch through the existing operator controls where available. Preserve the selected release, private state, pending receipts and GitHub evidence. Identify any in-flight PR before attempting another integration.
2. Use a fresh isolated operator worktree from verified GitHub main. Obtain separate explicit authority for the repair, its publication and the exact reviewed revision. Preserve existing branches and unresolved reservations. Run the pinned verification suite, obtain independent review and require the actual protected Linux checks on the combined candidate. If main moves, refresh and repeat verification and review. Stop on unresolved conflicts or missing protections.
3. Personally verify the repository, PR, current head, main and effective rules in GitHub. Use an ordinary protected squash with `--match-head-commit` on the reviewed head. Inspect the resulting commit, single parent, tree and reachability. Record the operator identity, timestamps and exact SHAs privately. An emergency action outside a valid prior handoff cannot be retroactively authorized by this protocol.
4. Use the separate [interrupted release recovery procedure](operations.md#recovering-an-interrupted-release-selection) if startup needs repair. Only the operator selects a checked release or rollback through the serialized script. Verify the selected version and deployed source SHA on the dashboard. Inspect pending requests and external outcomes before resuming. Never replay a merge or restore an older queue to make the records agree.

## Rehearsal evidence

Run `node --test test/protected-integration.test.ts` and the full pinned suite on a disposable copy. The synthetic manual protocol exercise records a handoff, restarts without sending a mutation, models the operator's external action, rejects a wrong actor, parent and unreachable result, and confirms exactly one outcome after another restart. The conditional provider interruption tests remain separate. These tests do not prove live GitHub event semantics, Linux access permissionss, real offline recovery, the full #7/#28 replay, the extra-repair workflow or deployed SHA. Record those separately before cutover. At actual cutover, separately review removal of the fast-forward exception from launch guidance, agent instructions and operations documentation.
