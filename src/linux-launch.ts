import { spawn, spawnSync } from "node:child_process";
import {
  lstatSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { queueFiles } from "./linux-wal.ts";
import { inventory } from "./release-inventory.ts";

export function linuxPaths(home: string) {
  return {
    base: join(home, ".local/share/Conductor"),
    storage: join(home, ".local/state/Conductor"),
    unit: join(home, ".config/systemd/user/conductor.service"),
  };
}

export function serviceHome() {
  const { uid, homedir } = userInfo();
  if (
    process.platform !== "linux" ||
    uid === 0 ||
    process.env.HOME !== homedir ||
    !/^\/[a-zA-Z0-9_./-]+$/.test(homedir) ||
    realpathSync.native(homedir) !== homedir ||
    lstatSync(homedir).uid !== uid ||
    (lstatSync(homedir).mode & 0o077) !== 0 ||
    process.version !== "v24.21.0" ||
    process.execPath !== realpathSync.native("/usr/bin/node")
  )
    throw Error("Expected pinned Node and a private Linux service home");
  return homedir;
}

function assertRegular(file: string) {
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1) throw Error("Unsafe control file");
  return stat;
}

function read(file: string) {
  assertRegular(file);
  return readFileSync(file, "utf8");
}

// Pin sqlite_schema from a fresh, synthetic Queue in the trusted tools.
// Check the full declarations: positional writes depend on column order,
// and table_xinfo alone misses UNIQUE, collations and conflict clauses.
// Index SQL also pins predicates and expressions that index_info omits.
const baseline = {
  controls: "CREATE TABLE controls(name TEXT PRIMARY KEY,value TEXT)",
  deliveries:
    "CREATE TABLE deliveries(root TEXT PRIMARY KEY,project TEXT NOT NULL,job TEXT UNIQUE NOT NULL,stage TEXT NOT NULL,attempt INTEGER DEFAULT 0,branch TEXT UNIQUE NOT NULL,pr INTEGER,head TEXT,tree TEXT,digest TEXT,feedback TEXT,updated INTEGER NOT NULL)",
  discussion:
    "CREATE TABLE discussion(root TEXT,head TEXT,kind TEXT,id INTEGER,actor INTEGER,hash TEXT,body TEXT,outcome TEXT,PRIMARY KEY(root,kind,id))",
  events: "CREATE TABLE events(time INTEGER,job TEXT,detail TEXT)",
  external_merges:
    "CREATE TABLE external_merges(job TEXT PRIMARY KEY, repository TEXT NOT NULL, target TEXT NOT NULL, pr INTEGER NOT NULL, recorded_head TEXT NOT NULL, merged_head TEXT NOT NULL, merge_commit TEXT NOT NULL, merged_at INTEGER NOT NULL)",
  feedback_clearances:
    "CREATE TABLE feedback_clearances(version INTEGER NOT NULL,source TEXT NOT NULL,actor INTEGER NOT NULL,at INTEGER NOT NULL,head TEXT NOT NULL,PRIMARY KEY(version,source))",
  feedback_requests:
    "CREATE TABLE feedback_requests(root TEXT NOT NULL,review INTEGER NOT NULL,head TEXT NOT NULL,phase TEXT NOT NULL,reason TEXT,writer TEXT,corrected TEXT,PRIMARY KEY(root,review))",
  feedback_versions:
    "CREATE TABLE feedback_versions(version INTEGER PRIMARY KEY,root TEXT NOT NULL,item TEXT NOT NULL,head TEXT NOT NULL,observed INTEGER NOT NULL,evidence TEXT NOT NULL)",
  history: "CREATE TABLE history(job TEXT,phase TEXT,at INTEGER)",
  inbox_alerts:
    "CREATE TABLE inbox_alerts(notice INTEGER PRIMARY KEY,item TEXT NOT NULL,signature TEXT NOT NULL,current INTEGER NOT NULL DEFAULT 1,retry INTEGER NOT NULL DEFAULT 0)",
  integrations:
    "CREATE TABLE integrations(job TEXT PRIMARY KEY,previous TEXT,digest TEXT,mode TEXT)",
  issue_impact:
    "CREATE TABLE issue_impact(project TEXT NOT NULL,issue INTEGER NOT NULL,downstream INTEGER NOT NULL,PRIMARY KEY(project,issue))",
  jobs:
    "CREATE TABLE jobs(id TEXT PRIMARY KEY,project TEXT NOT NULL,task TEXT NOT NULL,priority INTEGER NOT NULL,status TEXT NOT NULL, lane TEXT,started INTEGER,ended INTEGER,reason TEXT,tokens INTEGER,weekly REAL,short REAL)",
  merge_entries:
    "CREATE TABLE merge_entries( project TEXT NOT NULL, job TEXT PRIMARY KEY NOT NULL, payload TEXT NOT NULL)",
  meter_status:
    "CREATE TABLE meter_status(lane TEXT PRIMARY KEY, verified INTEGER, checked INTEGER NOT NULL, problem TEXT)",
  native_routes:
    "CREATE TABLE native_routes(lane TEXT PRIMARY KEY REFERENCES workers(lane), enabled INTEGER NOT NULL)",
  notices:
    "CREATE TABLE notices(id INTEGER PRIMARY KEY,job TEXT,detail TEXT,time INTEGER,seen INTEGER DEFAULT 0,notified INTEGER DEFAULT 0)",
  outcome_bindings_v1:
    "CREATE TABLE outcome_bindings_v1( job TEXT PRIMARY KEY, project TEXT, stream TEXT, work TEXT, issue INTEGER, assignment TEXT, attempt TEXT, role TEXT)",
  outcome_capacity_v1:
    "CREATE TABLE outcome_capacity_v1(job TEXT PRIMARY KEY)",
  outcome_events_v1:
    "CREATE TABLE outcome_events_v1( version INTEGER, project TEXT, stream TEXT, sequence INTEGER, id TEXT UNIQUE, occurred INTEGER, recorded INTEGER, release TEXT, work TEXT, issue INTEGER, assignment TEXT, attempt TEXT, job TEXT, role TEXT, kind TEXT, code TEXT, actor TEXT, link TEXT, candidate TEXT, pr INTEGER, started INTEGER, PRIMARY KEY(project,stream,sequence))",
  panel_results:
    "CREATE TABLE panel_results(job TEXT PRIMARY KEY,subject TEXT,role TEXT,decision TEXT,report TEXT)",
  paused_projects: "CREATE TABLE paused_projects(project TEXT PRIMARY KEY)",
  profile_homes:
    "CREATE TABLE profile_homes(lane TEXT PRIMARY KEY, home TEXT NOT NULL UNIQUE)",
  proposals:
    "CREATE TABLE proposals(id TEXT PRIMARY KEY,project TEXT,base TEXT,plan TEXT,state TEXT,created INTEGER)",
  pull_status:
    "CREATE TABLE pull_status(job TEXT PRIMARY KEY, checked INTEGER NOT NULL, state TEXT NOT NULL, verified INTEGER)",
  pulses:
    "CREATE TABLE pulses(id TEXT PRIMARY KEY,at INTEGER,phase TEXT,pid INTEGER)",
  refresh_budget:
    "CREATE TABLE refresh_budget(root TEXT PRIMARY KEY,started INTEGER NOT NULL,tries INTEGER NOT NULL,turns INTEGER NOT NULL,due INTEGER NOT NULL)",
  refresh_conflicts:
    "CREATE TABLE refresh_conflicts(job TEXT PRIMARY KEY,root TEXT NOT NULL,base TEXT NOT NULL,files TEXT NOT NULL)",
  revisions:
    "CREATE TABLE revisions(root TEXT,job TEXT,head TEXT,base TEXT,tree TEXT,pr INTEGER,created INTEGER,PRIMARY KEY(root,head))",
  superseded_predecessors:
    "CREATE TABLE superseded_predecessors(job TEXT PRIMARY KEY, successor TEXT NOT NULL REFERENCES external_merges(job))",
  usage_floors:
    "CREATE TABLE usage_floors(lane TEXT NOT NULL, minutes INTEGER NOT NULL, reset INTEGER NOT NULL, expires INTEGER NOT NULL, used REAL NOT NULL, PRIMARY KEY(lane,minutes))",
  usage_turns:
    "CREATE TABLE usage_turns(job TEXT NOT NULL,lane TEXT NOT NULL,minutes INTEGER NOT NULL,reset INTEGER NOT NULL,expires INTEGER NOT NULL,observed REAL NOT NULL,estimate REAL NOT NULL,released INTEGER NOT NULL DEFAULT 0)",
  workers:
    "CREATE TABLE workers(lane TEXT PRIMARY KEY,owner TEXT NOT NULL UNIQUE,reading TEXT NOT NULL)",
  current_alert:
    "CREATE UNIQUE INDEX current_alert ON inbox_alerts(item) WHERE current=1",
  feedback_item:
    "CREATE INDEX feedback_item ON feedback_versions(root,item,version)",
  job_history: "CREATE INDEX job_history ON history(job,phase,at)",
  job_status: "CREATE INDEX job_status ON jobs(status,priority)",
  merge_entry_pr:
    "CREATE UNIQUE INDEX merge_entry_pr ON merge_entries( project,json_extract(payload,'$.pr'))",
  notice_source_time: "CREATE INDEX notice_source_time ON notices(job,time)",
  project_turn: "CREATE INDEX project_turn ON jobs(project,priority,started)",
  revision_job: "CREATE INDEX revision_job ON revisions(job)",
  running_profile:
    "CREATE INDEX running_profile ON jobs(lane) WHERE status='running'",
};

function verifySchema(db: DatabaseSync) {
  const definition = db.prepare(
    "SELECT sql FROM main.sqlite_schema WHERE name=? AND type IN ('table','index')",
  );
  for (const [name, expected] of Object.entries(baseline)) {
    const sql = definition.get(name)?.sql;
    if (typeof sql !== "string" || sql.replace(/[ \t\r\n]+/g, " ") !== expected)
      throw Error("Missing or incompatible queue schema: " + name);
    if (!expected.startsWith("CREATE TABLE ")) continue;
    // An extra unique index can change which rows REPLACE deletes.
    for (const index of db.prepare(`PRAGMA main.index_list(${name})`).all())
      if (
        index.unique &&
        index.origin === "c" &&
        !Object.hasOwn(baseline, String(index.name))
      )
        throw Error("Unexpected unique queue index on " + name);
  }

  // The view body varies with registered repositories.
  if (
    !db
      .prepare(
        "SELECT 1 FROM main.sqlite_schema WHERE name='pending_notices' AND type='view'",
      )
      .get() ||
    db
      .prepare("PRAGMA main.table_xinfo(pending_notices)")
      .all()
      .map((column) => column.name)
      .join(",") !== "id,job,detail,time,seen,notified"
  )
    throw Error("Missing or incompatible queue view: pending_notices");
}

function verifyDatabase(file: string) {
  const db = new DatabaseSync(pathToFileURL(file).href + "?immutable=1", {
    readOnly: true,
  });
  try {
    db.exec(`PRAGMA query_only=ON; PRAGMA trusted_schema=OFF;
      PRAGMA temp_store=MEMORY; BEGIN`);
    // A stale index key can hide a project pause even when quick_check passes.
    if (db.prepare("PRAGMA integrity_check").get()?.integrity_check !== "ok")
      throw Error("Queue integrity failed");
    if (db.prepare("PRAGMA foreign_key_check").get())
      throw Error("Queue foreign key violation");
    verifySchema(db);
  } finally {
    db.close();
  }
}

// Even read-only SQLite can rebuild SHM or set read marks. Copy in a
// separate process: closing a raw descriptor in a SQLite writer's process
// can release its POSIX locks. Never run recovery on the installed queue.
export function verifyQueue(storage: string) {
  const file = join(storage, "conductor.sqlite");
  const before = queueFiles(file);
  if (!before.wal) {
    verifyDatabase(file);
  } else {
    const dir = mkdtempSync(join(tmpdir(), "conductor-queue-"));
    try {
      const copy = join(dir, "queue.sqlite");
      const result = spawnSync(
        process.execPath,
        [join(import.meta.dirname, "linux-wal.ts"), file, copy],
        { windowsHide: true },
      );
      if (result.error) throw result.error;
      if (
        result.status !== 0 ||
        lstatSync(copy + "-wal", { throwIfNoEntry: false })
      )
        throw Error("Unverified queue WAL or changing queue");
      verifyDatabase(copy);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  if (!isDeepStrictEqual(before, queueFiles(file)))
    throw Error("Queue changed during startup check");
}

function selectionReceipt(base: string, version: string) {
  const pending = join(base, `pending-${version}.json`);
  const selected = join(base, `selected-${version}.json`);
  if (lstatSync(selected, { throwIfNoEntry: false })) {
    if (lstatSync(pending, { throwIfNoEntry: false }))
      throw Error("Ambiguous selection receipts");
    return read(selected);
  }
  if (read(join(base, "current.txt")).trim() !== version)
    throw Error("No prior selection recorded for rollback");
  try {
    return read(pending);
  } catch (error) {
    // The atomic rename can land between the lookup and either read.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return read(selected);
  }
}

// Rollback and startup must agree before a pointer can be replaced. A
// pending receipt is usable exclusively for the interrupted current version.
export function verifiedRelease(base: string, storage: string, version: string) {
  if (!/^\d{8}-\d{6}-[a-f0-9]{8}$/.test(version))
    throw Error("Invalid release pointer");
  const folder = join(base, "releases", version);
  if (realpathSync.native(folder) !== folder)
    throw Error("Unexpected installation binding");
  const record = JSON.parse(selectionReceipt(base, version));
  if (
    record.version !== version ||
    typeof record.commit !== "string" ||
    !/^[a-f0-9]{40}$/.test(record.commit) ||
    typeof record.tools !== "string" ||
    !/^[a-f0-9]{40}$/.test(record.tools) ||
    record.tools === record.commit ||
    typeof record.checks !== "string" ||
    !/^[1-9]\d*\/[1-9]\d*$/.test(record.checks) ||
    typeof record.image !== "string" ||
    !/^sha256:[a-f0-9]{64}$/.test(record.image) ||
    typeof record.inventory !== "string"
  )
    throw Error("Invalid isolated selection receipt");
  const files = inventory(folder, record.inventory);
  const bytes = files.get("release.json");
  if (!bytes) throw Error("Missing release manifest");
  const manifest = JSON.parse(bytes.toString("utf8"));
  if (
    manifest.version !== version ||
    manifest.selection !== "isolated" ||
    manifest.data !== storage ||
    manifest.source?.commit !== record.commit ||
    manifest.source.dirty !== false ||
    !files.has(join("src", "supervisor.ts"))
  )
    throw Error("Invalid selected release");
  return { folder, record };
}

export function selectedFolder(home: string) {
  const { base, storage } = linuxPaths(home);
  const version = read(join(base, "current.txt")).trim();
  if (
    realpathSync.native(storage) !== storage ||
    read(join(storage, "supervisor-home.txt")).trim() !== base
  )
    throw Error("Unexpected installation binding");
  const { folder } = verifiedRelease(base, storage, version);
  verifyQueue(storage);
  return folder;
}

// With KillMode=mixed, exiting the main process can kill every remaining
// watchdog in the service. Dashboard release permits the next launch, but
// only process closure removes a supervisor from the drain set.
export async function supervise(home: string) {
  const pointer = join(linuxPaths(home).base, "current.txt");
  const drains = new Set<Promise<number>>();
  let active: ReturnType<typeof spawn> | undefined;
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    active?.kill("SIGTERM");
  };
  process.on("SIGTERM", stop);
  try {
    for (;;) {
      const cwd = selectedFolder(home);
      const version = basename(cwd);
      if (read(pointer).trim() !== version) continue;
      const child = spawn(
        process.execPath,
        ["src/supervisor.ts", "--linux-bootstrap"],
        { cwd, stdio: ["ignore", "inherit", "inherit", "ipc"] },
      );
      active = child;
      // close follows exit and also covers a failed spawn. Keep the drain
      // non-rejecting so one failure cannot short-circuit the other waits.
      const closed = new Promise<number>((resolve) => {
        child.once("close", (code) => resolve(code ?? 1));
      });
      drains.add(closed);
      void closed.then(() => drains.delete(closed));
      const released = new Promise<void>((resolve, reject) => {
        child.once("error", reject);
        child.once("message", (message) => {
          if (message === "released") resolve();
        });
      });
      await Promise.race([closed, released]);
      active = undefined;
      if (stopping || read(pointer).trim() === version) return await closed;
    }
  } finally {
    if (drains.size)
      console.error("Waiting for prior Conductor supervisors to drain");
    await Promise.all(drains);
    process.off("SIGTERM", stop);
  }
}

if (import.meta.main) {
  const home = serviceHome();
  if (import.meta.dirname !== join(linuxPaths(home).base, "bootstrap"))
    throw Error("Unexpected bootstrap location");
  process.exitCode = await supervise(home);
}
