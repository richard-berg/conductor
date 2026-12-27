// Pure decision policy. Inputs are host-assembled observations for one
// pinned objective. Nothing here schedules work, grants authority or approves CI.
import { isDeepStrictEqual } from "node:util";
import type { Role } from "./risk.ts";

export type Observation = {
  id: string;
  kind:
    | "acceptance"
    | "regression"
    | "verification"
    | "security"
    | "privacy"
    | "integrity"
    | "authority"
    | "pre-existing"
    | "robustness"
    | "maintainability"
    | "speculation";
  severity: "critical" | "major" | "minor";
  scope: "assignment" | "introduced" | "outside";
  evidence: string;
  impact: string;
  resolution: string;
};

export type Proof = { id: string; evidence: string };
export type PanelReport = {
  role: Role | "review";
  revision: string;
  veto?: string;
  findings: Observation[];
  resolved: Proof[];
};
export type ReviewRound = {
  // Host identity binds the verified bytes, base and verification inputs.
  revision: string;
  previous: string | null;
  attempt: number; // Shared product counter, including CI repairs.
  reports: PanelReport[];
};

type Disposition =
  "block" | "safety" | "follow-up" | "advice" | "dismiss" | "incomplete";
export function classify(f: Observation): Disposition {
  if (
    typeof f.id !== "string" ||
    !/^[a-z][a-z0-9-]{0,63}$/.test(f.id) ||
    !["critical", "major", "minor"].includes(f.severity) ||
    !["assignment", "introduced", "outside"].includes(f.scope) ||
    ![f.evidence, f.impact, f.resolution].every(
      (s) => typeof s === "string" && s.trim(),
    )
  )
    return "incomplete";
  switch (f.kind) {
    case "security":
    case "privacy":
    case "integrity":
    case "authority":
      return "safety";
    case "acceptance":
    case "regression":
    case "verification":
      return f.scope === "outside" ? "incomplete" : "block";
    case "pre-existing":
      return f.scope === "outside" ? "follow-up" : "incomplete";
    case "robustness":
      return f.severity === "minor" ? "follow-up" : "incomplete";
    case "maintainability":
      return f.severity === "minor" ? "advice" : "incomplete";
    // Evidence must explain why there is no credible execution path.
    case "speculation":
      return f.severity === "minor" ? "dismiss" : "incomplete";
    default:
      return "incomplete";
  }
}

type Action = "repair" | "adjudicate" | "held" | "final-review";
export type Decision = {
  revision: string;
  action: Action;
  reason: string;
  blockers: string[];
  followUps: string[];
  advice: string[];
  dismissed: Proof[];
};

export function evaluate(
  required: readonly PanelReport["role"][],
  round: ReviewRound,
  open: string[],
  closed: Set<string>,
  deferred: Set<string>,
): Decision {
  const { revision, reports } = round;
  const veto = reports.some((r) => r.veto !== undefined);
  const hold = (reason: string, blockers = [...open]): Decision => ({
    revision,
    action: "held",
    reason: veto ? "veto" : reason,
    blockers,
    followUps: [],
    advice: [],
    dismissed: [],
  });
  const roles = new Set(reports.map((r) => r.role));
  if (
    !required.length ||
    new Set(required).size !== required.length ||
    reports.length !== required.length ||
    roles.size !== required.length ||
    required.some((r) => !roles.has(r)) ||
    reports.some((r) => r.revision !== revision)
  )
    return hold("incomplete or stale panel");

  const groups = new Map<string, Set<Disposition>>();
  function add(id: string, disposition: Disposition) {
    const group = groups.get(id) ?? new Set<Disposition>();
    group.add(disposition);
    groups.set(id, group);
  }
  let unsafe = false;
  const resolved = new Set<string>();
  const rationale = new Map<string, string>();
  for (const { findings, resolved: proofs } of reports) {
    for (const finding of findings) {
      const { id } = finding;
      const disposition = classify(finding);
      if (disposition === "incomplete") return hold("incomplete evidence");
      if (disposition === "safety") unsafe = true;
      add(id, disposition);
      if (disposition === "dismiss") rationale.set(id, finding.evidence);
    }
    for (const proof of proofs) {
      if (!open.includes(proof.id) || !proof.evidence?.trim())
        return hold("incomplete resolution");
      resolved.add(proof.id);
    }
  }
  // Silence or a downgrade is not proof of resolution.
  for (const id of open) if (!resolved.has(id)) add(id, "block");
  const result: Omit<Decision, "action" | "reason"> = {
    revision,
    blockers: [],
    followUps: [],
    advice: [],
    dismissed: [],
  };
  let disputed = false;
  for (const id of [...groups.keys()].sort()) {
    const kinds = groups.get(id)!;
    if (kinds.has("block") || kinds.has("safety")) {
      result.blockers.push(id);
      if (kinds.size > 1 || resolved.has(id)) disputed = true;
    } else if (kinds.has("follow-up")) {
      if (!deferred.has(id)) result.followUps.push(id);
    } else if (kinds.has("advice")) result.advice.push(id);
    else result.dismissed.push({ id, evidence: rationale.get(id)! });
  }
  const { blockers } = result;
  if (veto || unsafe)
    return hold("safety", [...new Set([...open, ...blockers])].sort());
  if (!blockers.length)
    return { ...result, action: "final-review", reason: "no open blockers" };
  const stop = (reason: string): Decision => ({
    ...result,
    action: "adjudicate",
    reason,
  });
  if (disputed) return stop("conflicting findings");
  if (blockers.some((id) => closed.has(id))) return stop("reopened");
  if (open.length && open.every((id) => blockers.includes(id)))
    return stop("no verified progress");
  if (round.attempt >= 2) return stop("repair limit");
  return { ...result, action: "repair", reason: "material findings" };
}

// Recompute proposals from complete panels for one assignment. The host owns
// the counter. Pass only completed product rounds, excluding base and harness
// retries. Rebuild state from committed panels without reissuing their actions.
// No more writer rounds after a hold, adjudication request or panel clearance.
export function replayReview(
  required: readonly PanelReport["role"][],
  rounds: readonly ReviewRound[],
  committed: readonly ReviewRound[] = [],
) {
  const seen = new Map<string, ReviewRound>();
  const decisions: Decision[] = [];
  const closed = new Set<string>();
  const deferred = new Set<string>();
  let prior: ReviewRound | undefined;
  let last: Decision | undefined;
  for (const [index, round] of [...committed, ...rounds].entries()) {
    const { revision, attempt } = round;
    const duplicate = seen.get(revision);
    if (duplicate) {
      if (!isDeepStrictEqual(duplicate, round))
        throw Error("Conflicting panel replay");
      continue;
    }
    if (
      !revision.trim() ||
      round.previous !== (prior?.revision ?? null) ||
      !Number.isSafeInteger(attempt) ||
      attempt < 0 ||
      (prior && attempt !== prior.attempt + 1) ||
      (last && last.action !== "repair")
    )
      throw Error("Unexpected review history");
    const open = last?.blockers ?? [];
    const decision = evaluate(required, round, open, closed, deferred);
    if (index >= committed.length) decisions.push(decision);
    last = decision;
    seen.set(revision, round);
    for (const id of decision.followUps) deferred.add(id);
    for (const id of open) if (!decision.blockers.includes(id)) closed.add(id);
    prior = round;
  }
  return decisions;
}
