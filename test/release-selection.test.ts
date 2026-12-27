import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { Queue } from "../src/state.ts";

test("release selection survives contention, moved main and interruption on both sides of replacement", async (t) => {
  // Windows runners can supply an 8.3 temp path that PowerShell expands.
  const root = mkdtempSync(
    join(realpathSync.native(tmpdir()), "release selection-"),
  );
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const env: NodeJS.ProcessEnv = {
    HOME: root,
    USERPROFILE: root,
    LOCALAPPDATA: root,
    APPDATA: root,
    TMP: root,
    TEMP: root,
    TMPDIR: root,
    GIT_CONFIG_GLOBAL: join(root, "gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_ALLOW_PROTOCOL: "file",
    GIT_TERMINAL_PROMPT: "0",
    GIT_AUTHOR_DATE: "2026-12-27T12:00:00Z",
    GIT_COMMITTER_DATE: "2026-12-27T12:00:00Z",
    POWERSHELL_TELEMETRY_OPTOUT: "1",
    POWERSHELL_UPDATECHECK: "Off",
  };
  for (const [key, value] of Object.entries(process.env))
    if (
      /^(path|pathext|systemroot|windir|comspec|programfiles|lang)$/i.test(key)
    )
      env[key] = value;
  const options = { cwd: root, env, windowsHide: true, timeout: 30000 };
  const probe = spawnSync("pwsh", ["-NoProfile", "-Version"], options);
  if (
    process.platform === "linux" &&
    probe.error &&
    "code" in probe.error &&
    probe.error.code === "ENOENT"
  )
    return t.skip("PowerShell is absent in the offline Linux worker");
  assert.ifError(probe.error);
  const git = (...args: string[]) =>
    execFileSync("git", args, { ...options, encoding: "utf8" }).trim();
  git("init", "-b", "main", "remote");
  const advance = (message: string) => {
    git(
      "-C",
      "remote",
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "--allow-empty",
      "-m",
      message,
    );
    return git("-C", "remote", "rev-parse", "HEAD");
  };
  const old = advance("old");
  git("clone", "--quiet", "--no-local", "remote", "source");
  const data = join(root, "data");
  mkdirSync(data);
  const database = join(data, "conductor.sqlite");
  const q = new Queue(database);
  q.db.exec(`INSERT INTO jobs(id,project,task,priority,status) VALUES
    ('waiting','fixture','{}',1,'queued'), ('busy','fixture','{}',2,'running'),
    ('done','fixture','{}',3,'complete');
    INSERT INTO integrations VALUES ('done','previous','digest','manual');`);
  q.db.close();
  const snapshot = () => {
    const db = new DatabaseSync(database, { readOnly: true });
    try {
      return ["jobs", "integrations"].map((table) =>
        db.prepare("SELECT * FROM " + table + " ORDER BY 1").all(),
      );
    } finally {
      db.close();
    }
  };
  const state = snapshot();
  const base = join(root, "selection");
  const owner = join(data, "supervisor-home.txt");
  const read = (path: string) => readFileSync(path, "utf8").trim();
  const log = (name: string) => read(join(root, name)).split(/\r?\n/);
  const selected = (commit: string) => {
    assert.equal(read(owner), base);
    const version = read(join(base, "current.txt"));
    assert.match(version, /^20261227-120000-[0-9a-f]{8}$/);
    const manifest = JSON.parse(
      read(join(base, "releases", version, "release.json")),
    );
    assert.equal(manifest.version, version);
    assert.equal(manifest.data, data);
    assert.equal(manifest.source.commit, commit);
    assert.ok(log("prepared").includes(version));
    assert.deepEqual(snapshot(), state);
    return version;
  };
  const args = [
    "-NoProfile",
    "-NonInteractive",
    "-File",
    join(import.meta.dirname, "release-selection.ps1"),
    "-Node",
    process.execPath,
  ];
  function run(failure?: RegExp, ...extra: string[]) {
    const result = spawnSync("pwsh", [...args, ...extra], {
      ...options,
      encoding: "utf8",
    });
    assert.ifError(result.error);
    const output = result.stdout + result.stderr;
    if (failure) {
      assert.notEqual(result.status, 0, output);
      assert.match(output, failure);
    } else assert.equal(result.status, 0, output);
    assert.deepEqual(snapshot(), state);
    return result.stdout.trim();
  }
  async function pause(
    point: "before" | "after",
    inspect: () => void,
    outcome: "interrupt" | "stale" | "select" = "interrupt",
  ) {
    const child = spawn("pwsh", [...args, "-PauseAt", point], options);
    const closed = once(child, "close");
    const lines = createInterface({ input: child.stdout });
    let error = "";
    child.stderr.on("data", (chunk) => (error += chunk));
    try {
      const first = await lines[Symbol.asyncIterator]().next();
      assert.equal(first.value, point, error);
      inspect();
      if (outcome !== "interrupt") {
        child.stdin.end("continue\n");
        const [code] = await closed;
        if (outcome === "select") assert.equal(code, 0, error);
        else {
          assert.notEqual(code, 0);
          assert.match(error, /current GitHub main/);
        }
      } else assert.ok(child.kill("SIGKILL"));
    } finally {
      if (!child.killed && !child.stdin.writableEnded) child.kill("SIGKILL");
      await closed;
    }
  }

  // A healthy SQLite file can still be inadmissible to the supervisor.
  const alias = join(root, "linked.sqlite");
  linkSync(database, alias);
  run(/regular file with a single link/);
  for (const path of [
    owner,
    join(base, "current.txt"),
    join(root, "prepared"),
    join(root, "started"),
  ])
    assert.ok(!existsSync(path), path);
  unlinkSync(alias);

  await pause(
    "before",
    () => {
      assert.ok(!readdirSync(data).includes("supervisor-home.txt"));
      run(/deploy\.lock/);
    },
    "select",
  );
  const previous = selected(old);
  const current = advance("current");
  const releases = join(base, "releases");
  const before = readdirSync(releases);
  run(/current GitHub main/);
  assert.deepEqual(readdirSync(releases), before);
  git("-C", "source", "pull", "--quiet", "--ff-only");
  run(/release-check\.ts/, "-FailValidation");
  assert.equal(selected(old), previous);
  const staged = run(undefined, "-StageOnly");
  assert.match(staged, /^20261227-120000-[0-9a-f]{8}$/);
  run(/No prior selection/, "-Rollback", staged);
  linkSync(database, alias);
  run(/regular file with a single link/, "-Rollback", previous);
  unlinkSync(alias);
  assert.deepEqual(log("prepared"), [previous]);
  assert.deepEqual(log("started"), [previous]);
  assert.equal(selected(old), previous);
  await pause(
    "before",
    () => {
      const pending = readdirSync(base).filter((name) => name.endsWith(".tmp"));
      assert.equal(pending.length, 1);
      assert.equal(read(join(base, pending[0]!)), log("prepared").at(-1));
      assert.equal(selected(old), previous);
      advance("moved during checks");
    },
    "stale",
  );
  assert.equal(selected(old), previous);
  assert.deepEqual(log("started"), [previous]);
  git("-C", "source", "pull", "--quiet", "--ff-only");
  const tip = git("-C", "source", "rev-parse", "HEAD");
  assert.notEqual(tip, current);
  await pause("before", () => assert.equal(selected(old), previous));
  assert.equal(selected(old), previous);
  await pause("after", () => {
    const winner = selected(tip);
    run(/deploy\.lock/, "-Rollback", previous);
    assert.equal(selected(tip), winner);
  });
  assert.equal(selected(tip), log("prepared").at(-1));
  assert.deepEqual(log("started"), [previous]);
  run(undefined, "-Rollback", previous);
  assert.equal(selected(old), previous);
  assert.deepEqual(log("started"), [previous, previous]);
  writeFileSync(join(base, "releases", staged, "release.json"), "damaged");
  run(/checksum mismatch/, "-Rollback", staged);
  assert.equal(selected(old), previous);
  assert.deepEqual(log("started"), [previous, previous]);
  writeFileSync(owner, root);
  run(/Unexpected supervisor installation/, "-Rollback", previous);
  assert.equal(read(owner), root);
  assert.deepEqual(log("started"), [previous, previous]);
});
