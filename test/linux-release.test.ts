import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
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
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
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
  verifyQueue,
} from "../src/linux-launch.ts";
import { checkRelease, releaseDrained } from "../src/release-check.ts";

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
  for (const name of ["linux-queue.ts", "linux-wal.ts"]) {
    const helper = join(base, "bootstrap", name);
    const trusted = readFileSync(helper);
    writeFileSync(helper, "other");
    assert.throws(() => bootstrapFiles(home, false), /Bootstrap changed/);
    writeFileSync(helper, trusted);
  }
  writeFileSync(join(base, "bootstrap/linux-launch.ts"), "other");
  assert.throws(() => bootstrapFiles(home, false), /Bootstrap changed/);
});

test("Linux initialization refuses a queue that appears after STOP creation", async (t) => {
  const { home, storage } = fixture(t);
  // Installation yields to load the queue implementation after pausing.
  const creating = installation(home, true);
  assert.ok(existsSync(join(storage, "STOP")));
  const queue = join(storage, "conductor.sqlite");
  writeFileSync(queue, "", { flag: "wx" });
  const before = storageSnapshot(storage);
  await assert.rejects(creating, { code: "EEXIST" });
  assert.deepEqual(storageSnapshot(storage), before);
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
const image = "sha256:" + "c".repeat(64);

async function installed(t: TestContext) {
  const paths = fixture(t);
  const { home, base, storage, owner } = paths;
  await installation(home, true);
  writeFileSync(owner, base);
  const log = join(home, "log");
  function release(version: string, body: string, scheduler = false) {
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
    const files: Record<string, string> = { "supervisor.ts": code };
    if (scheduler) {
      // Exercise the installed IPC relay with a synthetic scheduler and
      // minimal child environment. Host filtering is covered in linux-host.
      files["policy.ts"] =
        'export const sanitizedEnv = () => ({ PATH: "/usr/bin:/bin", HOME: ' +
        JSON.stringify(home) +
        " });";
      files["scheduler.ts"] = code;
      for (const name of ["supervisor.ts", "writer.ts", "queue-file.ts"])
        files[name] = readFileSync(
          join(import.meta.dirname, "../src", name),
          "utf8",
        );
    }
    const hashes: Record<string, string> = { "release.json": sha(manifest) };
    const probe = join("test", "probe.test.ts");
    mkdirSync(join(folder, "test"));
    writeFileSync(join(folder, probe), "");
    hashes[probe] = sha("");
    for (const [name, source] of Object.entries(files)) {
      writeFileSync(join(folder, "src", name), source);
      hashes[join("src", name)] = sha(source);
    }
    const inventory = JSON.stringify(hashes);
    writeFileSync(join(folder, "inventory.json"), inventory);
    const receipt = join(base, "selected-" + version + ".json");
    writeFileSync(
      receipt,
      JSON.stringify({
        version,
        commit,
        tools: "b".repeat(40),
        image,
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

// Exercise the real IPC relay on Linux. Elsewhere simulate that relay
// directly, without changing how the Windows supervisor detaches.
for (const failure of ["rejected receipt", "failed replacement", "stop"]) {
  test(`Linux bootstrap drains surviving work after a ${failure}`, async (t) => {
    const { home, pointer, release, log } = await installed(t);
    const rejected = failure === "rejected receipt";
    const stopping = failure === "stop";
    const { receipt } = release(
      next,
      stopping ? "setTimeout(() => {}, 15000);" : "process.exitCode = 7;",
    );
    if (rejected) writeFileSync(receipt, "{}");

    // Hold prior work until the bootstrap has reached its final wait.
    // Neither validation nor launching the replacement may need that exit.
    const finish = join(home, "finish");
    t.mock.method(console, "error", (message: string) => {
      assert.match(message, /supervisors to drain/);
      writeFileSync(finish, "");
    });
    release(
      first,
      `import {existsSync} from "node:fs";
       import {setTimeout as delay} from "node:timers/promises";
       writeFileSync(${JSON.stringify(pointer)}, "${next}");
       process.send("released");
       for (let i = 0; i < 500; i++) {
         if (existsSync(${JSON.stringify(finish)})) {
           appendFileSync(${JSON.stringify(log)}, "drained");
           break;
         }
         await delay(20);
       }`,
      process.platform === "linux",
    );
    writeFileSync(pointer, first);
    const before = process.listeners("SIGTERM");
    const result = supervise(home);
    if (rejected) {
      await assert.rejects(result, /Invalid isolated selection receipt/);
    } else if (stopping) {
      const stop = process
        .listeners("SIGTERM")
        .find((listener) => !before.includes(listener));
      assert.ok(stop);
      for (let i = 0; i < 500; i++) {
        if (existsSync(log) && readFileSync(log, "utf8") === first + next)
          break;
        await delay(20);
      }
      // Invoke only this fixture's handler, never signal the test runner.
      stop.call(process, "SIGTERM");
      await result;
    } else {
      assert.equal(await result, 7);
    }
    assert.deepEqual(process.listeners("SIGTERM"), before);
    assert.equal(
      readFileSync(log, "utf8"),
      first + (rejected ? "" : next) + "drained",
    );
  });
}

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

function storageSnapshot(storage: string) {
  return readdirSync(storage)
    .sort()
    .map((name) => [
      name,
      createHash("sha256").update(readFileSync(join(storage, name))).digest("hex"),
    ]);
}

test("Linux refuses damaged and unrelated queues without starting a supervisor or changing state", async (t) => {
  const { home, storage, pointer, log, release, queue } = await installed(t);
  release(first, "");
  writeFileSync(pointer, first);
  const valid = readFileSync(queue);
  async function refused() {
    const before = storageSnapshot(storage);
    await assert.rejects(installation(home, true));
    await assert.rejects(installation(home, false));
    await assert.rejects(supervise(home));
    assert.ok(!existsSync(log));
    assert.deepEqual(storageSnapshot(storage), before);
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

test("Linux rejects a stale project pause index before changing state or launching", async (t) => {
  const { home, storage, pointer, log, release, queue } = await installed(t);
  release(first, "");
  writeFileSync(pointer, first);
  const db = new DatabaseSync(queue);
  const index = "sqlite_autoindex_paused_projects_1";
  let page;
  try {
    db.exec("INSERT INTO paused_projects VALUES ('tactus')");
    const size = Number(db.prepare("PRAGMA page_size").get()!.page_size);
    const root = db
      .prepare("SELECT rootpage FROM sqlite_schema WHERE name=?")
      .get(index)!.rootpage;
    page = { offset: (Number(root) - 1) * size, size };
  } finally {
    db.close();
  }
  // Change only the index key. Keep the record length and entry count intact.
  const damaged = readFileSync(queue);
  const bytes = damaged.subarray(page.offset, page.offset + page.size);
  const key = bytes.indexOf("tactus");
  assert.ok(key >= 0);
  bytes.write("cactus", key);
  writeFileSync(queue, damaged);
  const before = storageSnapshot(storage);
  const probe = new DatabaseSync(pathToFileURL(queue).href + "?immutable=1", {
    readOnly: true,
  });
  try {
    assert.equal(probe.prepare("PRAGMA quick_check").get()?.quick_check, "ok");
    assert.equal(
      probe
        .prepare("SELECT project FROM paused_projects NOT INDEXED")
        .get()?.project,
      "tactus",
    );
    assert.equal(
      probe
        .prepare(
          `SELECT 1 FROM paused_projects INDEXED BY ${index} WHERE project='tactus'`,
        )
        .get(),
      undefined,
    );
  } finally {
    probe.close();
  }
  for (const attempt of [
    () => installation(home, true),
    () => installation(home, false),
    () => supervise(home),
  ]) {
    await assert.rejects(attempt(), /Queue integrity failed/);
    assert.ok(!existsSync(log));
    assert.deepEqual(storageSnapshot(storage), before);
    assert.equal(readFileSync(pointer, "utf8"), first);
  }
});

test("Linux checks every persistent object created on a fresh queue and accepts optional tables", async (t) => {
  const { home, storage } = fixture(t);
  await installation(home, true);
  const queue = join(storage, "conductor.sqlite");
  const fresh = new DatabaseSync(queue);
  let objects;
  try {
    objects = fresh
      .prepare(
        "SELECT type,name FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' AND sql IS NOT NULL",
      )
      .all();
  } finally {
    fresh.close();
  }
  const valid = readFileSync(queue);
  for (const { type, name } of objects) {
    const db = new DatabaseSync(queue);
    try {
      db.exec(`DROP ${type} "${name}"`);
    } finally {
      db.close();
    }
    assert.throws(() => verifyQueue(storage), Error, String(name));
    writeFileSync(queue, valid);
  }
  const extended = new DatabaseSync(queue);
  try {
    extended.exec("CREATE TABLE optional_notes(id TEXT PRIMARY KEY)");
  } finally {
    extended.close();
  }
  await installation(home, false);
});

test("Linux refuses changed positional writes and keys without recreating outcome history", async (t) => {
  const { home, storage, pointer, queue, release, log } = await installed(t);
  release(first, "");
  writeFileSync(pointer, first);
  const valid = readFileSync(queue);
  for (const change of [
    "DROP TABLE controls; CREATE TABLE controls(value TEXT,name TEXT PRIMARY KEY)",
    "DROP TABLE controls; CREATE TABLE controls(name TEXT,value TEXT)",
    "ALTER TABLE controls ADD COLUMN extra TEXT",
    "CREATE UNIQUE INDEX extra_key ON controls(value)",
    "DROP INDEX current_alert; CREATE UNIQUE INDEX current_alert ON inbox_alerts(item) WHERE current=0",
    "DROP INDEX merge_entry_pr; CREATE UNIQUE INDEX merge_entry_pr ON merge_entries(project)",
    "ALTER TABLE outcome_events_v1 RENAME TO saved_events",
    "ALTER TABLE outcome_bindings_v1 RENAME COLUMN attempt TO obsolete",
    "DROP TABLE outcome_capacity_v1; CREATE TABLE outcome_capacity_v1(job TEXT)",
  ]) {
    const db = new DatabaseSync(queue);
    try {
      db.exec(`INSERT INTO outcome_events_v1(project,stream,sequence,id)
        VALUES ('project','stream',1,'event'); ${change}`);
    } finally {
      db.close();
    }
    const before = readFileSync(queue);
    const files = readdirSync(storage);
    await assert.rejects(installation(home, true), /queue (schema|index)/);
    await assert.rejects(installation(home, false), /queue (schema|index)/);
    await assert.rejects(supervise(home), /queue (schema|index)/);
    assert.ok(!existsSync(log), change);
    assert.deepEqual(readdirSync(storage), files);
    assert.deepEqual(readFileSync(queue), before);
    writeFileSync(queue, valid);
  }
});

test("Linux rejects a damaged WAL before launch even when SQLite recovers a healthy prefix", async (t) => {
  const { home, storage, queue, pointer, log, release } = await installed(t);
  release(first, "");
  writeFileSync(pointer, first);
  const generator = join(home, "generator.sqlite");
  copyFileSync(queue, generator);
  const writer = new DatabaseSync(generator);
  let firstFrame;
  try {
    writer.exec(`PRAGMA wal_autocheckpoint=0;
      INSERT INTO controls VALUES ('prior','ok')`);
    firstFrame = readFileSync(generator + "-wal").length;
    writer.exec(`BEGIN;
      INSERT INTO paused_projects VALUES ('tactus');
      INSERT INTO controls VALUES ('project-receipt:p','paused');
      COMMIT;
      INSERT INTO controls VALUES ('later','ok')`);
    for (const suffix of ["", "-wal"])
      copyFileSync(generator + suffix, queue + suffix);
  } finally {
    writer.close();
  }
  const wal = readFileSync(queue + "-wal");
  const stride = 24 + wal.readUInt32BE(8);
  assert.equal(wal.readUInt32BE(firstFrame + 4), 0);
  assert.ok(wal.readUInt32BE(wal.length - stride + 4) > 0);
  // Damage a page, leaving its salt and all subsequent commit markers intact.
  const damaged = Buffer.from(wal);
  damaged.writeUInt8(damaged.readUInt8(firstFrame + 24) ^ 1, firstFrame + 24);
  const probe = join(home, "probe.sqlite");
  copyFileSync(queue, probe);
  writeFileSync(probe + "-wal", damaged);
  const db = new DatabaseSync(probe);
  try {
    assert.equal(
      db.prepare("PRAGMA integrity_check").get()?.integrity_check,
      "ok",
    );
    assert.equal(db.prepare("SELECT name FROM controls").get()?.name, "prior");
    assert.equal(db.prepare("SELECT 1 FROM paused_projects").get(), undefined);
    assert.equal(
      db.prepare("SELECT 1 FROM controls WHERE name='project-receipt:p'").get(),
      undefined,
    );
  } finally {
    db.close();
  }
  const salt = Buffer.from(wal);
  salt.writeUInt8(salt.readUInt8(firstFrame + 8) ^ 1, firstFrame + 8);
  for (const bytes of [damaged, salt, wal.subarray(0, -1)]) {
    writeFileSync(queue + "-wal", bytes);
    const before = storageSnapshot(storage);
    await assert.rejects(installation(home, true), /WAL/);
    await assert.rejects(installation(home, false), /WAL/);
    await assert.rejects(supervise(home), /WAL/);
    assert.ok(!existsSync(log));
    assert.deepEqual(storageSnapshot(storage), before);
    assert.equal(readFileSync(pointer, "utf8"), first);
  }
  writeFileSync(queue + "-wal", wal);
  const valid = storageSnapshot(storage);
  verifyQueue(storage);
  assert.deepEqual(storageSnapshot(storage), valid);
});

test("Linux verifies a running queue across WAL reuse without touching its sidecars", async (t) => {
  const { storage, queue } = await installed(t);
  const db = new DatabaseSync(queue);
  try {
    db.exec(`PRAGMA wal_autocheckpoint=0;
      INSERT INTO paused_projects VALUES ('tactus');
      INSERT INTO controls VALUES ('project-receipt:p','paused')`);
    const original = readFileSync(queue + "-wal");
    assert.equal(db.prepare("PRAGMA wal_checkpoint(RESTART)").get()?.busy, 0);
    db.exec("UPDATE controls SET value='held'");
    const reused = readFileSync(queue + "-wal");
    assert.equal(reused.length, original.length);
    assert.notDeepEqual(reused.subarray(16, 24), original.subarray(16, 24));
    const stride = 24 + reused.readUInt32BE(8);
    assert.deepEqual(reused.subarray(-stride), original.subarray(-stride));
    const before = storageSnapshot(storage);
    verifyQueue(storage);
    assert.deepEqual(storageSnapshot(storage), before);
    db.exec("UPDATE controls SET value='updated'");
    assert.equal(db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get()?.busy, 0);
    verifyQueue(storage);
    db.exec("UPDATE controls SET value='fresh'");
    verifyQueue(storage);
  } finally {
    db.close();
  }
});

test("Linux guest validation and drain preserve evidence of a missing WAL commit", async (t) => {
  const { home, storage, queue, pointer, release } = await installed(t);
  const { folder } = release(first, "");
  writeFileSync(pointer, first);
  const generator = join(home, "generator.sqlite");
  copyFileSync(queue, generator);
  const writer = new DatabaseSync(generator);
  let boundary: number;
  try {
    writer.exec(`PRAGMA wal_autocheckpoint=0;
      INSERT INTO controls VALUES ('prior','ok')`);
    boundary = readFileSync(generator + "-wal").length;
    writer.exec(`INSERT INTO jobs(id,project,task,priority,status)
      VALUES ('busy','fixture','{}',1,'verifying')`);
    for (const suffix of ["", "-wal", "-shm"])
      copyFileSync(generator + suffix, queue + suffix);
  } finally {
    writer.close();
  }
  const wal = readFileSync(queue + "-wal");
  const stride = 24 + wal.readUInt32BE(8);
  assert.ok(wal.readUInt32BE(boundary - stride + 4) > 0);
  const shm = readFileSync(queue + "-shm");
  assert.equal(32 + shm.readUInt32LE(16) * stride, wal.length);
  assert.ok(boundary < wal.length);
  const validate = (guest: () => void) =>
    checkRelease(folder, first, storage, image, guest, verifyQueue);
  const drain = () => releaseDrained(storage, verifyQueue);
  const before = storageSnapshot(storage);
  assert.equal(selectedFolder(home), folder);
  validate(() => {});
  assert.throws(drain, /Active jobs/);
  assert.deepEqual(storageSnapshot(storage), before);

  // The prefix has a clean commit and no active job. Only the original
  // index still records the missing transaction after guest validation.
  assert.throws(
    () => validate(() => truncateSync(queue + "-wal", boundary)),
    /WAL/,
  );
  const unchanged = () => {
    assert.deepEqual(readFileSync(queue + "-wal"), wal.subarray(0, boundary));
    assert.deepEqual(readFileSync(queue + "-shm"), shm);
  };
  unchanged();
  for (const check of [drain, () => selectedFolder(home)]) {
    assert.throws(check, /WAL/);
    unchanged();
  }
  if (process.platform === "linux") {
    assert.throws(() => releaseDrained(storage), /WAL/);
    assert.throws(
      () => checkRelease(folder, first, storage, image, () => {}),
      /WAL/,
    );
    unchanged();
  }
  rmSync(join(storage, "STOP"));
  assert.throws(drain, /STOP/);
  unchanged();
});

test("Generic release checks accept a minimal jobs table while Linux selection requires the installed schema", async (t) => {
  const { storage, queue, release } = await installed(t);
  const { folder } = release(first, "");
  rmSync(queue);
  const db = new DatabaseSync(queue);
  try {
    db.exec(
      "CREATE TABLE jobs(status TEXT); INSERT INTO jobs VALUES ('queued')",
    );
  } finally {
    db.close();
  }
  releaseDrained(storage);
  checkRelease(folder, first, storage, image, () => {});
  assert.throws(() => releaseDrained(storage, verifyQueue), /queue schema/);
  assert.throws(
    () => checkRelease(folder, first, storage, image, () => {}, verifyQueue),
    /queue schema/,
  );
  if (process.platform === "linux") {
    const result = spawnSync(
      process.execPath,
      [
        join(import.meta.dirname, "../src/release-check.ts"),
        "--drained",
        storage,
      ],
      { encoding: "utf8" },
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /queue schema/);
  }
});

test(
  "Linux drain requires STOP before and after private verification",
  { skip: process.platform !== "linux" },
  async (t) => {
    const { storage } = await installed(t);
    const pause = join(storage, "STOP");
    assert.throws(
      () =>
        releaseDrained(storage, (path, check) => {
          verifyQueue(path, check);
          renameSync(pause, pause + ".old");
          writeFileSync(pause, "");
        }),
      /STOP changed/,
    );
  },
);

test("Linux verification preserves a live SQLite writer lock", async (t) => {
  const { storage, queue, release } = await installed(t);
  const { folder } = release(first, "");
  const db = new DatabaseSync(queue);
  try {
    db.exec("INSERT INTO controls VALUES ('p','paused')");
    for (const mode of ["WAL", "DELETE"]) {
      db.exec(`PRAGMA journal_mode=${mode}; BEGIN IMMEDIATE`);
      if (mode === "WAL") db.exec("UPDATE controls SET value='pending'");
      else assert.ok(!existsSync(queue + "-wal"));
      verifyQueue(storage);
      releaseDrained(storage, verifyQueue);
      checkRelease(folder, first, storage, image, () => {}, verifyQueue);
      // Closing either SHM or the database can drop POSIX locks. Probe
      // from another process without reading any queue files in this one.
      const contender = spawnSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `import {DatabaseSync} from "node:sqlite";
         const db = new DatabaseSync(process.argv[1]);
         try { db.exec("BEGIN IMMEDIATE"); }
         catch (error) { console.log(error.errcode); }
         finally { db.close(); }`,
          queue,
        ],
        { windowsHide: true, encoding: "utf8" },
      );
      assert.equal(contender.status, 0, contender.stderr);
      assert.equal(contender.stdout.trim(), "5"); // SQLITE_BUSY
      db.exec("COMMIT");
    }
  } finally {
    db.close();
  }
});

test("Linux distinguishes old WAL generations from a damaged final commit or a stale index", async (t) => {
  const { home, storage, queue } = await installed(t);
  const file = join(home, "generator.sqlite");
  copyFileSync(queue, file);
  const db = new DatabaseSync(file);
  try {
    db.exec(`PRAGMA wal_autocheckpoint=0;
      INSERT INTO controls VALUES ('p','one');
      INSERT INTO paused_projects VALUES ('tactus');
      INSERT INTO paused_projects VALUES ('other');
      PRAGMA wal_checkpoint(RESTART);
      UPDATE controls SET value='two';
      UPDATE controls SET value='three';
      UPDATE controls SET value='four';
      PRAGMA wal_checkpoint(RESTART);
      UPDATE controls SET value='five';
      UPDATE controls SET value='six'`);
    for (const suffix of ["", "-wal", "-shm"])
      copyFileSync(file + suffix, queue + suffix);
  } finally {
    db.close();
  }
  const wal = readFileSync(queue + "-wal");
  const stride = 24 + wal.readUInt32BE(8);
  const second = 32 + stride;
  const third = second + stride;
  const salt = (offset: number) => wal.subarray(offset + 8, offset + 16);
  assert.deepEqual(salt(second), wal.subarray(16, 24));
  assert.notDeepEqual(salt(second), salt(third));
  assert.notDeepEqual(salt(third), salt(third + stride));
  verifyQueue(storage);
  // The first frame is a complete transaction. Only SHM discloses the
  // missing second transaction after a cut exactly at that boundary.
  writeFileSync(queue + "-wal", wal.subarray(0, second));
  assert.throws(() => verifyQueue(storage), /WAL/);
  rmSync(queue + "-shm");
  writeFileSync(queue + "-wal", wal);
  verifyQueue(storage);
  // The final current commit still continues the checksum chain even
  // when both salts are replaced by those of the genuine older tail.
  salt(third).copy(wal, second + 8);
  writeFileSync(queue + "-wal", wal);
  assert.throws(() => verifyQueue(storage), /WAL/);
});

test("Linux rejects a queue foreign key violation before launch", async (t) => {
  const { home, storage, queue, pointer, log, release } = await installed(t);
  release(first, "");
  writeFileSync(pointer, first);
  const db = new DatabaseSync(queue);
  try {
    db.exec(
      "PRAGMA foreign_keys=OFF; INSERT INTO native_routes VALUES ('missing',1)",
    );
  } finally {
    db.close();
  }
  const before = storageSnapshot(storage);
  await assert.rejects(supervise(home), /foreign key/);
  assert.ok(!existsSync(log));
  assert.deepEqual(storageSnapshot(storage), before);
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
    await assert.rejects(supervise(home), /queue schema: controls/);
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
