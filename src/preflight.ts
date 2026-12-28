import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { taskBlocked } from "./assignment-gates.ts";
import { type Task } from "./policy.ts";
import type { Queue } from "./state.ts";
import { reports, work } from "./projects.ts";
import { directedBuild } from "./pilot-scope.ts";
import { CommandDeclined, InterruptedTurn } from "./host.ts";
import { guestUnavailable, type prewarm } from "./linux.ts";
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

// Inside Queue.finish's transaction. No write or model call has started.
// Preserve the repair reservation across bounded retries with fresh worktrees.
export function deferInfrastructure(q: Queue, t: Task, message: string) {
  // Before the first delivery exists, only the original job ID carries
  // assignment restrictions. Check it before reserving a fresh retry ID.
  if (
    t.kind !== "build" ||
    directedBuild(t) ||
    taskBlocked(q, t) ||
    q.maintenanceHold(t)
  )
    return false;
  const flow = q.db.prepare("SELECT * FROM deliveries WHERE job=?").get(t.id);
  if (
    flow &&
    (flow.stage !== "repairing" || flow.head || flow.pr || flow.digest)
  )
    return false;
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
  if (!transient || count >= 2 || (!flow && t.boardDigest)) {
    if (flow && Number(flow.attempt) > 0)
      q.db
        .prepare("UPDATE deliveries SET attempt=attempt-1 WHERE job=?")
        .run(t.id);
    return false;
  }
  const id =
    "retry-" + createHash("sha256").update(t.id).digest("hex").slice(0, 28);
  if (q.db.prepare("SELECT 1 FROM jobs WHERE id=?").get(id)) return false;
  q.add({ ...t, id }, t.id);
  const until = Date.now() + (count + 1) * 120000;
  q.db
    .prepare("UPDATE jobs SET status='waiting',reason=? WHERE id=?")
    .run("Infrastructure retry", id);
  q.db
    .prepare("INSERT INTO controls VALUES(?,?),(?,?)")
    .run("preflight:" + id, String(count + 1), "after:" + id, String(until));
  if (flow)
    q.db
      .prepare("UPDATE deliveries SET job=?,updated=? WHERE job=?")
      .run(id, Date.now(), t.id);
  q.event(
    t.id,
    "Infrastructure retry " + id + " reserved without another repair",
  );
  return true;
}
export function wakeRetries(q: Queue, now: number) {
  q.holdMaintenance(now);
  q.db
    .prepare(
      "UPDATE jobs SET status='queued',reason=NULL WHERE status='waiting' AND project NOT IN (SELECT project FROM paused_projects) AND EXISTS (SELECT 1 FROM controls WHERE name='after:'||jobs.id AND CAST(value AS INTEGER)<=?)",
    )
    .run(now);
}
