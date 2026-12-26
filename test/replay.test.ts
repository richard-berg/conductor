import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { Task } from "../src/policy.ts";
import { Queue } from "../src/state.ts";
import { refreshed } from "../src/reconcile.ts";
import {
  beginRefresh,
  deferRefresh,
  replayPatch,
  reserveConflict,
  retryConflict,
} from "../src/replay.ts";
import { candidate } from "../src/publisher.ts";
const cli = "src/beancount_household/cli.py";
const task: Task = {
  id: "board-beancount-household-36",
  project: "beancount-household",
  issue: 36,
  work: "issue",
  kind: "build",
  boardDigest: "b".repeat(64),
  objective: "Add business command",
  base: "a".repeat(40),
  priority: 1,
  paths: [cli, "README.md"],
  create: [],
};

test("an unrelated change needs no turn, nearby edits merge, overlapping CLI registrations isolate only the CLI file", () => {
  const cwd = mkdtempSync(join(tmpdir(), "replay-"));
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd, windowsHide: true, encoding: "utf8" });
  const write = (path: string, value: string) =>
    writeFileSync(join(cwd, path), value);
  const commit = () => {
    git("add", ".");
    git(
      "-c",
      "user.name=test",
      "-c",
      "user.email=test@example.org",
      "commit",
      "-m",
      "test",
    );
    return git("rev-parse", "HEAD").trim();
  };
  try {
    git("init", "-q");
    git("config", "core.autocrlf", "false");
    git("config", "commit.gpgsign", "false");
    const source = "from . import due\n\nparsers()\ndue.add_parser(sub)\n";
    write("README.md", "old\n");
    write("commands.py", source);
    const previous = {
      ...task,
      paths: ["commands.py", "README.md"],
      base: commit(),
    };
    write("commands.py", source.replace("import due", "import business, due"));
    write("README.md", "new\n");
    const patch = git("diff");
    git("restore", ".");
    write("other.py", "independent\n");
    assert.equal(
      replayPatch(previous, refreshed(previous, commit()), patch, cwd).patch,
      patch,
    );
    write("commands.py", source.replace("parsers()", "parsers(options)"));
    const near = refreshed(previous, commit());
    const merged = replayPatch(previous, near, patch, cwd);
    assert.deepEqual(merged.files, []);
    assert.match(merged.patch, /parsers\(options\)/);
    write("commands.py", source.replace("import due", "import sanitize, due"));
    const next = refreshed(previous, commit());
    const conflict = replayPatch(previous, next, patch, cwd);
    assert.deepEqual(conflict.files, ["commands.py"]);
    assert.deepEqual(
      candidate(next, conflict.partial!, cwd).additions.map((a) => a.path),
      ["README.md"],
    );
    assert.throws(() =>
      replayPatch(previous, { ...next, paths: ["README.md"] }, patch, cwd),
    );
    assert.equal(git("status", "--porcelain"), "");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("two exhausted code repairs do not consume either conflict turn, or permit unbounded retries", () => {
  const q = new Queue(":memory:");
  const t = refreshed(task, "c".repeat(40));
  q.add(task);
  q.add(t);
  q.db
    .prepare(
      "INSERT INTO deliveries(root,job,project,stage,attempt,feedback,branch,updated) VALUES(?,?,?,'repairing',2,'keep changes','branch',0)",
    )
    .run(task.id, t.id, t.project);
  q.db
    .prepare("INSERT INTO integrations VALUES(?,?,?,'conflict')")
    .run(t.id, task.id, "digest");
  beginRefresh(q, task.id, 0);
  reserveConflict(q, task.id, t, [cli], 1);
  assert.equal(retryConflict(q, t, "verification failed", 2), true);
  const row = q.db.prepare("SELECT job,attempt FROM deliveries").get()!;
  assert.equal(row.attempt, 2);
  assert.equal(
    retryConflict(q, { ...t, id: String(row.job) }, "failed", 3),
    false,
  );
  assert.throws(() => reserveConflict(q, task.id, t, [cli], 4));
  deferRefresh(q, task.id, 100);
  assert.throws(() => beginRefresh(q, task.id, 101));
  assert.equal(beginRefresh(q, task.id, 61000), 2);
  assert.throws(() => beginRefresh(q, task.id, 7 * 3600000));
  q.db.close();
});
