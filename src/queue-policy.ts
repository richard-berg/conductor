import type { Route } from "./native-queue.ts";
import { spec } from "./registry.ts";
export type QueueRule = {
  type: string;
  parameters?: {
    strict_required_status_checks_policy?: boolean;
    required_status_checks?: { context: string; integration_id: number }[];
  };
};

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
  const missing = checks.filter(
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
