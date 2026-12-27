import { decision, type Context, type DecisionView } from "./decision.ts";
import type { Queue } from "./state.ts";
import type { Task } from "./policy.ts";
import { workDetails, workLabel } from "./work-label.ts";
import { DatabaseSync } from "node:sqlite";
import { setImmediate } from "node:timers/promises";

type Category =
  | "Needs my decision"
  | "Agents working"
  | "Engineering blocked"
  | "Investigate"
  | "History";
type Evidence = { at: number | null; text: string };
type Job = {
  id: string;
  project: string;
  kind: string;
  parent: string | null;
  issue: number | null;
  status: string;
  updated: number | null;
  reason: string | null;
};
type Group = {
  project: string;
  history: Evidence[];
  unread: number;
  receipt?: string;
  reconciling?: string;
};
const date = (ms: unknown) =>
  typeof ms === "number" && ms > 0 && Number.isFinite(new Date(ms).getTime())
    ? ms
    : null;

// Attach symptoms only through recorded identities. Never merge two assignments
// on the same issue, or interpret a notice, title or review body as intent.
function sources(q: Queue) {
  const rows = q.db
    .prepare(
      `SELECT id,project,status,reason,json_extract(task,'$.kind') kind,
    coalesce(ended,started,(SELECT max(at) FROM history WHERE job=jobs.id AND phase=jobs.status)) updated,
    coalesce(json_extract(task,'$.subject'),json_extract(task,'$.parent')) parent,
    coalesce(json_extract(task,'$.issue'),json_extract(task,'$.brief.issue')) issue
    FROM jobs ORDER BY rowid`,
    )
    .all() as Job[];
  const jobs = new Map(rows.map((j) => [j.id, j]));
  const order = new Map(rows.map((j, i) => [j.id, i]));
  const roots = new Map<string, string>();
  const groups = new Map<string, Group>();
  function group(id: string, project = jobs.get(id)?.project ?? "Unassigned") {
    if (!groups.has(id)) groups.set(id, { project, history: [], unread: 0 });
    return groups.get(id)!;
  }
  for (const d of q.db
    .prepare("SELECT root,job,project FROM deliveries")
    .all()) {
    const root = String(d.root);
    group(root, String(d.project));
    roots.set(root, root);
    roots.set(String(d.job), root);
  }
  for (const v of q.db
    .prepare("SELECT root,job,head,pr,created FROM revisions ORDER BY created")
    .all()) {
    const root = String(v.root),
      job = String(v.job);
    const g = groups.get(root);
    if (!g || jobs.get(job)?.project !== g.project) continue;
    if (!roots.has(job)) roots.set(job, root);
    g.history.push({
      at: date(v.created),
      text: `Revision · ${job} · PR #${v.pr} · ${v.head}`,
    });
  }
  const successor = new Map<string, string>();
  for (const r of q.db
    .prepare(
      `SELECT previous,job FROM integrations WHERE mode IS NOT 'diagnostic'
    UNION SELECT job,previous FROM integrations WHERE mode='diagnostic'
    UNION SELECT substr(name,12),value FROM controls WHERE name GLOB 'superseded:*'`,
    )
    .all())
    successor.set(String(r.previous), String(r.job));
  // The same two exact host reservation records as previousAttempt.
  for (const e of q.db
    .prepare(
      "SELECT job,detail FROM events WHERE detail GLOB 'Bounded repair of *' OR detail GLOB 'Infrastructure retry *'",
    )
    .all()) {
    const repair = /^Bounded repair of ([-a-z0-9]+)$/.exec(String(e.detail));
    const retry =
      /^Infrastructure retry ([-a-z0-9]+) reserved without another repair$/.exec(
        String(e.detail),
      );
    const old = jobs.get(repair?.[1] ?? String(e.job)),
      next = jobs.get(retry?.[1] ?? String(e.job));
    if (
      (repair || retry) &&
      old?.kind === "build" &&
      next?.kind === "build" &&
      old.issue === next.issue &&
      order.get(old.id)! < order.get(next.id)! &&
      !successor.has(old.id)
    )
      successor.set(old.id, next.id);
  }
  function resolve(id: string) {
    const seen = new Set<string>();
    let key = id;
    while (!roots.has(key)) {
      if (seen.has(key)) return id;
      seen.add(key);
      const j = jobs.get(key);
      const next = j?.parent ?? successor.get(key);
      if (!next || !j || jobs.get(next)?.project !== j.project) break;
      key = next;
    }
    return roots.get(key) ?? key;
  }
  for (const j of rows) {
    const root = resolve(j.id);
    if (
      j.kind === "build" ||
      groups.has(root) ||
      jobs.get(root)?.kind === "build"
    ) {
      const g = group(root);
      g.history.push({
        at: date(j.updated),
        text: [j.kind, j.id, j.status, j.reason].filter(Boolean).join(" · "),
      });
    }
  }
  const proposals = new Map<
    string,
    { state: string; title: string; at: number | null }
  >();
  for (const r of q.db
    .prepare(
      `SELECT id,project,state,created,
    CASE WHEN json_valid(plan) THEN json_extract(plan,'$.item.title') END title
    FROM proposals`,
    )
    .all()) {
    const id = String(r.id);
    proposals.set(id, {
      state: String(r.state),
      title: String(r.title ?? id),
      at: date(r.created),
    });
    if (["operator", "private", "awaiting issue"].includes(String(r.state)))
      group(id, String(r.project));
  }
  for (const n of q.db
    .prepare(
      `SELECT n.id,n.job,n.time,coalesce(p.detail,n.detail) detail,p.id pending
    FROM notices n LEFT JOIN pending_notices p ON p.id=n.id ORDER BY n.id DESC`,
    )
    .iterate()) {
    const id = n.job ? resolve(String(n.job)) : "notice-" + n.id;
    const g = group(id);
    if (n.pending) g.unread++;
    g.history.push({
      at: date(n.time),
      text: `Notice ${n.id} · ${n.job ?? "Unassigned"} · ${n.detail}`,
    });
  }
  for (const r of q.db
    .prepare(
      "SELECT name,value FROM controls WHERE name GLOB 'reverify-receipt:*' ORDER BY json_extract(value,'$.updated') DESC,rowid DESC",
    )
    .all()) {
    const receipt = JSON.parse(String(r.value));
    if (
      r.name !== "reverify-receipt:" + receipt.id ||
      receipt.protocol !== 1 ||
      receipt.action !== "reverify"
    )
      continue;
    const g = groups.get(resolve(receipt.root));
    if (!g) continue;
    g.receipt ??= `Last Reverify receipt · ${receipt.state} · ${receipt.id}`;
    if (receipt.state === "reconciling") g.reconciling ??= receipt.next;
    g.history.push({
      at: date(receipt.updated),
      text: `Reverify receipt ${receipt.id} · ${receipt.state} · ${receipt.next} · commit ${receipt.commit} · release ${receipt.release}`,
    });
  }
  return { groups, jobs, proposals };
}

function category(v: DecisionView): Category {
  if (v.blockers.some((b) => b.id === "reconcile")) return "Investigate";
  if (v.retired) return "History";
  if (v.needsDecision) return "Needs my decision";
  if (v.next.owner === "engineering" || v.next.owner === "image maintainer")
    return "Engineering blocked";
  if (v.scheduled && v.next.owner === "supervisor") return "Agents working";
  return "Investigate";
}

function assignment(v: DecisionView, t: Task, g: Group, now: number) {
  const { target, candidate, pull, repairs } = v;
  const details = workDetails(t);
  const checked = date(pull?.checked);
  // Held PRs become due for observation after five minutes (handoffs.ts).
  // This says nothing about branch movement, CI results or a reserved job.
  const due =
    checked &&
    target.pr &&
    target.deliveryHead &&
    v.stage === "held" &&
    !v.retired &&
    !v.context.paused &&
    !v.restrictions.includes("project-pause")
      ? checked + 300000
      : null;
  const questions = v.history.filter(
    (h) =>
      v.questions.some((q) => q.state === "pending" && q.id === h.event.id) &&
      v.needsDecision,
  );
  const phases = [
    ...new Set(v.active.map((j) => `${j.specialist ?? j.kind} ${j.status}`)),
  ];
  if (v.deliveryPhase) phases.push("delivery " + v.deliveryPhase);
  const evidence = [
    ...questions.map(
      (h) =>
        `Question · ${h.topic.behavior} · ${h.topic.audience} · ${h.topic.assumptions}`,
    ),
    ...v.blockers.map(
      (b) =>
        `${b.owner} · ${b.id} · ${b.resolution} Affects ${b.affects.join(", ")} · evidence ${b.evidence}`,
    ),
    `Assignment ${target.root} · attempt ${target.attempt} · product question ${v.questionStatus} · decision ${v.revision}`,
    `Scope · ${target.paths.join(", ") || "No paths recorded"} · requirements ${target.requirements}`,
    `Base ${candidate.base} · recorded head ${candidate.head ?? "unknown"} · patch ${candidate.patch ?? "unknown"} · bytes ${candidate.bytes}`,
    `Repairs spent ${repairs.spent} · ordinary limit ${repairs.ordinary} · ceiling ${repairs.ceiling} · follow-ups ${v.followUps}`,
  ];
  if (details.summary) evidence.push(details.summary);
  for (const f of v.findings)
    evidence.push(`Independent review · ${f.role} · ${f.decision} · ${f.job}`);
  if (v.recovery)
    evidence.push(
      `Recovery receipt ${v.recovery.receipt ?? "unknown"} · ${v.recovery.state} · due ${date(v.recovery.due) ? new Date(v.recovery.due!).toISOString() : "unknown"}`,
    );
  if (v.replaySource)
    evidence.push("Earlier replay source · " + v.replaySource.head);
  for (const h of v.history)
    g.history.push({
      at: date(h.event.occurred),
      text: [
        h.event.reason,
        h.event.outcome,
        h.event.id,
        h.event.actor,
        h.topic.behavior,
        h.rationale,
        h.source,
      ].join(" · "),
    });
  for (const r of v.receipts)
    g.history.push({
      at: null,
      text: `Receipt ${r.id} · ${r.outcome} · ${r.head}`,
    });
  for (const r of v.reviews)
    g.history.push({
      at: null,
      text: `Review · ${r.attempt} · ${r.phase} · ${r.action} · ${r.reason} · ${r.blockers} blockers · ${r.revision}`,
    });
  const observation = pull
    ? `PR observation · ${pull.state} · ${checked ? new Date(checked).toISOString() : "time unknown"}` +
      (due
        ? ` · ${now > due ? "overdue since" : "due"} ${new Date(due).toISOString()}`
        : "")
    : "";
  return {
    category: g.reconciling ? "Investigate" : category(v),
    title: workLabel(t),
    source: details.kind,
    issue: target.issue,
    pr: target.pr,
    base: candidate.base,
    head: candidate.head,
    patch: candidate.patch,
    citation: details.source,
    line: details.line,
    stage: v.observedClosed ? "verified closed" : v.stage,
    schedule: phases.join(", ") || "No job or delivery scheduled",
    next: g.reconciling
      ? { owner: "supervisor", action: g.reconciling }
      : v.next,
    observation,
    evidence,
    since: date(questions[0]?.event.occurred) ?? date(v.updated),
  };
}

// Use a separate read-only snapshot for file-backed queues. Yield between
// decisions without keeping a transaction on the supervisor's connection.
// In-memory fixtures have no second connection and complete synchronously.
export async function inbox(queue: Queue, context: Context, now = Date.now()) {
  const path = queue.db.location();
  const db = path ? new DatabaseSync(path, { readOnly: true }) : queue.db;
  const q: Queue = Object.create(queue, { db: { value: db } });
  if (!path && db.isTransaction)
    throw Error("Expected an independent inbox read");
  try {
    q.db.exec("BEGIN");
    const { groups, jobs, proposals } = sources(q);
    const task = q.db.prepare("SELECT task FROM jobs WHERE id=?");
    const impact = q.db.prepare(
      "SELECT downstream FROM issue_impact WHERE project=? AND issue=?",
    );
    const rows = [];
    let start = performance.now();
    for (const [id, g] of groups) {
      if (path && performance.now() - start >= 12) {
        await setImmediate();
        start = performance.now();
      }
      const v = decision(q, id, context, now);
      const proposal = proposals.get(id);
      const operator = proposal?.state === "operator";
      const pending =
        operator ||
        proposal?.state === "private" ||
        proposal?.state === "awaiting issue";
      const investigate =
        pending ||
        (!proposal && (g.unread > 0 || jobs.get(id)?.kind === "build"));
      const row = v
        ? assignment(
            v,
            JSON.parse(String(task.get(v.target.attempt)!.task)),
            g,
            now,
          )
        : {
            category: operator
              ? "Needs my decision"
              : investigate
                ? "Investigate"
                : "History",
            title: proposal?.title ?? id,
            source: proposal ? "Proposal" : "Unlinked evidence",
            issue: null,
            pr: null,
            stage: proposal?.state ?? jobs.get(id)?.status ?? "Unknown",
            schedule: "Schedule unknown",
            next: {
              owner: operator ? "operator" : "unknown",
              action: pending
                ? "Inspect the recorded proposal."
                : investigate
                  ? "Inspect the source. Current assignment unconfirmed."
                  : "Inspect history only.",
            },
            observation: "",
            evidence: [],
            since: proposal?.at ?? null,
          };
      g.history.sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
      rows.push({
        id,
        ...g,
        ...row,
        since:
          row.since ??
          date(jobs.get(id)?.updated) ??
          g.history.at(-1)?.at ??
          null,
        impact: row.issue
          ? (impact.get(g.project, row.issue)?.downstream ?? null)
          : null,
      });
    }
    return rows;
  } finally {
    if (path) db.close();
    else db.exec("ROLLBACK");
  }
}
