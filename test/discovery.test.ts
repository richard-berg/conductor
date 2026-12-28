import test from "node:test";
import assert from "node:assert/strict";
import { repositoryKey, requiredChecks } from "../adapters/github.ts";
import { propose } from "../adapters/discovery.ts";
import { guideHash } from "../src/instructions.ts";
import { onboardingProject } from "../src/onboarding.ts";
import { projects } from "../src/registry.ts";

test("qualification resolves only exact registered owners before discovery", () => {
  for (const [key, entry] of Object.entries(projects))
    assert.equal(onboardingProject(entry.repository), key);
  assert.equal(onboardingProject("honest-onions/honest-onions"), "honest-onions");
  assert.equal(onboardingProject("richard-berg/sample"), "sample");
  assert.throws(
    () => onboardingProject("richard-berg/honest-onions"),
    /registered repository/,
  );
  for (const slug of [
    "untrusted/honest-onions",
    "honest-onions/sample",
    "honest-onions/honest-onions.git",
    "honest-onions/honest-onions/extra",
    "Honest-Onions/honest-onions",
    "other/conductor",
  ])
    assert.throws(() => onboardingProject(slug));
  assert.throws(() => repositoryKey("honest-onions/honest-onions"));
});

function inspect(files: Record<string, string>) {
  const blobs = new Map<string, Buffer>();
  const tree = Object.entries(files)
    .map(([name, text], i) => {
      const id = String(i).padStart(40, "0");
      blobs.set(id, Buffer.from(text));
      return "100644 blob " + id + "\t" + name + "\0";
    })
    .join("");
  return propose(
    "sample",
    { branch: "stable/next", checks: ["CI"], board: 123, tree },
    (id) => blobs.get(id)!,
  );
}
test("discovery targets only the configured owner and GitHub Actions checks", () => {
  assert.equal(repositoryKey("richard-berg/sample"), "sample");
  for (const path of [
    "other/sample",
    "richard-berg/../sample",
    "richard-berg/sample.git",
    "richard-berg/conductor",
    "richard-berg/aux",
  ])
    assert.throws(() => repositoryKey(path));
  assert.deepEqual(
    requiredChecks([
      {
        type: "required_status_checks",
        parameters: {
          required_status_checks: [
            { integration_id: 15368, context: "test" },
            { integration_id: 1, context: "lint" },
          ],
        },
      },
    ]),
    ["test"],
  );
});
test("discovery pins guidance, reports CI and devcontainers and grants no capabilities", () => {
  const {
    registration: p,
    workflows,
    devcontainers,
  } = inspect({
    "test_a.py": "",
    "AGENTS.md": "test\r\n",
    "docs/roadmap.md": "goals",
    ".github/workflows/ci.yml": "run: something",
    ".devcontainer/devcontainer.json": "not executed",
    "requirements-dev.txt": "pytest==8.3.1",
  });
  assert.equal(p.mode, "observe");
  assert.equal(p.autonomy, "managed");
  assert.equal(p.automaticDelivery, false);
  assert.equal(p.legacy, undefined);
  assert.equal(p.board, 123);
  assert.equal(p.branch, "stable/next");
  assert.deepEqual(
    p.guidance.map((g) => g.sha256[0]),
    [guideHash("test\n"), guideHash("goals")],
  );
  assert.deepEqual(workflows, [".github/workflows/ci.yml"]);
  assert.equal(devcontainers.length, 1);
  assert.equal(p.verification, "pytest");
  assert.equal(
    inspect({ "demo.py": "" }).registration.verification,
    "unittest",
  );
});
test("Node discovery prefers verify, refuses missing or competing install conventions", () => {
  const pkg = JSON.stringify({
    packageManager: "pnpm@10.9.1",
    scripts: { test: "node --test", verify: "example" },
  });
  const files = { "package.json": pkg, "pnpm-lock.yaml": "" };
  assert.equal(inspect(files).registration.verification, "pnpm-verify");
  assert.equal(
    inspect({
      "package.json": '{"scripts":{"test":"node --test"}}',
      "package-lock.json": "",
    }).registration.verification,
    "npm-test",
  );
  for (const invalid of [
    { "package.json": pkg },
    { ...files, "package-lock.json": "" },
    { "package.json": "{}", "package-lock.json": "" },
    { "README.md": "only docs" },
  ])
    assert.throws(() => inspect(invalid));
});
