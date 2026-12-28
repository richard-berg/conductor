import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { assignmentBlocked, taskBlocked } from "./assignment-gates.ts";
import { type Task } from "./policy.ts";
import type { Queue } from "./state.ts";
import { reports, work } from "./projects.ts";
import { directedBuild } from "./pilot-scope.ts";
import { CommandDeclined, InterruptedTurn } from "./host.ts";
import { guestUnavailable, type prewarm } from "./linux.ts";
import { managedRepair } from "./main-repair.ts";
import { isolatedEngine } from "./registry.ts";
import { repin, trustedTip } from "./intake.ts";

export function resumeUnstarted(q: Queue, id: string) {
  const row = q.db
    .prepare(
      "SELECT task,reason FROM jobs WHERE id=? AND status='held' AND coalesce(tokens,0)=0",
    )
    .get(id);
  if (
    !row ||
    ![
      "Approved scope or inputs changed before checkout",
      "Base changed. Reassess against latest main.",
      "needs reviewed validation image",
    ].includes(String(row.reason))
  )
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
  const next = repin(q, t, trustedTip(t.project));
  q.tx(() => {
    const d = q.db.prepare("SELECT * FROM deliveries WHERE job=?").get(id);
    if (
      d &&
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
    q.event(
      id,
      "Preflight recovered on " +
        next.base +
        " without charging another repair",
    );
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
  if (!flow) return { root: undefined, attempt: 0 };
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
  return { root: flow.root, attempt: Number(flow.attempt) };
}

// The writer always reads corrections by job ID. Stops and incident checks
// are bound to the assignment root, even after a grant has been withdrawn.
function losesBinding(q: Queue, project: string, id: string, root?: string) {
  if (
    q.db
      .prepare("SELECT 1 FROM controls WHERE name IN (?,?,?,?,?,?,?,?,?)")
      .get(
        "writer-instruction:" + id,
        "single:" + id,
        "replacement:" + id,
        "partial:" + id,
        "ambiguous:" + id,
        "superseded:" + id,
        "review-hold:" + id,
        "veto:" + id,
        "rejected:" + id,
      )
  )
    return true;
  return (
    root !== id &&
    (managedRepair(q, project, id) ||
      assignmentBlocked(q, id) ||
      !!q.db
        .prepare("SELECT 1 FROM controls WHERE name IN (?,?,?,?)")
        .get(
          "inspection:" + id,
          "review-stop:" + id,
          "local:" + id,
          "freeze:" + id,
        ))
  );
}

// Only the host's explicit pre-launch result or a known preflight operation
// is evidence for an engine retry. In particular, older supervisors also
// retried generic launcher exits and Docker teardown failures.
function transientFailure(project: string, message: string) {
  if (message === guestUnavailable) return true;
  if (isolatedEngine(project))
    return (
      message === "Stopped or reading expired before dispatch" ||
      message === "needs reviewed validation image" ||
      message === "Base changed. Reassess against latest main." ||
      /^Command failed: (?:docker (?:image (?:inspect|tag)|inspect|info)|gh api|git (?:(?:--git-dir=|-C ).+ )?fetch)(?: |$)/.test(
        message,
      )
    );
  return /^(?:Command failed: (?:.*?\\)?(?:pwsh(?:\.exe)? .*validation[\\/]start\.ps1|docker |gh |git .*fetch )|Stopped or reading expired before dispatch|needs reviewed validation image|Base changed\. Reassess)/i.test(
    message,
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
  if (
    !binding ||
    losesBinding(q, t.project, t.id, binding.root) ||
    !intactReservation(q, t, binding.root)
  )
    return false;
  const count = Number(
    q.db
      .prepare("SELECT value FROM controls WHERE name=?")
      .get("preflight:" + t.id)?.value ?? 0,
  );
  if (
    !transientFailure(t.project, message) ||
    count >= 2 ||
    (!binding.root && t.boardDigest)
  ) {
    if (binding.attempt > 0)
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
function sameAssignment(t: Task, id: string, task: unknown) {
  if (typeof task !== "string") return false;
  try {
    const prior: Task = JSON.parse(task);
    return isDeepStrictEqual(prior, { ...t, id, base: prior.base });
  } catch {
    return false;
  }
}

function intactBoard(q: Queue, t: Task, id: string, root?: string) {
  if (!boardResume.test(id)) return true;
  if (
    !root ||
    t.work !== "issue" ||
    root !== "board-" + t.project + "-" + t.issue ||
    id !== root + "-resume" ||
    losesBinding(q, t.project, root, root)
  )
    return false;
  const prior = q.db
    .prepare(
      `SELECT task FROM jobs WHERE id=? AND project=? AND status='held'
       AND NOT EXISTS (SELECT 1 FROM deliveries WHERE job=jobs.id)`,
    )
    .get(root, t.project);
  return sameAssignment(t, root, prior?.task);
}

// A restart can inherit either backoff or an already awakened successor.
// Walk to the first build, including a possible board resume beneath it.
function intactReservation(q: Queue, t: Task, root?: string) {
  let id = t.id;
  if (!retryJob.test(id)) return intactBoard(q, t, id, root);
  if (t.boardDigest && !root) return false;
  const counter = q.db.prepare("SELECT value FROM controls WHERE name=?");
  const count = counter.get("preflight:" + id)?.value;
  if (count !== "1" && count !== "2") return false;
  const previous = q.db.prepare(
    `SELECT DISTINCT j.id,j.task,j.reason,c.value FROM events e JOIN jobs j ON j.id=e.job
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
    if (
      rows.length !== 1 ||
      typeof prior?.id !== "string" ||
      prior.value !== (remaining === 2 ? "1" : null) ||
      retryJob.test(prior.id) !== (remaining === 2) ||
      retryId(prior.id) !== id ||
      !sameAssignment(t, prior.id, prior.task) ||
      losesBinding(q, t.project, prior.id, root) ||
      (isolatedEngine(t.project) &&
        (typeof prior.reason !== "string" ||
          !transientFailure(t.project, prior.reason)))
    )
      return false;
    id = prior.id;
  }
  return intactBoard(q, t, id, root);
}

// Check the same durable evidence at wake and inside the claim transaction.
// A previous supervisor may already have queued the successor.
export function queuedReservationRestriction(
  q: Queue,
  t: Task,
  at: number | "preview",
) {
  // Match the whole generated ID, even if its counter is missing. Reviews
  // and other follow-ups can share the prefix without being retries.
  if (t.kind === "build" && (retryJob.test(t.id) || boardResume.test(t.id)))
    return reservationRestriction(q, t.project, t.id, at);
}

function reservationRestriction(
  q: Queue,
  project: string,
  id: string,
  at: number | "preview",
) {
  const binding = retryBinding(q, project, id);
  const row = q.db
    .prepare("SELECT task FROM jobs WHERE id=? AND project=?")
    .get(id, project);
  const task: Task | undefined = row && JSON.parse(String(row.task));
  if (
    task?.id === id &&
    task.project === project &&
    task.kind === "build" &&
    (retryJob.test(id) || boardResume.test(id)) &&
    binding &&
    intactReservation(q, task, binding.root)
  )
    return;
  const reason = boardResume.test(id)
    ? "Cannot confirm original assignment controls for board resume"
    : "Cannot confirm original assignment controls or preflight safety for retry";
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
         WHERE j.status='waiting' AND CAST(c.value AS INTEGER)<=?
           AND j.project NOT IN (SELECT project FROM paused_projects)`,
      )
      .all(now);
    for (const row of due) {
      const id = String(row.id);
      if (reservationRestriction(q, String(row.project), id, now)) continue;
      q.db
        .prepare("UPDATE jobs SET status='queued',reason=NULL WHERE id=?")
        .run(id);
    }
  });
}
