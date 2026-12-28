import { spawn } from "node:child_process";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { userInfo } from "node:os";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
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

// Never load the candidate or open a Queue writer to identify existing state.
// A read-only SQLite connection can create WAL sidecars even on a failed
// check. Only use immutable mode for a standalone database, never over a WAL.
export function verifyQueue(storage: string) {
  const file = join(storage, "conductor.sqlite");
  const before = assertRegular(file);
  if (before.size < 512) throw Error("Empty or truncated installation queue");
  function hasJournal() {
    let found = false;
    for (const suffix of ["-wal", "-shm", "-journal"]) {
      if (!lstatSync(file + suffix, { throwIfNoEntry: false })) continue;
      assertRegular(file + suffix);
      found = true;
    }
    return found;
  }
  const standalone = !hasJournal();
  const db = new DatabaseSync(
    standalone ? pathToFileURL(file).href + "?immutable=1" : file,
    { readOnly: true },
  );
  try {
    db.exec("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; BEGIN");
    if (db.prepare("PRAGMA quick_check").get()?.quick_check !== "ok")
      throw Error("Queue integrity failed");
    // Require ordinary tables and the core scheduler and delivery columns.
    // Include every table created on a fresh install. Recreating one empty
    // could silently undo a project pause, review decision or pending write.
    const table = db.prepare(
      "SELECT 1 FROM pragma_table_list WHERE schema='main' AND type='table' AND name=?",
    );
    for (const [name, columns] of Object.entries({
      jobs: "id,project,task,priority,status,lane,started,ended,reason,tokens,weekly,short",
      workers: "lane,owner,reading",
      paused_projects: "project",
      meter_status: "lane,verified,checked,problem",
      pull_status: "job,checked,state,verified",
      external_merges: "job,repository,target,pr,recorded_head,merged_head,merge_commit,merged_at",
      superseded_predecessors: "job,successor",
      native_routes: "lane,enabled",
      profile_homes: "lane,home",
      usage_floors: "lane,minutes,reset,expires,used",
      usage_turns: "job,lane,minutes,reset,expires,observed,estimate,released",
      proposals: "id,project,base,plan,state,created",
      issue_impact: "project,issue,downstream",
      refresh_budget: "root,started,tries,turns,due",
      refresh_conflicts: "job,root,base,files",
      panel_results: "job,subject,role,decision,report",
      revisions: "root,job,head,base,tree,pr,created",
      discussion: "root,head,kind,id,actor,hash,body,outcome",
      feedback_versions: "version,root,item,head,observed,evidence",
      feedback_clearances: "version,source,actor,at,head",
      feedback_requests: "root,review,head,phase,reason,writer,corrected",
      inbox_alerts: "notice,item,signature,current,retry",
      controls: "name,value",
      pulses: "id,at,phase,pid",
      history: "job,phase,at",
      events: "time,job,detail",
      notices: "id,job,detail,time,seen,notified",
      deliveries:
        "root,project,job,stage,attempt,branch,pr,head,tree,digest,feedback,updated",
      integrations: "job,previous,digest,mode",
      merge_entries: "project,job,payload",
    })) {
      if (!table.get(name)) throw Error("Missing queue table: " + name);
      db.prepare(`SELECT ${columns} FROM main.${name} LIMIT 0`).get();
    }
  } finally {
    db.close();
  }
  const after = assertRegular(file);
  if (
    before.ino !== after.ino ||
    (standalone && (hasJournal() || before.ctimeMs !== after.ctimeMs))
  )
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

// Keep the systemd main process alive across handoff. The previous scheduler
// can retain its child watchdogs after yielding the dashboard and launcher.
export async function supervise(home: string) {
  const pointer = join(linuxPaths(home).base, "current.txt");
  for (;;) {
    const cwd = selectedFolder(home);
    const version = basename(cwd);
    if (read(pointer).trim() !== version) continue;
    const child = spawn(process.execPath, ["src/supervisor.ts"], {
      cwd,
      stdio: ["ignore", "inherit", "inherit"],
    });
    let stopping = false;
    const stop = () => {
      stopping = true;
      child.kill("SIGTERM");
    };
    process.once("SIGTERM", stop);
    const code = await new Promise<number>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (status) => resolve(status ?? 1));
    });
    process.off("SIGTERM", stop);
    if (stopping || read(pointer).trim() === version) return code;
  }
}

if (import.meta.main) {
  const home = serviceHome();
  if (import.meta.dirname !== join(linuxPaths(home).base, "bootstrap"))
    throw Error("Unexpected bootstrap location");
  process.exitCode = await supervise(home);
}
