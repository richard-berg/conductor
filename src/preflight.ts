import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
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

function retryBinding(q: Queue, project: string, id: string) {
  const flow = q.db.prepare("SELECT * FROM deliveries WHERE job=?").get(id);
  if (!flow) return { root: undefined, attempt: 0 };
  if (
    flow.project !== project ||
    typeof flow.root !== "string" ||
    !flow.root ||
    flow.stage !== "repairing" ||
    flow.head !== null ||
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
      .prepare("SELECT 1 FROM controls WHERE name=?")
      .get("writer-instruction:" + id)
  )
    return true;
  return (
    root !== id &&
    (managedRepair(q, project, id) ||
      assignmentBlocked(q, id) ||
      !!q.db
        .prepare("SELECT 1 FROM controls WHERE name IN (?,?)")
        .get("inspection:" + id, "review-stop:" + id))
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
  if (!binding || losesBinding(q, t.project, t.id, binding.root)) return false;
  // An engine launch requires positive evidence that no guest started.
  // A generic PowerShell exit alone is only retryable for legacy workers.
  const transient =
    message === guestUnavailable ||
    (!isolatedEngine(t.project) &&
      /^Command failed: (?:.*?\\)?pwsh(?:\.exe)? .*validation[\\/]start\.ps1/i.test(
        message,
      )) ||
    /^(?:Command failed: (?:.*?\\)?(?:docker |gh |git .*fetch )|Stopped or reading expired before dispatch|needs reviewed validation image|Base changed\. Reassess)/i.test(
      message,
    );
  const count = Number(
    q.db
      .prepare("SELECT value FROM controls WHERE name=?")
      .get("preflight:" + t.id)?.value ?? 0,
  );
  if (!transient || count >= 2 || (!binding.root && t.boardDigest)) {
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

// A restart can inherit either backoff from an older supervisor. Verify
// each exact reservation before making the successor visible to dispatch.
function intactRetry(q: Queue, project: string, id: string) {
  const binding = retryBinding(q, project, id);
  if (!binding) return false;
  const { root } = binding;
  const counter = q.db.prepare("SELECT value FROM controls WHERE name=?");
  const count = counter.get("preflight:" + id)?.value;
  if (count !== "1" && count !== "2") return false;
  const previous = q.db.prepare(
    `SELECT DISTINCT j.id,c.value FROM events e JOIN jobs j ON j.id=e.job
     LEFT JOIN controls c ON c.name='preflight:'||j.id
     LEFT JOIN controls i ON i.name='intent:'||j.id
     WHERE e.detail=? AND j.project=? AND j.status='held'
       AND (i.name IS NULL OR CASE WHEN json_valid(i.value)
         THEN json_extract(i.value,'$.root') END = coalesce(?,j.id))`,
  );
  for (let remaining = Number(count); remaining > 0; remaining--) {
    const rows = previous.all(reservation(id), project, root ?? null);
    const prior = rows[0];
    if (
      rows.length !== 1 ||
      typeof prior?.id !== "string" ||
      prior.value !== (remaining === 2 ? "1" : null) ||
      retryId(prior.id) !== id ||
      losesBinding(q, project, prior.id, root)
    )
      return false;
    id = prior.id;
  }
  return true;
}

// A previous supervisor may already have awakened the retry. Repeat the
// ancestry check inside the claim transaction, including for a single job.
export function queuedRetryRestriction(
  q: Queue,
  t: Task,
  at: number | "preview",
) {
  // Match the whole generated ID, even if its counter is missing. Reviews
  // and other follow-ups can share the prefix without being retries.
  if (t.kind === "build" && /^retry-[a-f0-9]{28}$/.test(t.id))
    return retryRestriction(q, t.project, t.id, at);
}

function retryRestriction(
  q: Queue,
  project: string,
  id: string,
  at: number | "preview",
) {
  if (intactRetry(q, project, id)) return;
  const reason = "Cannot confirm original assignment controls for retry";
  if (at !== "preview") {
    q.db
      .prepare(
        "UPDATE jobs SET status='held',ended=?,reason=? WHERE id=? AND status IN ('queued','waiting')",
      )
      .run(at, reason, id);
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
      if (retryRestriction(q, String(row.project), id, now)) continue;
      q.db
        .prepare("UPDATE jobs SET status='queued',reason=NULL WHERE id=?")
        .run(id);
    }
  });
}
