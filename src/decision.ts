import { questionReview } from "./product-policy.ts";
import { denialState, effects, remedy } from "./denials.ts";
import type { Queue } from "./state.ts";
import { evidence, type Evidence } from "./decision-evidence.ts";
import { decisionHistory } from "./decision-history.ts";
import { digest } from "./publisher.ts";

const delivery = ["publishDraft", "ci", "ready", "merge"] as const;
const execution = [
  "edit",
  "verify",
  "review",
  "extendBudget",
  "publishIssue",
  ...delivery,
  "external",
  "release",
] as const;
type Operation = (typeof execution)[number];
type Assessment = {
  operation: Operation | "inspect" | "assessRecovery";
  status: "allowed" | "blocked" | "unknown";
  reasons: string[];
  next: string;
};
type Blocker = {
  id: string;
  owner:
    | "operator"
    | "engineering"
    | "image maintainer"
    | "external approver"
    | "supervisor";
  affects: readonly Operation[];
  resolution: string;
  evidence: string;
};
export type Context = { paused: boolean; delivery: boolean; release: string };

export function projectDecision(
  input: Evidence,
  journal: ReturnType<typeof decisionHistory>,
  denials: ReturnType<typeof denialState>,
  context: Context,
  db: Queue["db"],
) {
  const { target, stage, jobs, restrictions, externalMerge } = input;
  const ended =
    restrictions.includes("assignment-cancel") ||
    input.observedClosed ||
    ["closed", "merged", "superseded"].includes(stage) ||
    restrictions.includes("superseded");
  const retired = ended || restrictions.includes("rejected");
  const active = jobs.filter((j) =>
    ["waiting", "queued", "running", "verifying"].includes(String(j.status)),
  );
  const deliveryPhase = [
    "draft",
    "repair",
    "refresh",
    "redraft-review",
    "redraft-repair",
    "publish",
    "publishing",
    "merging",
    "sync",
    "replaying",
    "ci",
  ].includes(stage)
    ? stage
    : null;
  const scheduled = active.length > 0 || deliveryPhase !== null;
  const blockers: Blocker[] = [];
  function block(
    id: string,
    owner: Blocker["owner"],
    resolution: string,
    affects: readonly Operation[] = execution,
    evidenceId = id,
  ) {
    blockers.push({ id, owner, affects, resolution, evidence: evidenceId });
  }
  const review = questionReview(target.scope, input.requirementBindings, {
    db,
    journal,
  });
  const questions = review.questions.map((entry) => ({
    key: entry.topic.key,
    id: entry.event.id,
    requirementsChanged: entry.event.scope !== target.scope,
    state: !review.applies(entry)
      ? "scope changed"
      : entry.event.outcome === "resolved"
        ? "resolved"
        : "pending",
  }));
  const uncertain =
    restrictions.some((r) =>
      ["ambiguous", "integration pending", "unknown integration"].includes(r),
    ) ||
    ["publishing", "merging", "sync"].includes(stage) ||
    (stage === "held" &&
      input.pull?.state === "closed" &&
      !input.observedClosed);
  const safetyHolds = externalMerge
    ? restrictions.filter((r) =>
        ["veto", "rejected", "review-hold"].includes(r),
      )
    : [];
  const writeHead =
    input.noticeHead === undefined ? target.deliveryHead : input.noticeHead;
  if (uncertain || safetyHolds.length)
    block(
      "reconcile",
      externalMerge ? "operator" : "supervisor",
      externalMerge
        ? [
            uncertain &&
              `Check GitHub for the pending write on PR #${target.pr}, including reviews and comments${writeHead ? " on " + writeHead : " across revisions because the reserved head is unknown"}. Match the publisher, revision and content or record an explicit operator decision. Do not replay the write.`,
            safetyHolds.length > 0 &&
              `Inspect the independent evidence for ${safetyHolds.join(", ")}. The external merge leaves these restrictions in force.`,
          ]
            .filter(Boolean)
            .join(" ")
        : "Reconcile the pending external effect before any retry.",
    );
  if (retired)
    block(
      "retired",
      "supervisor",
      externalMerge
        ? `GitHub merged external head ${externalMerge.head} as ${externalMerge.sha} on ${new Date(Number(externalMerge.at)).toISOString()}. Conductor did not verify that head. The recorded candidate was superseded.`
        : restrictions.includes("assignment-cancel")
          ? "Cancelled. Inspect history and any effects already submitted."
          : restrictions.includes("rejected")
            ? "Rejected by the operator. Inspect the product decision. Reconsideration requires fresh eligibility."
            : input.observedClosed
              ? "The last verified PR observation was closed. Inspect history only."
              : "Inspect history only. This attempt has ended.",
    );
  // Rejection retires product decisions while independent restrictions remain visible.
  if (!ended) {
    if (input.product)
      block(
        "product:" + input.product.id,
        "operator",
        input.product.reason + ". Inspect the prior product decision.",
        execution,
        input.product.id,
      );
    if (context.paused)
      block("paused", "operator", "Check the supervisor pause.");
    for (const rule of restrictions) {
      switch (rule) {
        case "review-stop":
          block(
            rule,
            "operator",
            "Stop for my review. Inspect the reviewed candidate before readiness or merge.",
            ["ready", "merge"],
          );
          break;
        case "assignment-pause":
          block(
            rule,
            "operator",
            "Resume this assignment or cancel remaining work.",
          );
          break;
        case "assignment-pending":
          block(
            rule,
            "supervisor",
            "Check the local request receipt before continuing.",
          );
          break;
        case "inspection":
          block(
            rule,
            "operator",
            "Inspect the reviewed candidate before readiness or merge.",
            ["ready", "merge"],
          );
          break;
        case "ambiguous":
        case "integration pending":
        case "unknown integration":
          break;
        case "freeze":
        case "project-pause":
          block(rule, "operator", "Review the recorded pause.");
          break;
        case "veto":
          block(
            rule,
            "operator",
            input.reviewerBlocked
              ? "Inspect the blocked review. Preserve the veto until independently resolved."
              : "Resolve the explicit veto independently of any product answer.",
          );
          break;
        case "rejected":
          block(
            rule,
            "operator",
            "The operator rejected the proposal. External clearance cannot reverse that decision.",
          );
          break;
        case "review-hold":
          block(
            rule,
            "engineering",
            "Inspect the independent review hold and its evidence.",
          );
          break;
        case "ci-stop":
          block(rule, "engineering", "Check the stopped CI run.", [
            "ci",
            "ready",
            "merge",
          ]);
          break;
        case "diagnostic":
          block(
            rule,
            "supervisor",
            "Preserve the diagnostic boundary. Inspect the original draft.",
            [
              "edit",
              "review",
              "extendBudget",
              "publishIssue",
              ...delivery,
              "external",
              "release",
            ],
          );
          break;
        case "export-mismatch":
        case "incomplete-delivery":
        case "invalid-assignment":
          block(
            rule,
            "supervisor",
            "Reconcile missing or mismatched assignment evidence.",
          );
          break;
        case "partial":
        case "partial-legacy":
        case "partial-empty":
        case "partial-failed":
        case "partial-unknown":
          block(
            rule,
            "engineering",
            {
              partial:
                "Verify the recorded draft before reuse. A complete candidate is required.",
              "partial-legacy":
                "Verify the legacy draft reference. The import is incomplete.",
              "partial-empty":
                "The worker reported no edits. Inspect the blocker report.",
              "partial-failed":
                "Draft capture failed. Check the worker report and capture failure.",
              "partial-unknown":
                "Check the draft record. Saved edits are unconfirmed.",
            }[rule],
            ["verify", "review", ...delivery],
          );
          break;
        default:
          block(
            rule,
            "operator",
            "Check the recorded restriction before proceeding.",
          );
      }
    }
    for (const question of questions) {
      if (question.state === "pending")
        block(
          "question:" + question.key,
          "operator",
          "Answer the scoped product question.",
          ["edit", ...delivery],
          question.id,
        );
      if (question.state === "scope changed")
        block(
          "scope:" + question.key,
          "supervisor",
          "Reassess changed requirements and assumptions.",
          execution,
          question.id,
        );
    }
    for (const e of denials.open)
      block(
        e.operation + "-denied:" + e.id,
        "external approver",
        effects[e.operation] + " was denied. " + remedy(e.reason),
        [e.operation],
        e.id,
      );
    for (const { event } of journal.current) {
      if (event.reason === "image-missing" && event.attempt === target.attempt)
        block(
          "image-missing:" + event.id,
          "image maintainer",
          "Make the approved dependency loadable in the pinned worker image.",
          ["edit", "verify", "review", ...delivery],
          event.id,
        );
    }
    if (input.imageWait)
      block(
        "image",
        "image maintainer",
        "Check the reviewed validation image and pinned dependencies.",
        ["edit", "verify", "review", ...delivery],
      );
    if (input.failedVerification)
      block(
        "verification",
        "engineering",
        input.replaySource
          ? "Investigate failed replay verification. Compare the saved bytes with the prior draft before any retry."
          : "Investigate failed verification on the saved revision.",
        ["review", ...delivery],
      );
    for (const job of jobs) {
      if (job.status === "held" && job.specialist && !job.reportedBlocker)
        block(
          "specialist:" + job.id,
          "engineering",
          job.failedTest
            ? "Investigate the failed independent test."
            : "Inspect the interrupted specialist review.",
          delivery,
          String(job.id),
        );
    }
    if (input.unresolvedFindings)
      block(
        "findings",
        "engineering",
        "Resolve independent findings on this revision.",
        delivery,
      );
    if (
      input.workerBlocked &&
      questions.every((question) => question.state === "resolved") &&
      !input.recovery &&
      !input.unresolvedFindings &&
      !blockers.some((b) => b.owner === "image maintainer")
    )
      block(
        "unclassified-worker-hold",
        "supervisor",
        "Inspect the worker report and current requirements. The hold alone cannot establish a product answer.",
        ["edit", ...delivery],
      );
    if (
      input.pull &&
      ["changed", "conflict", "unavailable"].includes(String(input.pull.state))
    )
      block(
        "pull:" + input.pull.state,
        "engineering",
        "Refresh PR identity, ownership and base evidence.",
        ["edit", ...delivery],
      );
    if (input.repairs.spent >= input.repairs.ordinary)
      block(
        "budget",
        "supervisor",
        "Ordinary repairs exhausted. Check any separately bound allowance.",
        ["edit"],
      );
    if (input.repairs.spent >= input.repairs.ceiling)
      block("ceiling", "supervisor", "The hard repair ceiling applies.", [
        "edit",
        "extendBudget",
      ]);
    if (scheduled)
      block(
        "in-flight",
        "supervisor",
        active.some((job) => job.status === "waiting")
          ? "Wait for the reserved infrastructure retry."
          : "Observe existing work. Do not start competing work.",
        ["edit", "verify", "review"],
      );
    if (input.human)
      block(
        "human-merge",
        "operator",
        "Manual merge required even after approval.",
        ["merge"],
      );
    if ((input.human || input.readinessFeedback) && !input.approval)
      block(
        "approval",
        "operator",
        target.pr && input.candidate.recorded
          ? "Review the exact draft revision before readiness."
          : "Readiness requires approval on an identified draft revision.",
        ["ready"],
      );
    if (input.productFeedback.stopped)
      block(
        "feedback-stop",
        "supervisor",
        input.productFeedback.changes.find((r) => r.reason)?.reason ??
          "Reconcile the published review before continuing.",
        ["edit", ...delivery],
      );
    if (input.productFeedback.rereview)
      block(
        "operator-rereview",
        "operator",
        "Re-review the corrected PR revision.",
        ["ready", "merge"],
      );
    if (input.feedback)
      block("feedback", "operator", "Reconcile outstanding feedback.", [
        "merge",
      ]);
    if (input.protectionHold)
      block(
        "integration-protection",
        "operator",
        `The ${input.protectionHold} queue cannot verify required review thread resolution through merge. No admission was submitted. Inspect current feedback, checks and permissions on PR #${target.pr} before any manual integration.`,
        ["merge"],
      );
    if (input.directed) {
      const receipt = input.directed;
      if (stage === "held" && receipt.reason)
        block("directed-hold", "operator", String(receipt.reason), execution);
      block(
        "draft-only",
        "operator",
        receipt.stopForReview
          ? "Stop for operator review on the draft. Readiness, merge and release remain separate."
          : "Only the draft and CI are authorized. Review the candidate before any further delivery.",
        [
          "publishIssue",
          "ready",
          "merge",
          "external",
          "release",
          "extendBudget",
        ],
      );
    }
    if (input.local)
      block(
        "private",
        "operator",
        "Keep the assignment private under existing permissions.",
        ["publishIssue", ...delivery],
      );
    if (!context.delivery)
      block("delivery-off", "operator", "Delivery is disabled.", [
        "publishIssue",
        ...delivery,
      ]);
    if (!input.candidate.patch)
      block(
        "candidate",
        "engineering",
        "Check whether complete candidate evidence exists.",
        ["verify", "review", ...delivery],
      );
    if (target.pr && !input.candidate.recorded)
      block("identity", "supervisor", "Verify the PR and recorded revision.", [
        "edit",
        ...delivery,
      ]);
  }
  const operations = assess(input, blockers);
  const needsDecision =
    !retired && questions.some((q) => q.state === "pending");
  const questionStatus = retired
    ? "retired"
    : needsDecision
      ? "pending"
      : questions.some((q) => q.state === "scope changed")
        ? "scope changed"
        : questions.length
          ? "resolved"
          : "unrecorded";
  const next = recommend(blockers, operations);
  return {
    version: 1 as const,
    next,
    needsDecision,
    questionStatus,
    scheduled,
    retired,
    ended,
    context,
    ...input,
    active,
    deliveryPhase,
    questions,
    blockers,
    operations,
    history: journal.history,
    denials,
  };
}

function assess(input: Evidence, blockers: Blocker[]) {
  const { stage, target } = input;
  const operations: Assessment[] = execution.map((operation) => {
    const reasons = blockers
      .filter((b) => b.affects.includes(operation))
      .map((b) => b.id);
    return {
      operation,
      status: reasons.length ? "blocked" : "unknown",
      reasons,
      next: reasons.length
        ? blockers.find((b) => b.id === reasons[0])!.resolution
        : "Recheck live authority and evidence before execution.",
    };
  });
  operations.unshift({
    operation: "inspect",
    status: "allowed",
    reasons: [],
    next: "Read local evidence and history without executing work.",
  });
  if (input.recovery) {
    const reasons = blockers
      .filter((b) => b.affects.includes("edit") && b.id !== "budget")
      .map((b) => b.id);
    if (
      stage !== "held" ||
      target.pr ||
      input.candidate.patch ||
      input.restrictions.includes("partial-legacy") ||
      target.deliveryHead ||
      target.deliveryTree
    )
      reasons.push("ineligible recovery target");
    if (input.recovery.state !== "pending")
      reasons.push("request " + input.recovery.state);
    operations.push({
      operation: "assessRecovery",
      status: reasons.length ? "blocked" : "allowed",
      reasons,
      next: reasons.length
        ? "Check the recovery limits and next due time."
        : "Supervisor may validate this receipt against current requirements, saved bytes and prerequisites. No writer reserved.",
    });
  }
  return operations;
}

function recommend(blockers: Blocker[], operations: Assessment[]) {
  const assessment = operations.find(
    (o) => o.operation === "assessRecovery" && o.status === "allowed",
  );
  const next =
    blockers.find((b) =>
      [
        "reconcile",
        "retired",
        "paused",
        "assignment-pause",
        "assignment-pending",
        "freeze",
        "project-pause",
        "veto",
        "rejected",
      ].includes(b.id),
    ) ??
    blockers.find((b) => b.id.startsWith("question:")) ??
    blockers.find((b) => b.owner === "external approver") ??
    blockers.find((b) => b.id === "image") ??
    blockers.find((b) => b.id === "directed-hold") ??
    blockers.find((b) => b.id === "in-flight") ??
    blockers.find((b) => b.id === "feedback") ??
    (assessment && { owner: "supervisor", resolution: assessment.next }) ??
    blockers.find(
      (b) => b.id === "unclassified-worker-hold" || b.id.startsWith("scope:"),
    ) ??
    blockers.find((b) =>
      ["engineering", "image maintainer"].includes(b.owner),
    ) ??
    blockers[0];
  return next
    ? { owner: next.owner, action: next.resolution }
    : { owner: "supervisor", action: "Check current eligibility." };
}

// One consistent SQLite snapshot, including when called inside a supervisor
// transaction. Never run preflight, contact GitHub or initialize a Queue here.
export function decision(
  q: Queue,
  root: string,
  context: Context,
  now = Date.now(),
) {
  const own = !q.db.isTransaction;
  if (own) q.db.exec("BEGIN");
  try {
    const input = evidence(q, root, now);
    if (!input) return;
    const journal = decisionHistory(q, input.target.project, root);
    const view = projectDecision(
      input,
      journal,
      denialState(q, input.target.project, root, journal),
      context,
      q.db,
    );
    return { ...view, revision: digest(JSON.stringify(view)) };
  } finally {
    if (own) q.db.exec("ROLLBACK");
  }
}
export type DecisionView = NonNullable<ReturnType<typeof decision>>;
