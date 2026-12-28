import { recoveryRestrictions } from "./recovery-restrictions.ts";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { assertBoardCurrent, prepare, trustedTip } from "./intake.ts";
import { checkTask, type Task } from "./policy.ts";
import { reports, work } from "./projects.ts";
import type { Queue } from "./state.ts";

const checks = {
  tip: trustedTip,
  current: assertBoardCurrent,
  image: prepare,
  answer: (id: string) =>
    readFileSync(join(reports(id), "answer.json"), "utf8"),
};

// Only the first unbound board assignment can be resumed here. A delivery,
// even an unpublished one, has its own review history and repair budget.
const firstBuild = `SELECT j.id,j.task,j.reason FROM jobs j
 WHERE j.status='held' AND json_extract(j.task,'$.kind')='build'
 AND json_extract(j.task,'$.work')='issue' AND json_array_length(j.task,'$.paths')=0
 AND j.id='board-'||j.project||'-'||json_extract(j.task,'$.issue')
 AND j.project NOT IN (SELECT project FROM paused_projects)
 AND NOT EXISTS (SELECT 1 FROM deliveries WHERE job=j.id OR root=j.id)
 AND NOT EXISTS (SELECT 1 FROM integrations WHERE job=j.id OR previous=j.id)
 AND NOT EXISTS (SELECT 1 FROM revisions WHERE job=j.id OR root=j.id)
 AND NOT EXISTS (SELECT 1 FROM panel_results WHERE subject=j.id)
 AND NOT EXISTS (SELECT 1 FROM controls WHERE name IN ('freeze:'||j.id,'ambiguous:'||j.id,
   'local:'||j.id,'superseded:'||j.id,'replace-wait:'||j.id,'rejected:'||j.id,'veto:'||j.id,'review-hold:'||j.id,'single:'||j.id,'maintenance-hold:'||j.id))
 AND NOT EXISTS (SELECT 1 FROM jobs n WHERE n.project=j.project AND n.rowid>j.rowid
   AND (coalesce(json_extract(n.task,'$.issue'),json_extract(n.task,'$.brief.issue'))=json_extract(j.task,'$.issue')
     OR (json_extract(n.task,'$.manual')=1 AND n.id LIKE j.project||'-'||json_extract(j.task,'$.issue')||'-%')))`;

// A successor reads only its own writer instruction. Keep a corrected job
// on hold, including if the correction appears during the image probe.
const unstarted = `${firstBuild}
 AND NOT EXISTS (SELECT 1 FROM controls WHERE name='writer-instruction:'||j.id)
 AND coalesce(j.tokens,0)=0 AND NOT EXISTS(SELECT 1 FROM history WHERE job=j.id AND phase='model')
 AND j.reason IN ('Approved scope or inputs changed before checkout','Installation inputs changed before checkout',
   'Base changed. Reassess against latest main.','needs reviewed validation image')`;
const workerBlocked = `${firstBuild} AND j.reason='Worker reported a blocker. See result.md'
 AND EXISTS (SELECT 1 FROM history WHERE job=j.id AND phase='model')`;

// A worker blocker requires an explicit command pinned to reviewed main.
// The scheduler only retries stale preflight, never a worker's disposition.
export function resumeBoard(
  q: Queue,
  id: string,
  reviewedBase: string | undefined,
  active: () => boolean,
  live = checks,
) {
  const manual = reviewedBase !== undefined;
  const eligible = q.db.prepare(
    (manual ? workerBlocked : unstarted) + " AND j.id=?",
  );
  const row = eligible.get(id);
  if (!active() || !row) throw Error("Expected an eligible held board build");
  const prior: Task = JSON.parse(String(row.task));
  checkTask(prior);
  if (
    prior.id !== id ||
    prior.create ||
    q.maintenanceHold(prior) ||
    q.paused(prior.project) ||
    recoveryRestrictions(q.db, prior.project, id, id).length
  )
    throw Error("Invalid assignment or paused project");
  if (manual) {
    if (!/^[0-9a-f]{40}$/.test(reviewedBase) || reviewedBase === prior.base)
      throw Error("Expected a new reviewed main SHA");
    const answer = JSON.parse(live.answer(id));
    if (
      answer.verdict !== "blocked" ||
      answer.disposition !== "operator" ||
      !Array.isArray(answer.edits) ||
      answer.edits.length ||
      answer.publication !== null
    )
      throw Error("Expected a blocker with no edits or publication");
  } else if (existsSync(work(id)) || existsSync(reports(id))) {
    throw Error("Prior checkout or report");
  }
  const base = reviewedBase ?? live.tip(prior.project);
  const next = { ...prior, base, id: id + "-resume" };
  checkTask(next);
  live.current({ ...prior, base });
  const ready = live.image(q, next, true);
  if (ready !== "eligible") throw Error(ready);
  return q.tx(() => {
    const current = eligible.get(id);
    if (
      !active() ||
      q.paused(next.project) ||
      !current ||
      q.maintenanceHold(prior) ||
      recoveryRestrictions(q.db, prior.project, id, id).length ||
      current.task !== row.task ||
      current.reason !== row.reason ||
      q.db.prepare("SELECT 1 FROM jobs WHERE id=?").get(next.id) ||
      existsSync(work(next.id)) ||
      existsSync(reports(next.id))
    )
      throw Error("Board reservation changed");
    if (q.boardWait(next)) throw Error("Conflicting board work in progress");
    q.add(next, undefined, {previous:id,reason:"resume",operator:manual});
    q.db
      .prepare(
        `INSERT INTO deliveries(root,project,job,stage,attempt,branch,updated)
      VALUES(?,?,?,'repairing',0,?,?)`,
      )
      .run(
        id,
        next.project,
        next.id,
        "conductor/" + randomBytes(12).toString("hex"),
        Date.now(),
      );
    q.event(
      id,
      (manual
        ? "Operator resumed blocked board build"
        : "Recovered unstarted board build") +
        " as " +
        next.id +
        " on " +
        base,
    );
    return next.id;
  });
}

// Probe one stale root per pass. Back off unsuccessful probes so a missing
// image or changed requirement cannot monopolize recovery. The delivery
// reservation above makes successful recovery single-use across restarts.
export function recoverBoardPreflight(
  q: Queue,
  active: () => boolean,
  live = checks,
) {
  if (!active()) return;
  const now = Date.now();
  const row = q.db
    .prepare(
      `${unstarted}
    AND NOT EXISTS (SELECT 1 FROM controls WHERE name='board-probe:'||j.id AND CAST(value AS INTEGER)>?)
    ORDER BY coalesce((SELECT downstream FROM issue_impact WHERE project=j.project
      AND issue=json_extract(j.task,'$.issue')),0) DESC,j.priority,j.ended LIMIT 1`,
    )
    .get(now);
  if (!row) return;
  const id = String(row.id);
  q.db
    .prepare("INSERT OR REPLACE INTO controls VALUES(?,?)")
    .run("board-probe:" + id, String(now + 30 * 60000));
  try {
    return resumeBoard(q, id, undefined, active, live);
  } catch {
    q.event(
      id,
      "Board preflight deferred. Check current approval, conflicts and validation image.",
    );
  }
}
