import { decision, type Context, type DecisionView } from "./decision.ts";
import type { Queue } from "./state.ts";
import { assignmentIssues } from "./issues.ts";
import { digest } from "./publisher.ts";
import { operator } from "./identity.ts";
import { history as reviewHistory } from "./review-history.ts";
import type { Task } from "./policy.ts";
import { workDetails, workLabel } from "./work-label.ts";
import { initiativeLink } from "./delivery.ts";
import { integrationObservations } from "./integration.ts";
import { pilotObservation } from "./pilot-merge.ts";
import { pilotProject } from "./pilot-scope.ts";
import { projectNames, spec } from "./registry.ts";
import { boardImpact, dependencyProblem, issueRestricted } from "./issues.ts";
import { guidance } from "./operator-queue.ts";
import { objectiveImpact } from "./ranking.ts";
import {
  targetKey,
  type Evidence as PushEvidence,
  type Health,
  type Incident,
  type Target,
} from "./main-health.ts";
import { targetAction, targetFor } from "./watch-main.ts";
import { classify, effort } from "./main-repair.ts";
import { denialState, issueObservation, remedy } from "./denials.ts";
import { DatabaseSync } from "node:sqlite";
import { setImmediate } from "node:timers/promises";

export type Category =
  | "Needs my decision"
  | "Agents working"
  | "Engineering blocked"
  | "Investigate"
  | "History";
type Evidence = {
  at: number | null;
  text: string;
  job?: string;
  notice?: number;
  unread?: boolean;
  alert?: string;
  delivery?: string;
  pr?: number;
  head?: string;
  finding?: { kind: string; id: number };
};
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
  reverifyReceipt?: { id: string; state: string };
  reconciling?: string;
};
const date = (ms: unknown) =>
  typeof ms === "number" && ms > 0 && Number.isFinite(new Date(ms).getTime())
    ? ms
    : null;

const pendingStates = new Set([
  "operator",
  "private",
  "awaiting issue",
  "filing",
]);
const mainKeys = new Map(
  projectNames.map((project) => ["main-" + project, project]),
);
export const observationInterval = 300000;
export const dailySummary = "@daily";

// health() initializes storage. Read only recorded observations for the
// registered target, including an open incident after its notice was seen.
function persistentUncertainty(state: Health) {
  return (
    state.uncertainSince !== undefined &&
    state.at - state.uncertainSince >= 2 * 60000
  );
}

function mainIncidents(
  q: Queue,
  group: (id: string, project: string) => Group,
) {
  const targets = new Map<string, { target: Target; state: Health }>();
  if (!q.hasTable("target_health")) return targets;
  const recorded = q.db.prepare(
    "SELECT value FROM target_health WHERE target=?",
  );
  const closed = q.hasTable("incident_history")
    ? q.db.prepare(
        "SELECT incident,recovery FROM incident_history WHERE target=?",
      )
    : undefined;
  for (const [key, project] of mainKeys) {
    const target = targetFor(project);
    if (!target) continue;
    const scope = targetKey(target);
    const row = recorded.get(scope);
    if (!row) continue;
    const state: Health = JSON.parse(String(row.value));
    targets.set(key, { target, state });
    if (state.open.length || persistentUncertainty(state)) group(key, project);
    const work = effort(q, project);
    if (work && state.open.length) {
      const g = group(key, project);
      g.history.push({ at: date(state.at), text: work.reason });
      if (work.operatorRoots?.length)
        g.history.push({
          at: null,
          text:
            "Linked assignments under existing ownership · " +
            work.operatorRoots.join(", "),
        });
      if (work.operatorPRs?.length)
        g.history.push({
          at: null,
          text:
            "Operator PRs · " + work.operatorPRs.map((n) => "#" + n).join(", "),
        });
    }
    for (const receipt of q.db
      .prepare("SELECT value FROM controls WHERE name GLOB ?")
      .iterate("main-recovery:" + project + ":*")) {
      const record = JSON.parse(String(receipt.value));
      if (record.recovery)
        group(key, project).history.push({
          at: date(record.recovery.evidence.at),
          text: record.reason,
        });
    }
    for (const r of closed?.iterate(scope) ?? []) {
      const incident: Incident = JSON.parse(String(r.incident));
      const recovery: PushEvidence = JSON.parse(String(r.recovery));
      const { history } = group(key, project);
      history.push({
        at: date(recovery.at),
        text: `Verified recovery · ${incident.job} · ${pushText(recovery)}`,
      });
      history.push(...incidentEvidence(incident));
    }
  }
  return targets;
}

function pushText(e: PushEvidence) {
  return `${e.sha} · run ${e.id} attempt ${e.attempt} · observed ${new Date(e.at).toISOString()} · ${e.link}`;
}

function incidentEvidence(i: Incident): Evidence[] {
  const lines: Evidence[] = [
    {
      at: date(i.first.at),
      text: `${i.job} · first failure · ${pushText(i.first)}`,
    },
  ];
  if (i.last.link !== i.first.link)
    lines.push({
      at: date(i.last.at),
      text: `${i.job} · latest failure · ${pushText(i.last)}`,
    });
  if (i.affectedPRs?.length)
    lines.push({
      at: null,
      text: `${i.job} · affected PRs · ${i.affectedPRs.map((n) => "#" + n).join(", ")}`,
    });
  for (const link of i.intermediateLinks ?? [])
    lines.push({ at: null, text: `${i.job} · additional failure · ${link}` });
  return lines;
}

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
      pr: Number(v.pr),
      head: String(v.head),
      text: `Revision · ${job} · PR #${v.pr} · ${v.head}`,
    });
  }
  // A later repair can move the delivery off both endpoints of a replay.
  // Collect the whole attempt graph before following it from known owners.
  const related = new Map<string, string[]>();
  const successor = new Map<string, string>();
  function relate(job: string, prior: string) {
    for (const [from, to] of [
      [job, prior],
      [prior, job],
    ] as const) {
      if (!related.has(from)) related.set(from, []);
      related.get(from)!.push(to);
    }
  }
  for (const row of q.db
    .prepare("SELECT job,previous,mode FROM integrations")
    .all()) {
    const job = String(row.job),
      prior = String(row.previous);
    if (!jobs.has(job) || jobs.get(job)?.project !== jobs.get(prior)?.project)
      continue;
    relate(job, prior);
    if (row.mode === "diagnostic") successor.set(job, prior);
    else successor.set(prior, job);
  }
  for (const r of q.db
    .prepare(
      "SELECT substr(name,12) previous,value job FROM controls WHERE name GLOB 'superseded:*'",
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
      old.project === next.project &&
      old.issue === next.issue &&
      order.get(old.id)! < order.get(next.id)!
    ) {
      relate(next.id, old.id);
      if (!successor.has(old.id)) successor.set(old.id, next.id);
    }
  }
  // Map iteration visits newly attached attempts too. Never overwrite an
  // existing delivery or revision binding, even if the records form a cycle.
  for (const [id, root] of roots) {
    for (const neighbor of related.get(id) ?? []) {
      if (
        !roots.has(neighbor) &&
        groups.get(root)?.project === jobs.get(neighbor)?.project
      )
        roots.set(neighbor, root);
    }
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
  const assignments = new Set(groups.keys());
  for (const j of rows) {
    const root = resolve(j.id);
    if (j.kind === "build") assignments.add(root);
    if (
      j.kind === "build" ||
      j.status === "held" ||
      groups.has(root) ||
      jobs.get(root)?.kind === "build"
    ) {
      const g = group(root);
      g.history.push({
        job: j.id,
        at: date(j.updated),
        text: [j.kind, j.id, j.status, j.reason].filter(Boolean).join(" · "),
      });
    }
  }
  const proposals = new Map<
    string,
    {
      state: string;
      title: string;
      at: number | null;
      project: string;
      signature: string;
      summary: string;
    }
  >();
  for (const r of q.db
    .prepare(
      `SELECT id,project,state,created,base,plan,
    CASE WHEN json_valid(plan) THEN json_extract(plan,'$.item.acceptance') END summary,
    CASE WHEN json_valid(plan) THEN json_extract(plan,'$.item.title') END title
    FROM proposals`,
    )
    .all()) {
    const id = String(r.id);
    proposals.set(id, {
      state: String(r.state),
      title: String(r.title ?? id),
      summary: String(r.summary ?? "").slice(0, 1200),
      signature: proposalSignature(r),
      at: date(r.created),
      project: String(r.project),
    });
    group(id, String(r.project));
  }
  // Alert rows have no job in the raw log. They must never become an input
  // to a workflow that inspects host job notices. Support older read-only DBs.
  const alerts = q.hasTable("inbox_alerts");
  for (const n of q.db
    .prepare(
      `SELECT n.id,n.job,n.time,n.detail,p.detail display,p.id pending,n.notified
    ${alerts ? ",a.item,a.signature,a.retry" : ""}
    FROM notices n LEFT JOIN pending_notices p ON p.id=n.id
    ${alerts ? "LEFT JOIN inbox_alerts a ON a.notice=n.id" : ""} ORDER BY n.id DESC`,
    )
    .iterate()) {
    const key = n.item ?? n.job;
    const id = key ? resolve(String(key)) : "notice-" + n.id;
    const g = group(
      id,
      jobs.get(id)?.project ??
        proposals.get(id)?.project ??
        mainKeys.get(id) ??
        (id === pilotProject && projectNames.includes(id) ? id : undefined),
    );
    if (n.pending) g.unread++;
    g.history.push({
      at: date(n.time),
      notice: Number(n.id),
      unread: !!n.pending,
      ...(n.item && n.item !== dailySummary
        ? {
            alert: String(n.signature),
            delivery: n.notified
              ? "Submitted to Windows"
              : n.retry
                ? "Windows delivery unconfirmed"
                : "Inbox only",
          }
        : {}),
      text:
        `Notice ${n.id} · ${key ?? "Unassigned"} · ${n.display ?? n.detail}` +
        (n.display && n.display !== n.detail
          ? " · Original · " + n.detail
          : ""),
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
    g.reverifyReceipt ??= { id: receipt.id, state: receipt.state };
    g.receipt ??= `Last Reverify receipt · ${receipt.state} · ${receipt.id}`;
    if (receipt.state === "reconciling") g.reconciling ??= receipt.next;
    g.history.push({
      at: date(receipt.updated),
      text: `Reverify receipt ${receipt.id} · ${receipt.state} · ${receipt.next} · commit ${receipt.commit} · release ${receipt.release}`,
    });
  }
  for (const row of q.db
    .prepare(
      `SELECT c.root,c.head,c.kind,c.id,c.outcome,v.pr
    FROM discussion c LEFT JOIN revisions v ON v.root=c.root AND v.head=c.head`,
    )
    .iterate()) {
    const g = groups.get(String(row.root));
    if (!g || !["inline", "review", "issue"].includes(String(row.kind)))
      continue;
    g.history.push({
      at: null,
      text: `PR discussion · ${row.kind} ${row.id} · ${row.outcome} · ${row.head}`,
      ...(row.pr
        ? {
            pr: Number(row.pr),
            finding: { kind: String(row.kind), id: Number(row.id) },
          }
        : {}),
    });
  }
  return {
    groups,
    jobs,
    proposals,
    assignments,
    incidents: mainIncidents(q, group),
    links: assignmentIssues(q),
  };
}

// Project only an actionable handoff. A pause, policy limit or manual
// merge requirement on future work is not itself a request for input.
function handoff(
  v: DecisionView,
): "question" | "feedback" | "review" | "restriction" | undefined {
  if (
    v.retired ||
    v.restrictions.includes("rejected") ||
    v.blockers.some((b) => b.id === "reconcile")
  )
    return;
  if (v.needsDecision) return "question";
  if (v.next.owner === "external approver" && v.denials.open.length)
    return "restriction";
  if (
    v.stage !== "held" ||
    v.scheduled ||
    v.context.paused ||
    v.restrictions.some((r) => ["freeze", "project-pause"].includes(r))
  )
    return;
  if (
    v.feedback &&
    v.blockers.some(
      (b) => b.id === "feedback" && b.resolution === v.next.action,
    )
  )
    return "feedback";
  if (
    v.target.pr &&
    v.candidate.recorded &&
    v.next.owner === "operator" &&
    v.blockers.some(
      (b) =>
        ["approval", "human-merge", "integration-protection"].includes(b.id) &&
        b.resolution === v.next.action,
    )
  )
    return "review";
}
function category(v: DecisionView): Category {
  if (v.blockers.some((b) => b.id === "reconcile")) return "Investigate";
  if (v.retired || v.restrictions.includes("rejected")) return "History";
  if (v.next.owner === "external approver") return "Investigate";
  if (handoff(v)) return "Needs my decision";
  if (v.next.owner === "engineering" || v.next.owner === "image maintainer")
    return "Engineering blocked";
  if (v.scheduled && v.next.owner === "supervisor") return "Agents working";
  return "Investigate";
}

function proposalSignature(r: Record<string, unknown>) {
  return digest(JSON.stringify([r.project, r.base, r.plan, r.created]));
}

// Re-read just the selected decision when a long scan overlaps a write or
// while sending a batch. A heartbeat alone must never starve delivery.
export function currentAlert(
  q: Queue,
  item: string,
  context: Context,
  now: number,
) {
  const v = decision(q, item, context, now);
  if (v) {
    const alert = decisionAlert(q, v);
    if (!alert) return;
    if (
      q.db
        .prepare(
          `SELECT 1 FROM controls WHERE name GLOB 'reverify-receipt:*'
      AND json_extract(value,'$.root')=? AND json_extract(value,'$.state')='reconciling'`,
        )
        .get(item)
    )
      return;
    return alert.signature;
  }
  const proposal = q.db
    .prepare(
      "SELECT project,base,plan,created FROM proposals WHERE id=? AND state='operator'",
    )
    .get(item);
  return proposal ? proposalSignature(proposal) : undefined;
}

function decisionAlert(q: Queue, v: DecisionView) {
  const { target, candidate } = v;
  const kind = handoff(v);
  const feedback =
    kind && v.feedback
      ? q.db
          .prepare(
            `SELECT kind,id,hash FROM discussion
    WHERE root=? AND outcome='feedback' AND (kind='review' OR actor=?) ORDER BY kind,id`,
          )
          .all(target.root, operator)
      : [];
  // Observation time, release, retry counters and raw notices are deliberately
  // absent. Only the scope, current bytes and the open decision can re-alert.
  return kind
    ? {
        kind,
        signature: digest(
          JSON.stringify([
            kind,
            target.scope,
            candidate.base,
            target.pr,
            target.deliveryHead,
            candidate.patch,
            feedback,
            v.questions.filter((q) => q.state === "pending").map((q) => q.id),
            v.blockers
              .filter(
                (b) =>
                  b.id.includes("-denied:") ||
                  ["veto", "feedback", "approval", "human-merge"].includes(
                    b.id,
                  ),
              )
              .map((b) => b.id),
          ]),
        ),
      }
    : null;
}

function assignment(
  q: Queue,
  v: DecisionView,
  t: Task,
  g: Group,
  now: number,
  linked?: number,
) {
  const { target, candidate, pull, repairs } = v;
  const details = workDetails(t);
  // The initiative issue is bound to the root, even across attempts.
  const issue = target.issue ?? initiativeLink(q, target.root).issue ?? linked;
  const checked = date(pull?.checked);
  const rejected =
    !v.retired &&
    v.restrictions.includes("rejected") &&
    !v.blockers.some((b) => b.id === "reconcile");
  const alert = g.reconciling ? null : decisionAlert(q, v);
  // Held PRs become due for observation after five minutes (handoffs.ts).
  // This says nothing about branch movement, CI results or a reserved job.
  const due =
    checked &&
    target.pr &&
    target.deliveryHead &&
    v.stage === "held" &&
    !v.retired &&
    !rejected &&
    !v.context.paused &&
    !v.restrictions.includes("project-pause")
      ? checked + observationInterval
      : null;
  const questions = v.history.filter(
    (h) =>
      v.questions.some((q) => q.state === "pending" && q.id === h.event.id) &&
      v.needsDecision &&
      !rejected,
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
    ...v.obligations.map(
      (o) => "Deferred requirement · " + o.change + " · from " + o.from,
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
  const pilot =
    t.project === pilotProject && !target.pr
      ? pilotObservation(q, target.root, target.attempt, candidate.patch)
      : undefined;
  if (pilot?.reason && !v.retired) evidence.unshift(pilot.reason);
  if (pilot?.match && v.stage === "merged") {
    const { at, head, pr, sha } = pilot.match;
    g.history.push({
      at,
      head,
      pr,
      text:
        "Operator PR #" +
        pr +
        " merged as " +
        sha +
        ". Original review results and repair count preserved.",
    });
  }
  let saved: string | null = null;
  if (
    !target.pr &&
    candidate.exported &&
    candidate.exported === candidate.patch
  ) {
    // exportedPatch checked the task and patch binding. No Git access here.
    const pin = JSON.parse(
      String(
        q.db
          .prepare("SELECT value FROM controls WHERE name=?")
          .get("export:" + t.id)!.value,
      ),
    );
    if (
      [pin.commit, pin.tree].every(
        (x) => typeof x === "string" && /^(?!0{40}$)[a-f0-9]{40}$/.test(x),
      )
    ) {
      saved = String(pin.commit);
      evidence.push(
        `Saved commit ${saved} · tree ${pin.tree} · bytes not inspected`,
      );
    }
  }
  if (!target.pr && v.stage === "held")
    evidence.push(
      candidate.patch
        ? "Reverify requires an eligible saved commit after verification failure. A patch record alone cannot confirm eligibility."
        : "No complete candidate recorded. Reverify cannot use a report, file list or partial edits.",
    );
  if (v.directed) {
    const directed = v.directed;
    evidence.unshift(
      `Directed receipt ${directed.receipt} · start, one draft and CI · no readiness, merge or release`,
      `Stop for my review · ${directed.stopForReview ? "yes" : "no"} · clean replay · ${directed.permissions.cleanReplay ? "yes" : "no"}`,
    );
    if (directed.operatorReviewRequired)
      evidence.push("Operator re-review required on the corrected revision.");
    if (directed.checks) {
      for (const check of directed.checks.checks)
        evidence.push(
          `PR checks · ${check.name} · ${check.state} on ${directed.checks.head} · ${new Date(directed.checks.observed).toISOString()}`,
        );
    } else
      evidence.push("No required check results recorded for this revision.");
  }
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
  const rounds = v.reviews.length ? reviewHistory(q, target.root) : [];
  for (const [i, r] of v.reviews.entries())
    g.history.push({
      at: date(rounds[i]?.at),
      text: `Review · ${r.attempt} · ${r.phase} · ${r.action} · ${r.reason} · ${r.blockers} blockers · ${r.revision}`,
    });
  const observed =
    pull?.state === "changed"
      ? "identity or head changed"
      : pull?.state === "conflict"
        ? "merge conflict"
        : pull?.state === "unavailable"
          ? "check unavailable"
          : pull?.state;
  const observation = pull
    ? `PR observation · ${observed} · ${checked ? new Date(checked).toISOString() : "time unknown"}` +
      (pull.verified && pull.verified !== checked && date(pull.verified)
        ? " · last verified " + new Date(Number(pull.verified)).toISOString()
        : "") +
      (due
        ? ` · ${now > due ? "overdue since" : "due"} ${new Date(due).toISOString()}`
        : "")
    : target.pr
      ? "PR observation · no check recorded"
      : "";
  return {
    alert,
    saved,
    assignment: {
      revision: v.revision,
      issue: target.issue,
      // Eligibility and byte inspection belong to the supervisor preview.
      inspectVerification:
        !target.pr &&
        v.stage === "held" &&
        v.failedVerification &&
        !!candidate.exported &&
        t.work === "issue" &&
        !!t.issue &&
        t.issue === target.issue &&
        t.project !== "conductor" &&
        target.root === t.id &&
        t.id === "board-" + t.project + "-" + t.issue,
      inspectOnly:
        v.retired || !!g.reconciling || v.restrictions.includes("diagnostic"),
      limits: v.operations
        .filter((operation) => operation.status === "blocked")
        .map(({ operation, reasons }) => ({
          operation,
          reasons: [
            ...new Set(
              reasons.map(
                (id) => v.blockers.find((b) => b.id === id)?.resolution ?? id,
              ),
            ),
          ],
        })),
    },
    summary: details.summary,
    blockers: v.blockers
      .filter(
        (b) =>
          b.id !== "in-flight" &&
          b.id !== "retired" &&
          !b.id.startsWith("question:"),
      )
      .map((b) => b.owner + " · " + b.resolution),
    category: g.reconciling ? "Investigate" : category(v),
    title: workLabel(t),
    source: details.kind,
    issue: issue && Number.isSafeInteger(issue) && issue > 0 ? issue : null,
    pr: target.pr,
    base: candidate.base,
    head: candidate.head,
    patch: candidate.patch,
    citation: details.source,
    line: details.line,
    stage: v.retired
      ? v.observedClosed
        ? "verified closed"
        : v.stage
      : rejected
        ? "rejected"
        : v.stage,
    schedule:
      v.retired || rejected
        ? "No further work scheduled"
        : phases.join(", ") || "No job or delivery scheduled",
    next: g.reconciling
      ? { owner: "supervisor", action: g.reconciling }
      : rejected
        ? { owner: "supervisor", action: "Rejected. Inspect history only." }
        : v.next,
    observation,
    evidence,
    since: date(questions[0]?.event.occurred) ?? date(v.updated),
  };
}

// A recorded hold, open incident or pending write has its own resolution
// condition. An unread alert can also require inspection during execution.
function sourceStatus(
  q: Queue,
  id: string,
  g: Group,
  data: ReturnType<typeof sources>,
  now: number,
) {
  const job = data.jobs.get(id),
    proposal = data.proposals.get(id);
  const record = !job && !proposal ? data.incidents.get(id) : undefined;
  if (record) {
    const { target, state } = record;
    const { repo, branch, workflow } = target;
    const { open, tip, at, next, status, reason, goodEvidence } = state;
    const hold = open.length > 0 && spec(g.project).automaticDelivery;
    const overdue = now > next;
    const evidence = [
      `${repo}/${branch} · push workflow ${workflow} · tip ${tip}`,
      hold ? "Unrelated integrations held." : "No target incident hold.",
      ...(open.length
        ? [
            "Diagnosis · " +
              classify(state).kind +
              " · " +
              classify(state).reason,
          ]
        : []),
      ...open.flatMap(incidentEvidence).map((e) => e.text),
    ];
    if (
      state.evidence &&
      state.evidence.link !== goodEvidence?.link &&
      status !== "red"
    )
      evidence.push("Current push · " + pushText(state.evidence));
    if (goodEvidence)
      evidence.push("Last verified green · " + pushText(goodEvidence));
    return {
      category: (open.length || persistentUncertainty(state)
        ? "Investigate"
        : "History") as Category,
      title: `${repo}/${branch} · ${open.length ? "Failed push jobs · " + open.map((i) => i.job).join(", ") : persistentUncertainty(state) ? "Check target evidence" : "Target history"}`,
      source: "Target health",
      alert: null,
      saved: null,
      summary: "",
      blockers: [] as string[],
      issue: null,
      pr: null,
      stage: open.length ? "Open incident" : "No open incident",
      schedule: `Next check ${overdue ? "overdue since" : "due"} ${new Date(next).toISOString()}`,
      next: targetAction(state, overdue),
      observation:
        `Target ${status} at ${new Date(at).toISOString()}` +
        (reason ? " · " + reason : ""),
      evidence,
      targetHealth: {
        repo,
        branch,
        workflow,
        event: "push",
        tip,
        at,
        next,
        status,
        reason,
        hold,
        goodEvidence,
        evidence: state.evidence,
        open: open.map(
          ({
            job,
            firstObserved,
            first,
            last,
            intermediateLinks,
            affectedPRs,
          }) => ({
            job,
            firstObserved,
            first,
            last,
            intermediateLinks,
            affectedPRs,
          }),
        ),
      },
      since: open.length
        ? Math.min(...open.map((i) => (i.firstObserved ?? i.first).at))
        : (state.uncertainSince ?? null),
    };
  }
  let category: Category = "Investigate",
    owner = "unknown",
    action = "Inspect the source. Current assignment unconfirmed.";
  const denial =
    proposal &&
    pendingStates.has(proposal.state) &&
    id.startsWith("finding-") &&
    denialState(q, proposal.project, id).open[0];
  if (id === dailySummary) {
    category = "History";
    owner = "supervisor";
    action = "Open Current for the latest outstanding work.";
  } else if (id === "delivery" && !job && !proposal) {
    category = "History";
    action = "Inspect delivery setting changes.";
  } else if (denial) {
    owner = "external approver";
    const read = issueObservation(q, id);
    action =
      "Issue creation denied. " +
      remedy(denial.reason) +
      (read?.incident === denial.id
        ? " Issue search · " +
          read.state +
          " " +
          read.numbers.map((n) => "#" + n).join(", ")
        : "");
    if (proposal?.state === "filing")
      action += " Identify the original issue or keep filing on hold.";
  } else if (proposal?.state === "filing") {
    owner = "supervisor";
    action = "Reconcile the pending issue creation before any retry.";
  } else if (proposal && pendingStates.has(proposal.state)) {
    action = "Inspect the recorded proposal.";
    if (proposal.state === "operator") {
      category = "Needs my decision";
      owner = "operator";
    }
  } else if (job?.status === "held") {
    action = "Inspect the held job and its recorded reason.";
  } else if (
    job &&
    g.unread &&
    ["waiting", "queued", "running", "verifying", "review"].includes(job.status)
  ) {
    action = "Inspect the alert and the current job status.";
  } else if (!data.assignments.has(id) && (job || proposal || !g.unread)) {
    category = "History";
    action = "Inspect history only.";
  }
  return {
    category,
    title: id === dailySummary ? "Daily summaries" : (proposal?.title ?? id),
    summary: proposal?.summary ?? job?.reason ?? "",
    saved: null,
    blockers: [] as string[],
    alert:
      proposal?.state === "operator"
        ? { kind: "proposal" as const, signature: proposal.signature }
        : null,
    source:
      id === dailySummary
        ? "Inbox"
        : proposal
          ? "Proposal"
          : job
            ? "Job"
            : mainKeys.has(id)
              ? "Target health"
              : id === pilotProject
                ? "Dashboard pilot"
                : "Unlinked evidence",
    issue: data.links.get(id) ?? null,
    pr: null,
    stage:
      id === dailySummary
        ? "Daily summary"
        : (proposal?.state ?? job?.status ?? "Unknown"),
    schedule:
      proposal?.state === "operator"
        ? "No implementation scheduled by this proposal"
        : "Schedule unknown",
    next: { owner, action },
    observation: "",
    evidence: [],
    since: id === dailySummary ? g.history[0]?.at : (proposal?.at ?? null),
  };
}

// The board can identify a blocker long before any assignment or notice
// exists. Keep these sources independent of permission and receipt history.
const dependencyWait = {
  category: "Investigate" as const,
  stage: "Waiting for dependencies",
  next: {
    owner: "supervisor",
    action: "Recheck intake after the prerequisites close.",
  },
};
function boardSources(q: Queue, graph: ReturnType<typeof boardImpact>) {
  const sources = new Map<
    string,
    {
      category: Category;
      next: { owner: string; action: string };
      stage: string;
    }
  >();
  for (const [id, item] of graph.entries) {
    if (item.closed || !graph.actionable.has(id)) continue;
    const problem = dependencyProblem(id, item, graph.descendants);
    const decision = item.decision;
    if (!problem && !graph.children.has(id)) continue;
    if (graph.stale.has(id)) {
      sources.set(id, {
        category: "Investigate",
        stage: "Stale dependency evidence",
        next: {
          owner: "supervisor",
          action:
            "Check intake before relying on the last observed dependencies.",
        },
      });
    } else if (problem) {
      sources.set(id, {
        category: "Investigate",
        stage: problem,
        next: {
          owner: "operator",
          action:
            "Inspect the prerequisite links and resolve missing or circular dependencies.",
        },
      });
    } else if (
      item.reference ||
      item.outside ||
      decision === "Outside the Ready queue"
    ) {
      sources.set(id, {
        category: item.reference ? "Investigate" : "Needs my decision",
        stage: item.reference
          ? "Prerequisite missing from intake"
          : "Prerequisite outside Ready",
        next: {
          owner: "operator",
          action:
            "Check scope, ownership and approval before changing readiness.",
        },
      });
    } else if (item.dependencies.some((ref) => !ref.closed)) {
      sources.set(id, dependencyWait);
    } else if (decision.startsWith("Prerequisite • ")) {
      sources.set(id, {
        category: "Engineering blocked",
        stage: decision,
        next: {
          owner: "engineering",
          action:
            "Resolve the validation prerequisite and let intake recheck the issue.",
        },
      });
    } else if (q.paused(item.project)) {
      sources.set(id, {
        category: "Investigate",
        stage: "Project paused",
        next: {
          owner: "operator",
          action: "Review the recorded project pause.",
        },
      });
    } else if (
      !/^(?:already tracked|Waiting|queued|eligible|\S+ (?:queued|running|verifying|review|waiting|held|ready|complete)$)/.test(
        decision,
      )
    ) {
      const { category, action } = guidance(
        "ineligible",
        decision,
        false,
        [],
        [],
      );
      sources.set(id, {
        category:
          category === "Engineering"
            ? "Engineering blocked"
            : category === "Decision"
              ? "Needs my decision"
              : "Investigate",
        stage: decision,
        next: {
          owner: category === "Engineering" ? "engineering" : "operator",
          action,
        },
      });
    }
  }
  return { graph, sources };
}

const dependencyTimesKey = "inbox-dependency-times:v1";
const versionSql =
  "SELECT data_version,schema_version,total_changes() AS writes FROM pragma_data_version,pragma_schema_version";

// Keep only the open standalone waits. A new scan of the same source does
// not restart its clock. An observed absence ends that waiting interval.
export function dependencyTimes(q: Queue, now: number) {
  const raw = q.db
    .prepare("SELECT value FROM controls WHERE name=?")
    .get(dependencyTimesKey)?.value;
  const previous = new Map<string, number>();
  if (typeof raw === "string") {
    try {
      const values: unknown = JSON.parse(raw);
      if (Array.isArray(values)) {
        for (const entry of values) {
          if (
            !Array.isArray(entry) ||
            entry.length !== 2 ||
            typeof entry[0] !== "string"
          )
            continue;
          const at = date(entry[1]);
          if (at !== null && at <= now) previous.set(entry[0], at);
        }
      }
    } catch {
      // Malformed timing metadata cannot establish an earlier wait.
    }
  }
  const current = new Map<string, number>();
  return {
    since(key: string, observed: unknown) {
      const scan = date(observed);
      const first =
        previous.get(key) ?? (scan !== null && scan <= now ? scan : null);
      if (first !== null) current.set(key, first);
      return first;
    },
    update() {
      const value = JSON.stringify(
        [...current].sort(([a], [b]) => a.localeCompare(b)),
      );
      return value === raw || (raw === undefined && !current.size)
        ? undefined
        : { name: dependencyTimesKey, value };
    },
  };
}

// Use a separate read-only snapshot for file-backed queues. Yield between
// decisions without keeping a transaction on the supervisor's connection.
// In-memory fixtures have no second connection and complete synchronously.
async function snapshot(
  queue: Queue,
  context: Context,
  now: number,
  readImpact = boardImpact,
) {
  const path = queue.db.location();
  const db = path ? new DatabaseSync(path, { readOnly: true }) : queue.db;
  const q: Queue = Object.create(queue, { db: { value: db } });
  if (!path && db.isTransaction)
    throw Error("Expected an independent inbox read");
  try {
    q.db.exec("BEGIN");
    const data = sources(q);
    const { graph, sources: blockers } = boardSources(q, readImpact(q, now));
    const integrations = integrationObservations(q);
    const counts = objectiveImpact(q, graph);
    const impactEnabled = q.impactScheduling;
    const represented = new Set<string>();
    const waits = dependencyTimes(q, now);
    function details(id: string) {
      const downstream = graph.descendants.get(id);
      if (!downstream) return [];
      return [
        "Distinct downstream issues including indirect dependencies · " +
          [...downstream].sort().join(", "),
        "Shared descendants and issues with the same unambiguous objective binding count once per source. Other issues count separately. Counts across sources overlap. Immediate counts cover fresh Ready items losing their last known dependency. Other gates still apply.",
      ];
    }
    const task = q.db.prepare("SELECT task FROM jobs WHERE id=?");
    const impact = q.db.prepare(
      "SELECT downstream FROM issue_impact WHERE project=? AND issue=?",
    );
    const rows = [];
    let expires = Infinity;
    for (const scan of graph.observed.values())
      for (const at of [scan.at, scan.next + 240001])
        if (at > now) expires = Math.min(expires, at);
    let start = performance.now();
    for (const [id, g] of data.groups) {
      if (path && performance.now() - start >= 12) {
        await setImmediate();
        start = performance.now();
      }
      const v = data.assignments.has(id)
        ? decision(q, id, context, now)
        : undefined;
      // sources inserts deliveries before standalone jobs. A parentless
      // scope audit appears in a delivery's decision only after validation
      // of its control, attempt, base and patch. Fold in its notices too.
      for (const job of v?.jobs ?? []) {
        const auditId = String(job.id);
        if (
          job.kind !== "audit" ||
          !auditId.startsWith("scope-") ||
          data.jobs.get(auditId)?.parent ||
          data.assignments.has(auditId)
        )
          continue;
        const audit = data.groups.get(auditId);
        if (!audit) continue;
        g.history = g.history.concat(audit.history);
        g.unread += audit.unread;
        data.groups.delete(auditId);
      }
      // PR freshness, verified closure and recovery eligibility can change
      // with time alone. Unknown recovery evidence must be reread.
      const checked = date(v?.pull?.checked);
      if (checked && checked > now) expires = Math.min(expires, checked);
      if (checked && checked + observationInterval >= now)
        expires = Math.min(expires, checked + observationInterval + 1);
      if (v?.recovery) {
        const { state, due, until } = v.recovery;
        if (state === "unknown") expires = now;
        for (const at of [due, until])
          if (at && at > now) expires = Math.min(expires, at);
      }
      const build: Task | undefined = v
        ? JSON.parse(String(task.get(v.target.attempt)!.task))
        : undefined;
      const row =
        v && build
          ? assignment(q, v, build, g, now, data.links.get(id))
          : sourceStatus(q, id, g, data, now);
      const integration = integrations.get(id);
      if (integration)
        row.observation = [row.observation, integration]
          .filter(Boolean)
          .join(" · ");
      const key = row.issue ? spec(g.project).repository + "#" + row.issue : "";
      // Leaf dependents have no standalone blocker source. Their queued
      // assignments still need the same fresh dependency explanation.
      const item = graph.entries.get(key);
      const blocker =
        blockers.get(key) ??
        (impactEnabled &&
        v &&
        !v.retired &&
        item &&
        !item.closed &&
        !item.outside &&
        !item.reference &&
        !graph.stale.has(key) &&
        item.dependencies.some((ref) => !ref.closed)
          ? dependencyWait
          : undefined);
      const linked = graph.entries.has(key) || graph.children.has(key);
      const impactCounts = counts(key);
      if (v && !v.retired) represented.add(key);
      // A dependency wait must not replace a specific decision, veto,
      // pause or reconciliation instruction on an existing assignment.
      const waiting =
        impactEnabled &&
        blocker &&
        !graph.stale.has(key) &&
        issueRestricted(
          item,
          build?.work === "issue" ? graph.observed.get(g.project) : undefined,
        ) &&
        v &&
        row.category === "Agents working" &&
        v.active.length &&
        v.active.every((job) => job.status === "queued");
      if (
        "targetHealth" in row &&
        row.targetHealth &&
        row.targetHealth.next >= now
      )
        expires = Math.min(expires, row.targetHealth.next + 1);
      for (const h of g.history) {
        if (h.alert && h.unread && h.alert !== row.alert?.signature) {
          h.unread = false;
          g.unread--;
        }
      }
      g.history.sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
      rows.push({
        id,
        ...g,
        ...row,
        ...(waiting ? { category: blocker.category, next: blocker.next } : {}),
        evidence: [
          ...row.evidence,
          ...(blocker ? [blocker.stage] : []),
          ...details(key),
        ],
        denialTarget:
          !!v || (data.proposals.has(id) && /^finding-[a-f0-9]{30}$/.test(id)),
        since:
          row.since ??
          date(data.jobs.get(id)?.updated) ??
          g.history.findLast((h) => h.at)?.at ??
          null,
        immediate: linked ? impactCounts.immediate : null,
        staleImpact: graph.stale.has(key),
        impact: linked
          ? impactCounts.downstream
          : row.issue
            ? (impact.get(g.project, row.issue)?.downstream ?? null)
            : null,
      });
    }
    for (const [key, source] of blockers) {
      if (represented.has(key)) continue;
      const item = graph.entries.get(key)!;
      const impactCounts = counts(key);
      // Only a board declaring an open direct dependency observed this
      // missing prerequisite. Transitive descendants establish impact only.
      const observed = item.reference
        ? [...(graph.descendants.get(key) ?? [])]
            .map((id) => graph.entries.get(id))
            .flatMap((entry) => {
              if (
                !entry ||
                entry.closed ||
                entry.reference ||
                !entry.dependencies.some(
                  (ref) =>
                    !ref.closed && `${ref.repository}#${ref.issue}` === key,
                )
              )
                return [];
              const at = date(graph.observed.get(entry.project)?.at);
              return at && at <= now ? [at] : [];
            })
            .sort((a, b) => a - b)[0]
        : graph.observed.get(item.project)?.at;
      const since = waits.since(key, observed);
      rows.push({
        id: "dependency:" + key,
        project: item.project,
        issue: item.issue,
        title: item.title || "Prerequisite #" + item.issue,
        source: "Board dependency",
        summary: "",
        saved: null,
        alert: null,
        blockers: [] as string[],
        denialTarget: false,
        ...source,
        schedule: "No assignment confirmed for this source",
        evidence: [
          ...item.dependencies
            .filter((r) => !r.closed)
            .map(
              (r) =>
                "Waiting for " +
                (r.repository || "unknown repository") +
                "#" +
                r.issue,
            ),
          ...details(key),
        ],
        since,
        history: [] as Evidence[],
        unread: 0,
        impact: impactCounts.downstream,
        immediate: impactCounts.immediate,
        staleImpact: graph.stale.has(key),
        pr: null,
        observation: "",
      });
    }
    return { rows, expires, waitUpdate: waits.update() };
  } finally {
    if (path) db.close();
    else db.exec("ROLLBACK");
  }
}

export async function inbox(
  q: Queue,
  context: Context,
  now = Date.now(),
  readImpact = boardImpact,
  active = () => true,
) {
  // Only a writable supervisor scan can retain observations. Dashboard
  // readers and read-only CLI queries never open a write transaction.
  const writable =
    !q.readOnly &&
    !q.db.isTransaction &&
    !q.db.prepare("PRAGMA query_only").get()?.query_only;
  const version = writable ? q.db.prepare(versionSql) : undefined;
  const before = version && JSON.stringify(version.get());
  const { rows, waitUpdate } = await snapshot(q, context, now, readImpact);
  if (
    version &&
    waitUpdate &&
    !q.db.isTransaction &&
    !q.readOnly &&
    !q.db.prepare("PRAGMA query_only").get()?.query_only
  ) {
    q.tx(() => {
      // Never replace observations with the result of a scan that raced
      // another writer or a change on the supervisor connection.
      if (!active() || JSON.stringify(version.get()) !== before) return;
      q.db
        .prepare(
          "INSERT INTO controls(name,value) VALUES(?,?) ON CONFLICT(name) DO UPDATE SET value=excluded.value",
        )
        .run(waitUpdate.name, waitUpdate.value);
    });
  }
  return rows;
}

// One private snapshot per dashboard. Compare data_version on the same
// connection for other writers and total_changes for this supervisor.
// Even a supervisor heartbeat invalidates the snapshot. This helps closely
// spaced reads, while normal minute polls still pay for a full history scan.
// Capture before reading so a concurrent commit invalidates the next poll.
export function inboxReader(q: Queue) {
  const version = q.db.prepare(versionSql);
  let previous:
    | (Awaited<ReturnType<typeof snapshot>> & { key: string; at: number })
    | undefined;
  return async (context: Context, now = Date.now()) => {
    if (q.db.isTransaction) throw Error("Expected an independent inbox read");
    const key = JSON.stringify([version.get(), context]);
    if (previous?.key === key && now >= previous.at && now < previous.expires)
      return previous.rows;
    const result = await snapshot(q, context, now);
    previous = { ...result, key, at: now };
    return result.rows;
  };
}
