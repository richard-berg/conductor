import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { root, data, stopFile } from "./host.ts";
import { projects } from "./registry.ts";
import { decision, type Context } from "./decision.ts";
import { previousAttempt } from "./decision-evidence.ts";
import type { Queue } from "./state.ts";

export function assignmentRoots(q: Queue, selector: string) {
  if (/^[-a-z0-9]{1,80}$/.test(selector)) return [selector];
  const match = /^([a-z][a-z0-9-]{0,35})\/(issues|pull)\/([1-9]\d{0,8})$/.exec(
    selector,
  );
  if (!match || !Object.hasOwn(projects, match[1]!)) return [];
  const [, project, kind, number] = match;
  const sql =
    kind === "pull"
      ? "SELECT root,job FROM deliveries WHERE project=? AND pr=?"
      : `SELECT coalesce(d.root,j.id) root,d.job FROM jobs j
     LEFT JOIN deliveries d ON d.job=j.id AND d.project=j.project
     WHERE j.project=? AND json_extract(j.task,'$.kind')='build'
     AND coalesce(json_extract(j.task,'$.issue'),json_extract(j.task,'$.brief.issue'))=?
     AND NOT EXISTS (SELECT 1 FROM integrations WHERE job=j.id AND mode='diagnostic')
     AND (d.root IS NOT NULL OR NOT EXISTS (
       SELECT 1 FROM deliveries WHERE root=j.id UNION SELECT 1 FROM revisions WHERE job=j.id
       UNION SELECT 1 FROM integrations WHERE previous=j.id AND mode IS NOT 'diagnostic'
       UNION SELECT 1 FROM controls WHERE name='superseded:'||j.id))`;
  return q.db
    .prepare(sql + " ORDER BY root")
    .all(project!, Number(number))
    .filter((r) => r.job !== null || !previousAttempt(q, String(r.root)))
    .map((r) => String(r.root));
}

export function decisionResponse(
  q: Queue,
  selector: string,
  context?: Context,
) {
  q.db.exec("BEGIN");
  try {
    const roots = assignmentRoots(q, selector);
    if (roots.length > 1)
      return { status: 409, body: { version: 1, choices: roots } };
    const manifest = join(root, "release.json");
    const view = roots.length
      ? decision(
          q,
          roots[0]!,
          context ?? {
            paused: existsSync(stopFile),
            delivery: existsSync(join(data, "delivery")),
            release: existsSync(manifest)
              ? JSON.parse(readFileSync(manifest, "utf8")).version
              : "development",
          },
        )
      : undefined;
    return view
      ? { status: 200, body: view }
      : { status: 404, body: { version: 1, error: "Unknown assignment" } };
  } finally {
    q.db.exec("ROLLBACK");
  }
}
