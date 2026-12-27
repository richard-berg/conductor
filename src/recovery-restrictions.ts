import type { DatabaseSync } from "node:sqlite";

// Consume existing durable controls only. Never replay comment bodies,
// display notes, former approvals or failed commands as instructions.
export function recoveryRestrictions(
  db: DatabaseSync,
  project: string,
  root: string,
  job: string,
) {
  const reasons = new Set<string>();
  // Follow only host-recorded ancestry within one project. UNION terminates
  // even on corrupt cycles. A replacement cannot lose an unresolved write.
  const lineage = db
    .prepare(
      `WITH RECURSIVE ancestry(id) AS (
 VALUES(?),(?)
 UNION SELECT job FROM revisions WHERE root=?
 UNION SELECT i.previous FROM integrations i JOIN ancestry a ON i.job=a.id
 UNION SELECT substr(c.name,12) FROM controls c JOIN ancestry a ON c.value=a.id WHERE c.name GLOB 'superseded:*'
 )
 SELECT a.id FROM ancestry a JOIN jobs j ON j.id=a.id WHERE j.project=?`,
    )
    .all(job, root, root, project);
  const scoped = new Set([job, root, ...lineage.map((r) => String(r.id))]);
  const check = db.prepare("SELECT 1 FROM controls WHERE name=?");
  for (const id of scoped) {
    for (const name of [
      "freeze",
      "ambiguous",
      "veto",
      "rejected",
      "assignment-pause",
      "assignment-cancel",
      "assignment-pending",
    ]) {
      if (check.get(name + ":" + id)) reasons.add(name);
    }
  }
  for (const name of [
    "review-hold",
    "single",
    "superseded",
    "maintenance-hold",
  ]) {
    if (
      (name === "superseded" ? [job] : [job, root]).some((id) =>
        check.get(name + ":" + id),
      )
    )
      reasons.add(name);
  }
  // The integration owner must reconcile a possible write first. Avoid
  // entry() here since it can create a table in a legacy database.
  if (
    db
      .prepare(
        "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='merge_entries'",
      )
      .get()
  ) {
    const pending = db
      .prepare("SELECT job,payload FROM merge_entries WHERE project=?")
      .all(project);
    for (const reservation of pending)
      try {
        const target = JSON.parse(String(reservation.payload));
        if (
          !target.root ||
          target.root === root ||
          scoped.has(String(reservation.job))
        )
          reasons.add("integration pending");
      } catch {
        reasons.add("unknown integration");
      }
  }
  return [...reasons].sort();
}
