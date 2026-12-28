import { verifyTestNames } from "../src/test-rename.ts";
import assert from "node:assert/strict";
import processes, { execFileSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { exportWorker } from "../src/linux.ts";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { bindFiles } from "../src/scope.ts";
import { checkTask, type Task } from "../src/policy.ts";
import {
  assertCandidateBytes,
  assertScope,
  saveDraft,
} from "../src/projects.ts";
import { candidate } from "../src/publisher.ts";
import { runTests } from "../src/python-verification.ts";
import { watchedChange } from "../src/watch.ts";
import { snapshots } from "../src/candidates.ts";
import { applyConflictSeed, replayPatch } from "../src/replay.ts";
import { reusableFiles } from "../src/replacement.ts";
import { Queue } from "../src/state.ts";
import { propose } from "../src/planner.ts";
import { qualifiesCantoriReview } from "../src/risk.ts";
import { rememberBuild, checkIntent, bindOutput } from "../src/inflight.ts";
import { schedulePanel, subject } from "../src/quality.ts";
import { captureBlocked, inspectPartial } from "../src/partial.ts";
import { WorkerBlocker } from "../src/response.ts";

const task: Task = {
  id: "board-beancount-household-500",
  work: "issue",
  issue: 500,
  kind: "build",
  priority: 1,
  base: "a".repeat(40),
  boardDigest: "b".repeat(64),
  project: "beancount-household",
  paths: [],
  objective: "Move the helper and retain the old output",
};
const old = "src/old.py",
  next = "src/new.py";
const removal = (path: string) => ({ path, before: "DELETE", after: "" });
const write = (path: string) => ({ path, before: "", after: "" });
const entry = (path: string) => "100644 blob " + task.base + "\t" + path + "\0";
test("a worker names exact tracked removals, never a file class, a new path or a privileged action", () => {
  const t = bindFiles(task, [removal(old), write(next)], entry(old));
  assert.deepEqual(t.remove, [old]);
  assert.deepEqual(t.create, [next]);
  checkTask(t);
  for (const path of [
    "AGENTS.md",
    "docs/decisions/report.md",
    "docs/technical-design.md",
    "docs/legal-posture.md",
    "docs/legal/cla.md",
    "docs/sync-protocol.md",
    "packages/db/src/testing.ts",
    "packages/observability/src/redact.ts",
    "src/test_util.py",
    "src/tool.test.ts",
    "src/auth/session.ts",
    "setup_webhooks.py",
    "fake_cloud.py",
    "scripts/verify.ts",
    "src/deploy.py",
    "src/migrations/step.py",
    ".github/workflows/ci.yml",
    "src/link",
    "src/testdata.json",
    "src/.env.py",
    "src/../x.py",
  ]) {
    assert.throws(() => bindFiles(task, [removal(path)], entry(path)), path);
    assert.throws(
      () => checkTask({ ...t, paths: [path], create: [], remove: [path] }),
      path,
    );
  }
  for (const tree of [
    "",
    entry(old.toUpperCase()),
    entry(old) + entry(old.toUpperCase()),
    entry(old).replace("100644", "120000"),
    entry(old).replace("100644", "100755"),
  ]) {
    assert.throws(() => bindFiles(task, [removal(old)], tree));
  }
  assert.throws(() =>
    bindFiles(task, [removal(old), write(old.toUpperCase())], entry(old)),
  );
  assert.throws(() =>
    bindFiles(task, [{ ...removal(old), after: "text" }], entry(old)),
  );
  assert.throws(() =>
    bindFiles({ ...task, work: "goal" }, [removal(old)], entry(old)),
  );
  assert.throws(() =>
    bindFiles({ ...task, project: "conductor" }, [removal(old)], entry(old)),
  );
  assert.throws(() => checkTask({ ...t, remove: [next] }));
  assert.throws(() => checkTask({ ...t, remove: [old, old] }));
  const legacy = { ...t };
  delete legacy.work;
  assert.throws(() => checkTask(legacy));
});
function workspace(
  ctx: test.TestContext,
  bytes: string | Buffer = "print(1)\n",
) {
  const cwd = mkdtempSync(join(tmpdir(), "managed-removal-"));
  ctx.after(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 3 }));
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: "pipe",
      windowsHide: true,
    });
  const put = (path: string, content: string | Buffer) =>
    writeFileSync(join(cwd, path), content);
  const commit = () => {
    git("add", "--all");
    git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "-qm",
      "base",
    );
    return git("rev-parse", "HEAD").trim();
  };
  git("init", "-q");
  git("config", "core.autocrlf", "false");
  git("config", "commit.gpgsign", "false");
  mkdirSync(join(cwd, "src"));
  put(old, bytes);
  put("keep.py", "original\n");
  const original = { ...task, base: commit() };
  const tree = () => git("ls-tree", "-rz", "HEAD");
  return { cwd, git, commit, put, original, tree };
}
test("intent survives independent review and cannot be changed after dispatch", (ctx) => {
  const { cwd, original, tree } = workspace(ctx);
  const q = new Queue(":memory:");
  ctx.after(() => q.db.close());
  q.add(original);
  q.db.exec("UPDATE jobs SET status='running'");
  rememberBuild(q, original);
  const bound = bindOutput(q, original, [removal(old)], tree());
  checkIntent(q, bound);
  assert.throws(() => checkIntent(q, { ...bound, remove: [] }));
  q.db.exec("UPDATE jobs SET status='review'");
  schedulePanel(q, bound);
  const audits = q.db
    .prepare("SELECT task FROM jobs WHERE id<>?")
    .all(bound.id);
  assert.ok(audits.length);
  for (const row of audits) {
    const audit: Task = JSON.parse(String(row.task));
    checkTask(audit);
    assert.deepEqual(subject(q, audit).remove, [old]);
    assert.throws(() => subject(q, { ...audit, remove: [] }));
    assert.deepEqual(assertScope(audit, cwd), []);
  }
  const review: Task = {
    ...bound,
    kind: "review",
    parent: bound.id,
    id: bound.id + "-review",
  };
  checkTask(review);
  assert.deepEqual(assertScope(review, cwd), []);
  unlinkSync(join(cwd, old));
  assert.throws(() => assertScope(review, cwd), /Out-of-scope/);
});
test("planned goals bind deletion authority to the proposal through review and replay", (ctx) => {
  const { cwd, original, tree } = workspace(ctx);
  const [goal] = propose(
    {
      id: "retire-helper",
      project: original.project,
      objective: original.objective,
      limit: 1,
      publish: true,
    },
    original.base,
    JSON.stringify([
      { acceptance: "Remove the obsolete helper from the source tree." },
    ]),
  );
  assert.ok(goal);
  const q = new Queue(":memory:");
  ctx.after(() => q.db.close());
  q.add(goal);
  q.db.exec("UPDATE jobs SET status='running'");
  rememberBuild(q, goal);
  const selected = "main-assignment:" + goal.project + ":" + goal.id;
  q.db.prepare("INSERT INTO controls VALUES(?,?)").run(selected, "incident");
  assert.throws(
    () => bindOutput(q, goal, [removal(old)], tree()),
    /authority changed/,
  );
  q.db.prepare("DELETE FROM controls WHERE name=?").run(selected);
  const bound = bindOutput(q, goal, [removal(old)], tree());
  checkTask(bound);
  checkIntent(q, bound);
  const reserved = { ...bound };
  delete reserved.proposal;
  assert.throws(() => checkTask(reserved));
  assert.throws(() => checkTask({ ...bound, lineage: "main-fix-001" }));
  assert.throws(() =>
    bindFiles({ ...goal, id: "main-fix-001" }, [removal(old)], tree()),
  );
  q.db.exec("UPDATE jobs SET status='review'");
  schedulePanel(q, bound);
  const audits = q.db
    .prepare("SELECT task FROM jobs WHERE id<>?")
    .all(bound.id);
  assert.ok(audits.length);
  for (const row of audits) {
    const audit: Task = JSON.parse(String(row.task));
    checkTask(audit);
    assert.equal(audit.proposal, goal.proposal);
    assert.deepEqual(subject(q, audit).remove, [old]);
    assert.throws(() => subject(q, { ...audit, proposal: "unrelated" }));
  }
  const repair = bindFiles({ ...bound, id: "repair" }, [write(old)], tree());
  assert.deepEqual(repair.remove, []);
  q.add(repair);
  q.db.prepare("UPDATE jobs SET status='review' WHERE id=?").run(repair.id);
  schedulePanel(q, repair);
  const revised = q.db
    .prepare("SELECT task FROM jobs WHERE json_extract(task,'$.subject')=?")
    .all(repair.id);
  assert.ok(revised.length);
  for (const row of revised) {
    const audit: Task = JSON.parse(String(row.task));
    checkTask(audit);
    assert.equal(audit.proposal, goal.proposal);
    assert.deepEqual(subject(q, audit).remove, []);
  }
  unlinkSync(join(cwd, old));
  const { patch } = saveDraft(bound, cwd);
  assert.throws(
    () => replayPatch(bound, { ...bound, proposal: "unrelated" }, patch, cwd),
    /authority changed/,
  );
});
test("a rename exports deletion and creation separately, verifies the exact tree and refuses to erase changed upstream bytes", (ctx) => {
  const { cwd, git, put, commit, original, tree } = workspace(ctx);
  const bound = bindFiles(original, [removal(old), write(next)], tree());
  unlinkSync(join(cwd, old));
  assert.throws(() => assertScope(bound, cwd), /inventory/);
  put(next, "print(1)\n");
  assert.throws(() => assertScope({ ...bound, remove: [] }, cwd), /inventory/);
  const { patch, paths } = saveDraft(bound, cwd);
  assert.deepEqual(paths, [next, old]);
  assert.match(patch, /deleted file mode 100644/);
  assert.match(patch, /new file mode 100644/);
  assert.doesNotMatch(patch, /rename from/);
  assert.equal(git("diff", "--cached"), "");
  assert.equal(snapshots(bound, true, cwd).read(), patch);
  const result = candidate(bound, patch, cwd);
  assert.deepEqual(result.deletions, [{ path: old }]);
  assert.deepEqual(
    result.additions.map((f) => f.path),
    [next],
  );
  assert.equal(git("show", result.tree + ":" + next), "print(1)\n");
  assert.equal(git("ls-tree", result.tree, "--", old), "");
  const [onlyWrite, onlyDelete] = patch.split(/(?=^diff --git )/m);
  assert.throws(() => candidate(bound, onlyWrite!, cwd), /Incomplete deletion/);
  assert.throws(() => candidate(bound, onlyDelete!, cwd), /Missing new file/);
  assert.throws(
    () => candidate({ ...bound, remove: [] }, patch, cwd),
    /Unapproved deletion/,
  );
  git("restore", "--staged", "--", next);
  unlinkSync(join(cwd, next));
  git("restore", "--", old);
  put("other.py", "pass\n");
  const refreshed = { ...bound, base: commit() };
  assert.equal(replayPatch(bound, refreshed, patch, cwd).patch, patch);
  put(old, "print(2)\n");
  assert.throws(
    () => replayPatch(bound, { ...bound, base: commit() }, patch, cwd),
    /target changed/,
  );
});
test("an approved worker export preserves a clean rename through an unrelated content conflict", (ctx) => {
  const { cwd, git, put, commit, original, tree } = workspace(ctx);
  const bound = bindFiles(
    original,
    [removal(old), write(next), write("keep.py")],
    tree(),
  );
  // Simulate the worker transport only. The host still applies actual bytes
  // and produces, checks and replays the snapshot through Git.
  const dir = mkdtempSync(join(tmpdir(), "removal-export-"));
  ctx.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "src"));
  writeFileSync(
    join(dir, "base.txt"),
    "conductor-" + bound.project + ":" + bound.base,
  );
  writeFileSync(join(dir, next), "print(1)\n");
  writeFileSync(join(dir, "keep.py"), "modified\n");
  const invoke = processes.execFileSync;
  ctx.mock.method(
    processes,
    "execFileSync",
    (cmd: string, args: string[], opts: object) => {
      if (cmd !== "pwsh") return invoke(cmd, args, opts);
      assert.equal(args[args.indexOf("-Files") + 1], bound.paths.join(","));
      assert.equal(args[args.indexOf("-Removals") + 1], old);
      assert.ok(args.includes("-Manual"));
      return dir;
    },
  );
  syncBuiltinESMExports();
  try {
    exportWorker(bound, cwd, "d".repeat(64));
  } finally {
    ctx.mock.restoreAll();
    syncBuiltinESMExports();
  }
  const { patch } = saveDraft(bound, cwd);
  assert.match(patch, /deleted file mode 100644/);
  git("restore", "--staged", "--", next);
  unlinkSync(join(cwd, next));
  git("restore", "--", old, "keep.py");
  put("keep.py", "other edit\n");
  const refresh = { ...bound, id: "refresh", base: commit() };
  const replay = replayPatch(bound, refresh, patch, cwd);
  assert.deepEqual(replay.files, ["keep.py"]);
  assert.match(replay.partial!, /deleted file mode 100644/);
  assert.match(replay.partial!, /new file mode 100644/);
  assert.deepEqual(
    applyConflictSeed(refresh, replay.partial!, cwd, replay.files),
    [next, old],
  );
  assert.equal(git("diff", "--cached", "--name-only"), "");
  assert.equal(
    git("diff", "--name-status", "--no-renames"),
    "A\t" + next + "\nD\t" + old + "\n",
  );
  put("keep.py", "combined\n");
  const resolved = saveDraft(refresh, cwd);
  assert.deepEqual(candidate(refresh, resolved.patch, cwd).deletions, [
    { path: old },
  ]);
  put(old, "surprise\n");
  assert.throws(() => assertScope(refresh, cwd), /inventory/);
});
test("blocked removals remain private and can only seed an independently rebound draft", (ctx) => {
  const { cwd, original, tree } = workspace(ctx);
  const q = new Queue(":memory:");
  ctx.after(() => q.db.close());
  q.add(original);
  q.db.exec("UPDATE jobs SET status='running'");
  captureBlocked(
    q,
    original,
    "e".repeat(64),
    new WorkerBlocker([removal(old)]),
    undefined,
    cwd,
    (bound) => {
      assert.deepEqual(bound.remove, [old]);
      unlinkSync(join(cwd, old));
    },
  );
  const draft = inspectPartial(q, original, cwd);
  assert.equal(draft.state, "partial");
  assert.deepEqual(draft.remove, [old]);
  const { bound, files } = reusableFiles(original, original, draft, tree, cwd);
  assert.deepEqual(bound.remove, [old]);
  assert.equal(files.size, 0);
  assert.throws(
    () =>
      reusableFiles(original, original, { ...draft, remove: [] }, tree, cwd),
    /Unapproved deletion/,
  );
});
test("Cantori screens both halves of renames but requires review evidence on an addition", (ctx) => {
  const { cwd, original, tree, put } = workspace(ctx);
  const bound = bindFiles(
    { ...original, project: "cantori-attendance" },
    [removal(old), write(next)],
    tree(),
  );
  unlinkSync(join(cwd, old));
  put(next, "print(1)\n");
  const { patch } = saveDraft(bound, cwd);
  const suite = "Unit tests passed. Ran 100 tests in 0.5s";
  const review = (path: string, diff = patch) =>
    qualifiesCantoriReview(
      bound,
      diff,
      {
        rule: "unaffected",
        path,
        line: 1,
        audienceEvidence: {
          before: "unaffected",
          after: "unaffected",
          boundary: "unchanged",
        },
        verification: "verified",
        verificationEvidence: suite,
      },
      suite,
    );
  assert.equal(review(next), true);
  assert.equal(review(old), false);
  assert.equal(
    review(next, patch.replace("-print(1)", "-send_email(member)")),
    false,
  );
  assert.equal(
    review(next, patch.replace("+++ /dev/null", "+++ b/" + old)),
    false,
  );
});
test("the isolated Linux Python stream excludes only approved, absent index entries", (ctx) => {
  const { cwd, original, tree, git, put } = workspace(ctx);
  const bound = bindFiles(
    { ...original, project: "monday-to-azure" },
    [removal(old), write(next)],
    tree(),
  );
  put(next, "print(1)\n");
  git("add", "-N", "--", next);
  const index = git("ls-files", "--stage", "-z");
  let launched = 0;
  const run = (rows: string, task = bound) =>
    runTests(task, cwd, undefined, cwd, {
      platform: "linux",
      tracked: () => Buffer.from(rows),
      docker(_args, bytes) {
        launched++;
        assert.deepEqual(
          JSON.parse(bytes!.toString().split("\n")[0]!).map(
            (r: string[]) => r[0],
          ),
          ["keep.py", next],
        );
        return { status: 0, stdout: "", stderr: "" };
      },
    });
  assert.throws(() => run(index), /Unexpected Python deletion target/);
  unlinkSync(join(cwd, old));
  const row = index.split("\0").find((s) => s.endsWith("\t" + old))!;
  assert.throws(
    () => run(index.replace(row + "\0", "")),
    /Missing Python deletion entry/,
  );
  assert.throws(
    () => run(index.replace(row, row.replace("100644", "100755"))),
    /Unexpected Python deletion target/,
  );
  mkdirSync(join(cwd, "empty"));
  symlinkSync(join(cwd, "empty"), join(cwd, "src/link"), "junction");
  const alias = "src/link/old.py";
  assert.throws(
    () =>
      run(index.replace(old, alias), {
        ...bound,
        paths: [alias, next],
        remove: [alias],
      }),
    /Unexpected Python deletion target/,
  );
  assert.equal(launched, 0);
  assert.equal(run(index).status, 0);
  assert.equal(launched, 1);
});
test("watch detects a rename out of scope and counts GitHub records before expansion", () => {
  const file = {
    filename: "unwatched/new.ts",
    previous_filename: "packages/synthetic/src/old.ts",
    status: "renamed",
  };
  const watch = (files: (typeof file)[]) =>
    watchedChange("tactus", { status: "ahead", files });
  assert.equal(watch([{ ...file, previous_filename: "outside.ts" }]), false);
  assert.equal(watch([file]), true);
  assert.equal(watch(Array(299).fill(file)), true);
  assert.throws(() => watch(Array(300).fill(file)), /Incomplete comparison/);
  assert.throws(
    () => watch([{ ...file, previous_filename: "" }]),
    /Incomplete GitHub/,
  );
});
test("binary deletion cannot become a published candidate", (ctx) => {
  const { cwd, git, original, tree } = workspace(ctx, Buffer.from([0, 42]));
  const bound = bindFiles(original, [removal(old)], tree());
  unlinkSync(join(cwd, old));
  assert.throws(() => candidate(bound, git("diff", "--binary"), cwd), /UTF-8/);
});
test("a clean deletion needs an absence receipt, including after tests", (ctx) => {
  const { cwd } = workspace(ctx);
  unlinkSync(join(cwd, old));
  assertCandidateBytes(
    "a".repeat(64),
    cwd,
    [old],
    (cmd, args) => {
      assert.equal(cmd, "docker");
      assert.deepEqual(args.slice(-2), ["absent", old]);
      return "verified 1";
    },
    [old],
  );
  assert.throws(
    () =>
      assertCandidateBytes("a".repeat(64), cwd, [old], () => "verified 0", [
        old,
      ]),
    /mismatch/,
  );
});

test(
  "Linux guest checks reject stale files, links and missing remove targets",
  { skip: process.platform !== "linux" },
  (ctx) => {
    const { cwd, git } = workspace(ctx);
    const script = readFileSync(
      join(import.meta.dirname, "../validation/removals.py"),
      "utf8",
    );
    const call = (...args: string[]) =>
      execFileSync("python3", ["-I", "-c", script, ...args], {
        cwd,
        stdio: "pipe",
        encoding: "utf8",
      }).trim();
    assert.throws(() => call("absent", old));
    assert.equal(call("remove", old), "verified 1");
    assert.equal(call("absent", old), "verified 1");
    assert.throws(() => call("remove", old));
    git("restore", "--", old);
    execFileSync("ln", ["-s", "src", "alias"], { cwd });
    assert.throws(() => call("remove", "alias/old.py"));
    assert.throws(() => call("absent", "alias/missing.py"));
    assert.equal(readFileSync(join(cwd, old), "utf8"), "print(1)\n");
  },
);
test("a standalone Beancount test rename preserves exact bytes and rejects upstream callers", (ctx) => {
  const { cwd, git, put, commit, original, tree } = workspace(ctx);
  const from = "tests/test_labels.py",
    to = "tests/test_tags.py";
  const bytes = "def test_tag():\n    assert 1\n";
  mkdirSync(join(cwd, "tests"));
  put(from, bytes);
  const t = { ...original, base: commit() };
  const bound = bindFiles(t, [removal(from), write(to)], tree());
  checkTask(bound);
  assert.throws(() => bindFiles(t, [removal(from)], tree()));
  for (const name of [
    "tests/tag.py",
    "tests/Test_labels.py",
    "test_tags.py",
    "tests/test_auth.py",
    "tests/test_migrations.py",
  ])
    assert.throws(() => bindFiles(t, [removal(from), write(name)], tree()));
  assert.throws(() =>
    bindFiles(t, [removal(from), write(to), write("keep.py")], tree()),
  );
  assert.throws(() =>
    bindFiles(t, [removal(from), write(to)], tree() + entry(to.toUpperCase())),
  );
  unlinkSync(join(cwd, from));
  for (const alias of [
    "TESTS",
    "tests/TEST_TAGS.PY/fixture",
    "tests/TEST_LABELS.PY/fixture",
    "Tests/helper.py",
  ]) {
    assert.throws(
      () =>
        bindFiles(
          t,
          [removal(from), write(to)],
          entry(alias) + tree() + entry("tests/helper.py"),
        ),
      /Ambiguous test rename/,
    );
  }
  put(to, "# empty\n");
  assert.throws(() => assertScope(bound, cwd), /test rename/);
  put(to, bytes);
  const { patch } = saveDraft(bound, cwd);
  const published = candidate(bound, patch, cwd);
  assert.equal(published.deletions?.[0]?.path, from);
  assert.equal(published.additions[0]?.path, to);
  assert.throws(
    () =>
      candidate(bound, patch.replace("+    assert 1", "+    assert 0"), cwd),
    /test rename/,
  );
  git("restore", "--staged", "--", to);
  unlinkSync(join(cwd, to));
  put(from, bytes);
  put("keep.py", "import test_labels\n");
  assert.throws(
    () => replayPatch(bound, { ...bound, base: commit() }, patch, cwd),
    /test rename/,
  );
});
test("test rename evidence compares every passing pytest ID on both runs", () => {
  const from = "tests/test_labels.py",
    to = "tests/test_tags.py";
  const log =
    from +
    "::test_a PASSED  [ 50%]\ntests/test_b.py::test_b[1] PASSED [100%]\n== 2 passed in 0.01s ==\n";
  const after = log.replace(from, to);
  assert.equal(verifyTestNames(from, to, log, after), 2);
  for (const altered of [
    after.replace("test_a", "test_x"),
    after.replace("test_b[1]", "test_b[2]"),
    after.replace("2 passed", "1 passed"),
    after.replace("PASSED", "SKIPPED"),
    after + "1 deselected",
    log,
  ]) {
    assert.throws(() => verifyTestNames(from, to, log, altered));
  }
});
