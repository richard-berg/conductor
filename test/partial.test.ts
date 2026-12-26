import { execFileSync } from "node:child_process";
import { captureBlocked, inspectPartial } from "../src/partial.ts";
import { snapshots } from "../src/candidates.ts";
import { sourceDestination } from "../src/linux.ts";
import { creates, type Task } from "../src/policy.ts";
import { Queue } from "../src/state.ts";

import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
  rmSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { accept, WorkerBlocker } from "../src/response.ts";

const task: Task = {
  id: "board-tactus-122",
  project: "tactus",
  issue: 122,
  work: "issue",
  kind: "build",
  paths: [],
  priority: 1,
  objective: "Implement seed CLI",
  base: "a".repeat(40),
  boardDigest: "c".repeat(64),
};
const report =
  "Local checks passed. The homelab benchmark cannot run in this offline worker.";
const files = ["apps/api/src/seed.ts", "apps/api/test/seed.test.ts"];
const names = (paths: string[]) =>
  paths.map((path) => ({ path, before: "", after: "" }));
function answer(dir: string, t: Task, edits: unknown) {
  writeFileSync(
    join(dir, "answer.json"),
    JSON.stringify({
      report,
      verdict: "blocked",
      edits,
      publication: null,
      findings: [],
      disposition: "operator",
    }),
  );
  try {
    accept(t, dir, dir, true);
  } catch (e) {
    assert.ok(e instanceof WorkerBlocker);
    assert.deepEqual(e.edits, edits);
    assert.equal(e.message, "Worker reported a blocker. See result.md");
    assert.equal(readFileSync(join(dir, "result.md"), "utf8"), report);
    return e;
  }
  assert.fail("Expected the blocker to remain in force");
}
const worker = "e".repeat(64);
const bytes = ["export const seed = 'α';\n", "import './seed';\n"];

function fixture(ctx: test.TestContext, template = task) {
  const dir = mkdtempSync(join(tmpdir(), "partial-"));
  const cwd = join(dir, "checkout"),
    guest = join(dir, "worker"),
    db = join(dir, "queue.sqlite");
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: "pipe" });
  git("init");
  git("config", "core.autocrlf", "false");
  const original = join(dir, files[0]!);
  mkdirSync(dirname(original), { recursive: true });
  writeFileSync(original, "export const seed = 0;\n");
  git("add", files[0]!);
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.test",
    "commit",
    "-m",
    "base",
  );
  const t = { ...template, base: git("rev-parse", "HEAD").trim() };
  git("worktree", "add", "--detach", cwd, t.base);
  for (const [i, path] of files.entries()) {
    mkdirSync(dirname(join(guest, path)), { recursive: true });
    writeFileSync(join(guest, path), bytes[i]!);
  }
  let q = new Queue(db);
  ctx.after(() => {
    q.db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  q.add(t);
  q.db.exec("UPDATE jobs SET status='running',lane='standard-1'");
  let exports = 0;
  function block(edits: unknown, fail = false) {
    const blocker = answer(dir, t, edits);
    const capture = () =>
      captureBlocked(
        q,
        t,
        worker,
        blocker,
        undefined,
        cwd,
        (bound, host, id, paths = bound.paths) => {
          exports++;
          assert.equal(id, worker);
          if (fail) throw Error("private export error");
          for (const path of paths) {
            writeFileSync(
              sourceDestination(host, path, creates(bound, path)),
              readFileSync(join(guest, path)),
            );
          }
        },
      );
    try {
      capture();
      capture();
    } finally {
      rmSync(guest, { recursive: true });
    }
    q.finish(t, "standard-1", "held", blocker.message, 0, {
      at: 0,
      owner: "test",
      windows: [],
    });
    q.db.close();
    git("worktree", "remove", "--force", cwd);
    q = new Queue(db);
    assert.equal(readFileSync(join(dir, "result.md"), "utf8"), report);
    const [row] = q.status();
    assert.equal(q.status().length, 1);
    assert.equal(row?.status, "held");
    assert.equal(row?.reason, blocker.message);
    assert.equal(q.db.prepare("SELECT 1 FROM deliveries").get(), undefined);
    assert.throws(() => snapshots(t, false, dir).read());
    const before = q.db.prepare("SELECT total_changes() n").get();
    const result = inspectPartial(q, t, dir);
    assert.deepEqual(inspectPartial(q, t, dir), result);
    assert.deepEqual(q.db.prepare("SELECT total_changes() n").get(), before);
    return { q, result, exports };
  }
  return { dir, t, git, block, q };
}

test("offline benchmark blocker survives worker removal and restart with exact private edits only", (ctx) => {
  const { t, block, git, dir } = fixture(ctx);
  const { q, result, exports } = block(names(files));
  assert.equal(exports, 1);
  assert.equal(result.state, "partial");
  assert.deepEqual(result.paths, files);
  const partial = snapshots(t, true, dir);
  assert.equal(result.patch, partial.read());
  for (const [i, path] of files.entries())
    assert.equal(git("show", partial.ref + ":" + path), bytes[i]);
  assert.equal(
    inspectPartial(q, { ...t, boardDigest: "b".repeat(64) }, dir).state,
    "failed",
  );
  assert.equal(
    inspectPartial(q, { ...t, base: "b".repeat(40) }, dir).state,
    "failed",
  );
  const record = String(
    q.db
      .prepare("SELECT value FROM controls WHERE name=?")
      .get("partial:" + t.id)?.value,
  );
  assert.ok(!record.includes("export const"));
  q.db
    .prepare(
      "UPDATE controls SET value=json_set(value,'$.digest','corrupt') WHERE name=?",
    )
    .run("partial:" + t.id);
  assert.equal(inspectPartial(q, t, dir).state, "failed");
  q.db
    .prepare("UPDATE controls SET value=? WHERE name=?")
    .run(record, "partial:" + t.id);
  git("update-ref", "-d", partial.ref);
  assert.equal(inspectPartial(q, t, dir).state, "failed");
});

test("no reported edits stay distinct from failed capture", (ctx) => {
  const { result, exports } = fixture(ctx).block([]);
  assert.equal(exports, 0);
  assert.equal(result.state, "empty");
});

test("reject traversal before export", (ctx) => {
  const { result, exports } = fixture(ctx).block(
    names([files[0]!, "../private"]),
  );
  assert.equal(exports, 0);
  assert.equal(result.state, "failed");
  assert.match(result.reason, /scope/);
});

test("malformed edit metadata keeps the report but cannot count as an empty blocker", (ctx) => {
  const { result, exports } = fixture(ctx).block(null);
  assert.equal(exports, 0);
  assert.equal(result.state, "failed");
});

test("a repair cannot expand a previously bound scope", (ctx) => {
  const { result, exports } = fixture(ctx, {
    ...task,
    paths: [files[0]!],
    create: [],
  }).block(names(files));
  assert.equal(exports, 0);
  assert.equal(result.state, "failed");
});

test("failed export keeps the original report and holds without a snapshot", (ctx) => {
  const { block, t, dir } = fixture(ctx);
  const { result, exports } = block(names(files), true);
  assert.equal(exports, 1);
  assert.equal(result.state, "failed");
  assert.match(result.reason, /export failed/);
  assert.throws(() => snapshots(t, true, dir).read());
});

test("an interruption after Git save cannot promote an orphaned draft", (ctx) => {
  const { block, t, dir, q } = fixture(ctx);
  q.db.exec(
    "CREATE TRIGGER interrupted BEFORE UPDATE ON controls BEGIN SELECT RAISE(ABORT,'interrupted'); END",
  );
  const { result } = block(names(files));
  assert.equal(result.state, "failed");
  assert.match(result.reason, /interrupted/);
  assert.ok(snapshots(t, true, dir).read());
});

test("fixed scope uses host paths even with an empty edit list", (ctx) => {
  const fixed: Task = {
    id: "manual",
    project: "tactus",
    kind: "build",
    manual: true,
    paths: [files[0]!],
    create: [],
    base: task.base,
    priority: 1,
    objective: task.objective,
  };
  const { result } = fixture(ctx, fixed).block([]);
  assert.equal(result.state, "partial");
  assert.deepEqual(result.paths, fixed.paths);
});

test("read-only roles and unrelated errors cannot export", (ctx) => {
  const { q, t, dir } = fixture(ctx);
  const review: Task = {
    ...t,
    kind: "review",
    id: t.id + "-review",
    parent: t.id,
    paths: files,
    create: [files[1]!],
  };
  const blocker = answer(dir, review, names(files));
  const transfer = () => assert.fail("unexpected export");
  captureBlocked(q, review, worker, blocker, undefined, dir, transfer);
  captureBlocked(
    q,
    t,
    worker,
    Error(blocker.message),
    undefined,
    dir,
    transfer,
  );
  assert.equal(inspectPartial(q, t, dir).state, "unknown");
  assert.equal(inspectPartial(q, review, dir).state, "unknown");
});
