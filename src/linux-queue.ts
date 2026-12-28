import { spawnSync } from "node:child_process";
import { lstatSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { queueFiles } from "./linux-wal.ts";

// Even read-only SQLite can rebuild SHM or set read marks. Copy in a
// separate process even without a WAL: closing a descriptor in a SQLite
// writer's process can release its POSIX locks on the main file too.
export function inspectQueue(
  storage: string,
  check?: (db: DatabaseSync) => void,
) {
  const file = join(storage, "conductor.sqlite");
  const before = queueFiles(file);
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
    const db = new DatabaseSync(pathToFileURL(copy).href + "?immutable=1", {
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
      check?.(db);
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  if (!isDeepStrictEqual(before, queueFiles(file)))
    throw Error("Queue changed during verification");
}
