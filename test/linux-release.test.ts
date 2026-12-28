import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import {
  bootstrapFiles,
  checkUnit,
  installation,
} from "../src/linux-install.ts";
import {
  linuxPaths,
  selectedFolder,
  supervise,
  verifiedRelease,
} from "../src/linux-launch.ts";
import { releaseDrained } from "../src/release-check.ts";

function fixture(t: TestContext) {
  const parent =
    process.platform === "linux" && tmpdir().split("/").includes("node_modules")
      ? "/tmp"
      : tmpdir();
  const home = mkdtempSync(join(realpathSync.native(parent), "linux-release-"));
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 3 }));
  const { base, storage, unit } = linuxPaths(home);
  mkdirSync(base, { recursive: true, mode: 0o700 });
  return {
    home,
    base,
    storage,
    unit,
    owner: join(storage, "supervisor-home.txt"),
    pointer: join(base, "current.txt"),
  };
}

test("Linux install leaves fresh state paused and refuses changed bindings and bootstrap files", async (t) => {
  const { home, base, storage, unit, owner, pointer } = fixture(t);
  await installation(home, true);
  releaseDrained(storage);
  assert.ok(!existsSync(owner) && !existsSync(pointer));
  assert.ok(!existsSync(join(base, "release-approval.txt")));
  const db = join(storage, "conductor.sqlite");
  const before = readFileSync(db);
  writeFileSync(join(storage, "STOP"), "keep");
  await installation(home, true);
  assert.deepEqual(readFileSync(db), before);
  assert.equal(readFileSync(join(storage, "STOP"), "utf8"), "keep");
  writeFileSync(owner, home);
  await assert.rejects(installation(home, false), /supervisor installation/);
  writeFileSync(owner, base);
  await installation(home, false);
  bootstrapFiles(home, true);
  bootstrapFiles(home, false);
  const trusted = readFileSync(unit, "utf8");
  assert.match(
    trusted,
    /ExecStart=\/usr\/bin\/node %h\/\.local\/share\/Conductor\/bootstrap\/linux-launch\.ts/,
  );
  assert.match(trusted, /UMask=0077/);
  writeFileSync(unit, "other");
  assert.throws(() => bootstrapFiles(home, true), /Bootstrap changed/);
  writeFileSync(unit, trusted);
  writeFileSync(join(base, "bootstrap/linux-launch.ts"), "other");
  assert.throws(() => bootstrapFiles(home, false), /Bootstrap changed/);
});

test("Linux selection requires the loaded, enabled, unmodified user service and action", (t) => {
  const { home, base, unit } = fixture(t);
  const action = join(base, "bootstrap", "linux-launch.ts");
  const props = [
    "Id=conductor.service",
    "LoadState=loaded",
    "UnitFileState=enabled",
    "FragmentPath=" + unit,
    "DropInPaths=",
    "NeedDaemonReload=no",
    "WorkingDirectory=" + base,
    `ExecStart={ path=/usr/bin/node ; argv[]=/usr/bin/node ${action} ; ignore_errors=no ; pid=0 }`,
    "ActiveState=inactive",
    "SubState=dead",
  ].join("\n");
  checkUnit(home, props);
  checkUnit(
    home,
    props.replace("inactive", "active").replace("dead", "running"),
  );
  for (const bad of [
    props.replace(unit, "/etc/other"),
    props.replace("DropInPaths=", "DropInPaths=override.conf"),
    props.replace("Reload=no", "Reload=yes"),
    props.replace("enabled", "disabled"),
    props.replace(action, action + " --unsafe"),
    props.replace("inactive", "failed"),
    props + "\nId=conductor.service",
  ])
    assert.throws(() => checkUnit(home, bad));
});

const sha = (input: string) =>
  createHash("sha256").update(input).digest("hex").toUpperCase();

const first = "20261227-010101-aaaaaaaa";
const next = "20261227-010101-bbbbbbbb";

async function installed(t: TestContext) {
  const paths = fixture(t);
  const { home, base, storage, owner } = paths;
  await installation(home, true);
  writeFileSync(owner, base);
  const log = join(home, "log");
  function release(version: string, body: string) {
    const folder = join(base, "releases", version);
    mkdirSync(join(folder, "src"), { recursive: true });
    const commit = "a".repeat(40);
    const manifest = JSON.stringify({
      version,
      data: storage,
      source: { commit, dirty: false },
      selection: "isolated",
    });
    const code = `import {appendFileSync, writeFileSync} from "node:fs";
      appendFileSync(${JSON.stringify(log)}, "${version}");\n${body}`;
    writeFileSync(join(folder, "release.json"), manifest);
    writeFileSync(join(folder, "src/supervisor.ts"), code);
    const inventory = JSON.stringify({
      "release.json": sha(manifest),
      [join("src", "supervisor.ts")]: sha(code),
    });
    writeFileSync(join(folder, "inventory.json"), inventory);
    const receipt = join(base, "selected-" + version + ".json");
    writeFileSync(
      receipt,
      JSON.stringify({
        version,
        commit,
        tools: "b".repeat(40),
        image: "sha256:" + "c".repeat(64),
        checks: "1/2",
        inventory: sha(inventory),
      }),
    );
    return { folder, receipt };
  }
  return { ...paths, log, release, queue: join(storage, "conductor.sqlite") };
}

test("Linux bootstrap verifies the selected receipt and follows a supervisor handoff", async (t) => {
  const { home, base, owner, pointer, log, release, queue } = await installed(t);
  release(first, `writeFileSync(${JSON.stringify(pointer)}, "${next}");`);
  const { folder, receipt } = release(next, "process.exitCode = 7;");
  writeFileSync(pointer, "../other");
  assert.throws(() => selectedFolder(home), /pointer/);
  writeFileSync(pointer, first);
  assert.equal(await supervise(home), 7);
  assert.equal(readFileSync(log, "utf8"), first + next);
  const pending = join(base, "pending-" + next + ".json");
  renameSync(receipt, pending);
  assert.equal(selectedFolder(home), folder);
  renameSync(queue, queue + ".saved");
  assert.throws(() => selectedFolder(home), /ENOENT/);
  renameSync(queue + ".saved", queue);
  writeFileSync(owner, home);
  assert.throws(() => selectedFolder(home), /binding/);
  writeFileSync(owner, base);
  writeFileSync(receipt, "{}");
  assert.throws(() => selectedFolder(home), /Ambiguous/);
  rmSync(receipt);
  const extra = join(folder, "extra");
  writeFileSync(extra, "");
  assert.throws(() => selectedFolder(home), /Unlisted/);
  rmSync(extra);
  const inventory = join(folder, "inventory.json");
  writeFileSync(inventory, readFileSync(inventory, "utf8") + " ");
  assert.throws(() => selectedFolder(home), /Inventory differs/);
  linkSync(pointer, join(home, "alias"));
  assert.throws(() => selectedFolder(home), /Unsafe control/);
});

test("Linux rollback refuses duplicate, hardlinked and unselected pending receipts", async (t) => {
  const { base, storage, pointer, release } = await installed(t);
  const { receipt } = release(first, "");
  release(next, "");
  writeFileSync(pointer, next);
  const pending = join(base, `pending-${first}.json`);
  const rollback = () => verifiedRelease(base, storage, first);
  writeFileSync(pending, readFileSync(receipt));
  assert.throws(rollback, /Ambiguous/);
  rmSync(pending);
  const alias = receipt + ".alias";
  linkSync(receipt, alias);
  assert.throws(rollback, /Unsafe control/);
  rmSync(alias);
  renameSync(receipt, pending);
  assert.throws(rollback, /No prior selection/);
  assert.equal(readFileSync(pointer, "utf8"), next);
});

test(
  "Linux rollback refuses symlinked receipts and dangling duplicates",
  { skip: process.platform !== "linux" },
  async (t) => {
    const { base, storage, pointer, release } = await installed(t);
    const { receipt } = release(first, "");
    release(next, "");
    writeFileSync(pointer, next);
    const rollback = () => verifiedRelease(base, storage, first);
    const saved = receipt + ".saved";
    renameSync(receipt, saved);
    symlinkSync(saved, receipt);
    assert.throws(rollback, /Unsafe control/);
    rmSync(receipt);
    renameSync(saved, receipt);
    symlinkSync("missing", join(base, `pending-${first}.json`));
    assert.throws(rollback, /Ambiguous/);
    assert.equal(readFileSync(pointer, "utf8"), next);
  },
);

test("Linux refuses damaged and unrelated queues without starting a supervisor or changing state", async (t) => {
  const { home, storage, pointer, log, release, queue } = await installed(t);
  release(first, "");
  writeFileSync(pointer, first);
  const valid = readFileSync(queue);
  const snapshot = () =>
    readdirSync(storage)
      .sort()
      .map((name) => [name, readFileSync(join(storage, name))]);
  async function refused() {
    const before = snapshot();
    await assert.rejects(installation(home, true));
    await assert.rejects(installation(home, false));
    await assert.rejects(supervise(home));
    assert.ok(!existsSync(log));
    assert.deepEqual(snapshot(), before);
    assert.equal(readFileSync(pointer, "utf8"), first);
  }
  for (const size of [0, 100, 4096, valid.length - 1]) {
    writeFileSync(queue, valid.subarray(0, size));
    await refused();
  }
  writeFileSync(queue, "");
  const unrelated = new DatabaseSync(queue);
  try {
    unrelated.exec(
      "CREATE TABLE jobs(status TEXT); INSERT INTO jobs VALUES ('queued')",
    );
  } finally {
    unrelated.close();
  }
  await refused();
  writeFileSync(queue, valid);
  const paused = new DatabaseSync(queue);
  try {
    paused.exec("INSERT INTO paused_projects VALUES ('tactus'); ALTER TABLE paused_projects RENAME TO old_pauses");
  } finally {
    paused.close();
  }
  await refused();
  writeFileSync(queue, valid);
  assert.equal(await supervise(home), 0);
  assert.equal(readFileSync(log, "utf8"), first);
});

test("Linux startup sees committed schema changes in an active WAL", async (t) => {
  const { home, pointer, log, release, queue } = await installed(t);
  release(first, "");
  writeFileSync(pointer, first);
  const db = new DatabaseSync(queue);
  try {
    const main = readFileSync(queue);
    db.exec("ALTER TABLE controls RENAME COLUMN value TO obsolete");
    const wal = readFileSync(queue + "-wal");
    await assert.rejects(supervise(home), /no such column: value/);
    assert.ok(!existsSync(log));
    assert.deepEqual(readFileSync(queue), main);
    assert.deepEqual(readFileSync(queue + "-wal"), wal);
  } finally {
    db.close();
  }
});

test("Linux selection and rollback use real approval, lock, queue, receipts and bootstrap checks", async (t) => {
  const { home, base, storage, owner, pointer } = fixture(t);
  await installation(home, true);
  writeFileSync(join(home, "disposable"), "");
  const result = spawnSync(
    "pwsh",
    [
      "-NoProfile",
      "-NonInteractive",
      "-File",
      join(import.meta.dirname, "linux-release.ps1"),
      "-FixtureNode",
      process.execPath,
    ],
    {
      cwd: home,
      windowsHide: true,
      encoding: "utf8",
      timeout: 60000,
      env: {
        PATH: process.env.PATH,
        PATHEXT: process.env.PATHEXT,
        ComSpec: process.env.ComSpec,
        WINDIR: process.env.WINDIR,
        SystemRoot: process.env.SystemRoot,
        HOME: home,
        USERPROFILE: home,
        APPDATA: home,
        LOCALAPPDATA: home,
        TMP: home,
        TEMP: home,
        TMPDIR: home,
        POWERSHELL_TELEMETRY_OPTOUT: "1",
        POWERSHELL_UPDATECHECK: "Off",
      },
    },
  );
  if (
    process.platform === "linux" &&
    result.error &&
    "code" in result.error &&
    result.error.code === "ENOENT"
  )
    return t.skip("PowerShell unavailable in offline worker");
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const selected = readFileSync(pointer, "utf8").trim();
  assert.equal(readFileSync(owner, "utf8"), base);
  assert.equal(selectedFolder(home), join(base, "releases", selected));
  releaseDrained(storage);
});
