import { createHash } from "node:crypto";
import { closeSync, openSync, readSync, statSync } from "node:fs";
import { backup, DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";

function configure(db: DatabaseSync) {
  db.exec("PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY");
}

// Bind types, order, rowids and raw text bytes (including embedded NULs).
// Avoid JS number rounding on 64-bit IDs and loading whole tables into RAM.
function records(db: DatabaseSync, name: string) {
  const quote = (s: string) => '"' + s.replaceAll('"', '""') + '"';
  const columns = db.prepare("SELECT name FROM pragma_table_xinfo(?) ORDER BY cid")
    .all(name).map((r) => String(r.name));
  if (!columns.length || columns.some((c) => c.toLowerCase() === "rowid"))
    throw Error("Unsupported table layout");
  const fields = columns.map((c, i) => {
    const field = quote(c);
    return `typeof(${field}) AS t${i},
      CASE typeof(${field}) WHEN 'text' THEN CAST(${field} AS BLOB)
      ELSE ${field} END AS v${i}`;
  });
  const query = db.prepare(
    `SELECT rowid,${fields.join(",")} FROM ${quote(name)} ORDER BY rowid`,
  );
  query.setReadBigInts(true);
  const hash = createHash("sha256").update(JSON.stringify(columns));
  let count = 0;
  let windowsPathRows = 0;
  for (const row of query.iterate()) {
    let text = false;
    let windowsPath = false;
    for (const value of Object.values(row)) {
      const bytes = value instanceof Uint8Array ? value : Buffer.from(String(value));
      hash.update(bytes.length + ":").update(bytes);
      if (text && value instanceof Uint8Array)
        windowsPath ||= /\b[a-z]:[\\/]|\\{2,4}[\w.-]+\\/i.test(Buffer.from(value).toString());
      text = value === "text";
    }
    if (windowsPath) windowsPathRows++;
    count++;
  }
  return { name, count, windowsPathRows, sha256: hash.digest("hex") };
}

function reconcile(db: DatabaseSync) {
  const check = db.prepare("PRAGMA integrity_check").all();
  if (check.length !== 1 || check[0]?.integrity_check !== "ok")
    throw Error("SQLite integrity check failed");
  if (db.prepare("PRAGMA foreign_key_check").get())
    throw Error("SQLite foreign key violation");
  const tables = db.prepare(
    "SELECT name, type, wr FROM pragma_table_list WHERE schema='main' AND type!='view' ORDER BY name",
  ).all();
  const inventory = tables.map(({ name, type, wr }) => {
    if (type !== "table" || wr !== 0) throw Error("Unsupported SQLite table");
    return records(db, String(name));
  });
  for (const name of ["jobs", "controls", "deliveries"]) {
    if (!inventory.some((r) => r.name === name))
      throw Error("Missing Conductor table");
  }
  if (db.prepare("SELECT 1 FROM jobs WHERE status IN ('running','verifying')").get())
    throw Error("Active jobs must drain");
  if (db.prepare("SELECT 1 FROM deliveries WHERE stage='replaying'").get())
    throw Error("Active replay must drain");

  // A remote write can remain unresolved across a repair or supersession.
  // Keep older snapshots readable when relationship tables are absent.
  const has = (name: string) => inventory.some((r) => r.name === name);
  const previous = [
    has("superseded_predecessors") &&
      "SELECT job FROM superseded_predecessors WHERE successor=d.job",
    has("revisions") && "SELECT job FROM revisions WHERE root=d.root",
  ].filter(Boolean);
  const count = (sql: string) =>
    Number(db.prepare("SELECT count(*) AS n FROM " + sql).get()!.n);
  return {
    integrity: "ok",
    foreignKeyViolations: 0,
    tables: inventory,
    requests: requestControls(db),
    heldJobs: count("jobs WHERE status='held'"),
    heldDeliveries: count("deliveries WHERE stage='held'"),
    ambiguousDeliveries: count(`deliveries d WHERE EXISTS (
      SELECT 1 FROM controls c WHERE c.name='ambiguous-notice:'||d.root
      OR c.name IN (SELECT 'ambiguous:'||job FROM (
        SELECT d.job AS job UNION SELECT d.root
        ${previous.map((sql) => "UNION " + sql).join(" ")}
      )))`),
    ambiguousControls: count("controls WHERE name GLOB 'ambiguous:*' OR name GLOB 'ambiguous-notice:*'"),
    unconfirmedDeliveries: count("deliveries WHERE stage IN ('publishing','merging','sync')"),
    frozenAssignments: count("controls WHERE name GLOB 'freeze:*'"),
    pendingAssignments: count("controls WHERE name GLOB 'assignment-pending:*'"),
    pausedAssignments: count("controls WHERE name GLOB 'assignment-pause:*'"),
  };
}

function requestControls(db: DatabaseSync) {
  const hash = createHash("sha256");
  let count = 0;
  for (const row of db.prepare(
    `SELECT hex(name) AS k,typeof(value) AS t,hex(value) AS v FROM controls
     WHERE name GLOB '*-receipt:*' OR name GLOB '*-request:*' OR name GLOB '*-pending:*'
     ORDER BY rowid`,
  ).iterate()) {
    hash.update(JSON.stringify(row));
    count++;
  }
  return { count, sha256: hash.digest("hex") };
}

export class UnverifiedWalError extends Error {
  constructor() {
    super("Incomplete or unverified WAL. Preserve the database and WAL. Obtain a fresh, verified offline snapshot.");
  }
}

// Measure the supplied WAL before SQLite opens the scratch copy. A different
// frame salt can mean either an older WAL generation or a damaged commit.
function suppliedWalFrames(file: string) {
  const size = statSync(file).size;
  if (!size) return 0;
  const fd = openSync(file, "r");
  try {
    const header = Buffer.alloc(32);
    if (readSync(fd, header, 0, 32, 0) !== 32) throw new UnverifiedWalError();
    const frames = (size - 32) / (24 + header.readUInt32BE(8));
    if (!Number.isInteger(frames) || frames < 1) throw new UnverifiedWalError();
    return frames;
  } finally {
    closeSync(fd);
  }
}

// Both paths are private files in the newly created staging directory.
// Only the scratch copy may rebuild SHM or checkpoint a WAL.
export async function snapshot(scratch: string, target: string, hasWal: boolean) {
  const expectedFrames = hasWal ? suppliedWalFrames(scratch + "-wal") : 0;
  const db = new DatabaseSync(scratch);
  try {
    configure(db);
    const before = reconcile(db);
    // Match the service freshness horizon in main.ts. Old pulses are history.
    if (before.tables.some((t) => t.name === "pulses") &&
        db.prepare("SELECT 1 FROM pulses WHERE at > ?").get(Date.now() - 90_000))
      throw Error("Recent heartbeat. Stop all writers and wait for drain");
    let walFrames = 0;
    if (hasWal) {
      const result = db.prepare("PRAGMA wal_checkpoint(PASSIVE)").get()!;
      walFrames = Number(result.log);
      // SQLite can silently recover only the prefix through the previous commit.
      if (walFrames !== expectedFrames) throw new UnverifiedWalError();
    }
    await backup(db, target);
    const output = new DatabaseSync(target);
    try {
      configure(output);
      if (output.prepare("PRAGMA journal_mode=DELETE").get()?.journal_mode !== "delete")
        throw Error("Cannot seal SQLite backup");
      if (!isDeepStrictEqual(before, reconcile(output)))
        throw Error("SQLite reconciliation failed");
    } finally {
      output.close();
    }
    return { records: before, walFrames };
  } finally {
    db.close();
  }
}

export function verifyRecords(file: string, expected: unknown) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    configure(db);
    if (!isDeepStrictEqual(expected, reconcile(db)))
      throw Error("SQLite reconciliation failed");
  } finally {
    db.close();
  }
}
