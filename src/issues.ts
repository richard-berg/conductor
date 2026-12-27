import { recoveryRestrictions } from "./recovery-restrictions.ts";
import { recoveryHint } from "./recovery-report.ts";
import type { boardQueue } from "./projects.ts";
import type { Queue } from "./state.ts";
import { projectNames, spec } from "./registry.ts";
import type { Task } from "./policy.ts";
import { workLabel } from "./work-label.ts";
import { guidance, type Handoff } from "./operator-queue.ts";

type Board = ReturnType<typeof boardQueue>;
type Item = {
  closed?: boolean;
  outside?: string;
  priority?: string;
  unlocks?: number;
  waitingSince?: number;
  issue: number;
  title: string;
  dependencies: Board[number]["Dependencies"];
  decision: string;
};
type Scan = {
  items: Item[];
  at: number;
  error?: string;
  fullBoard?: boolean;
  unresolved?: number[];
};
// A saved candidate may pass live checks after recurring intake stops.
// Expire board membership, but retain closure and dependency holds.
export function issueRestricted(item: Item | undefined, freshBoard?: Scan) {
  if (!item) return !!freshBoard?.fullBoard;
  return !!(
    (freshBoard &&
      (item.outside || item.decision === "Outside the Ready queue")) ||
    item.closed ||
    item.decision === "incomplete dependencies" ||
    item.decision.startsWith("blocked by ") ||
    item.dependencies.some((d) => !d.closed)
  );
}
export function observation(
  board: Board,
  decisions: { issue?: number; decision: string }[],
  now: number,
  prior?: Scan,
): Scan {
  const error = decisions.find((d) => !d.issue)?.decision;
  if (error === "unable to confirm board")
    return {
      items: prior?.items ?? [],
      ...(prior?.unresolved ? { unresolved: prior.unresolved } : {}),
      at: prior?.at ?? 0,
      fullBoard: true,
      error,
    };
  const byIssue = new Map(decisions.map((d) => [d.issue, d.decision]));
  // Omitting an issue (or retaining only its historical title) supplies
  // no evidence that a previously observed dependency was cleared.
  const unresolved = new Set(prior?.unresolved);
  for (const item of prior?.items ?? [])
    if (issueRestricted(item)) unresolved.add(item.issue);
  if (!error) for (const row of board) unresolved.delete(row.Issue);
  // Preserve the wait of Ready work skipped by the intake limit or a busy
  // project. A known blocker, failed scan or departure from Ready resets it.
  const pending = new Map(
    prior?.error ? [] : prior?.items.map((r) => [r.issue, r.waitingSince]),
  );
  return {
    at: now,
    fullBoard: true,
    ...(unresolved.size ? { unresolved: [...unresolved] } : {}),
    ...(error ? { error } : {}),
    items: board.map((r) => ({
      issue: r.Issue,
      priority: r.Priority,
      unlocks: r.Unlocks,
      title: r.Title,
      dependencies: r.Dependencies,
      ...(!error &&
      !r.Outside &&
      !r.BlockedBy &&
      r.Dependencies.every((d) => d.closed) &&
      (!byIssue.has(r.Issue) ||
        byIssue.get(r.Issue) === "already tracked or project busy")
        ? { waitingSince: pending.get(r.Issue) ?? now }
        : {}),
      ...(r.Outside ? { outside: r.Outside } : {}),
      decision:
        r.BlockedBy === "incomplete" ||
        (r.BlockedBy && !r.Dependencies.some((d) => !d.closed))
          ? "incomplete dependencies"
          : r.Outside
            ? "Outside the Ready queue"
            : r.BlockedBy
              ? "blocked by " + r.BlockedBy
              : (byIssue.get(r.Issue) ?? error ?? "Waiting for next intake"),
    })),
  };
}
export function scans(q: Queue) {
  const scans = new Map<string, Scan & { next: number }>();
  for (const row of q.db
    .prepare(
      "SELECT substr(name,8) project,value FROM controls WHERE name LIKE 'intake:%'",
    )
    .all()) {
    const { scan, next } = JSON.parse(String(row.value));
    if (scan && projectNames.includes(String(row.project)))
      scans.set(String(row.project), { ...scan, next });
  }
  return scans;
}
export function freshScan(scan: Scan & { next: number }, now: number) {
  return (
    !scan.error && scan.at <= now && scan.next > 0 && now <= scan.next + 240000
  );
}
export function freshScans(observed: ReturnType<typeof scans>, now: number) {
  return new Map([...observed].filter(([, scan]) => freshScan(scan, now)));
}
const key = (repo: string, n: number) => repo + "#" + n;
const projects = new Map(projectNames.map((p) => [spec(p).repository, p]));
// Keep repository identity on every edge. Walk each descendant once, even
// through diamonds or malformed cyclic data. Only open edges affect priority.
export function dependencyGraph(observations: Map<string, Scan>) {
  const children = new Map<string, Set<string>>();
  const last = new Map<string, Set<string>>();
  const known = new Set<string>(),
    ready = new Set<string>();
  for (const [project, scan] of observations) {
    const repo = spec(project).repository;
    for (const row of scan.items) {
      if (row.closed) continue;
      const node = key(repo, row.issue);
      if (!scan.error) {
        known.add(node);
        if (!row.outside && row.decision !== "Outside the Ready queue")
          ready.add(node);
      }
      const open = [
        ...new Map(
          row.dependencies
            .filter((r) => !r.closed)
            .map((r) => [key(r.repository, r.issue), r]),
        ).values(),
      ];
      for (const ref of open) {
        if (
          !ref.repository ||
          !Number.isSafeInteger(ref.issue) ||
          ref.issue <= 0
        )
          continue;
        const id = key(ref.repository, ref.issue);
        const child = key(repo, row.issue);
        if (!children.has(id)) children.set(id, new Set());
        children.get(id)!.add(child);
        if (
          open.length === 1 &&
          id !== child &&
          row.decision !== "incomplete dependencies"
        ) {
          if (!last.has(id)) last.set(id, new Set());
          last.get(id)!.add(child);
        }
      }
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
  // Last open edge does not imply immediate progress on a backlog item,
  // missing vertex or dependency cycle. Admission still checks every gate.
  const immediate = new Map<string, Set<string>>();
  for (const [id, edges] of last) {
    if (!known.has(id)) continue;
    const ids = [...edges].filter(
      (child) => ready.has(child) && !descendants.get(child)?.has(id),
    );
    if (ids.length) immediate.set(id, new Set(ids));
  }
  return { children, descendants, last, immediate };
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
const retryable = `SELECT d.root,d.job,d.updated,d.project FROM deliveries d JOIN jobs j ON j.id=d.job
 WHERE d.tree IS NULL AND d.stage='held' AND d.pr IS NULL AND d.head IS NULL AND d.digest IS NOT NULL
 AND json_extract(j.task,'$.work')='issue' AND j.status IN ('held','ready')
 AND NOT EXISTS (SELECT 1 FROM paused_projects WHERE project=d.project)
 AND EXISTS (SELECT 1 FROM controls meta, json_each(meta.value,'$.scan.items') item
 WHERE meta.name='intake:'||d.project AND json_extract(item.value,'$.issue')=json_extract(j.task,'$.issue')
 AND json_extract(item.value,'$.outside') IS NULL AND json_extract(item.value,'$.decision')!='Outside the Ready queue'
 AND json_extract(item.value,'$.closed') IS NULL AND json_extract(item.value,'$.decision') NOT LIKE 'blocked by %'
 AND json_extract(item.value,'$.decision')!='incomplete dependencies')
 AND EXISTS (SELECT 1 FROM events e WHERE e.job=d.job AND e.time>=d.updated AND e.detail IN
 ('Reconciliation held. Conflict requires review of published branch or exhausted repairs',
 'Reconciliation held. Base changed. Reassess against latest main.',
 'Reconciliation held. Reconciliation budget exhausted or invalid base'))`;
export function retryReconciliation(
  q: Queue,
  job: string,
  updated: number,
  selected?: () => string | undefined,
) {
  return q.tx(() => {
    const row = q.db
      .prepare(retryable + " AND d.job=? AND d.updated=?")
      .get(job, updated);
    if (
      !row ||
      q.paused(String(row.project)) ||
      recoveryRestrictions(q.db, String(row.project), String(row.root), job)
        .length ||
      (selected && !selected())
    )
      return false;
    q.db
      .prepare("UPDATE deliveries SET stage='refresh',updated=? WHERE job=?")
      .run(Date.now(), job);
    q.event(job, "Dashboard requested reconciliation against current main");
    return true;
  });
}

// For display only. Follow host-recorded links within one project. Old manual
// builds predate the issue field and used the same prefix recognized by intake.
export function assignmentIssues(q: Queue) {
  const jobs = q.db
    .prepare(
      `SELECT j.id,j.project,
    coalesce(json_extract(j.task,'$.issue'),json_extract(j.task,'$.brief.issue')) issue,
    json_extract(j.task,'$.manual') manual,json_extract(j.task,'$.kind') kind,
    coalesce(json_extract(j.task,'$.subject'),json_extract(j.task,'$.parent')) subject,
    i.previous,d.root FROM jobs j LEFT JOIN integrations i ON i.job=j.id
    LEFT JOIN deliveries d ON d.job=j.id`,
    )
    .all();
  const byId = new Map(jobs.map((j) => [j.id, j]));
  const result = new Map<string, number>();
  for (const job of jobs) {
    const seen = new Set();
    const pending = [job];
    while (pending.length) {
      const j = pending.pop()!;
      if (seen.has(j.id) || j.project !== job.project) continue;
      seen.add(j.id);
      const prefix = j.project + "-";
      const legacy =
        j.manual === 1 && j.kind === "build" && String(j.id).startsWith(prefix)
          ? /^([1-9]\d*)-/.exec(String(j.id).slice(prefix.length))?.[1]
          : undefined;
      const issue = Number(j.issue ?? legacy);
      if (Number.isSafeInteger(issue) && issue > 0) {
        result.set(String(job.id), issue);
        break;
      }
      for (const ref of [j.root, j.previous, j.subject]) {
        const parent = byId.get(ref);
        if (parent) pending.push(parent);
      }
    }
  }
  return result;
}
type Entry = Item & {
  project: string;
  reference?: boolean;
};
// References are evidence about prerequisites, never intake approvals. A
// real observation from the owning repository takes precedence over a link.
function boardEntries(observed: ReturnType<typeof scans>) {
  const entries = new Map<string, Entry>();
  for (const [project, scan] of observed)
    for (const item of scan.items) {
      entries.set(key(spec(project).repository, item.issue), {
        project,
        ...item,
      });
      for (const ref of item.dependencies) {
        const p = projects.get(ref.repository);
        const id = key(ref.repository, ref.issue);
        if (
          p &&
          !entries.has(id) &&
          Number.isSafeInteger(ref.issue) &&
          ref.issue > 0
        )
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
  return entries;
}

// Keep the last observed graph for investigation, including a failed
// refresh. Only fresh edges may contribute to the immediate count.
export function boardImpact(q: Queue, now: number) {
  const observed = scans(q);
  const entries = boardEntries(observed);
  const graph = dependencyGraph(observed);
  const fresh = freshScans(observed, now);
  const current = fresh.size === observed.size ? graph : dependencyGraph(fresh);
  const actionable = new Set<string>();
  const stale = new Set<string>();
  for (const [id, item] of entries) {
    if (
      !item.closed &&
      !item.outside &&
      !item.reference &&
      item.decision !== "Outside the Ready queue"
    )
      actionable.add(id);
    if (!fresh.has(item.project) && !item.reference) stale.add(id);
  }
  // Follow all upstream edges once, even through a cycle or backlog chain.
  for (const set of [actionable, stale])
    for (const id of set)
      for (const edge of entries.get(id)?.dependencies ?? [])
        if (!edge.closed) set.add(key(edge.repository, edge.issue));
  return {
    ...graph,
    immediate: current.immediate,
    observed,
    entries,
    actionable,
    stale,
  };
}

export function dependencyProblem(
  id: string,
  row: Entry,
  descendants: ReturnType<typeof dependencyGraph>["descendants"],
) {
  if (row.decision === "incomplete dependencies")
    return "Dependency list incomplete";
  for (const ref of row.dependencies) {
    if (ref.closed) continue;
    const parent = key(ref.repository, ref.issue);
    if (parent === id || descendants.get(id)?.has(parent))
      return "Dependency cycle";
    if (
      !projects.has(ref.repository) ||
      !Number.isSafeInteger(ref.issue) ||
      ref.issue <= 0
    )
      return "Dependency outside registered projects or missing identity";
  }
}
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
  links = assignmentIssues(q),
  notes: Handoff[] = [],
  hasReport: (id: string) => boolean = () => false,
  allowRetry = true,
) {
  const {
    observed,
    children,
    descendants,
    last,
    immediate,
    entries,
    actionable,
    stale: staleImpact,
  } = boardImpact(q, now);
  const retry = new Set(
    q.db
      .prepare(retryable)
      .all()
      .filter(
        (r) =>
          !recoveryRestrictions(
            q.db,
            String(r.project),
            String(r.root),
            String(r.job),
          ).length,
      )
      .map((r) => r.job),
  );
  const jobs = q.db
    .prepare(
      `SELECT j.id,j.project,j.status,j.started,j.ended,j.reason,json_extract(j.task,'$.base') base,
 coalesce(json_extract(j.task,'$.parent'),json_extract(j.task,'$.subject')) subject,
 p.decision AS verdict,
 coalesce(json_extract(j.task,'$.specialist'),json_extract(j.task,'$.kind')) role,
 v.head revision,v.pr linked,(SELECT json_group_array(json_object('id',x.id,'kind',x.kind)) FROM discussion x WHERE x.root=v.root AND x.head=v.head AND x.outcome='published') notes,
 d.stage,d.root,d.pr,d.updated,d.attempt,b.due,b.turns,c.files,e.value AS effort
 FROM jobs j LEFT JOIN panel_results p ON p.job=j.id
 LEFT JOIN revisions v ON v.job=coalesce(json_extract(j.task,'$.parent'),json_extract(j.task,'$.subject'),j.id)
 LEFT JOIN controls e ON e.name='effort:'||j.id
 LEFT JOIN deliveries d ON d.job=j.id LEFT JOIN refresh_budget b ON b.root=d.root LEFT JOIN refresh_conflicts c ON c.job=j.id
 WHERE j.id IN (SELECT value FROM json_each(?)) ORDER BY j.rowid DESC`,
    )
    .all(JSON.stringify([...links.keys()]));
  const history = new Map<string, typeof jobs>();
  const receipts = new Map<string, { id: string; state: string; commit: string; next: string }>();
  for (const row of q.db.prepare(
    `SELECT name,value FROM controls WHERE name GLOB 'reverify-receipt:*'
      ORDER BY rowid DESC`,
  ).all()) {
    const r = JSON.parse(String(row.value));
    if (row.name === "reverify-receipt:" + r.id && r.protocol === 1 &&
      r.action === "reverify" && !receipts.has(r.root))
      receipts.set(r.root, { id: r.id, state: r.state, commit: r.commit, next: r.next });
  }
  for (const j of jobs) {
    const project = String(j.project),
      issue = links.get(String(j.id))!;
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
        (!j.stage &&
          j.status === "held" &&
          (receipts.has(String(j.id)) || q.db
            .prepare("SELECT 1 FROM controls WHERE name IN (?,?,?)")
            .get("recovery-note:" + j.id, "partial:" + j.id, "export:" + j.id))) ||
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
        title:
          !j.stage && j.status === "held"
            ? "Held issue #" + issue
            : workLabel(task),
        decision: "Tracked locally",
        dependencies: [],
      });
    }
  }
  const notices = new Map(
    q.db
      .prepare(
        "SELECT job,detail FROM notices WHERE job IS NOT NULL ORDER BY id",
      )
      .all()
      .map((n) => [n.job, n.detail]),
  );
  return [...entries]
    .map(([id, row]) => {
      const { project, issue, title, decision } = row;
      const scan = observed.get(project);
      const runs = history.get(id) ?? [];
      const current = runs.filter(
        (r) =>
          r.stage &&
          !["superseded", "closed", "merged"].includes(String(r.stage)),
      );
      const j =
        current.find((r) => r.stage !== "local") ??
        runs.find(
          (r) =>
            r.role === "build" &&
            ["queued", "running", "verifying", "waiting", "review"].includes(
              String(r.status),
            ),
        ) ??
        current[0] ??
        runs.find((r) => r.role === "build");
      const blocked = row.dependencies
        .filter((r) => !r.closed)
        .map((r) => key(r.repository, r.issue));
      const waiting = waits.get(String(j?.id));
      const stage = String(j?.stage ?? j?.status ?? "");
      let status = stage,
        reason = activeStages[stage] ?? decision,
        action = "Automatic",
        category = "",
        detail = "",
        manual = false;
      const evidence: {
        id: string;
        role: string;
        outcome: string;
        report: boolean;
      }[] = [];
      const notice = String(notices.get(j?.id ?? null) ?? "");
      const failure = String(j?.reason ?? "").replace(
        /^See data\/runs\/.*/,
        "",
      );
      const stale = !!scan && !freshScan(scan, now);
      const canRetry =
        allowRetry &&
        stage === "held" &&
        !paused &&
        delivery &&
        !row.reference &&
        !row.outside &&
        retry.has(j?.id ?? null);
      if (row.closed || stage === "merged" || stage === "closed") {
        status = row.closed ? "closed" : stage;
        reason = row.closed ? "Closed on GitHub" : "Delivery " + stage;
        action = "Complete";
      } else if (!j && decision.startsWith("Prerequisite • ")) {
        status = "blocked";
        category = "Engineering";
        reason = decision.slice("Prerequisite • ".length);
        action = "Resolve prerequisite";
        detail =
          "Intake rechecks the approved issue, pinned files and validation image before queuing implementation.";
        manual = true;
      } else if (blocked.length || decision === "incomplete dependencies") {
        const problem = dependencyProblem(id, row, descendants);
        status = "blocked";
        reason = problem ?? "Waiting for dependencies";
        action = row.outside
          ? "Complete prerequisites, then check readiness"
          : "Automatic when clear";
        if (problem) {
          manual = actionable.has(id);
          category = "Investigation";
          action =
            problem === "Dependency cycle"
              ? "Resolve dependency cycle on GitHub"
              : "Check dependencies on GitHub";
        }
      } else if (
        stage === "held" ||
        stage === "local" ||
        stage === "image-wait"
      ) {
        manual = true;
        const builds = current.length ? current : [j!];
        const ids = builds.map((b) => String(b.id));
        for (const b of builds) {
          for (const run of [
            b,
            ...runs.filter(
              (r) =>
                r.subject === b.id &&
                (r.role === "review" ||
                  r.status === "held" ||
                  r.verdict === "repair"),
            ),
          ]) {
            const report = hasReport(String(run.id));
            if (run.role === "review" && !report && !run.verdict) continue;
            evidence.push({
              id: String(run.id),
              role: String(run.role),
              outcome: String(run.verdict ?? run.stage ?? run.status),
              report,
            });
          }
        }
        reason =
          [failure, notice]
            .filter(
              (s) =>
                s && !/^(Worker blocked or failed|Job held\. Inspect)/.test(s),
            )
            .join(" · ") || "Inspect run history";
        if (
          stage === "local" &&
          current.length > 1 &&
          current.every((b) => b.stage === "local")
        )
          reason =
            current.length + " reviewed local patches awaiting integration";
        if (canRetry) {
          reason =
            "Main moved during review. " +
            (reason.includes("Conflict")
              ? "Patch conflict after " + j!.attempt + " code repairs."
              : reason);
          category = "Engineering";
          action = "Retry reconciliation";
        } else {
          ({ category, action, detail } = guidance(
            stage,
            reason,
            builds.some((b) => !!b.pr),
            ids,
            builds.every((b) => (b.stage ?? b.status) === stage) ? notes : [],
          ));
        }
        if (stage === "held" && builds.length === 1 && j) {
          const hint = recoveryHint(q, String(j.id), j.updated, j.ended);
          if (hint) detail = [detail, hint].filter(Boolean).join(" ");
        }
      } else if (
        stage === "superseded" &&
        !row.reference &&
        !row.outside &&
        decision !== "Tracked locally"
      ) {
        manual = true;
        category = "Investigation";
        reason =
          "Earlier work was superseded. Intake still sees the assignment.";
        action = "Check replacement work";
        detail =
          "Check the replacement branch, remaining requirements and current owner before starting another build.";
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
          category = "Investigation";
          manual = true;
        }
      } else if (row.outside || row.reference) {
        status = "outside";
        manual = actionable.has(id);
        category = manual ? "Decision" : "";
        action = manual ? "Decide readiness" : "Outside intake";
        detail = manual
          ? "This prerequisite affects approved work. Check its scope and approval on GitHub before changing readiness."
          : "";
      } else if (
        /^(already tracked|Waiting|queued|eligible|unable)/.test(decision)
      ) {
        status = "waiting";
      } else {
        status = "ineligible";
        manual = true;
        ({ category, action, detail } = guidance(
          status,
          reason,
          false,
          [],
          [],
        ));
      }
      if (
        action !== "Complete" &&
        (manual || (status !== "outside" && status !== "blocked")) &&
        (paused || q.paused(project) || (!intake && !j))
      ) {
        manual = true;
        category = "Investigation";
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
        category,
        detail,
        evidence,
        reverify: receipts.get(String(j?.id)),
        outside: row.outside,
        last: [...(last.get(id) ?? [])],
        manual,
        blocked,
        dependencies: row.dependencies.map((r) => key(r.repository, r.issue)),
        unblocks: [...(children.get(id) ?? [])],
        impact: descendants.get(id)?.size ?? 0,
        staleImpact: staleImpact.has(id),
        immediate: immediate.get(id)?.size ?? 0,
        at: scan?.at,
        next: scan?.next,
        stale,
        error: scan?.error,
        pr: j?.pr,
        matchingPr:
          Number(/^existing pull request #(\d+)/.exec(decision)?.[1]) || null,
        base: j?.base,
        branch: spec(project).branch,
        repairs: j?.attempt,
        turns: j?.turns,
        due: j?.due,
        updated: j?.updated,
        retry: canRetry && status === "held" ? j!.id : null,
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
