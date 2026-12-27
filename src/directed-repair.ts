import { classify } from "./review-convergence.ts";
import { isDeepStrictEqual } from "node:util";
import { snapshots } from "./candidates.ts";
import { control, flow } from "./delivery.ts";
import { checkIntent } from "./inflight.ts";
import type { Issue } from "./intake.ts";
import { assignment } from "./pilot.ts";
import { checkPilot, pilotKey, pilotProject } from "./pilot-scope.ts";
import { checkTask, type Task } from "./policy.ts";
import { digest } from "./publisher.ts";
import { recoveryRestrictions } from "./recovery-restrictions.ts";
import { spec } from "./registry.ts";
import { ceiling } from "./repair-budget.ts";
import { history, type Pin } from "./review-history.ts";
import { panel } from "./risk.ts";
import type { Queue } from "./state.ts";

// A reservation increments deliveries.attempt before the worker starts.
// Require both product writers and their exports. A replay has its own intent
// and export but no model turn and must never count as another correction.
function repairs(q: Queue, root: string) {
  const rows = q.db
    .prepare(
      `SELECT j.id,j.task,c.value intent,e.value exported
    FROM jobs j JOIN controls c ON c.name='intent:'||j.id
    LEFT JOIN controls e ON e.name='export:'||j.id
    WHERE j.project=? AND json_extract(c.value,'$.root')=?
    AND json_extract(c.value,'$.attempt')>0
    AND EXISTS (SELECT 1 FROM history WHERE job=j.id AND phase='model')
    AND NOT EXISTS (SELECT 1 FROM integrations WHERE job=j.id)
    ORDER BY j.rowid`,
    )
    .all(pilotProject, root);
  if (rows.length !== 2) throw Error("Expected two completed repair writers");
  return rows.map((row, i) => {
    const intent = JSON.parse(String(row.intent));
    const saved = JSON.parse(String(row.exported));
    if (
      intent.attempt !== i + 1 ||
      intent.task.id !== row.id ||
      JSON.stringify(intent.task) !== row.task ||
      saved?.task !== digest(String(row.task)) ||
      !/^[a-f0-9]{64}$/.test(saved.patch)
    )
      throw Error("Incomplete repair evidence");
    return { job: String(row.id), patch: saved.patch as string };
  });
}

// Offline inspection only. The caller supplies its observed issue and trusted
// main. Never reinterpret an exhausted legacy panel or review hold as consent.
export function previewDirectedRepair(
  q: Queue,
  source: { repository: string; issue: Issue; base: string },
  repo?: string,
  inspect = (t: Task) => snapshots(t,false,repo).inspect(),
  request?: string,
) {
  const { repository, issue, base } = source;
  if (repository !== spec(pilotProject).repository)
    throw Error("Wrong pilot repository");
  const grant = JSON.parse(control(q, pilotKey(issue.number)) ?? "{}");
  const expected = assignment(issue, base, grant.source === "operator-tables");
  const rows = q.db
    .prepare(
      `SELECT j.task,j.id,d.root FROM jobs j
    LEFT JOIN deliveries d ON d.job=j.id
    WHERE j.project=? AND json_extract(j.task,'$.kind')='build'
    AND json_extract(j.task,'$.brief.issue')=?
    AND (d.root IS NOT NULL OR j.status <> 'held')`,
    )
    .all(pilotProject, issue.number);
  const row = rows[0];
  if (rows.length !== 1 || row?.root !== expected.id)
    throw Error("Missing or ambiguous pilot assignment");
  const t: Task = JSON.parse(String(row.task));
  checkTask(t);
  const { id, priority, generation, lineage, ...scope } = t;
  if (
    id !== row.id ||
    !isDeepStrictEqual(
      { ...scope, id: expected.id, priority: expected.priority },
      expected,
    )
  )
    throw Error("Pilot scope, issue or base changed");
  const f = flow(q, t);
  if (
    !f ||
    f.project !== pilotProject ||
    f.pr !== null ||
    f.tree !== null ||
    f.head !== null ||
    q.db.prepare("SELECT 1 FROM revisions WHERE root=?").get(f.root)
  )
    throw Error("Expected a private pilot without a PR");
  if (f.attempt !== 2 || !f.digest || !["held", "review"].includes(f.stage))
    throw Error("Expected a reviewed candidate after two repairs");
  if (q.paused(pilotProject)) throw Error("Pilot paused");
  if (
    q.db
      .prepare("SELECT 1 FROM controls WHERE name IN (?,?,?)")
      .get("extra-repair:" + f.root, "grant:" + id, "recovery:" + id)
  )
    throw Error("Existing repair permission requires reconciliation");
  const writers = repairs(q, f.root);
  const restrictions = new Set<string>();
  for (const job of new Set([id, ...writers.map((w) => w.job)]))
    for (const reason of recoveryRestrictions(q.db, pilotProject, f.root, job))
      if(reason!=="assignment-pending" || !request || control(q,"assignment-pending:"+f.root)!==request)
        restrictions.add(reason);
  if (restrictions.size)
    throw Error("Pilot restricted: " + [...restrictions].join(", "));
  const replay = q.db
    .prepare(
      "SELECT previous FROM integrations WHERE job=? AND mode='replay' AND digest=?",
    )
    .get(id, f.digest);
  if (id !== writers[1]!.job && replay?.previous !== writers[1]!.job)
    throw Error("Unproven repair successor");
  checkPilot(q, t, String(replay?.previous ?? writers[0]!.job));
  checkIntent(q, t);
  const exported = JSON.parse(control(q, "export:" + id) ?? "null");
  const { commit, tree, patch } = inspect(t);
  if (
    exported?.task !== digest(String(row.task)) ||
    exported.patch !== f.digest ||
    !patch ||
    patch.length > 80000 ||
    digest(patch) !== f.digest ||
    writers[1]!.patch !== f.digest
  )
    throw Error("Saved repair candidate changed");

  const rounds = history(q, f.root);
  const adjudication=rounds.at(-1)?.phase==="adjudication" ? rounds.at(-1) : undefined;
  const { last, results } = directedPanel(q, t, rounds.at(adjudication ? -2 : -1), {
    root: f.root,
    job: id,
    base,
    patch: f.digest,
    head: null,
    attempt: 2,
  });

  const reviewer = adjudication?.inputs[0];
  const eligible = !!(adjudication && reviewer && f.stage==="held" &&
    adjudication.inputs.length===1 && reviewer.job===id+"-review" &&
    reviewer.role==="review" && reviewer.verdict==="changes" && reviewer.disposition==="budget-only" &&
    last.decision.action==="adjudicate" && last.decision.reason==="repair limit" &&
    adjudication.decision.action==="held" && adjudication.decision.reason==="confirmed budget limit" &&
    isDeepStrictEqual(last.pin,adjudication.pin) && adjudication.decision.revision===last.pin.revision &&
    isDeepStrictEqual(last.decision.blockers,adjudication.decision.blockers) &&
    reviewer.findings.length===last.decision.blockers.length && reviewer.findings.length &&
    !reviewer.resolved.length && last.decision.blockers.every(id=>
      reviewer.findings.some(f=>f.id===id && classify(f)==="block") &&
      last.inputs.some(i=>i.findings.some(f=>f.id===id && classify(f)==="block"))) &&
    ["operator","operator-tables"].includes(grant.source) &&
    exported.commit===commit && exported.tree===tree &&
    q.db.prepare(`SELECT 1 FROM jobs j JOIN jobs r ON r.id=j.id||'-review'
      WHERE j.id=? AND j.status='held' AND r.status='held' AND json_extract(r.task,'$.parent')=j.id
      AND json_extract(r.task,'$.base')=? AND j.reason='Independent correction confirmed. Ordinary repairs exhausted.'`).get(id,t.base));
  const evidence = {
    repository,
    issue: issue.number,
    title: issue.title,
    assignment: f.root,
    objective: t.objective,
    brief: t.brief,
    paths: t.paths,
    create: t.create,
    candidate: { job: id, base, commit, tree, patch: f.digest },
    budget: { spent: f.attempt, ordinary: 2, ceiling, writers },
    decision: last.decision,
    findings: last.inputs.flatMap((input) =>
      input.findings.filter((finding) =>
        last.decision.blockers.includes(finding.id),
      ),
    ),
    stage: f.stage,
  };
  return {
    ...evidence,
    eligible,
    reason:
      eligible ? "Confirmed correction awaiting a one-use allowance" : last.decision.action === "adjudicate"
        ? "Independent adjudication required"
        : "No budget-only repair hold",
    version: digest(
      JSON.stringify([
        evidence,
        f.updated,
        control(q, pilotKey(issue.number)),
        results,
        rounds,
      ]),
    ),
  };
}

// Both private inspection and draft repair require the complete panel saved
// for these exact bytes. Never synthesize a decision from legacy reports.
export function directedPanel(
  q: Queue,
  t: Task,
  last: ReturnType<typeof history>[number] | undefined,
  expected: Omit<Pin, "revision">,
) {
  if (!last || last.pin.job !== t.id || last.phase !== "panel")
    throw Error("Missing current revision-bound specialist decision");
  const { revision, ...pin } = last.pin;
  if (
    !isDeepStrictEqual(pin, expected) ||
    digest(JSON.stringify(pin)) !== revision ||
    last.decision.revision !== revision
  )
    throw Error("Stale review revision");
  const roles = panel(t);
  const results = q.db
    .prepare(
      `SELECT p.job,p.role,p.decision,p.report,c.value
    FROM panel_results p JOIN jobs j ON j.id=p.job AND j.status='complete'
    JOIN controls c ON c.name='review-input:'||p.job
    WHERE p.subject=? AND j.project=? AND json_extract(j.task,'$.base')=?
      AND json_extract(j.task,'$.subject')=p.subject
      AND json_extract(j.task,'$.specialist')=p.role ORDER BY p.role`,
    )
    .all(t.id, t.project, t.base);
  if (
    results.length !== roles.length ||
    last.inputs.length !== roles.length ||
    !roles.every((role) => results.some((r) => r.role === role)) ||
    results.some((r, i) => {
      const input = last.inputs[i]!;
      return (
        input.job !== r.job ||
        input.role !== r.role ||
        !isDeepStrictEqual(JSON.parse(String(r.value)), { revision, input }) ||
        r.decision !== (input.verdict === "changes" ? "repair" : "complete")
      );
    })
  )
    throw Error("Incomplete or changed specialist evidence");
  return { last, results };
}
