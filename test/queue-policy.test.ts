import { test } from "node:test";
import assert from "node:assert/strict";
import { queueProblem } from "../src/queue-policy.ts";
import { configuredRoute } from "../src/native-queue.ts";
import { spec } from "../src/registry.ts";
import { personalTactus } from "./scenario.ts";

test("queue audit flags non-strict managed projects even when the required checks exist", (t) => {
  personalTactus(t);
  const project = "tactus",
    required = spec(project).checks;
  const checks = required.map((context) => ({
    context,
    integration_id: 15368,
  }));
  const rule = (strict: boolean, jobs = checks) => ({
    type: "required_status_checks",
    parameters: {
      strict_required_status_checks_policy: strict,
      required_status_checks: jobs,
    },
  });
  const managed = configuredRoute(project)?.mode;
  assert.match(queueProblem(project, managed, [rule(false)])!, /strict/);
  assert.equal(queueProblem(project, managed, [rule(true)]), undefined);
  const first = checks[0]!;
  assert.match(
    queueProblem(project, managed, [rule(false), rule(true, checks.slice(1))])!,
    new RegExp(first.context),
  );
  assert.match(
    queueProblem(project, managed, [
      rule(true, [...checks.slice(1), { ...first, integration_id: 42 }]),
    ])!,
    /strict/,
  );
  assert.match(
    queueProblem("conductor", configuredRoute("conductor")?.mode, [])!,
    /not configured/,
  );
  const native = { type: "merge_queue" };
  assert.match(
    queueProblem(project, managed, [rule(true), native])!,
    /mismatch/,
  );
  assert.match(queueProblem(project, "native", [rule(true)])!, /mismatch/);
  assert.equal(
    queueProblem(project, "native", [rule(false), native]),
    undefined,
  );
  assert.match(queueProblem(project, "native", [native])!, /Actions/);
  assert.match(
    queueProblem(project, "managed", [{ type: "required_status_checks" }])!,
    /strict/,
  );
});
