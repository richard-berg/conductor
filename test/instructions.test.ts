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

test("both Cantori guide slots retain the same bounded policy across roles", (ctx) => {
  const project = spec("cantori-attendance");
  const original = project.guidance;
  assert.deepEqual(original[0]!.sha256, [
    "4929dbd85d24c2ac584bfba6954dcbaaa3c1cbb666cfb9a73f8e4b5cd92f56cc",
    "f6fac893fb885133bf400da55425607f0e0f53f6261b299938abdf0010946840",
  ]);
  ctx.after(() => {
    project.guidance = original;
  });
  const dir = mkdtempSync(join(tmpdir(), "cantori-guides-"));
  const file = join(dir, "AGENTS.md");
  // The upstream bytes are not fixtures. Exercise both positions through
  // the real hash check with distinct synthetic guide contents.
  const guides = ["Earlier reviewed guide\n", "Later reviewed guide\n"];
  project.guidance = [{ ...original[0]!, sha256: guides.map(guideHash) }];
  for (const guide of guides) {
    writeFileSync(file, guide.replaceAll("\n", "\r\n"));
    for (const kind of ["audit", "build", "review"] as const) {
      const t: Task = {
        ...task,
        project: "cantori-attendance",
        kind,
        base: "a".repeat(40),
        ...(kind === "audit" ? {} : { work: "issue" as const }),
      };
      const prompt = jobPrompt(t, dir, "");
      assert.ok(prompt.includes(guide));
      assert.match(prompt, /authorized internal operators/);
      assert.match(prompt, /Expanded visibility/);
      assert.match(prompt, /Never use real member data/);
      assert.match(prompt, /Never perform live operations/);
      assert.match(prompt, /public PR text/);
      assert.match(prompt, /concrete defect against the existing contract/);
      assert.equal(
        prompt.includes("private cantori assessment"),
        kind === "review",
      );
      if (kind === "review") {
        assert.match(prompt, /exact supervisor unit test summary/);
        assert.match(prompt, /failed or unresolved/);
        assert.match(prompt, /boundary expanded/);
        assert.match(
          prompt,
          /before broader, after internal-operators, boundary narrowed and manual-pr/,
        );
      }
    }
  }
  writeFileSync(file, "Unreviewed audience change");
  for (const kind of ["audit", "build", "review"] as const)
    assert.throws(
      () =>
        jobPrompt(
          {
            ...task,
            project: "cantori-attendance",
            kind,
            base: "a".repeat(40),
          },
          dir,
          "",
        ),
      /Review changed product guidance before dispatch: AGENTS\.md/,
    );
});

test("Tactus prompts do not inherit Cantori audience policy", (ctx) => {
  const project = spec("tactus");
  const original = project.guidance;
  ctx.after(() => {
    project.guidance = original;
  });
  const dir = mkdtempSync(join(tmpdir(), "tactus-guides-"));
  const guide = "Tactus fixture\n";
  project.guidance = [{ path: "AGENTS.md", sha256: [guideHash(guide)] }];
  writeFileSync(join(dir, "AGENTS.md"), guide);
  const prompt = jobPrompt(
    {
      ...task,
      project: "tactus",
      kind: "review",
      work: "issue",
      base: "a".repeat(40),
    },
    dir,
    "",
  );
  assert.doesNotMatch(
    prompt,
    /Cantori privacy|authorized internal operators|cantori assessment/,
  );
  assert.match(
    prompt,
    /No Markdown, links, issue numbers, mentions, hashes, internal IDs, local paths, personal data/,
  );
});
