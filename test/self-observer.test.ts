import test from "node:test";
import assert from "node:assert/strict";
import { spec, validateConfig, projectNames } from "../src/registry.ts";
import { productGuidance } from "../src/instructions.ts";
import { Queue } from "../src/state.ts";
import { snapshot } from "../src/dashboard.ts";
import { sample } from "../src/report.ts";
import { root } from "../src/host.ts";
import { installPlan } from "../adapters/images.ts";
import { suite } from "../adapters/execution.ts";

const project = "conductor";
const p = spec(project);

test("only the canonical directed registration may use the supervisor name and check", () => {
  for (const changed of [
    { repository: "other/conductor" },
    { branch: "test" },
    { folder: "Conductor" },
    { mode: "other" },
    { automaticDelivery: true, checks: ["untrusted"] },
    { automaticDelivery: true, mode: "observe" },
    { maintenance: "automatic" },
    { autonomy: "managed" },
    { watch: ["src/"] },
    { guidance: [] },
    { verification: "pnpm-test" },
  ])
    assert.throws(() => validateConfig(project, { ...p, ...changed }));
  assert.throws(() =>
    validateConfig("other", {
      ...p,
      repository: "richard-berg/other",
      folder: "other",
    }),
  );
  assert.doesNotThrow(() =>
    validateConfig(project, {
      ...p,
      automaticDelivery: true,
      maintenance: "report",
    }),
  );
  assert.match(
    productGuidance({ project, base: "a".repeat(40), kind: "build" }, root),
    /Isolate every change/,
  );
  assert.deepEqual(p.checks, ["check (ubuntu-24.04)", "lifecycle (ubuntu-24.04)"]);
});

test("the dashboard shows directed mode and the queue refuses unapproved builds", (t) => {
  const q = new Queue(":memory:");
  t.after(() => q.db.close());
  const row = snapshot(q).projects.find((r) => r.name === project);
  assert.equal(row?.mode, "active");
  assert.equal(row?.autonomy, "directed");
  assert.equal(row?.paused, false);
  assert.throws(
    () =>
      q.add({
        project,
        id: "self-pilot",
        objective: "Run a pilot",
        base: "b".repeat(40),
        priority: 1,
        kind: "build",
        work: "goal",
        paths: [],
      }),
    /directed local pilot/,
  );
  for (const name of projectNames)
    if (!q.paused(name))
      q.db.prepare("INSERT INTO paused_projects VALUES(?)").run(name);
  sample(q);
  assert.equal(
    q.db.prepare("SELECT 1 FROM controls WHERE name='idle-since'").get(),
    undefined,
  );
});

test("the offline supervisor check pins Node and runs both checks independently of scripts", () => {
  const files = [".node-version", "package.json", "pnpm-lock.yaml"];
  const tree = files
    .map(
      (f, i) => "100644 blob " + String(i).padStart(40, "0") + "\t" + f + "\0",
    )
    .join("");
  const plan = (version: string) =>
    installPlan(p, tree, (sha) =>
      Buffer.from(
        [version, '{"packageManager":"pnpm@12.11.2"}', "lock"][Number(sha)]!,
      ),
    );
  const image = plan("24.21.0\n");
  assert.deepEqual([...image.inputs.keys()].sort(), files);
  assert.match(
    image.recipe,
    /FROM node:24\.21\.0-bookworm@sha256:[a-f0-9]{64}/,
  );
  assert.match(image.recipe, /pnpm install --frozen-lockfile --ignore-scripts/);
  assert.throws(() => plan("26.0.0"), /Node version/);
  assert.deepEqual(suite(p), [
    "sh",
    "-ec",
    "node node_modules/typescript/bin/tsc --noEmit && node --test 'test/*.test.ts'",
  ]);
});
