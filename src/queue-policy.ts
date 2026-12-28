import type { Route } from "./native-queue.ts";
import { spec } from "./registry.ts";
export type QueueRule = {
  type: string;
  parameters?: {
    required_review_thread_resolution?: boolean;
    strict_required_status_checks_policy?: boolean;
    required_status_checks?: { context: string; integration_id: number }[];
  };
};

// Push health watches a single workflow. Admission must also retain
// the E2E and scanning jobs protected on the transferred Tactus target.
export function admissionChecks(project: string) {
  const { repository, checks } = spec(project);
  if (repository !== "tactus-project/tactus") return checks;
  return [
    ...new Set([
      ...checks,
      "e2e",
      "codeql (javascript-typescript)",
      "codeql (actions)",
      "dependency-review",
    ]),
  ];
}

export function organizationQueue(project: string) {
  const { repository } = spec(project);
  return (
    repository === "honest-onions/honest-onions" ||
    repository === "tactus-project/tactus"
  );
}

// Diagnose the same mode and required checks at rollout and at admission.
// This is separate from publication eligibility and the live candidate checks.
export function queueProblem(
  project: string,
  mode: Route["mode"] | undefined,
  rules: QueueRule[],
) {
  const { checks, branch } = spec(project);
  if (!mode) return "Queue not configured for " + branch;
  if (rules.some((rule) => rule.type === "merge_queue") !== (mode === "native"))
    return "Queue rule mismatch. Reconcile queue mode before submitting";
  const enforced = rules
    .filter(
      (r) =>
        r.type === "required_status_checks" &&
        (mode === "native" ||
          r.parameters?.strict_required_status_checks_policy === true),
    )
    .flatMap((r) => r.parameters?.required_status_checks ?? []);
  if (organizationQueue(project)) {
    if (mode !== "native")
      return "Organization migration requires the verified native queue";
    if (!enforced.some((c) => c.context === "license/cla"))
      return "Require license/cla before native integration";
    if (
      spec(project).repository === "tactus-project/tactus" &&
      !rules.some(
        (r) =>
          r.type === "pull_request" &&
          r.parameters?.required_review_thread_resolution === true,
      )
    )
      return "Keep required review thread resolution on Tactus";
  }
  const missing = admissionChecks(project).filter(
    (context) =>
      !enforced.some(
        (c) => c.context === context && c.integration_id === 15368,
      ),
  );
  if (!checks.length || missing.length)
    return (
      (mode === "managed"
        ? "Require strict up-to-date Actions checks"
        : "Require Actions checks") +
      " on " +
      branch +
      " before " +
      mode +
      " integration" +
      (missing.length ? " · " + missing.join(", ") : "")
    );
}
