import { spec } from "./registry.ts";
import { defaultCost, type Task } from "./policy.ts";
import type { Queue } from "./state.ts";

export function proactive(t: Task) {
  return (
    t.work === "maintenance" ||
    (t.kind === "audit" &&
      !t.specialist &&
      !t.proposal &&
      (t.id.startsWith("watch-") ||
        (t.planning && /^(reserve|strategy)-/.test(t.id))))
  );
}

// Consume spare capacity in proportion to the project's weight. Charge live
// reservations immediately, then replace them with observed weekly points.
// The rolling horizon prevents ancient usage from permanently biasing turns.
export function capacityOrder(q: Queue, tasks: Task[], now: number) {
  const shares = new Map<string, number>();
  function service(t: Task) {
    if (!proactive(t)) return 0;
    let score = shares.get(t.project);
    if (score !== undefined) return score;
    let total = defaultCost.weekly;
    const rows = q.db
      .prepare(
        `SELECT task,status,weekly FROM jobs WHERE project=? AND
     (status IN ('running','verifying') OR ended BETWEEN ? AND ?)`,
      )
      .all(t.project, now - 5 * 3600000, now);
    for (const row of rows) {
      const prior: Task = JSON.parse(String(row.task));
      if (!proactive(prior)) continue;
      if (row.status === "running" || row.status === "verifying")
        total += prior.estimate ?? defaultCost.weekly;
      else if (row.weekly !== null) total += Math.max(0, Number(row.weekly));
    }
    score = total / (spec(t.project).maintenanceWeight ?? 0.25);
    shares.set(t.project, score);
    return score;
  }
  // Stable sort retains delivery priority and FIFO among equal shares.
  return tasks.sort((a, b) => service(a) - service(b));
}
