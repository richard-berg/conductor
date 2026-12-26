import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { snapshots } from "../src/candidates.ts";
test("immutable Git evidence preserves new files and isolates incomplete work without staging other edits", () => {
  const cwd = mkdtempSync(join(tmpdir(), "conductor-git-"));
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" });
  git("init");
  git("config", "core.autocrlf", "false");
  writeFileSync(join(cwd, "first"), "original\n");
  git("add", "first");
  git(
    "-c",
    "user.name=Example",
    "-c",
    "user.email=test@example.test",
    "commit",
    "-m",
    "base",
  );
  const base = git("rev-parse", "HEAD").trim(),
    pin = { id: "unit", base, project: "tactus" as const };
  writeFileSync(join(cwd, "first"), "private\n");
  writeFileSync(join(cwd, "new"), "new text\n");
  git("add", "-N", "new");
  const bytes = git("diff", "--", "new");
  const partial = snapshots(pin, true, cwd),
    built = snapshots(pin, false, cwd);
  partial.save(bytes);
  assert.throws(() => built.read());
  const sha = built.save(bytes);
  assert.equal(git("show", sha + ":first"), "original\n");
  assert.equal(git("show", sha + ":new"), "new text\n");
  assert.equal(built.save(bytes), sha);
  assert.throws(() => built.save(bytes.replace("+new text", "+changed")));
  assert.throws(() => snapshots({ ...pin, base: sha }, false, cwd).read());
  assert.equal(built.read(git("rev-parse", sha + "^{tree}").trim()), bytes);
  assert.throws(() => built.read("f".repeat(40)), /tree mismatch/);
  assert.equal(git("diff", "--cached"), "");
  assert.equal(git("rev-parse", "HEAD").trim(), base);
});
