import { createHash } from "node:crypto";
import type { Task } from "./policy.ts";
import type { Queue } from "./state.ts";
import { prose } from "./publication.ts";
import { productFile } from "./scope.ts";
import { maintenance } from "./registry.ts";
import { findingMatch, findingScope, priorFinding } from "./product-policy.ts";

export const benefitPrompt =
  "For each non-initiative finding also supply benefit. Its behavior is a stable lowercase hyphenated identifier for the intended change, including direction. Reuse identifiers and unchanged evidence across retitling. Identify the proposed method separately in implementation. Supply users, workflow, audience (intended, unintended or uncertain), observed, contract (cite the governing rule and expected behavior), evidence (specific reproducer or concrete failure path), gain, loss (null if none), intent (required, regression or uncertain), risk, alternatives, recommendation, sensitive (boolean). Check actual access boundaries, instructions, intended diagnostics and prior decisions. Never recommend removing required behavior. Use synthetic examples. Title, observed, evidence, gain, contract and acceptance must each be a standalone public-safe sentence, at least three words, no links, account details, secrets, raw data or markup. Acceptance describes how to verify. Set sensitive true for any doubt. ";

// Scope the operator's Cantori decision to preserving a diagnostic, not
// the entire mail feature or disclosures outside the authorized audience.
// https://github.com/richard-berg/cantori-attendance/pull/46#issuecomment-8101793708
export function priorGuidance(project: string) {
  return project === "cantori-attendance"
    ? "The operator explicitly retained intended To and Cc visibility in redirected mail for authorized internal operators. Use behavior redirected-recipient-visibility for hiding that diagnostic. Separately assess unintended disclosures. "
    : "";
}
export type Finding = {
  title: string;
  acceptance: string;
  source: string;
  line: number;
  benefit: {
    behavior: string;
    implementation?: string;
    users: string;
    workflow: string;
    audience: "intended" | "unintended" | "uncertain";
    observed: string;
    contract: string;
    evidence: string;
    gain: string;
    loss: string | null;
    intent: "required" | "regression" | "uncertain";
    risk: string;
    alternatives: string;
    recommendation: string;
    sensitive: boolean;
  };
};
const substantial = (s: unknown): s is string =>
  typeof s === "string" &&
  s.trim().length >= 10 &&
  s.length <= 600 &&
  s.trim().split(/\s+/).length >= 3;
const hash = (...parts: string[]) =>
  createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 30);
export function assessBenefit(project: string, item: Finding) {
  const b = item?.benefit;
  const reject = (reason: string) => ({ state: "discarded", reason });
  if (
    !b ||
    typeof b.behavior !== "string" ||
    !/^[a-z][a-z0-9-]{2,79}$/.test(b.behavior) ||
    ![b.users, b.workflow, b.observed, b.contract, b.evidence, b.gain].every(
      substantial,
    ) ||
    new Set([b.observed, b.contract, b.evidence, b.gain]).size !== 4 ||
    !["intended", "unintended", "uncertain"].includes(b.audience) ||
    !["regression", "required", "uncertain"].includes(b.intent) ||
    typeof b.sensitive !== "boolean" ||
    (b.loss !== null && !substantial(b.loss))
  )
    return reject(
      "Missing user impact, access boundary, contract, failure path or tradeoff",
    );
  if (
    b.audience === "intended" &&
    b.behavior === "redirected-recipient-visibility" &&
    priorGuidance(project)
  )
    return reject(
      "Prior operator decision preserves the intended workflow for authorized mail operators",
    );
  if (b.intent === "required" && b.audience === "intended")
    return reject("Preserve the intended workflow for the authorized audience");
  if (
    b.intent !== "regression" ||
    b.loss !== null ||
    b.audience === "uncertain"
  ) {
    if (!substantial(b.alternatives) || !substantial(b.recommendation))
      return reject("Incomplete product decision");
    return {
      state: "operator",
      reason: "Unresolved workflow or access tradeoff",
    };
  }
  if (
    b.sensitive ||
    !prose(item.title, 10, 120) ||
    !prose(item.acceptance, 40, 1200) ||
    ![b.observed, b.evidence, b.gain, b.contract].every((s) =>
      prose(s, 10, 600),
    )
  )
    return {
      state: "private",
      reason: "Requires private handling before publication",
    };
  return {
    state: "awaiting issue",
    reason:
      b.audience === "unintended"
        ? "Access outside the intended audience"
        : "Reproducible deviation from the product contract",
  };
}

// Only the host supplies origin, project, pin and job. Keep the entire proposal
// private. Publication constructs a new object from individual approved fields.
export function recordFinding(
  q: Queue,
  t: Task,
  item: Finding,
  origin: "scan" | "incidental",
) {
  if (
    q.paused(t.project) ||
    (origin === "scan" && maintenance(t.project) === "off") ||
    !productFile(item?.source) ||
    !Number.isSafeInteger(item.line) ||
    item.line < 1 ||
    typeof item.title !== "string" ||
    typeof item.acceptance !== "string"
  )
    return;
  const assessment = assessBenefit(t.project, item);
  const b = item.benefit;
  const scoped = assessment.state !== "discarded";
  const match = scoped ? findingMatch(q,t.project,item) : undefined;
  const prior=scoped ? priorFinding(q,t.project,item) : undefined;
  const state = match?.state === "review" ? "operator" : match?.state ?? assessment.state;
  const reason = match ? match.reason + " · " + match.id : assessment.reason;
  const id =
    "finding-" +
    hash(
      t.project,
      b?.behavior ?? item.title,
      b?.audience ?? "",
      ...((prior || match) ? [JSON.stringify(findingScope(t.project,item)),match?.id??prior!.id] :
        [!scoped && !b?.evidence ? "incomplete" : ""]),
    );
  const plan = JSON.stringify({ item, origin, job: t.id, reason, match });
  if (
    !q.db
      .prepare("INSERT OR IGNORE INTO proposals VALUES(?,?,?,?,?,?)")
      .run(id, t.project, t.base, plan, state, Date.now()).changes
  )
    return;
  q.event(id, "Maintenance " + state + ". " + reason);
  if (state === "operator")
    q.notice(
      id,
      match ? t.project + " · " + reason : t.project +
        " · " +
        item.title +
        " · " +
        b.alternatives +
        " Recommended action — " +
        b.recommendation,
    );
  if (state === "private")
    q.notice(
      id,
      t.project + " · Private maintenance evidence needs review in " + t.id,
    );
  return state;
}
