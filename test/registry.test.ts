import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  loadProjects,
  validateConfig,
  spec,
  observer,
} from "../src/registry.ts";
import { guideHash, checkedGuide } from "../src/instructions.ts";
const base = {
  repository: "richard-berg/example",
  folder: "example",
  branch: "stable/v1",
  adapter: "python",
  verification: "unittest",
  board: 0,
  mode: "observe",
  checks: [],
  minimumTests: 1,
  automaticDelivery: false,
  guidance: [],
  watch: [],
  focus: "Review the product.",
};
test("a new project loads entirely from a registration and defaults to no publication", () => {
  const dir = mkdtempSync(join(tmpdir(), "conductor-config-"));
  writeFileSync(join(dir, "example.json"), JSON.stringify(base));
  assert.deepEqual(loadProjects(dir).example, base);
  assert.equal(observer("missing-project"), true);
  assert.throws(() => spec("constructor"));
});
test("project registrations reject unsafe names, mistaken capabilities and undeclared commands", () => {
  for (const changes of [
    { mode: "enabled" },
    { folder: "../repo" },
    { folder: "CON" },
    { folder: "conductor" },
    {
      guidance: [
        { path: "AGENTS.md", sha256: ["1".repeat(64)], scoped: "other.md" },
      ],
    },
    { branch: "../main" },
    { branch: "--foo" },
    { adapter: "shell" },
    { verification: "pnpm-test" },
    { verification: "unittest; cmd" },
    { command: "echo" },
    { legacy: "python" },
    { repository: "other/example" },
    { autonomy: "autonomous" },
    { guidance: [{ path: "../x.md", sha256: ["0".repeat(64)] }] },
    { automaticDelivery: true },
    { mode: "active", automaticDelivery: true },
    { mode: "active", automaticDelivery: true, checks: ["ci", "ci"] },
  ]) {
    assert.throws(
      () => validateConfig("example", { ...base, ...changes }),
      JSON.stringify(changes),
    );
  }
});
test("local guide names and pins must be supplied together for legacy projects", () => {
  const project = structuredClone(spec("tactus"));
  const guide = project.guidance.find((g) => g.scoped)!;
  const check = () => validateConfig("tactus", project);
  check();
  delete guide.scopedSha256;
  assert.throws(check);
  guide.scopedSha256 = "bad";
  assert.throws(check);
  guide.scopedSha256 = "b".repeat(64);
  delete guide.scoped;
  assert.throws(check);
});
test("reviewed guides are pinned regardless of checkout line endings", () => {
  const guide = { path: "docs/user.md", sha256: [guideHash("abc\n")] };
  assert.equal(checkedGuide(guide, "abc\r\n"), "abc\n");
  assert.throws(() => checkedGuide(guide, "changed"));
});
