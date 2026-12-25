import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { jobPrompt, root } from "../src/host.ts";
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
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "conductor-guides-"));
  const put = (folder: string, file: string, value: string) => {
    mkdirSync(join(dir, folder), { recursive: true });
    writeFileSync(join(dir, folder, file), value);
  };
  const scoped = (name: string) =>
    readFileSync(join(root, "instructions", name + ".md"), "utf8").replace(
      /\r?\n/g,
      "\r\n",
    );
  put("", "AGENTS.md", scoped(task.project));
  for (const area of ["domain", "tests", "engine"]) {
    const name = task.project + "-" + area;
    put(".agents/skills/" + name, "SKILL.md", scoped(name));
  }
  put(".pi/prompts", "issue.md", "DRIVER_SENTINEL");
  put(".claude/skills/drive", "SKILL.md", "DRIVER_SENTINEL");
  put("packages/engines/src/core", "index.ts", "export {};");
  put("infra", "deploy.sh", "echo example");
  put("docs", "runbook.md", "Deployment");
  return dir;
}
test("product rules apply across roles without importing driver prompts or roles", () => {
  const dir = fixture();
  for (const kind of ["build", "review", "audit"] as const) {
    const t = { ...task, kind };
    const prompt = jobPrompt(t, dir, "");
    assert.match(prompt, /Pure engines/);
    assert.match(prompt, /Protected paths/);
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
test("changed shared instructions hold before reaching a model", () => {
  for (const path of [
    "AGENTS.md",
    ".agents/skills/honest-onions-tests/SKILL.md",
  ]) {
    const dir = fixture();
    writeFileSync(join(dir, path), "New repository policy");
    assert.throws(
      () => jobPrompt(task, dir, ""),
      /Review changed product guidance/,
    );
  }
});
test("Python roles reject unexpected guides and exclude operator runbooks", () => {
  const dir = fixture();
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
