import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { checkedGuide, guideHash } from "../src/instructions.ts";
import { spec } from "../src/registry.ts";
import { jobPrompt } from "../src/host.ts";
import { sanitizedEnv, type Task } from "../src/policy.ts";
import { contextFiles } from "../src/response.ts";

const task: Task = {
  id: "prompt-test",
  project: "honest-onions",
  base: "0".repeat(40),
  paths: [],
  kind: "build",
  priority: 1,
  objective: "Check ingredient scaling.",
};
function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "conductor-guides-"));
  const put = (folder: string, file: string, value: string) => {
    mkdirSync(join(dir, folder), { recursive: true });
    writeFileSync(join(dir, folder, file), value);
  };
  const project = spec(task.project);
  const original = project.guidance;
  t.after(() => {
    project.guidance = original;
  });
  project.guidance = original.map((g) => {
    const value = "Fixture " + g.path + "\r\n";
    const parts = g.path.split("/");
    const file = parts.pop()!;
    put(parts.join("/"), file, value);
    return { ...g, scopedSha256: guideHash(value) };
  });
  put(".pi/prompts", "issue.md", "DRIVER_SENTINEL");
  put(".claude/skills/drive", "SKILL.md", "DRIVER_SENTINEL");
  put("packages/engines/src/core", "index.ts", "export {};");
  put("infra", "deploy.sh", "echo example");
  put("docs", "runbook.md", "Deployment");
  return dir;
}
test("product rules apply across roles without importing driver prompts or roles", (ctx) => {
  const dir = fixture(ctx);
  for (const kind of ["build", "review", "audit"] as const) {
    const t = { ...task, kind };
    const prompt = jobPrompt(t, dir, "");
    assert.match(prompt, /assigned isolated worktree/);
    assert.match(prompt, /integrates through GitHub pull requests/);
    assert.match(prompt, /Fixture AGENTS\.md/);
    assert.match(prompt, /Fixture \.agents\/skills\/honest-onions-domain/);
    assert.match(prompt, /PRODUCT GUIDE honest-onions-domain/);
    assert.equal(
      prompt.includes("PRODUCT GUIDE honest-onions-engine"),
      kind !== "audit",
    );
    assert.equal(
      prompt.includes("PRODUCT GUIDE honest-onions-tests"),
      kind !== "audit",
    );
    assert.equal(prompt.includes("worker linux_shell"), kind === "build");
    assert.equal(prompt.includes("Use NO tools"), kind !== "build");
    const source = kind === "build" ? "" : contextFiles(t, dir);
    assert.doesNotMatch(source, /FILE (AGENTS\.md|\.agents\/)/);
    assert.doesNotMatch(
      prompt + source,
      /DRIVER_SENTINEL|pnpm drive|git mv|--admin|\.pi\/prompts|agent-brief|pi\/<n>|gh issue|DRIVE_AGENT/i,
    );
  }
  assert.equal(sanitizedEnv({ DRIVE_AGENT: "pi" }).DRIVE_AGENT, undefined);
});
test("changed shared instructions hold before reaching a model", (ctx) => {
  const dir = fixture(ctx);
  for (const path of [
    "AGENTS.md",
    ".agents/skills/honest-onions-tests/SKILL.md",
  ]) {
    const file = join(dir, path);
    writeFileSync(file, "New repository policy");
    assert.throws(
      () => jobPrompt(task, dir, ""),
      /Review changed product guidance/,
    );
    writeFileSync(file, "Fixture " + path + "\n");
  }
});
test("Python roles reject unexpected guides and exclude operator runbooks", (ctx) => {
  const dir = fixture(ctx);
  writeFileSync(join(dir, "README.md"), "Example product");
  writeFileSync(join(dir, "report.py"), "print(1)");
  for (const project of ["monday-to-azure", "cantori-attendance"] as const) {
    for (const kind of ["build", "review", "audit"] as const) {
      const t = { ...task, project, kind, base: "a".repeat(40) };
      assert.throws(
        () => jobPrompt(t, dir, ""),
        /Review changed product guidance/,
      );
      assert.equal(contextFiles(t, dir), "FILE report.py\nprint(1)");
    }
    const diagnostic = { ...task, project, kind: "audit" as const };
    assert.match(contextFiles(diagnostic, dir), /Example product/);
    assert.doesNotMatch(jobPrompt(diagnostic, dir, ""), /DRIVER_SENTINEL/);
  }
});

test("local replacements require both upstream and local pins", () => {
  const dir = mkdtempSync(join(tmpdir(), "conductor-scoped-"));
  const guide = {
    path: "AGENTS.md",
    sha256: [guideHash("old")],
    scoped: "local.md",
    scopedSha256: guideHash("reviewed\n"),
  };
  assert.throws(() => checkedGuide(guide, "old", dir), /Missing local/);
  assert.equal(checkedGuide(guide, "reviewed\r\n", dir), "reviewed\n");
  writeFileSync(join(dir, guide.scoped), "unknown");
  assert.throws(() => checkedGuide(guide, "old", dir), /changed local/);
  writeFileSync(join(dir, guide.scoped), "reviewed\r\n");
  assert.equal(checkedGuide(guide, "old", dir), "reviewed\n");
  assert.throws(() => checkedGuide(guide, "other", dir), /changed product/);
});
