import { spec } from "./registry.ts";
import { identities, accountFor } from "./repository-identity.ts";
import { configuredRoute } from "./native-queue.ts";
import {
  admissionChecks,
  organizationQueue,
  queueProblem,
} from "./queue-policy.ts";
import { publisherApp, publisherPin } from "./identity.ts";
import { run } from "./host.ts";
import type { Project as Product } from "./policy.ts";

import { projects, projectNames, pythonProject } from "./registry.ts";
export const checks = Object.fromEntries(
  projectNames.map((p) => [p, spec(p).checks]),
) as Record<Product, string[]>;
export type ProtectedProject = keyof typeof checks;
type Project = ProtectedProject;

export type ChangedFile = {
  filename: string;
  status?: string;
  previous_filename?: string | null;
};
// The GitHub API counts a rename once. Check completeness before expanding
// its two endpoints for competing assignments and watched paths.
export function changedPaths(file: ChangedFile) {
  if (
    typeof file.filename !== "string" ||
    !file.filename ||
    (file.status === "renamed" && !file.previous_filename) ||
    (file.previous_filename != null &&
      typeof file.previous_filename !== "string")
  )
    throw Error("Incomplete GitHub file change");
  return file.previous_filename
    ? [file.previous_filename, file.filename]
    : [file.filename];
}

type Rule = {
  type: string;
  ruleset_id: number;
  parameters?: {
    required_status_checks?: { context: string; integration_id: number }[];
    required_review_thread_resolution?: boolean;
    strict_required_status_checks_policy?: boolean;
    required_approving_review_count?: number;
    require_code_owner_review?: boolean;
    require_last_push_approval?: boolean;
    allowed_merge_methods?: string[];
  };
};
type Settings = {
  target: string;
  enforcement: string;
  current_user_can_bypass: string;
  bypass_actors?: {
    actor_type: string;
    actor_id: number;
    bypass_mode: string;
  }[];
  conditions: { ref_name: { include: string[]; exclude: string[] } };
};
type Snapshot = {
  main: Rule[];
  work: Rule[];
  renovate: Rule[];
  queueBranch?: Rule[];
  sets: Map<number, Settings>;
  actions?: {
    sha_pinning_required: boolean;
    enabled: boolean;
    default_workflow_permissions: string;
    can_approve_pull_request_reviews: boolean;
  };
};

export function checkBranchRules(
  project: Project,
  { main, work, renovate, queueBranch, sets, actions: permissions }: Snapshot,
  app = publisherApp(),
) {
  const failures: string[] = [];
  const python = pythonProject(project);
  if (
    python &&
    (!permissions?.enabled ||
      permissions.sha_pinning_required !== true ||
      permissions.default_workflow_permissions !== "read" ||
      permissions.can_approve_pull_request_reviews !== false)
  )
    failures.push(
      "Expected pinned actions, read-only tokens and no workflow PR approvals",
    );
  const restriction = work.find((r) => r.type === "update")?.ruleset_id;
  const lock = restriction === undefined ? undefined : sets.get(restriction);
  const refs = lock?.conditions.ref_name;
  if (app) publisherPin(project, app);
  const actors = lock?.bypass_actors ?? [];
  const actor = actors.find((a) => a.actor_type === "RepositoryRole");
  const publisher = actors.find((a) => a.actor_type === "Integration");
  const locked = (rules: Rule[]) =>
    rules.every((r) => r.ruleset_id === restriction) &&
    rules
      .map((r) => r.type)
      .sort()
      .join(",") === "creation,deletion,update";
  const onMain = main.filter((r) => r.ruleset_id === restriction);
  const exclusions = refs?.exclude ?? [];
  const scopeMatches = organizationQueue(project)
    ? exclusions.length === 2 &&
      exclusions.includes("refs/heads/main") &&
      exclusions.includes("refs/heads/gh-readonly-queue/main/pr-*") &&
      onMain.length === 0 &&
      locked(renovate) &&
      queueBranch?.length === 0 &&
      main.some((r) => r.type === "merge_queue")
    : exclusions.length === 1 &&
      exclusions[0] === "refs/heads/renovate/**" &&
      locked(onMain) &&
      renovate.length === 0;
  if (
    !lock ||
    lock.enforcement !== "active" ||
    lock.target !== "branch" ||
    refs?.include.join(",") !== "~ALL" ||
    !locked(work) ||
    !scopeMatches
  )
    failures.push("Unexpected branch restrictions or exception");
  if (
    actors.length !== (app ? 2 : 1) ||
    (app &&
      (!publisher ||
        publisher.actor_id !== app.appId ||
        !["always", "exempt"].includes(publisher.bypass_mode))) ||
    actor?.actor_type !== "RepositoryRole" ||
    actor.actor_id !== 5 ||
    actor.bypass_mode !== "exempt" ||
    lock?.current_user_can_bypass !== "exempt"
  )
    failures.push("Unexpected exemption on the app restriction");
  const required = main.filter((r) => r.ruleset_id !== restriction);
  for (const id of new Set(required.map((r) => r.ruleset_id))) {
    const set = sets.get(id);
    if (
      !set ||
      set.enforcement !== "active" ||
      set.target !== "branch" ||
      set.bypass_actors?.length !== 0 ||
      set.current_user_can_bypass !== "never"
    )
      failures.push("Unexpected or unreadable bypass on main ruleset " + id);
  }
  for (const type of [
    "pull_request",
    "required_status_checks",
    "required_linear_history",
    "non_fast_forward",
    "deletion",
  ])
    if (!required.some((r) => r.type === type))
      failures.push("Missing main protection " + type);
  if (required.some((r) => r.type === "update"))
    failures.push("Additional main update restriction");
  for (const rule of required.filter((r) => r.type === "pull_request")) {
    const p = rule.parameters;
    if (
      !p?.allowed_merge_methods?.includes("squash") ||
      p.required_approving_review_count !== 0 ||
      p.require_code_owner_review !== false ||
      p.require_last_push_approval !== false
    )
      failures.push(
        "Check squash and review requirements for owner-authored PRs",
      );
  }
  if (
    spec(project).repository === "tactus-project/tactus" &&
    !required.some(
      (r) =>
        r.type === "pull_request" &&
        r.parameters?.required_review_thread_resolution === true,
    )
  )
    failures.push("Keep required review thread resolution on Tactus");
  const actions = required.flatMap((r) =>
    r.type === "required_status_checks"
      ? !python || r.parameters?.strict_required_status_checks_policy === true
        ? (r.parameters?.required_status_checks ?? [])
        : []
      : [],
  );
  for (const context of admissionChecks(project)) {
    if (
      !actions.some((c) => c.context === context && c.integration_id === 15368)
    )
      failures.push("Missing required GitHub Actions check " + context);
  }
  if (
    organizationQueue(project) &&
    !actions.some((c) => c.context === "license/cla")
  )
    failures.push("Missing required license/cla status");
  return failures;
}

// Effective classic branch protection is separate from the rulesets API.
export function requiresApproval(
  rule: null | {
    requiresApprovingReviews: boolean;
    requiredApprovingReviewCount: number;
    requiresCodeOwnerReviews: boolean;
  },
) {
  return (
    rule !== null &&
    (rule.requiresCodeOwnerReviews ||
      (rule.requiresApprovingReviews && rule.requiredApprovingReviewCount > 0))
  );
}
export function githubReport(only?: Project) {
  return (only ? [only] : (Object.keys(checks) as Project[])).map((project) => {
    const queue = configuredRoute(project)?.mode;
    const get = <T>(path: string): T =>
      JSON.parse(
        run("gh", [
          "api",
          "--method",
          "GET",
          "repos/" + spec(project).repository + "/" + path,
        ]),
      );
    const branch = (name: string) =>
      get<Rule[]>("rules/branches/" + encodeURIComponent(name));
    try {
      const repo = JSON.parse(
        run("gh", ["api", "repos/" + spec(project).repository]),
      );
      const account = accountFor(project, spec(project).repository);
      if (
        !account ||
        repo.full_name !== spec(project).repository ||
        repo.id !== identities[project]?.[0] ||
        repo.owner?.id !== account.id
      )
        return {
          project,
          queue,
          queueProblem: "Unexpected repository identity",
          failures: ["Check repository ID, owner and registration"],
        };
      const main = branch(spec(project).branch);
      const work = branch("conductor/health-check");
      const renovate = branch("renovate/all-minor-patch");
      const ids = new Set([...main, ...work].map((r) => r.ruleset_id));
      const sets = new Map<number, Settings>();
      for (const id of ids) sets.set(id, get<Settings>("rulesets/" + id));
      const ref = JSON.parse(
        run("gh", [
          "api",
          "graphql",
          "-f",
          "query=query($owner:String!,$repo:String!, $ref:String!){repository(owner:$owner,name:$repo){ref(qualifiedName:$ref){branchProtectionRule{pattern requiresApprovingReviews requiredApprovingReviewCount requiresCodeOwnerReviews}}}}",
          "-f",
          "owner=" + spec(project).repository.split("/")[0],
          "-f",
          "repo=" + project,
          "-f",
          "ref=refs/heads/" + spec(project).branch,
        ]),
      ).data.repository.ref;
      return {
        project,
        manual: requiresApproval(ref.branchProtectionRule),
        queue,
        queueProblem: queueProblem(project, queue, main),
        failures: checkBranchRules(project, {
          main,
          work,
          renovate,
          ...(organizationQueue(project)
            ? {
                queueBranch: branch("gh-readonly-queue/main/pr-1-health-check"),
              }
            : {}),
          sets,
          ...(pythonProject(project)
            ? {
                actions: {
                  ...get<{ enabled: boolean; sha_pinning_required: boolean }>(
                    "actions/permissions",
                  ),
                  ...get<{
                    default_workflow_permissions: string;
                    can_approve_pull_request_reviews: boolean;
                  }>("actions/permissions/workflow"),
                },
              }
            : {}),
        }),
      };
    } catch {
      return {
        project,
        queue,
        queueProblem: "Unable to verify queue rules",
        failures: ["Unable to read branch rules. Check GitHub access."],
      };
    }
  });
}
