# Specialist review replay for #36

Run `node --test test/review-convergence.test.ts` from the repository root.
The [fixture](../test/review-convergence.test.ts) uses synthetic evidence and
disposable SQLite databases. The [proposed policy](../src/review-convergence.ts)
has no live callers. It cannot grant approval, change a budget or publish a finding.

## Comparison

For the same scripted findings, the baseline feeds specialist correction
requests into the current `resolvePanel` and `repair` paths. The proposal
also gets structured classifications and explicit resolution evidence.
This tests routing given those inputs. It does not measure reviewer accuracy.

| Synthetic #7 candidate                                         | Current local pilot | Proposed specialist decision                   |
| -------------------------------------------------------------- | ------------------- | ---------------------------------------------- |
| Ineffective filter test and disappearing inbox, reported twice | Repair              | Repair two distinct defects                    |
| Both fixes demonstrated, new empty-table regression            | Repair              | Repair the regression                          |
| Regression fixed, duplicate pagination hardening requests      | Held at two repairs | Require final review and defer pagination once |

The historical pilot took eight repairs and operator intervention. Neither
automatic path issues eight repairs. The test checks six additional synthetic
snapshots separately. The last routes the stale-controls and pagination
cases to follow-up (#34 and #35) and treats the column-position assumption
as advice. The order is illustrative. No elapsed-time saving is inferred.

## Stopping rule

- A current acceptance failure, material regression or invalid essential
  test blocks. A veto, safety concern, incomplete panel or missing evidence
  holds the candidate. A missing finding alone never closes a prior blocker.
- A pre-existing defect outside scope or optional hardening gets one follow-up
  per stable ID. Minor maintenance gets advice. Dismissal requires an explanation
  of why there is no credible path.
- Propose at most two ordinary product repairs. After a repair, require evidence
  that at least one prior blocker closed. Conflicting assessments of a blocker,
  reopening, no verified progress or exhausting the allowance with blockers
  remaining ends the writer loop with one independent adjudication request.
  A clean panel still requires final independent review.

## Integration boundaries

The replay assumes one objective, complete host-bound panel results and a
stable ID for each defect. A revision represents the base, verified bytes and
verification inputs. Replaying committed panels restores prior dispositions
without emitting another action. The host owns repair charges, including CI.
Clean base refreshes and harness retries are outside this product-round stream.

Before live use, establish how reviewers receive prior evidence and report
structured findings privately. Bind those results to verified revisions,
persist decisions and effects atomically, and connect adjudication to the
shared decision and recovery paths. Preserve vetoes, human gates, CI and
the directed pilot's publication restrictions. The fixture does not dispatch
an adjudicator, file issues or run #31.
