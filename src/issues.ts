import type { boardQueue } from "./projects.ts";
import type { Queue } from "./state.ts";
import { projectNames, spec } from "./registry.ts";
import type { Task } from "./policy.ts";
import { workLabel } from "./work-label.ts";

type Board = ReturnType<typeof boardQueue>;
type Item = {
  closed?: boolean;
  issue: number;
  title: string;
  dependencies: Board[number]["Dependencies"];
  decision: string;
};
type Scan = { items: Item[]; at: number; error?: string };
export function observation(
  board: Board,
  decisions: { issue?: number; decision: string }[],
  now: number,
  prior?: Scan,
): Scan {
  const error = decisions.find((d) => !d.issue)?.decision;
  if (error === "unable to confirm board")
    return { items: prior?.items ?? [], at: prior?.at ?? 0, error };
  const byIssue = new Map(decisions.map((d) => [d.issue, d.decision]));
  return {
    at: now,
    ...(error ? { error } : {}),
    items: board.map((r) => ({
      issue: r.Issue,
      title: r.Title,
      dependencies: r.Dependencies,
      decision: byIssue.get(r.Issue) ?? error ?? "Waiting for next intake",
    })),
  };
}
function scans(q: Queue) {
  const scans = new Map<string, Scan & { next: number }>();
  for (const row of q.db
    .prepare(
      "SELECT substr(name,8) project,value FROM controls WHERE name LIKE 'intake:%'",
    )
    .all()) {
    const { scan, next } = JSON.parse(String(row.value));
    if (scan) scans.set(String(row.project), { ...scan, next });
  }
  return scans;
}
const key = (repo: string, n: number) => repo + "#" + n;
const projects = new Map(projectNames.map((p) => [spec(p).repository, p]));
// Keep repository identity on every edge. Walk each descendant once, even
// through diamonds or malformed cyclic data. Only open edges affect priority.
export function dependencyGraph(observations: Map<string, Scan>) {
  const children = new Map<string, Set<string>>();
  for (const [project, scan] of observations) {
    const repo = spec(project).repository;
    for (const row of scan.items)
      for (const ref of row.dependencies) {
        if (ref.closed || !ref.repository) continue;
        const id = key(ref.repository, ref.issue);
        if (!children.has(id)) children.set(id, new Set());
        children.get(id)!.add(key(repo, row.issue));
      }
  }
  const descendants = new Map<string, Set<string>>();
  for (const [id, edges] of children) {
    const seen = new Set(edges);
    for (const child of seen)
      for (const next of children.get(child) ?? []) seen.add(next);
    seen.delete(id);
    descendants.set(id, seen);
  }
  return { children, descendants };
}
export function updateImpact(q: Queue) {
  const { descendants } = dependencyGraph(scans(q));
  q.db.exec("DELETE FROM issue_impact");
  const put = q.db.prepare("INSERT INTO issue_impact VALUES(?,?,?)");
  for (const [id, edges] of descendants) {
    const [repo, n] = id.split("#");
    const project = projects.get(repo!);
    if (project && edges.size) put.run(project, Number(n), edges.size);
  }
}
export function wakeIntake(q: Queue, project: string) {
  const affected = new Set([project]);
  for (const [p, scan] of scans(q)) {
    if (
      scan.items.some((item) =>
        item.dependencies.some(
          (ref) => !ref.closed && ref.repository === spec(project).repository,
        ),
      )
    )
      affected.add(p);
  }
  for (const p of affected) {
    q.db
      .prepare(
        "UPDATE controls SET value=json_set(value,'$.next',0) WHERE name=?",
      )
      .run("intake:" + p);
    q.db
      .prepare("INSERT OR REPLACE INTO controls VALUES(?,?)")
      .run("wake-intake:" + p, String(Date.now()));
  }
}

// Consume after any scan in flight has finished, so its result cannot
// overwrite a wake-up racing with a merge.
export function consumeWakeups(q: Queue) {
  const pending = q.db
    .prepare("SELECT name FROM controls WHERE name LIKE 'wake-intake:%'")
    .all();
  if (!pending.length) return false;
  return q.tx(() => {
    for (const r of pending) {
      q.db
        .prepare(
          "UPDATE controls SET value=json_set(value,'$.next',0) WHERE name=?",
        )
        .run(String(r.name).slice(5));
      q.db.prepare("DELETE FROM controls WHERE name=?").run(r.name!);
    }
    return true;
  });
}
// Never reopen a reviewer veto, ambiguous write or changed PR. Only the
// original unpublished, sealed delivery can enter normal refresh preflight.
const retryable = `SELECT d.job,d.updated,d.project FROM deliveries d JOIN jobs j ON j.id=d.job
 WHERE d.tree IS NULL AND d.stage='held' AND d.pr IS NULL AND d.head IS NULL AND d.digest IS NOT NULL
 AND json_extract(j.task,'$.work')='issue' AND j.status IN ('held','ready')
 AND NOT EXISTS (SELECT 1 FROM paused_projects WHERE project=d.project)
 AND EXISTS (SELECT 1 FROM controls meta, json_each(meta.value,'$.scan.items') item
 WHERE meta.name='intake:'||d.project AND json_extract(item.value,'$.issue')=json_extract(j.task,'$.issue')
 AND json_extract(item.value,'$.closed') IS NULL AND json_extract(item.value,'$.decision') NOT LIKE 'blocked by %'
 AND json_extract(item.value,'$.decision')!='incomplete dependencies')
 AND EXISTS (SELECT 1 FROM events e WHERE e.job=d.job AND e.time>=d.updated AND e.detail IN
 ('Reconciliation held. Conflict requires review of published branch or exhausted repairs',
 'Reconciliation held. Base changed. Reassess against latest main.',
 'Reconciliation held. Reconciliation budget exhausted or invalid base'))`;
export function retryReconciliation(q: Queue, job: string, updated: number) {
  return q.tx(() => {
    const row = q.db
      .prepare(retryable + " AND d.job=? AND d.updated=?")
      .get(job, updated);
    if (!row || q.paused(String(row.project))) return false;
    q.db
      .prepare("UPDATE deliveries SET stage='refresh',updated=? WHERE job=?")
      .run(Date.now(), job);
    q.event(job, "Dashboard requested reconciliation against current main");
    return true;
  });
}

type Entry = {
  project: string;
  issue: number;
  title: string;
  decision: string;
  dependencies: Item["dependencies"];
  closed?: boolean;
  reference?: boolean;
};
const activeStages: Record<string, string> = {
  draft: "Opening draft",
  review: "Independent review",
  publish: "Awaiting publication",
  publishing: "Publishing",
  refresh: "Waiting for current main",
  replaying: "Rechecking on current main",
  ci: "Waiting for CI",
  repair: "Correction requested",
  repairing: "Applying corrections",
  merging: "Merging",
  sync: "Checking updated branch",
  scope: "Checking scope",
  queued: "Waiting for a worker",
  running: "Building",
  verifying: "Running checks",
  waiting: "Infrastructure retry",
};
export function issueStatus(
  q: Queue,
  now: number,
  since: number,
  paused: boolean,
  intake: boolean,
  delivery: boolean,
  waits: Map<string, string>,
) {
  const observed = scans(q);
  const { children, descendants } = dependencyGraph(observed);
  const entries = new Map<string, Entry>();
  const retry = new Set(
    q.db
      .prepare(retryable)
      .all()
      .map((r) => r.job),
  );
  for (const [project, scan] of observed)
    for (const item of scan.items) {
      entries.set(key(spec(project).repository, item.issue), {
        project,
        ...item,
      });
      for (const ref of item.dependencies) {
        const p = projects.get(ref.repository);
        const id = key(ref.repository, ref.issue);
        if (p && !entries.has(id))
          entries.set(id, {
            project: p,
            issue: ref.issue,
            title: ref.title,
            reference: true,
            closed: ref.closed,
            decision: "Outside the Ready queue",
            dependencies: [],
          });
      }
    }
  const jobs = q.db
    .prepare(
      `SELECT j.id,j.project,j.status,j.started,j.ended,j.reason,json_extract(j.task,'$.base') base,
 coalesce(json_extract(j.task,'$.issue'),json_extract(j.task,'$.brief.issue'),json_extract(s.task,'$.issue'),json_extract(s.task,'$.brief.issue')) issue,
 coalesce(json_extract(j.task,'$.specialist'),json_extract(j.task,'$.kind')) role,
 v.head revision,v.pr linked,(SELECT json_group_array(json_object('id',x.id,'kind',x.kind)) FROM discussion x WHERE x.root=v.root AND x.head=v.head AND x.outcome='published') notes,
 d.stage,d.root,d.pr,d.updated,d.attempt,b.due,b.turns,c.files,e.value AS effort
 FROM jobs j LEFT JOIN jobs s ON s.id=json_extract(j.task,'$.subject')
 LEFT JOIN revisions v ON v.job=coalesce(json_extract(j.task,'$.parent'),json_extract(j.task,'$.subject'),j.id)
 LEFT JOIN controls e ON e.name='effort:'||j.id
 LEFT JOIN deliveries d ON d.job=j.id LEFT JOIN refresh_budget b ON b.root=d.root LEFT JOIN refresh_conflicts c ON c.job=j.id
 WHERE issue IS NOT NULL ORDER BY j.rowid DESC`,
    )
    .all();
  const history = new Map<string, typeof jobs>();
  for (const j of jobs) {
    const project = String(j.project),
      issue = Number(j.issue);
    const id = key(spec(project).repository, issue);
    if (!history.has(id)) history.set(id, []);
    history.get(id)!.push(j);
    if (
      !entries.has(id) &&
      j.role === "build" &&
      ((j.stage &&
        (!["merged", "closed", "superseded", "local"].includes(
          String(j.stage),
        ) ||
          Number(j.updated) >= since)) ||
        ["queued", "running", "verifying", "review", "waiting"].includes(
          String(j.status),
        ))
    ) {
      const task: Task = JSON.parse(
        String(
          q.db.prepare("SELECT task FROM jobs WHERE id=?").get(j.id!)!.task,
        ),
      );
      entries.set(id, {
        project,
        issue,
        title: workLabel(task),
        decision: "Tracked locally",
        dependencies: [],
      });
    }
  }
  const notices = new Map(
    q.db
      .prepare("SELECT job,detail FROM notices ORDER BY id")
      .all()
      .map((n) => [n.job, n.detail]),
  );
  return [...entries]
    .map(([id, row]) => {
      const { project, issue, title, decision } = row;
      const scan = observed.get(project);
      const runs = history.get(id) ?? [];
      const j =
        runs.find(
          (j) =>
            j.stage &&
            !["superseded", "closed", "merged", "local"].includes(
              String(j.stage),
            ),
        ) ?? runs.find((j) => j.role === "build");
      const blocked = row.dependencies
        .filter((r) => !r.closed)
        .map((r) => key(r.repository, r.issue));
      const waiting = waits.get(String(j?.id));
      const stage = String(j?.stage ?? j?.status ?? "");
      let status = stage,
        reason = activeStages[stage] ?? decision,
        action = "Automatic",
        manual = false;
      const stale =
        !!scan?.error ||
        (!!scan && scan.next > 0 && now > scan.next + 4 * 60000);
      if (row.closed || stage === "merged" || stage === "closed") {
        status = row.closed ? "closed" : stage;
        reason = row.closed ? "Closed on GitHub" : "Delivery " + stage;
        action = "Complete";
      } else if (blocked.length || decision === "incomplete dependencies") {
        status = "blocked";
        reason =
          decision === "incomplete dependencies"
            ? "Dependency list incomplete"
            : blocked.length
              ? "Waiting for dependencies"
              : "Waiting for GitHub";
        action = "Automatic when clear";
      } else if (
        stage === "held" ||
        stage === "local" ||
        stage === "image-wait"
      ) {
        manual = true;
        const hold = notices.get(j!.id);
        reason = String(
          hold && !String(hold).startsWith("Worker blocked or failed")
            ? hold
            : (j!.reason ?? hold ?? "Inspect run history"),
        );
        if (retry.has(j!.id))
          reason =
            "Main moved during review. " +
            (reason.includes("Conflict")
              ? "Patch conflict after " + j!.attempt + " code repairs."
              : reason);
        action =
          retry.has(j!.id) &&
          !row.reference &&
          decision !== "Outside the Ready queue" &&
          delivery
            ? "Retry reconciliation"
            : "Operator review";
      } else if (j) {
        if (j.files && stage === "repairing") {
          status = "resolving";
          reason = "Conflict in " + JSON.parse(String(j.files)).join(", ");
        } else if (stage === "review") {
          const specialists = runs.filter(
            (r) =>
              r.role !== "build" &&
              r.role !== "review" &&
              ["running", "queued", "verifying"].includes(String(r.status)),
          );
          if (specialists.length)
            reason = "Review by " + specialists.map((r) => r.role).join(", ");
        } else if (waiting) reason = waiting;
        if (Number(j.due) > now && stage === "refresh")
          reason = "Waiting for main to settle";
        if (j.stage && !delivery) {
          action = "Delivery paused";
          manual = true;
        }
      } else if (
        /^(already tracked|Waiting|queued|eligible|unable)/.test(decision)
      ) {
        status = "waiting";
      } else {
        status = "ineligible";
        manual = true;
        action = row.reference ? "Check readiness" : "Operator review";
      }
      if (
        action !== "Complete" &&
        (paused || q.paused(project) || (!intake && !j))
      ) {
        manual = true;
        action = paused
          ? "Supervisor paused"
          : q.paused(project)
            ? "Project paused"
            : "Intake off";
      }
      return {
        id,
        project,
        issue,
        title,
        status,
        reason,
        action,
        manual,
        blocked,
        dependencies: row.dependencies.map((r) => key(r.repository, r.issue)),
        unblocks: [...(children.get(id) ?? [])],
        impact: descendants.get(id)?.size ?? 0,
        at: scan?.at,
        next: scan?.next,
        stale,
        error: scan?.error,
        pr: j?.pr,
        base: j?.base,
        branch: spec(project).branch,
        repairs: j?.attempt,
        turns: j?.turns,
        due: j?.due,
        updated: j?.updated,
        retry:
          status === "held" &&
          !row.reference &&
          decision !== "Outside the Ready queue" &&
          !paused &&
          delivery &&
          j &&
          retry.has(j.id)
            ? j.id
            : null,
        files: j?.files ? JSON.parse(String(j.files)) : [],
        runs: runs.slice(0, 30).map((r) => ({
          id: r.id,
          role: r.files ? "conflict resolution" : r.role,
          effort: r.effort,
          status: r.status,
          started: r.started,
          ended: r.ended,
          base: r.base,
          ...(r.linked
            ? {
                pr: r.linked,
                head: r.revision,
                notes: JSON.parse(String(r.notes)),
              }
            : {}),
          reason: String(r.reason ?? "").replace(/^See data\/runs\/.*/, ""),
        })),
      };
    })
    .sort(
      (a, b) =>
        Number(b.manual) - Number(a.manual) ||
        b.impact - a.impact ||
        a.project.localeCompare(b.project) ||
        a.issue - b.issue,
    );
}
