import { projects, spec, validateConfig } from "../src/registry.ts";
import { queueProblem } from "../src/queue-policy.ts";
import { configuredRoute } from "../src/native-queue.ts";
import { verifyCandidate } from "../src/integration.ts";
import { personalOnions, personalTactus } from "./scenario.ts";
import { publisherApp } from "../src/identity.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { checkBranchRules, requiresApproval } from "../src/github.ts";
test("classic approval requirements are independent of main rulesets", () => {
  const rule = {
    requiresApprovingReviews: true,
    requiredApprovingReviewCount: 1,
    requiresCodeOwnerReviews: false,
  };
  assert.equal(requiresApproval(null), false);
  assert.equal(requiresApproval(rule), true);
  assert.equal(
    requiresApproval({ ...rule, requiredApprovingReviewCount: 0 }),
    false,
  );
});

type Snapshot = Parameters<typeof checkBranchRules>[1];
function fixture(): Snapshot {
  const work = ["creation", "deletion", "update"].map((type) => ({
    ruleset_id: 1,
    type,
  }));
  const main = [
    ...work,
    ...["required_linear_history", "non_fast_forward", "deletion"].map(
      (type) => ({ ruleset_id: 2, type }),
    ),
    {
      type: "pull_request",
      ruleset_id: 3,
      parameters: {
        allowed_merge_methods: ["squash"],
        required_approving_review_count: 0,
        require_code_owner_review: false,
        require_last_push_approval: false,
      },
    },
    {
      type: "required_status_checks",
      ruleset_id: 3,
      parameters: {
        required_status_checks: [
          "typecheck",
          "lint",
          "test",
          "format",
          "action-pins",
          "migrations",
        ].map((context) => ({ context, integration_id: 15368 })),
      },
    },
  ];
  const regular = {
    target: "branch",
    enforcement: "active",
    conditions: { ref_name: { include: ["~DEFAULT_BRANCH"], exclude: [] } },
    current_user_can_bypass: "never",
    bypass_actors: [],
  };
  const sets: Snapshot["sets"] = new Map();
  sets.set(1, {
    ...regular,
    conditions: {
      ref_name: { include: ["~ALL"], exclude: ["refs/heads/renovate/**"] },
    },
    current_user_can_bypass: "exempt",
    bypass_actors: [
      { actor_type: "RepositoryRole", actor_id: 5, bypass_mode: "exempt" },
      ...(publisherApp()
        ? [
            {
              actor_type: "Integration",
              actor_id: publisherApp()!.appId,
              bypass_mode: "always",
            },
          ]
        : []),
    ],
  });
  sets.set(2, regular);
  sets.set(3, structuredClone(regular));
  return { work, main, sets, renovate: [] };
}
test("Python requires the shared app lock, pinned actions and up-to-date protected checks", () => {
  for (const project of ["cantori-attendance", "monday-to-azure"] as const) {
    const s = fixture();
    s.actions = {
      enabled: true,
      sha_pinning_required: true,
      default_workflow_permissions: "read",
      can_approve_pull_request_reviews: false,
    };
    const params = s.main.find(
      (r) => r.type === "required_status_checks",
    )!.parameters!;
    params.required_status_checks = ["test", "lint", "typecheck"].map(
      (context) => ({ context, integration_id: 15368 }),
    );
    params.strict_required_status_checks_policy = true;
    assert.deepEqual(checkBranchRules(project, s), []);
    assert.ok(
      checkBranchRules(project, {
        ...s,
        actions: { ...s.actions, sha_pinning_required: false },
      }).length,
    );
    assert.ok(
      checkBranchRules(project, {
        ...s,
        actions: { ...s.actions, can_approve_pull_request_reviews: true },
      }).length,
    );
    assert.ok(
      checkBranchRules(project, {
        ...s,
        main: s.main.filter((r) => r.ruleset_id !== 1),
      }).length,
    );
    params.strict_required_status_checks_policy = false;
    assert.ok(checkBranchRules(project, s).length);
    params.strict_required_status_checks_policy = true;
    params.required_status_checks[0]!.integration_id = 9;
    assert.ok(checkBranchRules(project, s).length);
    params.required_status_checks[0]!.integration_id = 15368;
    s.sets.get(3)!.bypass_actors = s.sets.get(1)!.bypass_actors!;
    assert.ok(checkBranchRules(project, s).length);
  }
});
test("ordinary admin exemption belongs only to the branch lock", (t) => {
  personalOnions(t);
  personalTactus(t);
  const snapshot = fixture();
  assert.deepEqual(checkBranchRules("tactus", snapshot), []);
  assert.ok(
    checkBranchRules("honest-onions", snapshot).some((s) =>
      s.includes("fixtures"),
    ),
  );
  for (const mutate of [
    (s: Snapshot) => (s.sets.get(1)!.bypass_actors![0]!.bypass_mode = "always"),
    (s: Snapshot) =>
      s.sets.get(1)!.bypass_actors!.push({
        actor_type: "Integration",
        actor_id: 42,
        bypass_mode: "exempt",
      }),
    (s: Snapshot) =>
      s.sets
        .get(1)!
        .conditions.ref_name.exclude.push("refs/heads/conductor/**"),
    (s: Snapshot) =>
      (s.sets.get(3)!.bypass_actors = s.sets.get(1)!.bypass_actors!),
    (s: Snapshot) => delete s.sets.get(2)!.bypass_actors,
    (s: Snapshot) => (s.sets.get(3)!.current_user_can_bypass = "always"),
    (s: Snapshot) => s.renovate.push(...s.work),
    (s: Snapshot) => (s.main = s.main.filter((r) => r.ruleset_id !== 1)),
    (s: Snapshot) => (s.main = s.main.filter((r) => r.type !== "pull_request")),
    (s: Snapshot) =>
      (s.main = s.main.filter((r) => r.type !== "non_fast_forward")),
    (s: Snapshot) =>
      (s.main.find(
        (r) => r.type === "required_status_checks",
      )!.parameters!.required_status_checks![0]!.integration_id = 42),
    (s: Snapshot) =>
      (s.main.find(
        (r) => r.type === "pull_request",
      )!.parameters!.required_approving_review_count = 1),
  ]) {
    const changed = fixture();
    mutate(changed);
    assert.ok(checkBranchRules("tactus", changed).length, String(mutate));
  }
});

test("Honest Onions protects local Renovate refs and permits only the main queue pattern", () => {
  const project = "honest-onions";
  const s = fixture();
  const lock = s.sets.get(1)!;
  lock.conditions.ref_name.exclude = [
    "refs/heads/main",
    "refs/heads/gh-readonly-queue/main/pr-*",
  ];
  s.renovate = [...s.work];
  s.queueBranch = [];
  s.main = s.main.filter((r) => r.ruleset_id !== 1);
  s.main.push({ type: "merge_queue", ruleset_id: 4 });
  s.sets.set(4, structuredClone(s.sets.get(2)!));
  const required = s.main.find(
    (r) => r.type === "required_status_checks",
  )!.parameters!;
  required.required_status_checks!.push(
    { context: "fixtures", integration_id: 15368 },
    { context: "docker", integration_id: 15368 },
    { context: "license/cla", integration_id: 0 },
  );
  assert.deepEqual(checkBranchRules(project, s), []);
  for (const mutate of [
    (v: Snapshot) =>
      v.sets.get(1)!.conditions.ref_name.exclude.push("refs/heads/renovate/**"),
    (v: Snapshot) =>
      (v.sets.get(1)!.conditions.ref_name.exclude[1] =
        "refs/heads/gh-readonly-queue/**"),
    (v: Snapshot) => (v.renovate = []),
    (v: Snapshot) => (v.queueBranch = v.work),
    (v: Snapshot) => delete v.queueBranch,
    (v: Snapshot) => v.main.push(...v.work),
    (v: Snapshot) => (v.main = v.main.filter((r) => r.type !== "merge_queue")),
    (v: Snapshot) =>
      (v.sets.get(4)!.bypass_actors = v.sets.get(1)!.bypass_actors!),
    (v: Snapshot) =>
      v.main
        .find((r) => r.type === "required_status_checks")!
        .parameters!.required_status_checks!.pop(),
  ]) {
    const changed = structuredClone(s);
    mutate(changed);
    assert.ok(checkBranchRules(project, changed).length, String(mutate));
  }
});

test("Tactus transfer requires the organization lock, review threads, CLA and all eleven contexts before routing", (t) => {
  const project = "tactus";
  const original = spec(project);
  t.after(() => {
    projects[project] = original;
  });
  const repository = "tactus-project/tactus";
  projects[project] = validateConfig(project, { ...original, repository });
  assert.equal(configuredRoute(project), undefined);
  const app = {
    appId: 47,
    slug: "publisher",
    installationId: 100,
    organizations: { "tactus-project": 101 },
  };
  const s = fixture();
  const lock = s.sets.get(1)!;
  lock.bypass_actors = [
    lock.bypass_actors![0]!,
    { actor_type: "Integration", actor_id: app.appId, bypass_mode: "exempt" },
  ];
  assert.ok(checkBranchRules(project, s, app).length);
  lock.conditions.ref_name.exclude = [
    "refs/heads/main",
    "refs/heads/gh-readonly-queue/main/pr-*",
  ];
  s.renovate = [...s.work];
  s.queueBranch = [];
  s.main = s.main.filter((r) => r.ruleset_id !== 1);
  s.main.push({ type: "merge_queue", ruleset_id: 4 });
  s.sets.set(4, structuredClone(s.sets.get(2)!));
  const pr = s.main.find((r) => r.type === "pull_request")!.parameters!;
  const required = s.main.find((r) => r.type === "required_status_checks")!
    .parameters!.required_status_checks!;
  const audit = () => checkBranchRules(project, s, app);
  const admission = () => queueProblem(project, "native", s.main);
  const extra = [
    "e2e",
    "codeql (javascript-typescript)",
    "codeql (actions)",
    "dependency-review",
  ];
  required.push(
    ...extra.map((context) => ({ context, integration_id: 15368 })),
  );
  assert.match(admission()!, /license/);
  assert.ok(audit().some((m) => m.includes("license/cla")));
  required.push({ context: "license/cla", integration_id: 0 });
  assert.match(admission()!, /review thread/);
  assert.ok(audit().some((m) => m.includes("review thread")));
  pr.required_review_thread_resolution = true;
  assert.deepEqual(audit(), []);
  assert.equal(admission(), undefined);
  assert.match(
    queueProblem(
      project,
      "managed",
      s.main.filter((r) => r.type !== "merge_queue"),
    )!,
    /native/,
  );
  for (const context of extra) {
    const check = required.find((c) => c.context === context)!;
    check.integration_id = 42;
    assert.ok(audit().some((m) => m.includes(context)));
    assert.ok(admission()?.includes(context));
    check.integration_id = 15368;
  }
  const head = "b".repeat(40);
  const runs = required
    .filter((c) => c.integration_id === 15368)
    .map(({ context }) => ({
      name: context,
      head_sha: head,
      app: { id: 15368 },
      status: "completed",
      conclusion: "success",
    }));
  function verify() {
    return verifyCandidate(
      { project, mode: "native", branch: "main", base: "a".repeat(40), head },
      <T>(path: string): T => {
        if (path === "rules/branches/main") return s.main as T;
        assert.equal(path, "commits/" + head + "/check-runs?per_page=100");
        return { total_count: runs.length, check_runs: runs } as T;
      },
    );
  }
  assert.equal(verify().length, 10);
  runs.find((c) => c.name === "dependency-review")!.conclusion = "skipped";
  assert.throws(verify, /checks changed/);
  assert.equal(configuredRoute(project), undefined);
});
