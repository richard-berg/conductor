import assert from "node:assert/strict";
import test from "node:test";
import { projects, spec, validateConfig } from "../src/registry.ts";
import { admissionChecks } from "../src/queue-policy.ts";
import { recoveryChecks, rulesProblem } from "../src/retest-evidence.ts";
import { targetFor } from "../src/watch-main.ts";
import type { Endpoint } from "../src/publisher.ts";

test("only the pinned organization rule set and current CLA permit native recovery", () => {
  const project = "honest-onions",
    checks = spec(project).checks;
  const route = { mode: "native" as const, groupChecks: checks };
  const sha = "a".repeat(40);
  const contexts = checks.map((context) => ({
    context,
    integration_id: 15368,
  }));
  const cla = { context: "license/cla" };
  const green = { id: 111, context: cla.context, state: "success" };
  const writer = { ...green, creator: { id: 23229242, type: "User" } };
  const combined = { sha, total_count: 1, statuses: [green] };
  const problem = (
    required: unknown[],
    result: unknown = combined,
    latest = writer,
  ) =>
    rulesProblem(
      <T,>(path: string): T => {
        if (path === "rules/branches/main")
          return [
            { type: "merge_queue" },
            {
              type: "required_status_checks",
              parameters: { required_status_checks: required },
            },
          ] as T;
        if (path === "commits/" + sha + "/statuses?per_page=100")
          return [latest, { ...writer, id: 110 }] as T;
        assert.equal(path, "commits/" + sha + "/status?per_page=100");
        return result as T;
      },
      project,
      route,
      sha,
    );
  const ok = [...contexts, cla];
  assert.equal(problem(ok), undefined);
  assert.ok(problem(ok, combined, { ...writer, id: 112 }));
  assert.ok(
    problem(ok, combined, { ...writer, creator: { id: 456, type: "User" } }),
  );
  for (const rules of [
    contexts,
    [...ok, cla],
    [...contexts, { ...cla, integration_id: 123 }],
    [...ok.slice(1)],
    [...ok, { context: "unknown", integration_id: 15368 }],
    [...ok, { ...contexts[0], integration_id: 123 }],
  ])
    assert.ok(problem(rules));
  for (const status of [
    { ...combined, sha: "b".repeat(40) },
    { ...combined, total_count: 2 },
    { ...combined, total_count: 2, statuses: [green, green] },
    ...["pending", "failure", "error"].map((state) => ({
      ...combined,
      statuses: [{ ...green, state }],
    })),
  ])
    assert.ok(problem(ok, status));
});

test("Tactus recovery binds E2E and separate scanning jobs to the recovered pair", (t) => {
  const project = "tactus",
    original = spec(project);
  t.after(() => {
    projects[project] = original;
  });
  projects[project] = validateConfig(project, {
    ...original,
    repository: "tactus-project/tactus",
  });
  const source = targetFor(project)!;
  const repo = { id: source.repositoryId, full_name: source.repo },
    head = "a".repeat(40),
    tip = "b".repeat(40);
  const pr = {
    number: 7,
    user: { id: 23229242 },
    state: "open",
    draft: true,
    head: { sha: head, ref: "example", repo },
    base: { sha: tip, ref: "main", repo },
    changed_files: 1,
    mergeable: true,
    mergeable_state: "clean",
    merge_commit_sha: null,
  };
  const run = {
    id: 1,
    workflow_id: source.workflow,
    event: "pull_request",
    head_branch: pr.head.ref,
    head_sha: head,
    run_attempt: 1,
    status: "completed",
    conclusion: "success",
    repository: repo,
    head_repository: repo,
  };
  const scan = {
    ...run,
    id: 2,
    workflow_id: 465238041,
    pull_requests: [
      {
        number: pr.number,
        base: { ref: "main", sha: tip },
        head: { sha: head },
      },
    ],
  };
  const checks = admissionChecks(project);
  const route = { mode: "native" as const, groupChecks: checks };
  const required = [
    ...checks.map((context) => ({ context, integration_id: 15368 })),
    { context: "license/cla" },
  ];
  const check = (bad = "") => {
    let calls = 0;
    const api: Endpoint = <T,>(path: string): T => {
      if (path.startsWith("actions/workflows/")) {
        assert.equal(
          path,
          "actions/workflows/465238041/runs?event=pull_request&per_page=100&head_sha=" +
            head,
        );
        calls++;
        const row = structuredClone(scan);
        if (bad === "wrong base") row.pull_requests[0]!.base.sha = head;
        if (bad === "wrong workflow") row.workflow_id++;
        if (bad === "rerun" && calls === 2) row.run_attempt++;
        if (bad === "pending") row.status = "in_progress";
        return { workflow_runs: [row] } as T;
      }
      const rows = [
        ...original.checks,
        "e2e",
        "codeql (javascript-typescript)",
        "codeql (actions)",
        "dependency-review",
      ].map((name, i) => ({
        id: i + 1,
        name,
        app: { id: 15368 },
        head_sha: head,
        status: "completed",
        conclusion: "success",
        run_id: i <= original.checks.length ? 1 : 2,
        run_attempt: 1,
      }));
      if (path === "commits/" + head + "/check-runs?per_page=100") {
        if (bad === "provider") rows.at(-1)!.app.id++;
        if (bad === "e2e") rows.find((r) => r.name === "e2e")!.id++;
        if (bad === "scan") rows.at(-1)!.conclusion = "failure";
        return { total_count: rows.length, check_runs: rows } as T;
      }
      const match =
        /^actions\/runs\/([12])\/attempts\/1\/jobs\?per_page=100$/.exec(path);
      assert.ok(match, path);
      const jobs = rows.filter((r) => r.run_id === Number(match[1]));
      return { total_count: jobs.length, jobs } as T;
    };
    return recoveryChecks(api, source, pr, tip, run);
  };
  const rules: Endpoint = <T,>(path: string): T =>
    path.includes("/statuses?")
      ? ([
          {
            id: 123,
            context: "license/cla",
            state: "success",
            creator: { id: 23229242, type: "User" },
          },
        ] as T)
      : path === "rules/branches/main"
        ? ([
            { type: "merge_queue" },
            {
              type: "pull_request",
              parameters: { required_review_thread_resolution: true },
            },
            {
              type: "required_status_checks",
              parameters: { required_status_checks: required },
            },
          ] as T)
        : ({
            sha: head,
            total_count: 1,
            statuses: [{ id: 123, context: "license/cla", state: "success" }],
          } as T);
  assert.equal(rulesProblem(rules, project, route, head), undefined);
  assert.ok(
    rulesProblem(
      rules,
      project,
      { ...route, groupChecks: original.checks },
      head,
    ),
  );
  assert.equal(check(), true);
  assert.equal(check("pending"), "pending");
  for (const bad of [
    "wrong base",
    "wrong workflow",
    "rerun",
    "provider",
    "e2e",
    "scan",
  ])
    assert.equal(check(bad), false, bad);
});
