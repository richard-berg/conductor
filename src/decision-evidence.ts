import {
  decisionScope,
  requirementBindings,
  activeProducts,
  productMatch,
  taskScope,
} from "./product-policy.ts";
import type { Queue } from "./state.ts";
import { inspectionRequired } from "./assignment-gates.ts";
import { spec } from "./registry.ts";
import { digest } from "./publisher.ts";
import { checkTask, localOnly, type Task } from "./policy.ts";
import {
  control,
  readinessApproved,
  requiresHuman,
  safeCI,
} from "./delivery.ts";
import { reviewStop } from "./review-stop.ts";
import { heldProtection, mergeFeedback } from "./integration.ts";
import { productFeedback } from "./product-feedback.ts";
import { reviewPanel, risk } from "./risk.ts";
import { recoveryRestrictions } from "./recovery-restrictions.ts";
import { discoveryAllowed } from "./scope.ts";
import { reviewRecords } from "./review-history.ts";
import { ceiling } from "./repair-budget.ts";
import { operator } from "./identity.ts";
import { directedReceipt } from "./live-draft.ts";
import { directedBuild } from "./pilot-scope.ts";
import {
  exportedPatch,
  oid,
  publishedRevision,
  unchangedRereview,
} from "./handoffs.ts";

type Delivery = {
  root: string;
  project: string;
  job: string;
  stage: string;
  pr: number | null;
  head: string | null;
  tree: string | null;
  digest: string | null;
  updated: number;
  attempt: number;
};

// Read only captureBlocked's receipt. Checking that the draft still exists
// requires inspectPartial and Git, outside this SQLite snapshot.
function partialRestriction(raw: string, t: Task, d?: Delivery) {
  if (/^[a-f0-9]{64}$/.test(raw))
    return raw === d?.digest ? "partial-legacy" : "partial-unknown";
  try {
    const r = JSON.parse(raw);
    if (
      r.job !== t.id ||
      r.project !== t.project ||
      r.root !== (d?.root ?? t.id) ||
      r.attempt !== (d?.attempt ?? 0) ||
      r.base !== t.base ||
      r.revision !== (t.boardDigest ?? t.brief?.hash) ||
      r.assignment !== digest(JSON.stringify(t))
    )
      return "partial-unknown";
    if (r.state === "empty") return "partial-empty";
    if (
      r.state === "failed" &&
      ["scope", "export", "storage"].includes(r.reason)
    )
      return "partial-failed";
    if (
      r.state === "partial" &&
      typeof r.digest === "string" &&
      /^[a-f0-9]{64}$/.test(r.digest) &&
      Array.isArray(r.paths) &&
      r.paths.length &&
      r.paths.every((path: unknown) => typeof path === "string" && path.length)
    )
      return "partial";
  } catch {
    // A damaged receipt cannot establish that edits were saved.
  }
  return "partial-unknown";
}

// Older unpublished repairs have no revision row. Match the exact host
// reservation and both build records, never a title or a job-name prefix.
// CROSS JOIN keeps SQLite from scanning all events per later build during
// a claim. Only possible reservation events need the second job lookup.
export function previousAttempt(q: Queue, id: string) {
  return !!q.db
    .prepare(
      `SELECT 1 FROM jobs j JOIN events e ON e.detail='Bounded repair of '||j.id
       OR (e.job=j.id AND e.detail GLOB 'Infrastructure retry *')
    CROSS JOIN jobs n ON n.project=j.project
    AND n.rowid>j.rowid AND json_extract(n.task,'$.kind')='build'
    AND coalesce(json_extract(n.task,'$.issue'),json_extract(n.task,'$.brief.issue'))
        IS coalesce(json_extract(j.task,'$.issue'),json_extract(j.task,'$.brief.issue'))
    AND ((e.job=n.id AND e.detail='Bounded repair of '||j.id)
      OR (e.job=j.id AND e.detail='Infrastructure retry '||n.id||' reserved without another repair'))
    WHERE j.id=? LIMIT 1`,
    )
    .get(id);
}

// requestReplacement permits reassessing one receipt under its original
// limits. Only replaceBoard can prove that the plan and saved bytes match.
function recovery(q: Queue, t: Task, now: number) {
  const raw = control(q, "replace-wait:" + t.id);
  if (raw === undefined) return null;
  try {
    const r = JSON.parse(raw);
    if (
      t.work === "issue" &&
      t.issue &&
      r.id === t.id &&
      r.project === t.project &&
      r.issue === t.issue &&
      /^[0-9a-f]{64}$/.test(r.receipt) &&
      /^[0-9a-f]{64}$/.test(r.revision) &&
      ["continue-partial", "rebuild"].includes(r.action) &&
      typeof r.rebuild === "boolean" &&
      [r.requested, r.due, r.until].every(Number.isSafeInteger) &&
      r.requested <= now &&
      r.due >= r.requested &&
      r.until > r.requested
    )
      return {
        state: now >= r.until ? "expired" : r.due > now ? "backoff" : "pending",
        receipt: String(r.receipt),
        action: String(r.action),
        requirements: String(r.revision),
        requested: Number(r.requested),
        due: Number(r.due),
        until: Number(r.until),
      };
  } catch {
    /* A malformed legacy request conveys no permission. */
  }
  return { state: "unknown" };
}

export { decisionScope };

// Require an exact root. A former job, another assignment on the same issue
// and an unrelated PR with the same number must never select a successor.
export function evidence(q: Queue, root: string, now: number) {
  if (!/^[-a-z0-9]{1,80}$/.test(root)) return;
  const d = q.db.prepare("SELECT * FROM deliveries WHERE root=?").get(root) as
    Delivery | undefined;
  const row = q.db
    .prepare("SELECT project,task,status,reason,ended FROM jobs WHERE id=?")
    .get(d?.job ?? root);
  if (!row) return;
  const t: Task = JSON.parse(String(row.task));
  if (
    t.kind !== "build" ||
    t.id !== (d?.job ?? root) ||
    row.project !== t.project ||
    (d && d.project !== t.project) ||
    (!d &&
      q.db
        .prepare(
          "SELECT 1 FROM deliveries WHERE job=? UNION SELECT 1 FROM revisions WHERE job=?",
        )
        .get(root, root)) ||
    (!d && previousAttempt(q, root))
  )
    return;
  let valid = true;
  try {
    checkTask(t);
  } catch {
    valid = false;
  }
  const { id, project, base } = t;
  const registration = spec(project);
  const { policy, issue, requirements, scope } = decisionScope(t, root);
  const target = {
    project,
    repository: registration.repository,
    branch: registration.branch,
    root,
    attempt: id,
    issue,
    pr: d?.pr ?? null,
    // Keep the observation version sensitive to movement even when it
    // cannot be attributed to this attempt.
    deliveryHead: d?.head ?? null,
    deliveryTree: d?.tree ?? null,
    requirements,
    scope,
    paths: t.paths,
  };
  const has = (key: string) =>
    !!q.db.prepare("SELECT 1 FROM controls WHERE name=?").get(key);
  const restrictions = recoveryRestrictions(q.db, project, root, id);
  if (reviewStop(q, root)?.blocked) restrictions.push("review-stop");
  if (inspectionRequired(q, root)) restrictions.push("inspection");
  if (d && !d.pr && (d.head || d.tree))
    restrictions.push("incomplete-delivery");
  if (!valid) restrictions.push("invalid-assignment");
  if (q.paused(project)) restrictions.push("project-pause");
  if (q.sourceHold(t) || !discoveryAllowed(project, t.work))
    restrictions.push("policy");
  const partial = control(q, "partial:" + id);
  if (partial !== undefined)
    restrictions.push(partialRestriction(partial, t, d));
  if (
    q.db
      .prepare("SELECT 1 FROM integrations WHERE job=? AND mode='diagnostic'")
      .get(id)
  )
    restrictions.push("diagnostic");
  if (has("ci-stop:" + id)) restrictions.push("ci-stop");
  if (
    [root, id].some((job) =>
      ["veto", "Explicit reviewer veto"].includes(
        control(q, "review-hold:" + job) ?? "",
      ),
    ) &&
    !restrictions.includes("veto")
  )
    restrictions.push("veto");

  // A scope timeout holds the delivery without cancelling the audit.
  // Follow its job and patch binding independently of the delivery stage.
  const scopeDigest = d && !d.pr && !d.head ? d.digest : null;
  // checkReplay reserves a separate build for the same replay bytes.
  // Include its activity without replacing the attempt or its hold.
  const jobs = q.db
    .prepare(
      `SELECT id,status,ended,json_extract(task,'$.specialist') AS specialist,
    json_extract(task,'$.kind') AS kind, reason='Independent test failed. Inspect challenge.log' AS failedTest,
    reason='Worker reported a blocker. See result.md' AS reportedBlocker
    FROM jobs WHERE project=? AND (
      id=? OR json_extract(task,'$.subject')=? OR json_extract(task,'$.parent')=?
      OR (json_extract(task,'$.kind')='build' AND id IN (
        SELECT i.job FROM integrations i JOIN integrations r ON r.job=i.previous
        WHERE i.previous=? AND i.mode='diagnostic' AND r.mode='replay' AND i.digest=r.digest
      ))
      OR (id GLOB 'scope-*' AND json_extract(task,'$.kind')='audit'
        AND json_type(task,'$.planning')='true' AND json_extract(task,'$.base')=?
        AND id=json_extract(task,'$.id') AND project=json_extract(task,'$.project')
        AND EXISTS (
          SELECT 1 FROM controls WHERE name=jobs.id AND CASE WHEN json_valid(value) THEN
            json_extract(value,'$.job')=? AND json_extract(value,'$.digest')=?
            AND json_type(value,'$.file')='text' AND json_extract(value,'$.file')!='' END
        )
      ))
    ORDER BY id`,
    )
    .all(project, id, id, id, id, base, id, scopeDigest);
  // Legacy reviewer blocks predate review-hold. Preserve the restriction
  // without interpreting the body or treating a blocked writer as a veto.
  const reviewerBlocked = jobs.some(
    (j) =>
      j.status === "held" &&
      j.reportedBlocker &&
      (j.kind === "review" || (j.kind === "audit" && j.specialist)),
  );
  if (reviewerBlocked && !restrictions.includes("veto"))
    restrictions.push("veto");
  const findings = q.db
    .prepare(
      "SELECT job,role,decision FROM panel_results WHERE subject=? ORDER BY job",
    )
    .all(id);
  const { rounds, followUps } = reviewRecords(q, root);
  const reviews = rounds.map(({ pin, phase, decision }) => ({
    attempt: pin.job,
    revision: pin.revision,
    phase,
    action: decision.action,
    reason: decision.reason,
    blockers: decision.blockers.length,
  }));
  const latest = reviews.findLast((r) => r.attempt === id);
  if (
    reviews.some((r) => r.attempt === id && r.reason === "veto") &&
    !restrictions.includes("veto")
  )
    restrictions.push("veto");
  const pull =
    q.db
      .prepare("SELECT state,checked,verified FROM pull_status WHERE job=?")
      .get(id) ?? null;
  const externalMerge =
    d?.stage === "superseded" && q.hasTable("external_merges")
      ? q.db
          .prepare(
            `SELECT repository,target,merged_head AS head,merge_commit AS sha,merged_at AS at
        FROM external_merges WHERE job=? AND pr=? AND recorded_head=?`,
          )
          .get(id, d.pr, d.head)
      : undefined;
  // A reserved notice or uncertain review can outlive a repair. Expose only
  // the head, never private receipts. Conflicting pins require inspection
  // across revisions instead of attributing the write to the latest job.
  const writes = externalMerge
    ? q.db
        .prepare(
          `WITH bound(job) AS (
             SELECT ? UNION SELECT job FROM superseded_predecessors WHERE successor=?
           )
           SELECT CASE WHEN json_valid(value) THEN json_extract(value,'$.head') END AS head
           FROM controls WHERE name=?
           UNION SELECT v.head FROM bound b
           JOIN controls c ON c.name='ambiguous:'||b.job
           LEFT JOIN revisions v ON v.job=b.job AND v.root=? AND v.pr=?`,
        )
        .all(id, id, "ambiguous-notice:" + root, root, target.pr)
    : [];
  if (writes.length && !restrictions.includes("ambiguous"))
    restrictions.push("ambiguous");
  const noticeHead = !writes.length
    ? undefined
    : writes.length === 1 && oid(writes[0]!.head)
      ? writes[0]!.head
      : null;
  const revision = d && publishedRevision(q, d);
  const recorded = !!revision && revision.job === id && revision.base === base;
  // Only show a prior candidate as history after supersession. It cannot
  // establish approval or a verified closure for the rereview job.
  const prior =
    externalMerge && revision && d
      ? unchangedRereview(q, d, revision.job)
      : undefined;
  const observedClosed = !!(
    recorded &&
    revision &&
    d?.stage === "held" &&
    pull?.state === "closed" &&
    typeof pull.checked === "number" &&
    pull.checked > 0 &&
    pull.checked <= now &&
    pull.checked === pull.verified &&
    typeof revision.created === "number" &&
    pull.checked >= Math.max(d.updated, revision.created)
  );
  // A failed refresh retains the original published head in deliveries.
  // Do not pair that head with the new attempt's base or grant approval.
  const replayPatch = prior
    ? prior.patch
    : revision &&
      !recorded &&
      d?.stage === "held" &&
      !d.digest &&
      q.db
        .prepare(
          "SELECT digest FROM integrations WHERE job=? AND previous=? AND mode='replay'",
        )
        .get(id, revision.job)?.digest;
  const replaySource =
    revision &&
    typeof replayPatch === "string" &&
    /^[0-9a-f]{64}$/.test(replayPatch)
      ? {
          attempt: revision.job,
          base: revision.base,
          head: d?.head,
          tree: d?.tree,
          patch: replayPatch,
        }
      : null;
  const exported = exportedPatch(q, t);
  if (exported === null || (exported && d?.digest && exported !== d.digest))
    restrictions.push("export-mismatch");
  const patch = prior?.patch ?? d?.digest;
  const candidate = {
    base: prior?.base ?? base,
    head: recorded || prior ? target.deliveryHead : null,
    tree: recorded || prior ? target.deliveryTree : null,
    patch: restrictions.includes("partial-legacy")
      ? null
      : patch && /^[0-9a-f]{64}$/.test(patch)
        ? patch
        : (exported ?? null),
    exported: prior ? prior.exported : (exported ?? null),
    recorded: recorded || !!prior,
    bytes: "not inspected",
  };
  const human = requiresHuman(q, t, root);
  const approval = !!(
    recorded &&
    d?.digest &&
    candidate.patch === d.digest &&
    !restrictions.includes("export-mismatch") &&
    readinessApproved(q, t, d)
  );
  // Draft readiness checks this head only. The integration gate also
  // retains operator comments and independent reviews across revisions.
  const readinessFeedback =
    !!d?.head && control(q, "feedback:" + root) === d.head;
  const feedback = mergeFeedback(q, root, d?.head ?? "");
  let draft: ReturnType<typeof directedReceipt>;
  if (directedBuild(t)) {
    try {
      draft = directedReceipt(q, root);
      if (!draft) restrictions.push("invalid-assignment");
    } catch {
      restrictions.push("invalid-assignment");
    }
  }
  const local =
    has("local:" + root) ||
    !(t.publish || t.boardDigest || draft) ||
    !registration.automaticDelivery ||
    !!(
      localOnly(t) &&
      (!t.work || !d?.digest || !safeCI(q, t, root, d.digest))
    );
  // These outcomes were authenticated at ingress. No historical body,
  // rejected input, bot feedback or display note is interpreted here.
  const receipts = q.db
    .prepare(
      `SELECT id,head,actor,outcome FROM discussion
    WHERE root=? AND actor=? AND kind='issue' AND outcome IN
    ('approval recorded','paused','resumed','repair queued','verification and repair queued','verification and review queued','CI recheck queued')
    ORDER BY rowid`,
    )
    .all(root, operator);

  return {
    target,
    product: q.hasTable("product_records_v1")
      ? productMatch(q, project, taskScope(q, t, candidate.patch))
      : undefined,
    requirementBindings: valid ? requirementBindings(t) : [],
    obligations: issue
      ? activeProducts(q, project)
          .filter((r) => r.action === "defer" && r.followUp === issue)
          .map((r) => ({
            id: r.id,
            from: r.target,
            topic: r.topic,
            change: r.change,
          }))
      : [],
    candidate,
    replaySource,
    observedClosed,
    reviewerBlocked,
    workerBlocked:
      row.status === "held" &&
      row.reason === "Worker reported a blocker. See result.md",
    policy,
    risk: risk(t),
    specialists: reviewPanel(q, t),
    human,
    approval,
    readinessFeedback,
    protectionHold:
      d?.stage === "held" && recorded && d.pr && d.head && d.tree && d.digest
        ? heldProtection(
            q,
            {
              project,
              root,
              job: d.job,
              pr: d.pr,
              head: d.head,
              tree: d.tree,
              digest: d.digest,
              base,
            },
            d.updated,
          )
        : undefined,
    feedback,
    productFeedback: productFeedback(q, root, d?.head ?? ""),
    ...(draft ? { directed: draft } : {}),
    local,
    stage: d?.stage ?? String(row.status),
    updated: d?.updated ?? row.ended ?? null,
    repairs: {
      spent: d?.attempt ?? 0,
      ordinary: draft?.permissions.repairs ?? 2,
      ceiling: draft?.permissions.repairs ?? ceiling,
    },
    jobs,
    findings,
    reviews,
    followUps: followUps.length,
    receipts,
    pull,
    externalMerge,
    noticeHead,
    restrictions,
    recovery: recovery(q, t, now),
    // Exact worker outcomes from reverify and verify. An export alone
    // establishes neither a test result nor permission to retry.
    failedVerification:
      row.status === "held" &&
      [
        "Saved patch verification failed",
        "Saved commit verification failed",
        "Offline verification failed or skipped. See tests.log",
        "Offline proposal validation failed. See proposal-checks.log",
        "Expected production code and new tests",
        "Expected both production and regression test edits",
        "Expected a tracked regular test file",
        "Missing regression. See before.log",
        "Missing regression on the original code. See before.log",
        "Verification changed candidate bytes",
        "Tests changed the patch",
      ].includes(String(row.reason)),
    imageWait:
      d?.stage === "image-wait" ||
      (row.status === "queued" && has("blocked:" + id)) ||
      (row.status === "held" &&
        row.reason === "needs reviewed validation image"),
    unresolvedFindings: latest
      ? ["repair", "held"].includes(latest.action)
      : findings.some(
          (r) => r.decision === "repair" || r.decision === "changes",
        ) && !jobs.some((r) => r.kind === "review" && r.status === "ready"),
  };
}
export type Evidence = NonNullable<ReturnType<typeof evidence>>;
