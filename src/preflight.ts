import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { assignmentBlocked, taskBlocked } from "./assignment-gates.ts";
import { previousAttempt } from "./decision-evidence.ts";
import { denialState } from "./denials.ts";
import { boardPartialAllowed } from "./partial.ts";
import { type Task } from "./policy.ts";
import type { Queue } from "./state.ts";
import { reports, work } from "./projects.ts";
import { directedBuild } from "./pilot-scope.ts";
import { CommandDeclined, InterruptedTurn } from "./host.ts";
import { guestUnavailable, type prewarm } from "./linux.ts";
import { managedRepair, pinnedRepair } from "./main-repair.ts";
import { dispatchIntent, retainedRepair } from "./inflight.ts";
import { repin, trustedTip } from "./intake.ts";

// An unpublished successor can own the assignment without a delivery.
// Its pause or cancellation must never make the earlier build current again.
function superseded(q: Queue, id: string) {
  return (
    !!q.db
      .prepare(
        `SELECT 1 FROM controls WHERE name=?
         UNION ALL SELECT 1 FROM deliveries WHERE root=? AND job<>root`,
      )
      .get("superseded:" + id, id) || previousAttempt(q, id)
  );
}

const recoverable = new Set([
  "Approved scope or inputs changed before checkout",
  "Base changed. Reassess against latest main.",
  "needs reviewed validation image",
]);
const recovered = (base: string) =>
  "Preflight recovered on " + base + " without charging another repair";

export function resumeUnstarted(
  q: Queue,
  id: string,
  live = { repin, trustedTip },
) {
  const row = q.db
    .prepare(
      "SELECT task,reason FROM jobs WHERE id=? AND status='held' AND coalesce(tokens,0)=0",
    )
    .get(id);
  if (!row || !recoverable.has(String(row.reason)))
    throw Error("Expected an unstarted stale build");
  const t: Task = JSON.parse(String(row.task));
  if (
    t.id !== id ||
    existsSync(work(id)) ||
    existsSync(reports(id)) ||
    q.maintenanceHold(t) ||
    q.paused(t.project)
  )
    throw Error("Prior checkout, evidence or project pause");
  if (superseded(q, id)) throw Error("Build already superseded");
  const next = live.repin(q, t, live.trustedTip(t.project));
  q.tx(() => {
    if (superseded(q, id)) throw Error("Build already superseded");
    checkReservation(q, t, "resume");
    if (
      q.db.prepare("SELECT 1 FROM deliveries WHERE job=?").get(id) &&
      !q.db
        .prepare(
          "UPDATE deliveries SET stage='repairing',updated=? WHERE job=? AND stage='held' AND pr IS NULL AND head IS NULL AND digest IS NULL AND feedback IS NOT NULL",
        )
        .run(Date.now(), id).changes
    )
      throw Error("Expected an unpublished repair");
    if (
      !q.db
        .prepare(
          "UPDATE jobs SET status='queued',task=?,started=NULL,ended=NULL,lane=NULL,reason=NULL,tokens=NULL,weekly=NULL,short=NULL WHERE id=? AND status='held' AND task=? AND reason=?",
        )
        .run(JSON.stringify(next), id, row.task!, row.reason!).changes
    )
      throw Error("Reservation changed");
    q.record(id, "queued");
    q.event(id, recovered(next.base));
  });
}

// The primary worker has settled. Keep ownership until its baseline settles
// too, before probing quota, archiving the turn or considering other retries.
export async function settleFailedTurn(
  q: Queue,
  id: string,
  error: unknown,
  warm: ReturnType<typeof prewarm> | undefined,
  retryExhausted?: () => Promise<boolean>,
) {
  try {
    await warm?.dispose();
  } catch (cleanup) {
    if (error instanceof CommandDeclined)
      q.event(id, "Guest state unconfirmed after command decline");
    else return { error: cleanup };
  }
  if (error instanceof InterruptedTurn && retryExhausted) {
    try {
      if (await retryExhausted()) return { requeued: true };
    } catch {
      q.event(id, "Could not safely retry interrupted turn");
    }
  }
  return { error };
}

const retryId = (id: string) =>
  "retry-" + createHash("sha256").update(id).digest("hex").slice(0, 28);
const reservation = (id: string) =>
  "Infrastructure retry " + id + " reserved without another repair";
const retryJob = /^retry-[a-f0-9]{28}$/;
const boardResume = /^board-.+-[0-9]+-resume$/;

function retryBinding(q: Queue, project: string, id: string) {
  const flow = q.db.prepare("SELECT * FROM deliveries WHERE job=?").get(id);
  if (!flow) return { root: undefined, attempt: 0, correction: false };
  if (
    flow.project !== project ||
    typeof flow.root !== "string" ||
    !flow.root ||
    flow.stage !== "repairing" ||
    flow.head !== null ||
    flow.tree !== null ||
    flow.pr !== null ||
    flow.digest !== null
  )
    return;
  return {
    root: flow.root,
    attempt: Number(flow.attempt),
    correction: flow.feedback !== null,
  };
}

function jobRestricted(q: Queue, id: string) {
  return !!q.db
    .prepare("SELECT 1 FROM controls WHERE name IN (?,?,?,?,?,?,?,?)")
    .get(
      "writer-instruction:" + id,
      "single:" + id,
      "replacement:" + id,
      "ambiguous:" + id,
      "superseded:" + id,
      "review-hold:" + id,
      "veto:" + id,
      "rejected:" + id,
    );
}

// The writer always reads corrections by job ID. Stops and incident checks
// are bound to the assignment root, even after a grant has been withdrawn.
function losesBinding(q: Queue, project: string, id: string, root?: string) {
  if (
    jobRestricted(q, id) ||
    q.db.prepare("SELECT 1 FROM controls WHERE name=?").get("partial:" + id)
  )
    return true;
  if (root === id) return false;
  // A detached retry would move future writes away from this denial stream.
  try {
    if (denialState(q, project, id).open.length) return true;
  } catch {
    return true;
  }
  return (
    pinnedRepair(q, project, id) ||
    assignmentBlocked(q, id) ||
    !!q.db
      .prepare("SELECT 1 FROM controls WHERE name IN (?,?,?,?)")
      .get(
        "inspection:" + id,
        "review-stop:" + id,
        "local:" + id,
        "freeze:" + id,
      )
  );
}

// Only the host's explicit pre-launch result or a known preflight operation
// is evidence for a retry. In particular, older supervisors also
// retried generic launcher exits and Docker teardown failures.
function transientFailure(message: unknown) {
  return (
    message === guestUnavailable ||
    message === "Stopped or reading expired before dispatch" ||
    message === "needs reviewed validation image" ||
    message === "Base changed. Reassess against latest main." ||
    (typeof message === "string" &&
      /^Command failed: (?:docker (?:image (?:inspect|tag)|inspect|info)|gh api|git (?:(?:--git-dir=|-C ).+ )?fetch)(?: |$)/.test(
        message,
      ))
  );
}

// Inside Queue.finish's transaction. No write or model call has started.
// Preserve the repair reservation across bounded retries with fresh worktrees.
export function deferInfrastructure(q: Queue, t: Task, message: string) {
  if (
    t.kind !== "build" ||
    directedBuild(t) ||
    taskBlocked(q, t) ||
    q.maintenanceHold(t)
  )
    return false;
  const binding = retryBinding(q, t.project, t.id);
  // A failed dispatch check is not a new preflight failure to refund.
  try {
    const prior = retainedRepair(q, t);
    if (prior && prior.delivery.attempt !== prior.reserved) return false;
  } catch {
    return false;
  }
  if (
    !binding ||
    (message === "Base changed. Reassess against latest main." &&
      managedRepair(q, t.project, binding.root ?? t.id)) ||
    losesBinding(q, t.project, t.id, binding.root) ||
    !intactReservation(q, t, binding.root, binding.attempt)
  )
    return false;
  const count = Number(
    q.db
      .prepare("SELECT value FROM controls WHERE name=?")
      .get("preflight:" + t.id)?.value ?? 0,
  );
  if (
    !transientFailure(message) ||
    count >= 2 ||
    (!binding.root && t.boardDigest)
  ) {
    // resumeUnstarted reuses this exact job and its effort. Only release
    // a correction that cannot return through that precheckout path.
    if (
      binding.attempt > 0 &&
      (!binding.correction ||
        !recoverable.has(message) ||
        existsSync(work(t.id)) ||
        existsSync(reports(t.id)))
    )
      q.db
        .prepare("UPDATE deliveries SET attempt=attempt-1 WHERE job=?")
        .run(t.id);
    return false;
  }
  const id = retryId(t.id);
  if (q.db.prepare("SELECT 1 FROM jobs WHERE id=?").get(id)) return false;
  q.add({ ...t, id }, t.id);
  const until = Date.now() + (count + 1) * 120000;
  q.db
    .prepare("UPDATE jobs SET status='waiting',reason=? WHERE id=?")
    .run("Infrastructure retry", id);
  q.db
    .prepare("INSERT INTO controls VALUES(?,?),(?,?)")
    .run("preflight:" + id, String(count + 1), "after:" + id, String(until));
  if (binding.root)
    q.db
      .prepare("UPDATE deliveries SET job=?,updated=? WHERE job=?")
      .run(id, Date.now(), t.id);
  q.event(t.id, reservation(id));
  return true;
}

// A repin can advance the base. Neither a resume nor an infrastructure
// retry may change the assignment or take another delivery's job.
function priorAssignment(t: Task, id: string, task: unknown) {
  if (typeof task !== "string") return;
  try {
    const prior: Task = JSON.parse(task);
    if (isDeepStrictEqual(prior, { ...t, id, base: prior.base })) return prior;
  } catch {
    return;
  }
}

function intactBoard(q: Queue, t: Task, id: string, root?: string) {
  if (!boardResume.test(id)) return true;
  if (
    !root ||
    t.work !== "issue" ||
    root !== "board-" + t.project + "-" + t.issue ||
    id !== root + "-resume" ||
    jobRestricted(q, root)
  )
    return false;
  const row = q.db
    .prepare(
      `SELECT task,reason FROM jobs WHERE id=? AND project=? AND status='held'
       AND NOT EXISTS (SELECT 1 FROM deliveries WHERE job=jobs.id)`,
    )
    .get(root, t.project);
  const prior = priorAssignment(t, root, row?.task);
  if (!prior || q.maintenanceHold(prior)) return false;
  // The empty-receipt exception requires the original operator reservation.
  // A later repin may change the base of the resumed job.
  const manual =
    row?.reason === "Worker reported a blocker. See result.md" &&
    !!q.db
      .prepare(
        `SELECT 1 FROM history h WHERE h.job=? AND h.phase='model'
         AND EXISTS (SELECT 1 FROM events WHERE job=h.job AND detail GLOB ?
           AND substr(detail,-40)<>?)`,
      )
      .get(
        root,
        "Operator resumed blocked board build as " +
          id +
          " on " +
          "[0-9a-f]".repeat(40),
        prior.base,
      );
  return boardPartialAllowed(q, prior, manual);
}

// A restart can inherit either backoff or an already awakened successor.
// Walk to the first build, including a possible board resume beneath it.
function intactReservation(q: Queue, t: Task, root?: string, attempt?: number) {
  let id = t.id;
  if (!retryJob.test(id)) return intactBoard(q, t, id, root);
  if (t.boardDigest && !root) return false;
  const counter = q.db.prepare("SELECT value FROM controls WHERE name=?");
  const count = counter.get("preflight:" + id)?.value;
  if (count !== "1" && count !== "2") return false;
  const previous = q.db.prepare(
    `SELECT DISTINCT j.id,j.task,j.reason,c.value,i.value AS intent FROM events e JOIN jobs j ON j.id=e.job
     LEFT JOIN controls c ON c.name='preflight:'||j.id
     LEFT JOIN controls i ON i.name='intent:'||j.id
     WHERE e.detail=? AND j.project=? AND j.status='held'
       AND coalesce(j.tokens,0)=0 AND NOT EXISTS (
         SELECT 1 FROM history WHERE job=j.id AND phase='model'
           AND (j.started IS NULL OR at>=j.started))
       AND NOT EXISTS (SELECT 1 FROM deliveries WHERE job=j.id OR (root=j.id AND root IS NOT ?))
       AND (i.name IS NULL OR CASE WHEN json_valid(i.value)
         THEN json_extract(i.value,'$.root') END = coalesce(?,j.id))`,
  );
  for (let remaining = Number(count); remaining > 0; remaining--) {
    const rows = previous.all(
      reservation(id),
      t.project,
      root ?? null,
      root ?? null,
    );
    const prior = rows[0];
    if (rows.length !== 1 || typeof prior?.id !== "string") return false;
    // A detached retry's hashed ID can hide a legacy maintenance origin.
    const assignment = priorAssignment(t, prior.id, prior.task);
    if (
      prior.value !== (remaining === 2 ? "1" : null) ||
      retryJob.test(prior.id) !== (remaining === 2) ||
      retryId(prior.id) !== id ||
      !assignment ||
      (attempt !== undefined &&
        prior.intent !== null &&
        JSON.parse(String(prior.intent)).attempt !== attempt) ||
      q.maintenanceHold(assignment) ||
      losesBinding(q, t.project, prior.id, root) ||
      !transientFailure(prior.reason)
    )
      return false;
    id = prior.id;
  }
  return intactBoard(q, t, id, root);
}

// An export has bound output files and may already be in refresh. Walk the
// reservation with the original dispatch scope and its actual delivery owner.
export function checkExportReservation(q: Queue, t: Task) {
  if (!boardResume.test(t.id) && !retryJob.test(t.id)) return;
  const { task, pin } = dispatchIntent(q, t);
  const delivery = q.db
    .prepare("SELECT project,root,attempt FROM deliveries WHERE job=?")
    .get(t.id);
  const root = String(delivery?.root ?? t.id);
  // A detached retry can become its own root only after export.
  if (
    (delivery && delivery.project !== t.project) ||
    pin.root !== root ||
    pin.attempt !== (delivery?.attempt ?? 0) ||
    !intactReservation(q, task, root === t.id ? undefined : root, pin.attempt)
  )
    throw Error("Cannot confirm original assignment controls for export");
}

// An older supervisor could export a detached retry and even make it the
// delivery root. Recheck its original reservation, independent of the current
// delivery stage or job. Never infer a new grant from a hashed successor.
export function unprovenRetryRoot(q: Queue, project: string, root: string) {
  if (!retryJob.test(root)) return false;
  const row = q.db
    .prepare(
      `SELECT task, EXISTS(SELECT 1 FROM controls WHERE name IN
        ('export:'||jobs.id,'binding:'||jobs.id)) AS bound
       FROM jobs WHERE project=? AND id=?`,
    )
    .get(project, root);
  if (!row) return true;
  try {
    const build: Task = JSON.parse(String(row.task));
    if (build.id !== root || build.project !== project || build.kind !== "build")
      return true;
    // Until binding, resumeUnstarted can still repin the same assignment.
    const intent = row.bound ? dispatchIntent(q, build) : undefined;
    if (intent && intent.pin.root !== root) return true;
    return !intactReservation(q, intent?.task ?? build);
  } catch {
    return true;
  }
}

// An older supervisor could refund a resumable hold and even requeue it
// before upgrade. Require the original intent, a recorded resume for an
// already repinned job, and agreement across the retry chain before writing.
function checkReservation(q: Queue, t: Task, at: number | "preview" | "resume") {
  const prior = retainedRepair(q, t);
  const restoring = prior && prior.delivery.attempt !== prior.reserved;
  if (at === "resume" && !prior) return;
  if (
    prior &&
    (prior.base !== t.base || (restoring && at !== "resume")) &&
    !q.db
      .prepare("SELECT 1 FROM events WHERE job=? AND detail=?")
      .get(t.id, recovered(t.base))
  )
    throw Error("Unconfirmed preflight resume");
  if (retryJob.test(t.id) || boardResume.test(t.id)) {
    const binding =
      at === "resume" ? prior?.delivery : retryBinding(q, t.project, t.id);
    if (
      !binding ||
      !intactReservation(q, t, binding.root, prior?.reserved ?? binding.attempt)
    )
      throw Error("Retry reservation changed");
  }
  if (!restoring) return;
  const { delivery, reserved } = prior;
  if (
    reserved < 1 ||
    reserved !== delivery.attempt + 1 ||
    delivery.stage !== (at === "resume" ? "held" : "repairing") ||
    delivery.feedback === null ||
    delivery.pr !== null ||
    delivery.head !== null ||
    delivery.tree !== null ||
    delivery.digest !== null ||
    existsSync(work(t.id)) ||
    existsSync(reports(t.id)) ||
    q.db
      .prepare(
        `SELECT 1 FROM jobs WHERE id=? AND coalesce(tokens,0)<>0
         UNION ALL SELECT 1 FROM history WHERE job=? AND phase='model'
         UNION ALL SELECT 1 FROM controls WHERE name IN (?,?)`,
      )
      .get(t.id, t.id, "binding:" + t.id, "export:" + t.id)
  )
    throw Error("Repair reservation changed");
  if (at === "preview") return;
  if (
    !q.db.isTransaction ||
    !q.db
      .prepare("UPDATE deliveries SET attempt=? WHERE job=? AND attempt=?")
      .run(reserved, t.id, delivery.attempt).changes
  )
    throw Error("Repair reservation changed");
}

// retainedRepair checks live authority too. A temporary stop must defer that
// check, including any restoration of a legacy charge, until work can resume.
function reservationPause(q: Queue, project: string, id: string) {
  if (q.paused(project)) return "Project paused or restricted";
  if (
    q.db
      .prepare(
        "SELECT 1 FROM controls WHERE name='freeze:'||coalesce((SELECT root FROM deliveries WHERE job=?),?)",
      )
      .get(id, id)
  )
    return "Waiting for draft or operator";
}

// Check the same durable evidence at wake and inside the claim transaction.
// A previous supervisor may already have queued the successor.
export function queuedReservationRestriction(
  q: Queue,
  t: Task,
  at: number | "preview",
) {
  if (t.kind !== "build") return;
  if (superseded(q, t.id))
    return holdReservation(q, t.id, at, "Build already superseded");
  const pause = reservationPause(q, t.project, t.id);
  if (pause) return pause;
  // Match the whole generated ID, even if its counter is missing. Reviews
  // and other follow-ups can share the prefix without being retries.
  if (retryJob.test(t.id) || boardResume.test(t.id))
    return reservationRestriction(q, t.project, t.id, at);
  try {
    checkReservation(q, t, at);
  } catch {
    return holdReservation(
      q,
      t.id,
      at,
      "Cannot confirm repair reservation. Inspect before dispatch",
    );
  }
}

function reservationRestriction(
  q: Queue,
  project: string,
  id: string,
  at: number | "preview",
) {
  const row = q.db
    .prepare("SELECT task FROM jobs WHERE id=? AND project=?")
    .get(id, project);
  const task: Task | undefined = row && JSON.parse(String(row.task));
  if (
    task?.id === id &&
    task.project === project &&
    task.kind === "build" &&
    (retryJob.test(id) || boardResume.test(id))
  ) {
    try {
      return checkReservation(q, task, at);
    } catch {
      // Hold the job and its delivery together below.
    }
  }
  const reason = boardResume.test(id)
    ? "Cannot confirm original assignment controls for board resume"
    : "Cannot confirm original assignment controls or preflight safety for retry";
  return holdReservation(q, id, at, reason);
}

function holdReservation(
  q: Queue,
  id: string,
  at: number | "preview",
  reason: string,
) {
  if (at !== "preview") {
    const held = q.db
      .prepare(
        "UPDATE jobs SET status='held',ended=?,reason=? WHERE id=? AND status IN ('queued','waiting')",
      )
      .run(at, reason, id);
    if (!held.changes) return reason;
    q.db
      .prepare(
        "UPDATE deliveries SET stage='held',updated=? WHERE job=? AND stage='repairing'",
      )
      .run(at, id);
    q.record(id, "held");
    q.notice(id, reason);
  }
  return reason;
}

export function wakeRetries(q: Queue, now: number) {
  q.holdMaintenance(now);
  q.tx(() => {
    const due = q.db
      .prepare(
        `SELECT j.id,j.project FROM jobs j JOIN controls c ON c.name='after:'||j.id
         WHERE j.status='waiting' AND CAST(c.value AS INTEGER)<=?`,
      )
      .all(now);
    for (const row of due) {
      const id = String(row.id);
      if (reservationPause(q, String(row.project), id)) continue;
      if (reservationRestriction(q, String(row.project), id, now)) continue;
      q.db
        .prepare("UPDATE jobs SET status='queued',reason=NULL WHERE id=?")
        .run(id);
    }
  });
}
