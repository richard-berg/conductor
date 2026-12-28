import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  appendFileSync, copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync,
  readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { importState, validateState } from "../src/linux-state.ts";

const file = "conductor.sqlite";
const report = "linux-state.json";
const schema = `
  CREATE TABLE jobs(id TEXT PRIMARY KEY,status TEXT,task TEXT);
  CREATE TABLE deliveries(root TEXT PRIMARY KEY,job TEXT REFERENCES jobs(id),stage TEXT);
  CREATE TABLE controls(name TEXT PRIMARY KEY,value TEXT);
  CREATE TABLE paused_projects(project TEXT PRIMARY KEY);
  CREATE TABLE product_requests_v1(key TEXT PRIMARY KEY,receipt TEXT,surface TEXT);
  CREATE TABLE new_work(id TEXT PRIMARY KEY,pending INTEGER,payload TEXT);
  CREATE TABLE merge_entries(job TEXT PRIMARY KEY,payload TEXT);
  CREATE UNIQUE INDEX merge_entry_pr ON merge_entries(json_extract(payload,'$.pr'));
  CREATE VIEW pending_notices AS SELECT * FROM jobs WHERE status = 'held';
  CREATE TABLE pulses(id TEXT PRIMARY KEY, at INTEGER, phase TEXT, pid INTEGER);
  CREATE TABLE profile_homes(lane TEXT PRIMARY KEY, home TEXT);
  INSERT INTO profile_homes VALUES ('example','C:\\example');
  CREATE TABLE events(time INTEGER,detail BLOB);
  INSERT INTO jobs VALUES ('a','held','{}'),('b','ready','{}');
  INSERT INTO deliveries VALUES ('a','a','held'), ('b','b','publishing');
  INSERT INTO controls VALUES ('assignment-pending:a','r'),('ambiguous:a','yes'),
    ('freeze:a','yes'),('project-receipt:p','{}'),('assignment-receipt:r','{}'),
    ('reverify-receipt:q','{"state":"recorded"}'),('assignment-pause:a','yes');
  INSERT INTO paused_projects VALUES ('example');
  INSERT INTO product_requests_v1 VALUES ('p','{}','cli');
  INSERT INTO new_work VALUES ('n',1,'{"state":"starting"}');
  INSERT INTO merge_entries VALUES ('b','{"state":"unknown"}');
  INSERT INTO events VALUES (9223372036854775807,x'0012ff');
`;

function setup(t: TestContext, wal: boolean | "RESTART" | "TRUNCATE" = false) {
  const base = mkdtempSync(join(import.meta.dirname, ".linux-state-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const source = join(base, "source");
  const stage = join(base, "stage");
  mkdirSync(source);
  writeFileSync(join(source, "STOP"), "paused");
  const path = join(source, file);
  const db = new DatabaseSync(wal ? join(base, "generator.sqlite") : path);
  try {
    if (wal) db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0");
    db.exec(schema);
    if (wal) {
      if (typeof wal === "string") {
        const checkpoint = db.prepare(`PRAGMA wal_checkpoint(${wal})`).get();
        assert.equal(checkpoint?.busy, 0);
      }
      db.exec("INSERT INTO controls VALUES ('wal-only','committed')");
      for (const suffix of ["", "-wal"])
        copyFileSync(join(base, "generator.sqlite" + suffix), path + suffix);
    }
  } finally {
    db.close();
  }
  const sql = (statement: string) => {
    const q = new DatabaseSync(path);
    try {
      q.exec(statement);
    } finally {
      q.close();
    }
  };
  return { source, stage, path, sql, base };
}

function files(path: string): unknown {
  return readdirSync(path).sort().map((name) => {
    const entry = join(path, name);
    const stat = statSync(entry);
    return [name, stat.mtimeMs, stat.isDirectory() ? files(entry) : readFileSync(entry)];
  });
}

function run(...args: string[]) {
  return spawnSync(process.execPath,
    [join(import.meta.dirname, "../src/linux-state.ts"), ...args], { encoding: "utf8" });
}

test("offline WAL without SHM, all records and private evidence survive, no authority", async (t) => {
  const { source, stage } = setup(t, true);
  for (const path of ["runs/a", "archive/old", "manifests", "work", "repos", "quota-abc/run", "quota-abc/work"])
    mkdirSync(join(source, path), { recursive: true });
  for (const path of ["runs/a/result.md", "archive/old/file.bin", "manifests/operator-queue.json",
    "quota-abc/run/answer.json", "delivery", "board-builds", "recovery-policy.json"])
    writeFileSync(join(source, path), Buffer.from([0, 2, 3, 255]));
  for (const path of ["supervisor-home.txt", "private-key.pem", "unrecognized", "runs/a/.env",
    "runs/a/auth.json", "repos/data", "work/data", "quota-abc/work/data"])
    writeFileSync(join(source, path), "PRIVATE_VALUE");
  writeFileSync(join(source, "runs/a/log"), "-----BEGIN PRIVATE KEY-----");
  const before = files(source);
  const pin = await importState(source, stage);
  const after = files(stage);
  validateState(stage, pin);
  assert.deepEqual(files(source), before);
  assert.deepEqual(files(stage), after);
  const raw = readFileSync(join(stage, report), "utf8");
  const m = JSON.parse(raw);
  assert.ok(m.walFrames > 0);
  assert.equal(m.records.heldDeliveries, 1);
  assert.equal(m.records.ambiguousDeliveries, 1);
  assert.equal(m.records.unconfirmedDeliveries, 1);
  assert.equal(m.records.requests.count, 4);
  assert.equal(m.records.pendingAssignments, 1);
  assert.equal(m.records.pausedAssignments, 1);
  assert.equal(m.records.tables.find((r: { name: string }) =>
    r.name === "profile_homes").windowsPathRows, 1);
  for (const name of ["controls", "product_requests_v1", "new_work", "merge_entries", "paused_projects", "events"]) {
    const row = m.records.tables.find((r: { name: string }) => r.name === name);
    assert.equal(row.count, name === "controls" ? 8 : 1);
    assert.match(row.sha256, /^[a-f0-9]{64}$/);
  }
  assert.ok(!raw.includes("committed") && !raw.includes("PRIVATE_VALUE"));
  assert.ok(!raw.includes("BEGIN PRIVATE"));
  for (const path of ["work", "repos", "quota-abc/work", "supervisor-home.txt", "private-key.pem",
    "unrecognized", "runs/a/.env", "runs/a/auth.json", "runs/a/log"]) {
    assert.ok(m.excluded.some((e: { path: string }) => e.path === path));
    assert.ok(!existsSync(join(stage, path)));
  }
  for (const path of ["delivery", "board-builds", "recovery-policy.json", "manifests/operator-queue.json"]) {
    assert.ok(!existsSync(join(stage, path)));
    assert.deepEqual(readFileSync(join(stage, "evidence", path)), readFileSync(join(source, path)));
  }
  for (const path of ["runs/a/result.md", "archive/old/file.bin", "quota-abc/run/answer.json"])
    assert.deepEqual(readFileSync(join(stage, path)), readFileSync(join(source, path)));
  assert.ok(existsSync(join(stage, "STOP")));
  const db = new DatabaseSync(join(stage, file), { readOnly: true });
  try {
    assert.equal(db.prepare("SELECT value FROM controls WHERE name='wal-only'").get()?.value, "committed");
    assert.equal(db.prepare("PRAGMA journal_mode").get()?.journal_mode, "delete");
  } finally {
    db.close();
  }
  await assert.rejects(importState(source, stage));
  assert.deepEqual(files(stage), after);
});

test("rejects a damaged salt in the first frame of the final multi-frame commit", async (t) => {
  const { source, stage, path } = setup(t, true);
  const wal = readFileSync(path + "-wal");
  const frame = 24 + wal.readUInt32BE(8);
  const last = wal.length - frame;
  // A nonzero database size marks a commit. Walk back to the preceding one.
  assert.ok(wal.readUInt32BE(last + 4) > 0);
  let first = last;
  while (first > 32 && wal.readUInt32BE(first - frame + 4) === 0) first -= frame;
  assert.ok(first > 32 && first < last);
  assert.deepEqual(wal.subarray(first + 8, first + 16), wal.subarray(16, 24));
  wal.writeUInt8(wal.readUInt8(first + 8) ^ 1, first + 8);
  writeFileSync(path + "-wal", wal);
  assert.equal(statSync(path + "-wal").size, wal.length);

  const before = files(source);
  await assert.rejects(importState(source, stage), /unverified WAL/);
  assert.deepEqual(files(source), before);
  assert.ok(existsSync(join(stage, "STOP")));
  assert.ok(!existsSync(join(stage, report)));
});

test("CLI rejects a genuine WAL restart with older frames and gives safe guidance", (t) => {
  const { source, stage } = setup(t, "RESTART");
  const before = files(source);
  const result = run("import", source, stage);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /unverified WAL.*Preserve the database and WAL.*fresh.*offline snapshot/);
  assert.ok(!result.stderr.includes(source) && !result.stderr.includes(stage));
  assert.deepEqual(files(source), before);
  assert.ok(existsSync(join(stage, "STOP")));
  assert.ok(!existsSync(join(stage, report)));
});

test("imports a fresh committed WAL after a truncating checkpoint", async (t) => {
  const { source, stage } = setup(t, "TRUNCATE");
  const before = files(source);
  const pin = await importState(source, stage);
  validateState(stage, pin);
  assert.deepEqual(files(source), before);
  const manifest = JSON.parse(readFileSync(join(stage, report), "utf8"));
  assert.ok(manifest.walFrames > 0);
  assert.equal(manifest.records.tables.find((r: { name: string }) => r.name === "controls").count, 8);
});

test("transferred stage is self-contained, stale SHM stays behind, large artifacts are exact", async (t) => {
  const { base, source, stage, path } = setup(t, true);
  writeFileSync(path + "-shm", "stale");
  mkdirSync(join(source, "archive"));
  const log = Buffer.concat([Buffer.alloc(262140, 97), Buffer.alloc(400000, 98)]);
  writeFileSync(join(source, "archive", "large.log"), log);
  const key = Buffer.concat([log.subarray(0, 262140), Buffer.from("-----BEGIN PRIVATE KEY-----")]);
  writeFileSync(join(source, "archive", "sensitive.log"), key);
  const pin = await importState(source, stage);
  assert.equal(readFileSync(path + "-shm", "utf8"), "stale");
  const moved = join(base, "other-location");
  renameSync(stage, moved);
  renameSync(source, join(base, "offline"));
  validateState(moved, pin);
  assert.ok(!existsSync(join(moved, file + "-shm")));
  assert.ok(!existsSync(join(moved, "archive", "sensitive.log")));
  assert.deepEqual(readFileSync(join(moved, "archive", "large.log")), log);
});

test("requires STOP, disjoint fresh output and ordinary queue files", async (t) => {
  const { source, stage, path, base } = setup(t);
  await assert.rejects(importState(source, join(source, "new")), /same directory identity/);
  mkdirSync(join(source, "nested"));
  await assert.rejects(importState(source, join(source, "nested", "stage")), /same directory identity/);
  assert.deepEqual(readdirSync(join(source, "nested")), []);
  assert.ok(!existsSync(join(source, "new")));
  const linked = join(base, "linked");
  symlinkSync(source, linked, "junction");
  await assert.rejects(importState(linked, stage));
  await assert.rejects(importState(source, join(linked, "new")));
  const alias = join(base, "alias");
  linkSync(path, alias);
  await assert.rejects(importState(source, stage));
  rmSync(alias);
  writeFileSync(path + "-journal", "hot");
  await assert.rejects(importState(source, stage));
  rmSync(path + "-journal");
  rmSync(join(source, "STOP"));
  await assert.rejects(importState(source, stage));
  assert.ok(!existsSync(stage));
});

for (const status of ["running", "verifying", "replaying", "recent pulse", "foreign key", "damaged WAL", "credential", "damaged database"]) {
  test("rejects " + status + " and never seals the stage", async (t) => {
    const { source, stage, sql, path } = setup(t, status === "damaged WAL");
    switch (status) {
      case "recent pulse":
        sql(`INSERT INTO pulses VALUES ('@supervisor',${Date.now()},'paused',1)`);
        break;
      case "foreign key":
        sql("PRAGMA foreign_keys=OFF; UPDATE deliveries SET job='unknown'");
        break;
      case "damaged WAL":
        truncateSync(path + "-wal", statSync(path + "-wal").size - 1);
        break;
      case "damaged database":
        truncateSync(path, 1024);
        break;
      case "credential":
        sql("INSERT INTO controls VALUES ('host','-----BEGIN PRIVATE KEY-----')");
        break;
      case "replaying":
        sql("UPDATE deliveries SET stage='replaying'");
        break;
      default:
        sql(`UPDATE jobs SET status='${status}'`);
    }
    const before = files(source);
    await assert.rejects(importState(source, stage));
    assert.deepEqual(files(source), before);
    assert.ok(!existsSync(join(stage, report)));
    if (existsSync(stage)) assert.ok(existsSync(join(stage, "STOP")));
  });
}

test("a source change across backup invalidates the import and prevents reuse", async (t) => {
  const { source, stage } = setup(t);
  const pending = importState(source, stage);
  // backup() yields after the first inventory and before the second.
  appendFileSync(join(source, "STOP"), "changed");
  await assert.rejects(pending, /Source changed/);
  assert.ok(existsSync(join(stage, "STOP")));
  assert.ok(!existsSync(join(stage, report)));
  await assert.rejects(importState(source, stage));
  assert.throws(() => validateState(stage, "0".repeat(64)));
});

test("validation rechecks records even if a new file hash and pin are supplied", async (t) => {
  const { source, stage } = setup(t);
  await importState(source, stage);
  const path = join(stage, file);
  const db = new DatabaseSync(path);
  try {
    db.exec("UPDATE controls SET value='other' WHERE name='assignment-receipt:r'");
  } finally {
    db.close();
  }
  const digest = (name: string) =>
    createHash("sha256").update(readFileSync(name)).digest("hex");
  const manifest = join(stage, report);
  const m = JSON.parse(readFileSync(manifest, "utf8"));
  m.output.files.find((r: { path: string }) => r.path === file).sha256 = digest(path);
  writeFileSync(manifest, JSON.stringify(m));
  assert.throws(() => validateState(stage, digest(manifest)), /reconciliation failed/);
});

test("untrusted links are held and validation rejects unexpected paths or modified evidence", async (t) => {
  const { source, stage } = setup(t);
  mkdirSync(join(source, "runs"));
  symlinkSync(source, join(source, "runs", "loop"), "junction");
  writeFileSync(join(source, "runs", "data"), "test");
  const pin = await importState(source, stage);
  assert.ok(!existsSync(join(stage, "runs", "loop")));
  assert.throws(() => validateState(stage, "0".repeat(64)));
  for (const name of ["STOP", "runs/data", file, report, "delivery", "supervisor-home.txt", file + "-wal"]) {
    const path = join(stage, name);
    const old = existsSync(path) ? readFileSync(path) : undefined;
    appendFileSync(path, "changed");
    assert.throws(() => validateState(stage, pin));
    if (old) writeFileSync(path, old);
    else rmSync(path);
  }
  validateState(stage, pin);
});

test("CLI prints only the pin and pause status, fails closed on validation errors", (t) => {
  const { source, stage } = setup(t);
  const result = run("import", source, stage);
  assert.equal(result.status, 0, result.stderr);
  const pin = JSON.parse(result.stdout).manifestSha256;
  assert.deepEqual(JSON.parse(result.stdout), { paused: true, authority: "none", manifestSha256: pin });
  assert.equal(run("validate", stage, pin).status, 0);
  rmSync(join(stage, "STOP"));
  const failure = run("validate", stage, pin);
  assert.equal(failure.status, 1);
  assert.ok(!failure.stderr.includes(stage));
});

test("predecessor ambiguity follows repairs and counts each delivery once", async (t) => {
  const { source, stage, sql } = setup(t);
  sql(`
    CREATE TABLE superseded_predecessors(job TEXT PRIMARY KEY, successor TEXT);
    CREATE TABLE revisions(root TEXT, job TEXT);
    INSERT INTO jobs VALUES ('repair','done','{}'), ('before','done','{}');
    UPDATE deliveries SET job='repair', stage='superseded' WHERE root='a';
    INSERT INTO superseded_predecessors VALUES ('before','repair');
    INSERT INTO revisions VALUES ('a','before'), ('b','earlier');
    DELETE FROM controls WHERE name='ambiguous:a';
    INSERT INTO controls VALUES ('ambiguous:before','reserved'),
      ('ambiguous:earlier','reserved'), ('ambiguous:orphan','reserved');
  `);
  const pin = await importState(source, stage);
  validateState(stage, pin);
  const { records } = JSON.parse(readFileSync(join(stage, report), "utf8"));
  assert.equal(records.ambiguousDeliveries, 2);
  assert.equal(records.ambiguousControls, 3);
});
