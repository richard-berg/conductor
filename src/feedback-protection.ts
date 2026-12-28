import { spec } from "./registry.ts";
import { configuredRoute } from "./native-queue.ts";
import type { Endpoint } from "./publisher.ts";
import { queueProblem, type QueueRule } from "./queue-policy.ts";
import { identities } from "./repository-identity.ts";
import type { Entry } from "./integration.ts";

type Effective = QueueRule & {
  ruleset_id?: number;
  ruleset_source?: string;
  ruleset_source_type?: string;
  parameters?: { required_review_thread_resolution?: boolean };
};
type Ruleset = {
  id: number;
  target: string;
  source_type: string;
  source: string;
  enforcement: string;
  current_user_can_bypass: string;
  bypass_actors: unknown[];
  rules: Effective[];
};

function protectedThreads(rule: Effective) {
  return (
    rule.type === "pull_request" &&
    rule.parameters?.required_review_thread_resolution === true
  );
}

// The effective branch endpoint proves applicability. The source ruleset
// proves that neither the operator nor any App can bypass the protection.
export function feedbackProtection(
  entry: Pick<Entry, "project" | "branch" | "repository" | "mode">,
  api: Endpoint,
) {
  try {
    const { project, branch, mode } = entry;
    const registered = spec(project);
    if (
      project === "conductor" ||
      !registered.automaticDelivery ||
      registered.branch !== branch ||
      identities[project]?.[0] !== entry.repository ||
      configuredRoute(project)?.mode !== mode
    )
      return false;
    const rules = api<Effective[]>(
      "rules/branches/" + encodeURIComponent(branch),
    );
    if (queueProblem(project, mode, rules)) return false;
    return rules.some((rule) => {
      const id = rule.ruleset_id;
      if (
        !protectedThreads(rule) ||
        !id ||
        !Number.isSafeInteger(id) ||
        id < 1 ||
        rule.ruleset_source_type !== "Repository" ||
        rule.ruleset_source !== registered.repository
      )
        return false;
      const set = api<Ruleset>("rulesets/" + id);
      return (
        set.id === id &&
        set.source === registered.repository &&
        set.source_type === "Repository" &&
        set.target === "branch" &&
        set.enforcement === "active" &&
        set.current_user_can_bypass === "never" &&
        Array.isArray(set.bypass_actors) &&
        set.bypass_actors.length === 0 &&
        Array.isArray(set.rules) &&
        set.rules.some(protectedThreads)
      );
    });
  } catch {
    return false;
  }
}
