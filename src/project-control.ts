import { createHash } from "node:crypto";
import { observer } from "./registry.ts";
import type { Queue } from "./state.ts";

type Receipt = {
  protocol: 1;
  id: string;
  project: string;
  action: "pause" | "resume";
  release: string;
  completedAt: number;
};
const latest = (project: string) => "project-request:" + project;
const key = (id: string) => "project-receipt:" + id;
export function receipt(q: Queue, id: string): Receipt | undefined {
  const row = q.db
    .prepare("SELECT value FROM controls WHERE name=?")
    .get(key(id));
  if (row) return JSON.parse(String(row.value));
}

// The same displayed transition has one identity across clients. Include the
// previous receipt so a second pause after a resume is a new instruction.
export function projectControl(q: Queue, project: string, release: string) {
  if (observer(project)) return;
  const row = q.db
    .prepare(
      `SELECT EXISTS(SELECT 1 FROM paused_projects WHERE project=?) paused,
 (SELECT value FROM controls WHERE name=?) previous`,
    )
    .get(project, latest(project))!;
  const action = row.paused ? ("resume" as const) : ("pause" as const);
  const id = createHash("sha256")
    .update(JSON.stringify([1, project, action, release, row.previous]))
    .digest("hex");
  return { protocol: 1 as const, project, action, release, id };
}

export function receiptTransaction<T>(q: Queue, record: () => T) {
  // A busy supervisor must fail promptly without changing the queue timeout.
  const busy = Number(q.db.prepare("PRAGMA busy_timeout").get()?.timeout);
  q.db.exec("PRAGMA busy_timeout=150");
  try {
    return q.tx(record);
  } finally {
    q.db.exec("PRAGMA busy_timeout=" + busy);
  }
}

export function applyProjectControl(
  q: Queue,
  project: string,
  action: string,
  id: string,
  selected: () => string | undefined,
) {
  return receiptTransaction(q, () => {
    const previous = receipt(q, id);
    if (previous)
      return previous.action === action && previous.project === project
        ? previous
        : undefined;
    const release = selected();
    if (!release) return;
    const preview = projectControl(q, project, release);
    if (!preview || preview.action !== action || id !== preview.id) return;
    if (action === "pause")
      q.db.prepare("INSERT INTO paused_projects VALUES(?)").run(project);
    else
      q.db.prepare("DELETE FROM paused_projects WHERE project=?").run(project);
    const result: Receipt = { ...preview, completedAt: Date.now() };
    q.db
      .prepare("INSERT INTO controls VALUES(?,?)")
      .run(key(id), JSON.stringify(result));
    q.db
      .prepare("INSERT OR REPLACE INTO controls VALUES(?,?)")
      .run(latest(project), id);
    q.event(project, "Project " + action + " · " + id);
    return result;
  });
}
