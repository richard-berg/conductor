import type { Queue } from "./state.ts";
import type { Task } from "./policy.ts";

// These are independent of the legacy GitHub freeze and project pause.
// A pending selection fences the old result before any remote preflight.
export function assignmentBlocked(q: Queue, root: string) {
  return !!q.db.prepare(
    "SELECT 1 FROM controls WHERE name IN (?,?,?)",
  ).get("assignment-pause:"+root, "assignment-cancel:"+root, "assignment-pending:"+root);
}

export function taskBlocked(q: Queue, t: Task) {
  let job = t.subject ?? t.parent ?? t.id;
  if (t.planning && t.id.startsWith("scope-")) {
    const link = q.db.prepare("SELECT json_extract(value,'$.job') job FROM controls WHERE name=?").get(t.id);
    if (link) job = String(link.job);
  }
  const row = q.db.prepare("SELECT root FROM deliveries WHERE job=?").get(job);
  return assignmentBlocked(q, String(row?.root ?? job));
}

export function inspectionRequired(q: Queue, root: string) {
  return !!q.db.prepare(
    `SELECT 1 FROM controls s WHERE s.name='inspection:'||?
       AND NOT EXISTS (SELECT 1 FROM deliveries d JOIN jobs j ON j.id=d.job
        JOIN controls c ON c.name='inspected:'||d.root
        WHERE d.root=? AND c.value=json_array(s.value,d.job,json_extract(j.task,'$.base'),d.head,d.tree,d.digest))`,
  ).get(root,root);
}

// Calling again starts a new inspection stop, even on unchanged bytes.
export function requireInspection(q: Queue, root: string, request: string) {
  q.db.prepare("INSERT OR REPLACE INTO controls VALUES(?,?)").run("inspection:"+root,request);
}

export function confirmInspection(q: Queue, root: string) {
  if (!q.db.prepare(`INSERT OR REPLACE INTO controls
    SELECT 'inspected:'||d.root,json_array(s.value,d.job,json_extract(j.task,'$.base'),d.head,d.tree,d.digest)
    FROM deliveries d JOIN jobs j ON j.id=d.job JOIN controls s ON s.name='inspection:'||d.root
    WHERE d.root=? AND d.digest IS NOT NULL`).run(root).changes)
    throw Error("Missing inspection stop or candidate");
}
