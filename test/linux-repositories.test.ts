import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { stageRepositories } from "../src/linux-repositories.ts";

const windows = process.platform === "win32";
const digest = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, {
    cwd,
    env: {
      PATH: process.env.PATH,
      HOME: cwd,
      XDG_CONFIG_HOME: cwd,
      SystemRoot: process.env.SystemRoot,
      GIT_CONFIG_GLOBAL: windows ? "NUL" : "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_ALLOW_PROTOCOL: "file",
      GIT_AUTHOR_NAME: "Fixture",
      GIT_AUTHOR_EMAIL: "fixture@example.test",
      GIT_COMMITTER_NAME: "Fixture",
      GIT_COMMITTER_EMAIL: "fixture@example.test",
    },
    encoding: "utf8",
    stdio: "pipe",
    windowsHide: true,
  });
}

function temporary(t: TestContext) {
  const path = mkdtempSync(join(process.cwd(), "offline-repos-"));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

function fixture(t: TestContext, { intentToAdd = false } = {}) {
  const root = temporary(t);
  const backup = join(root, "backup");
  const stage = join(root, "private stage");
  const repo = join(backup, "repos", "sample.git");
  const work = join(backup, "work", "trial");
  const admin = join(repo, "worktrees", "trial");
  mkdirSync(repo, { recursive: true });
  mkdirSync(join(backup, "work"));
  git(repo, "init", "--bare", "--initial-branch=main", "--template=");
  const tracked = join(root, "tracked");
  function commit(value: string, parent?: string) {
    writeFileSync(tracked, value);
    const blob = git(repo, "hash-object", "-w", tracked).trim();
    git(repo, "update-index", "--add", "--cacheinfo", "100644," + blob + ",tracked");
    const tree = git(repo, "write-tree").trim();
    const sha = git(repo, "commit-tree", tree, "-m", "fixture", ...(parent ? ["-p", parent] : [])).trim();
    return { blob, tree, sha };
  }
  const base = commit("base\n");
  const build = commit("candidate\n", base.sha);
  const partial = commit("unfinished\n", base.sha);
  git(repo, "update-ref", "refs/heads/main", base.sha);
  git(repo, "update-ref", "refs/conductor/builds/trial", build.sha);
  git(repo, "pack-refs", "--all");
  git(repo, "update-ref", "refs/conductor/partial/trial", partial.sha);
  git(repo, "repack", "-ad");
  const detached = commit(intentToAdd ? "" : "detached\n", base.sha);
  const orphan = commit("unreachable\n", base.sha);
  rmSync(join(repo, "index"));
  git(repo, "-c", "core.hideDotFiles=false", "worktree", "add", "--detach", work, detached.sha);
  if (intentToAdd) {
    git(work, "rm", "--cached", "--", "tracked");
    git(work, "add", "-N", "--", "tracked");
  }
  writeFileSync(join(work, ".git"), "gitdir: C:/old/data/repos/sample.git/worktrees/trial\r\n");
  writeFileSync(join(admin, "gitdir"), "C:\\old\\data\\work\\trial\\.git\n");
  writeFileSync(join(backup, "supervisor-home.txt"), "old binding");
  return { root, backup, stage, repo, work, admin, base, build, partial, detached, orphan };
}

function inventory(root: string): string[] {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => {
      const file = join(entry.parentPath, entry.name);
      return file + ":" + digest(readFileSync(file));
    }).sort();
}

test("stages packed, loose, detached and unreachable objects without using old config or pointers", (t) => {
  const { backup, stage, repo, base, build, partial, detached, orphan } = fixture(t);
  writeFileSync(join(repo, "shallow"), base.sha + "\n");
  writeFileSync(join(repo, "config"), "[core]\n bare = true\n[include]\n path = invalid\n[broken\n");
  mkdirSync(join(repo, "hooks"), { recursive: true });
  writeFileSync(join(repo, "hooks", "post-index-change"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const before = inventory(backup);
  const report = stageRepositories(backup, stage);
  assert.deepEqual(report.holds, []);
  assert.equal(report.status, "staged");
  assert.deepEqual(inventory(backup), before);
  assert.ok(existsSync(join(stage, "STOP")));
  assert.ok(!existsSync(join(stage, "supervisor-home.txt")));
  const mirror = join(stage, "repos", "sample.git");
  const work = join(stage, "work", "trial");
  assert.ok(!existsSync(join(mirror, "hooks")));
  assert.equal(git(mirror, "rev-parse", "--is-shallow-repository").trim(), "true");
  assert.equal(git(mirror, "cat-file", "-t", orphan.sha).trim(), "commit");
  assert.equal(git(work, "rev-parse", "HEAD").trim(), detached.sha);
  assert.equal(git(work, "branch", "--show-current").trim(), "");
  assert.equal(git(work, "status", "--porcelain"), "");
  assert.equal(git(mirror, "worktree", "list", "--porcelain").includes(
    "worktree " + work.replaceAll("\\", "/")), true);
  for (const [kind, pin] of [["builds", build], ["partial", partial]] as const) {
    const ref = "refs/conductor/" + kind + "/trial";
    assert.equal(git(mirror, "rev-parse", ref).trim(), pin.sha);
    const patch = git(mirror, "diff", "--no-renames", "--abbrev=7", base.sha, pin.sha, "--");
    assert.deepEqual(report.repositories[0]!.snapshots.find((s) => s.ref === ref), {
      ref, commit: pin.sha, tree: pin.tree, base: base.sha, patchSha256: digest(patch),
    });
  }
  assert.deepEqual(JSON.parse(readFileSync(join(stage, "repositories.json"), "utf8")), report);
  assert.throws(() => stageRepositories(backup, stage));
  const again = stageRepositories(backup, stage + "-again", report.sourceSha256);
  assert.deepEqual(again, report);
  writeFileSync(join(backup, "work", "trial", "tracked"), "tampered");
  const changed = stageRepositories(backup, stage + "-changed", report.sourceSha256);
  assert.match(changed.holds[0]!.reason, /digest mismatch/);
  assert.ok(!existsSync(join(stage + "-changed", "repos")));
});

test("only an empty legacy branches directory is accepted from a bare template", (t) => {
  const { backup, stage, repo } = fixture(t);
  const branches = join(repo, "branches");
  mkdirSync(branches, { recursive: true });
  const clean = stageRepositories(backup, stage);
  assert.deepEqual(clean.holds, []);
  assert.ok(!existsSync(join(stage, "repos", "sample.git", "branches")));

  writeFileSync(join(branches, "origin"), "unexpected\n");
  const held = stageRepositories(backup, stage + "-occupied");
  assert.equal(held.status, "held");
  assert.ok(held.holds.some((h) => h.target === "repos/sample.git" &&
    h.reason.includes("branches/origin")));
  assert.ok(!existsSync(join(stage + "-occupied", "work", "trial", ".git")));
});

test("intent-to-add holds even when HEAD and the working file are both empty", (t) => {
  const { backup, stage, admin } = fixture(t, { intentToAdd: true });
  const saved = readFileSync(join(admin, "index"));
  const report = stageRepositories(backup, stage);
  assert.equal(report.status, "held");
  assert.deepEqual(report.holds, [
    { target: "work/trial", reason: "Index or worktree differs from HEAD" },
  ]);
  const linked = report.worktrees[0]!.linked!;
  assert.deepEqual(linked.changes, { modified: 0, untracked: 0, deleted: 0, modeChanges: 0 });
  assert.equal(linked.indexChanged, true);
  assert.deepEqual(readFileSync(join(stage, "indexes", "trial")), saved);
});

test("holds and preserves dirty, ignored and staged bytes separately", (t) => {
  const { backup, stage, work, repo, admin, build } = fixture(t);
  const index = join(admin, "index");
  // Only the synthetic bare fixture is used for constructing this index.
  git(repo, "read-tree", build.sha);
  writeFileSync(index, readFileSync(join(repo, "index")));
  rmSync(join(repo, "index"));
  writeFileSync(join(work, "tracked"), "dirty\n");
  writeFileSync(join(work, ".gitignore"), "private\n");
  writeFileSync(join(work, "private"), Buffer.from([255, 0]));
  const report = stageRepositories(backup, stage);
  assert.equal(report.status, "held");
  const linked = report.worktrees[0]!.linked!;
  assert.deepEqual(linked?.changes, { modified: 1, untracked: 2, deleted: 0, modeChanges: 0 });
  assert.equal(linked.indexChanged, true);
  assert.deepEqual(readFileSync(join(stage, "indexes", "trial")), readFileSync(index));
  assert.equal(readFileSync(join(stage, "work", "trial", "tracked"), "utf8"), "dirty\n");
  assert.deepEqual(readFileSync(join(stage, "work", "trial", "private")), Buffer.from([255, 0]));
});

test("POSIX pointers never alias different roots by folding backslashes", (t) => {
  const { backup, stage, work, admin } = fixture(t);
  const forward = "/old/data/repos/sample.git/worktrees/trial";
  const back = "/old/data/work/trial/.git";
  writeFileSync(join(work, ".git"), "gitdir: " + forward + "\n");
  writeFileSync(join(admin, "gitdir"), back + "\n");
  assert.deepEqual(stageRepositories(backup, stage).holds, []);
  const invalid = [
    ["/old\\data/repos/sample.git/worktrees/trial", back, "../.."],
    [forward, "/old\\data/work/trial/.git", "../.."],
    [forward, "/old/data/work\\trial/.git", "../.."],
    [forward, back, "..\\.."],
  ] as const;
  for (const [i, [path, reverse, common]] of invalid.entries()) {
    writeFileSync(join(work, ".git"), "gitdir: " + path + "\n");
    writeFileSync(join(admin, "gitdir"), reverse + "\n");
    writeFileSync(join(admin, "commondir"), common + "\n");
    const held = stageRepositories(backup, stage + i);
    assert.equal(held.status, "held");
    assert.ok(held.holds.some((h) => h.target === "work/trial"));
    assert.ok(!existsSync(join(stage + i, "work", "trial", ".git")));
  }
});

test("conflicting links, traversal and attached HEADs never reconnect", (t) => {
  const { backup, stage, work, admin } = fixture(t);
  const back = join(admin, "gitdir");
  const original = readFileSync(back);
  for (const [i, value] of [
    "C:/elsewhere/work/trial/.git",
    "C:/old/data/../data/work/trial/.git",
  ].entries()) {
    writeFileSync(back, value);
    const report = stageRepositories(backup, stage + i);
    assert.equal(report.status, "held");
    assert.ok(!existsSync(join(stage + i, "work", "trial", ".git")));
    assert.ok(report.holds.some((h) => h.reason.includes("Unmatched")));
  }
  writeFileSync(back, original);
  writeFileSync(join(admin, "HEAD"), "ref: refs/heads/main\n");
  const report = stageRepositories(backup, stage);
  assert.ok(report.holds.some((h) => h.reason.includes("detached")));
  assert.ok(!existsSync(join(stage, "work", "trial", ".git")));
  assert.ok(existsSync(join(work, ".git")));
});

test("missing reachable objects and alternates hold without borrowing objects", (t) => {
  const { backup, stage, repo, detached } = fixture(t);
  const alternate = join(repo, "objects", "info", "alternates");
  writeFileSync(alternate, "../elsewhere\n");
  const unsafe = stageRepositories(backup, stage);
  assert.ok(unsafe.holds.some((h) => h.reason.includes("alternates")));
  rmSync(alternate);
  rmSync(join(repo, "objects", detached.blob.slice(0, 2), detached.blob.slice(2)));
  const corrupt = stageRepositories(backup, stage + "-corrupt");
  assert.equal(corrupt.status, "held");
  assert.ok(corrupt.holds.some((h) => h.reason.includes("fsck")));
  assert.ok(!existsSync(join(stage + "-corrupt", "work", "trial", ".git")));
  assert.ok(existsSync(join(stage + "-corrupt", "STOP")));
  writeFileSync(join(repo, "refs", "conductor", "partial", "trial"), "f".repeat(40) + "\n");
  const brokenRef = stageRepositories(backup, stage + "-ref");
  assert.equal(brokenRef.status, "held");
  assert.equal(brokenRef.repositories.length, 0);
});

test("a corrupt index is retained for inspection without installing a link", (t) => {
  const { backup, stage, admin } = fixture(t);
  const index = join(admin, "index");
  const bytes = readFileSync(index);
  bytes[bytes.length - 1] = bytes.at(-1)! ^ 1;
  writeFileSync(index, bytes);
  const report = stageRepositories(backup, stage);
  assert.ok(report.holds.some((h) => h.reason.includes("index checksum")));
  assert.deepEqual(readFileSync(join(stage, "indexes", "trial")), bytes);
  assert.ok(!existsSync(join(stage, "work", "trial", ".git")));
});

test("CLI requires explicit offline inputs and only stages on Linux", (t) => {
  const root = temporary(t);
  const backup = join(root, "backup");
  const stage = join(root, "new");
  mkdirSync(join(backup, "repos"), { recursive: true });
  mkdirSync(join(backup, "work"));
  const run = (...args: string[]) => spawnSync(process.execPath, [
    join(import.meta.dirname, "../src/linux-repositories.ts"), ...args,
  ], { cwd: root, windowsHide: true });
  assert.equal(run("--stage", stage).status, 1);
  assert.ok(!existsSync(stage));
  const result = run("--offline-backup", backup, "--stage", stage);
  if (process.platform === "linux") {
    assert.equal(result.status, 2); // Empty repos is a hold.
    assert.equal(statSync(stage).mode & 0o077, 0);
    assert.equal(statSync(join(stage, "STOP")).mode & 0o077, 0);
    assert.ok(!existsSync(join(stage, "supervisor-home.txt")));
  } else {
    assert.equal(result.status, 1);
    assert.match(result.stderr.toString(), /Linux required/);
    assert.ok(!existsSync(stage));
  }
});

test("rejects overlaps, linked directories and hardlinks before copying repository data", (t) => {
  const root = temporary(t);
  const backup = join(root, "backup");
  const work = join(backup, "work");
  const stage = join(root, "out");
  mkdirSync(join(backup, "repos"), { recursive: true });
  mkdirSync(work);
  assert.throws(() => stageRepositories(backup, join(backup, "stage")), /Overlapping/);
  assert.throws(() => stageRepositories(backup, join(work, "nested")), /same directory identity/);
  assert.deepEqual(readdirSync(work), []);
  const aliasName = backup.toUpperCase();
  if (existsSync(aliasName) && statSync(aliasName).ino === statSync(backup).ino) {
    assert.throws(() => stageRepositories(backup, join(aliasName, "stage")), /same directory identity/);
    assert.ok(!existsSync(join(backup, "stage")));
  }
  assert.throws(() => stageRepositories("relative", stage), /absolute/);
  const outside = join(root, "outside");
  mkdirSync(outside);
  const alias = join(work, "alias");
  symlinkSync(outside, alias, windows ? "junction" : "dir");
  assert.throws(() => stageRepositories(backup, join(alias, "stage")), /link/);
  assert.match(stageRepositories(backup, stage).holds[0]!.reason, /link/);
  assert.ok(!existsSync(join(stage, "repos")));
  rmSync(alias);
  writeFileSync(join(outside, "file"), "untouched");
  linkSync(join(outside, "file"), join(work, "file"));
  assert.match(stageRepositories(backup, stage + "-hard").holds[0]!.reason, /link/);
  assert.equal(readFileSync(join(outside, "file"), "utf8"), "untouched");
});
