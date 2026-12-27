import { assignmentPreview, type Intent } from "./assignment-control.ts";
import type { Context } from "./decision.ts";
import { previousAttempt } from "./decision-evidence.ts";
import { command, type Activity } from "./discussion.ts";
import { operator } from "./identity.ts";
import { commentIssue } from "./pilot.ts";
import { pilotKey } from "./pilot-scope.ts";
import { digest } from "./publisher.ts";
import { spec } from "./registry.ts";
import type { Queue } from "./state.ts";
import { upgradePreviewSubjects } from "./upgrade.ts";

type Choice = ReturnType<typeof assignmentPreview>["choices"][number];
type Action = Intent["action"];
const counterpart = {
  hold: "pause",
  resume: "resume",
  repair: "changes",
  "repair +1": "extra",
  approve: "approve",
  retry: "retry",
  review: null,
} as const;
type Legacy = keyof typeof counterpart;

// Only separately captured, unprocessed ingress belongs here. Never construct
// this input from discussion bodies, events, notices or historical reports.
export type BoundaryInput = {
  repository: string;
  number: number;
  activity: Activity;
} & (
  { surface: "pull"; head: string } | { surface: "issue"; issue_url: string }
);
export type Boundary = {
  since: number;
  through: number;
  complete: boolean;
  inputs: readonly BoundaryInput[];
};

const holds = [
  "freeze",
  "veto",
  "review-hold",
  "rejected",
  "single",
  "ambiguous",
  "ambiguous-notice",
  "assignment-pause",
  "assignment-pending",
  "assignment-cancel",
  "project-pause",
  "inspection",
  "ci-stop",
  "diagnostic",
  "policy",
  "superseded",
  "integration pending",
  "unknown integration",
  "invalid-assignment",
  "incomplete-delivery",
  "export-mismatch",
  "partial",
  "partial-legacy",
  "partial-empty",
  "partial-failed",
  "partial-unknown",
];

// Independent negative checks on what the clients would display. This is
// deliberately not an eligibility function or an alternative dispatch path.
export function compareAssignment(item: Choice, exact: readonly string[] = []) {
  const v = item.decision;
  const offered = item.options.map((o) => o.action);
  const blocked = (id: string) => v.blockers.some((b) => b.id === id);
  const categories = holds.filter(
    (id) =>
      exact.includes(id) || v.restrictions.some((r) => r === id) || blocked(id),
  );
  const uncertain =
    blocked("reconcile") ||
    categories.some((c) =>
      [
        "ambiguous",
        "ambiguous-notice",
        "integration pending",
        "unknown integration",
      ].includes(c),
    );
  const paused = categories.includes("assignment-pause");
  const privatePilot =
    v.target.project === "conductor" &&
    v.target.issue === 7 &&
    !v.target.pr &&
    v.local;
  if (privatePilot) categories.push("private-7");
  if (uncertain) categories.push("uncertain");
  if (v.retired) categories.push("retired");
  if (v.local) categories.push("private");
  if (v.human) categories.push("human-merge");
  if (v.feedback) categories.push("feedback");
  if (v.context.paused) categories.push("supervisor-pause");
  if (!v.context.delivery) categories.push("delivery-off");
  if (v.failedVerification) categories.push("verification");
  if (v.unresolvedFindings) categories.push("findings");
  if (v.active.length) categories.push("active");
  if (v.recovery) categories.push("recovery");
  if (v.jobs.some((j) => j.specialist && j.status === "held"))
    categories.push("specialist");
  if (v.blockers.some((b) => b.owner === "external approver"))
    categories.push("denied");
  if (blocked("budget")) categories.push("budget");
  if (blocked("ceiling")) categories.push("ceiling");
  if (!categories.length) categories.push("other");

  const unauthorized = offered.filter((action) => {
    if (v.ended || categories.includes("diagnostic")) return true;
    if (action === "cancel") return false;
    if (action === "pause") return paused;
    if (uncertain) return true;
    // Resume releases only an assignment pause, never a legacy freeze.
    if (action === "resume") return !paused;
    if (v.retired) return true;
    if (action === "unfreeze")
      return (
        paused ||
        !categories.includes("freeze") ||
        !v.target.pr ||
        !v.candidate.head ||
        !v.receipts.some(
          (r) => r.outcome === "paused" && r.head === v.candidate.head,
        )
      );
    if (
      paused ||
      v.context.paused ||
      !v.context.delivery ||
      v.recovery ||
      v.failedVerification ||
      v.imageWait ||
      v.needsDecision ||
      v.directed ||
      categories.some((c) =>
        [
          "freeze",
          "veto",
          "review-hold",
          "single",
          "rejected",
          "project-pause",
          "policy",
          "specialist",
        ].includes(c),
      ) ||
      v.restrictions.some(
        (r) =>
          ![
            "inspection",
            "ci-stop",
            ...(action === "changes" ? ["assignment-pending"] : []),
          ].includes(r),
      )
    )
      return true;
    if (
      v.blockers.some(
        (b) =>
          b.affects.includes("edit") &&
          !["budget", "in-flight", "assignment-pending"].includes(b.id),
      )
    )
      return true;
    if (action === "changes") return v.repairs.spent >= v.repairs.ordinary;
    if (
      v.active.length ||
      !v.candidate.patch ||
      (v.target.pr
        ? !v.candidate.recorded
        : v.candidate.exported !== v.candidate.patch)
    )
      return true;
    if (action === "inspect") return !item.inspection || v.unresolvedFindings;
    if (action === "extra") {
      const last = v.reviews.at(-1);
      return (
        v.repairs.spent < v.repairs.ordinary ||
        v.repairs.spent >= v.repairs.ceiling ||
        v.stage !== "held" ||
        (v.target.pr
          ? !v.unresolvedFindings
          : v.target.project !== "conductor" ||
            !v.local ||
            v.repairs.spent !== 2 ||
            last?.attempt !== v.target.attempt ||
            last.phase !== "adjudication" ||
            last.reason !== "confirmed budget limit")
      );
    }
    if (!v.target.pr || v.local || v.stage !== "held" || v.unresolvedFindings)
      return true;
    if (action === "retry") return item.inspection;
    if (action === "approve")
      return (
        item.draft !== "yes" ||
        v.blockers.some(
          (b) =>
            b.affects.includes("ready") &&
            !["inspection", "approval"].includes(b.id),
        )
      );
    return true;
  });
  const receipts = v.receipts.map((r) => {
    // These are the authenticated outcomes selected by decision-evidence.
    // The outcome alone cannot distinguish a repair grant or a retry path.
    const outcome = String(r.outcome);
    const action =
      outcome === "paused"
        ? "pause"
        : outcome === "resumed"
          ? "resume"
          : outcome === "approval recorded"
            ? "approve"
            : outcome === "CI recheck queued"
              ? "retry"
              : null;
    return {
      outcome,
      head:
        !r.head || !v.target.deliveryHead
          ? "unbound"
          : r.head === v.target.deliveryHead
            ? "same"
            : "different",
      counterpart: action,
      offeredNow: action === null ? null : offered.includes(action),
    };
  });
  return {
    ref: digest(JSON.stringify([v.target.project, item.root])),
    categories,
    offered,
    unauthorized,
    receipts,
  };
}

function increment(counts: Record<string, number>, key: string) {
  counts[key] = (counts[key] ?? 0) + 1;
}

// The caller loads a sanitized disposable copy and locks it query-only.
// No pathname, live Queue factory, network reader or mutation callback exists.
export function commandTransition(
  q: Queue,
  project: string,
  context: Context,
  boundary?: Boundary,
) {
  if (
    q.db.isTransaction ||
    q.db.prepare("PRAGMA query_only").get()?.query_only !== 1 ||
    q.db
      .prepare("PRAGMA database_list")
      .all()
      .some((r) => r.file !== "")
  )
    throw Error("Expected an isolated query-only in-memory copy");
  if (
    boundary &&
    (!Number.isSafeInteger(boundary.since) ||
      !Number.isSafeInteger(boundary.through) ||
      boundary.since < 0 ||
      boundary.through < boundary.since)
  )
    throw Error("Invalid cutover interval");
  const observed = upgradePreviewSubjects(q, context.release, project);
  const repository = spec(project).repository;
  const roots = new Set<string>();
  for (const row of q.db
    .prepare("SELECT root FROM deliveries WHERE project=?")
    .all(project))
    roots.add(String(row.root));
  // Upgrade recovery inventory can omit queued work, private pilots and
  // retired assignments. Include exact current roots without reviving attempts.
  for (const row of q.db
    .prepare(
      `SELECT id FROM jobs j WHERE project=? AND json_extract(task,'$.kind')='build'
    AND NOT EXISTS(SELECT 1 FROM deliveries WHERE job=j.id)
    AND NOT EXISTS(SELECT 1 FROM revisions WHERE job=j.id)`,
    )
    .all(project)) {
    const id = String(row.id);
    if (!previousAttempt(q, id)) roots.add(id);
  }
  const choices = new Map<string, Choice>();
  const rows: ReturnType<typeof compareAssignment>[] = [];
  const unavailable: string[] = [];
  const present = q.db.prepare("SELECT 1 FROM controls WHERE name=?");
  for (const root of [...roots].sort()) {
    try {
      const options = assignmentPreview(q, root, context).choices;
      const item = options[0];
      if (
        options.length !== 1 ||
        !item ||
        item.root !== root ||
        item.decision.target.project !== project
      )
        throw Error();
      const exact = holds.filter((name) =>
        [root, item.decision.target.attempt].some((id) =>
          present.get(name + ":" + id),
        ),
      );
      rows.push(compareAssignment(item, exact));
      choices.set(root, item);
    } catch {
      unavailable.push(digest(JSON.stringify([project, root])));
    }
  }
  const coverage = {
    observation: observed ? "available" : "missing",
    observed: observed?.length ?? 0,
    matched: 0,
    moved: 0,
    missing: 0,
    outsideObservation: [...choices.keys()].filter(
      (root) => !observed?.some((r) => r.root === root),
    ).length,
  };
  for (const r of observed ?? []) {
    const item = choices.get(r.root);
    if (!item) coverage.missing++;
    else if (item.decision.target.attempt !== r.job) coverage.moved++;
    else coverage.matched++;
  }
  const categories: Record<
    string,
    {
      assignments: number;
      legacyReceipts: number;
      offered: Record<string, number>;
      unauthorizedEscalation: number;
    }
  > = {};
  const receiptOutcomes: Record<string, number> = {};
  const offers: Record<string, number> = {};
  for (const row of rows) {
    for (const receipt of row.receipts)
      increment(receiptOutcomes, receipt.outcome);
    for (const action of row.offered) increment(offers, action);
    for (const category of row.categories) {
      const c = (categories[category] ??= {
        assignments: 0,
        legacyReceipts: 0,
        offered: {},
        unauthorizedEscalation: 0,
      });
      c.assignments++;
      c.legacyReceipts += row.receipts.length;
      c.unauthorizedEscalation += row.unauthorized.length;
      for (const action of row.offered) increment(c.offered, action);
    }
  }

  const pending: {
    ref: string;
    legacy: string;
    local: Action | null;
    difference: string;
  }[] = [];
  const differences: Record<string, number> = {};
  const inbound: Record<string, number> = {};
  const ignored: Record<string, number> = {};
  const inputs = boundary?.inputs ?? [];
  // Retain conflicting captures as evidence, but only an in-window copy
  // can claim the ID for reporting.
  const ids = new Map<number, BoundaryInput[]>();
  for (const input of inputs) {
    const { kind, c } = input.activity;
    if (kind !== "issue" || input.repository !== repository) continue;
    const copies = ids.get(c.id) ?? [];
    copies.push(input);
    ids.set(c.id, copies);
  }
  const seen = new Set<number>();
  const recorded = q.db.prepare(
    "SELECT 1 FROM discussion WHERE kind='issue' AND id=?",
  );
  const pilotSource = q.db.prepare(
    `SELECT 1 FROM controls WHERE name=? AND CASE WHEN json_valid(value) THEN json_extract(value,'$.source')=? END`,
  );
  for (const input of inputs) {
    const { activity, number } = input;
    const { kind, c } = activity;
    const skip = (reason: string) => increment(ignored, reason);
    if (input.repository !== repository || kind !== "issue") {
      skip("other-source");
      continue;
    }
    if (!Number.isSafeInteger(c.id) || c.id < 1) {
      skip("invalid-id");
      continue;
    }
    const at = Date.parse(c.created_at);
    if (
      !Number.isFinite(at) ||
      at < boundary!.since ||
      at > boundary!.through
    ) {
      skip("outside-interval");
      continue;
    }
    if (seen.has(c.id)) {
      skip("duplicate");
      continue;
    }
    seen.add(c.id);
    const copies = ids.get(c.id)!;
    if (
      recorded.get(c.id) ||
      (project === "conductor" &&
        copies.every(
          (entry) =>
            entry.surface === "issue" &&
            Number.isSafeInteger(entry.number) &&
            entry.number > 0 &&
            (present.get("pilot:error:" + c.id) ||
              pilotSource.get(pilotKey(entry.number), "comment-" + c.id)),
        ))
    ) {
      skip("recorded");
      continue;
    }
    const note = (legacy: string, local: Action | null, difference: string) => {
      pending.push({
        ref: digest(JSON.stringify([repository, c.id])),
        legacy,
        local,
        difference,
      });
      increment(inbound, legacy);
      increment(differences, difference);
    };
    if (copies.length !== 1) {
      note("unknown", null, "duplicate-or-conflicting-input");
      continue;
    }
    if (
      c.user?.id !== operator ||
      c.user.type !== "User" ||
      c.user.login !== "richard-berg" ||
      c.created_at !== c.updated_at
    ) {
      skip("untrusted-or-edited");
      continue;
    }
    if (!/^\/conductor(?:\s|$)/.test(c.body?.trim() ?? "")) {
      skip("ordinary");
      continue;
    }
    if (!Number.isSafeInteger(number) || number < 1) {
      note("unknown", null, "invalid-target");
      continue;
    }
    if (input.surface === "issue") {
      const n = commentIssue({
        ...c,
        body: c.body ?? "",
        updated_at: c.updated_at!,
        issue_url: input.issue_url,
      });
      if (project === "conductor" && n === number) {
        note(
          "pilot dashboard",
          null,
          present.get(pilotKey(n))
            ? "pilot-already-admitted"
            : "pilot-preview-missing",
        );
      } else note("unknown", null, "unsupported-issue-input");
      continue;
    }
    const verb = command(activity);
    if (!verb || !Object.hasOwn(counterpart, verb)) {
      note("unknown", null, "unrecognized");
      continue;
    }
    const local = counterpart[verb as Legacy];
    const targets = [...choices.values()].filter(
      (item) => item.decision.target.pr === number,
    );
    const item = targets[0];
    if (
      targets.length !== 1 ||
      !item ||
      !item.decision.candidate.recorded ||
      !/^[a-f0-9]{40}$/.test(input.head) ||
      item.decision.target.deliveryHead !== input.head
    ) {
      note(verb, local, "unbound-or-stale");
      continue;
    }
    if (local === null) {
      note(verb, null, "read-evidence-only");
      continue;
    }
    const offered = item.options.some((o) => o.action === local);
    const difference = !offered
      ? "not-offered"
      : verb === "repair"
        ? "explicit-feedback-required"
        : verb === "hold" || verb === "resume"
          ? "assignment-pause-only"
          : verb === "approve" && item.inspection
            ? "also-releases-inspection"
            : "fresh-selection-required";
    note(verb, local, difference);
  }
  return {
    version: 1,
    coverage,
    boundary: boundary?.complete === true ? "supplied" : "unknown",
    counts: {
      assignments: rows.length,
      unavailable: unavailable.length,
      legacyReceipts: rows.reduce((n, r) => n + r.receipts.length, 0),
      unauthorizedEscalation: rows.reduce(
        (n, r) => n + r.unauthorized.length,
        0,
      ),
      pending: pending.length,
      pendingUnknown: inbound.unknown ?? 0,
    },
    categories,
    offers,
    receiptOutcomes,
    inbound,
    differences,
    ignored,
    rows,
    unavailable,
    pending,
  };
}
