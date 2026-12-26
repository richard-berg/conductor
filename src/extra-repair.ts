import { panel } from "./risk.ts";
import { checkTask, type Task } from "./policy.ts";
import { candidate, digest, sealedPatch } from "./publisher.ts";
import { copyCandidate } from "./linux.ts";
import type { Queue } from "./state.ts";

// An explicit operator decision on one exhausted specialist review. The normal
// delivery path rechecks the board, main, scope and image before dispatch.
export function authorizeRepair(
  q: Queue,
  job: string,
  hash: string,
  active: () => boolean,
) {
  if (!/^[a-f0-9]{64}$/.test(hash)) throw Error("Expected a full patch digest");
  const row = q.db
    .prepare(
      `SELECT j.task,d.root,d.project,d.updated FROM jobs j
 JOIN deliveries d ON d.job=j.id JOIN jobs r ON r.id=j.id||'-review'
 WHERE j.id=? AND d.digest=? AND d.stage='held' AND d.attempt=2
 AND d.pr IS NULL AND d.head IS NULL AND d.tree IS NULL
 AND j.status='held' AND r.status='held' AND j.reason='Specialist requested correction'
 AND r.reason=j.reason AND json_extract(r.task,'$.parent')=j.id
 AND EXISTS (SELECT 1 FROM events WHERE job=j.id AND time>=d.updated
   AND detail='Specialist changes required. No authorized repair remains.')`,
    )
    .get(job, hash);
  if (!row || !active() || q.paused(String(row.project)))
    throw Error("Expected active unpublished specialist hold");
  const t: Task = JSON.parse(String(row.task));
  checkTask(t);
  if (
    t.kind !== "build" ||
    t.id !== job ||
    t.project !== row.project ||
    t.work !== "issue" ||
    !t.boardDigest ||
    !t.issue
  )
    throw Error("Expected approved issue");
  const results = q.db
    .prepare(
      `SELECT p.role,p.decision,p.report FROM panel_results p
 JOIN jobs s ON s.id=p.job WHERE p.subject=? AND s.status='complete'
 AND json_extract(s.task,'$.subject')=p.subject AND json_extract(s.task,'$.specialist')=p.role
 AND json_extract(s.task,'$.base')=?`,
    )
    .all(job, t.base);
  const required = panel(t);
  if (
    results.length !== required.length ||
    !required.every((role) =>
      results.some(
        (r) =>
          r.role === role &&
          (r.decision === "complete" || r.decision === "repair"),
      ),
    )
  )
    throw Error("Incomplete panel");
  const fixes = results.filter((r) => r.decision === "repair");
  if (
    !fixes.length ||
    fixes.some(
      (r) => r.role === "challenge" || !r.report || !String(r.report).trim(),
    )
  )
    throw Error("Missing specialist corrections");
  const feedback = fixes
    .map(
      (r) =>
        r.role +
        " review: " +
        String(r.report).slice(0, Math.floor(5700 / fixes.length)),
    )
    .join("\n");
  candidate(t, sealedPatch(t, hash));
  q.tx(() => {
    if (
      !active() ||
      q.paused(t.project) ||
      !q.db
        .prepare(
          `UPDATE deliveries SET stage='repair',feedback=?,updated=?
   WHERE job=? AND root=? AND stage='held' AND updated=? AND digest=? AND attempt=2 AND pr IS NULL AND head IS NULL AND tree IS NULL`,
        )
        .run(feedback, Date.now(), job, row.root!, row.updated!, hash).changes
    )
      throw Error("Repair hold changed");
    q.db
      .prepare("INSERT INTO controls VALUES(?,?)")
      .run(
        "extra-repair:" + row.root,
        JSON.stringify({
          job,
          hash,
          board: t.boardDigest,
          feedback: digest(feedback),
          effort: "max",
        }),
      );
    q.event(
      job,
      "Operator authorized one extra specialist correction with Astra 6.3 max on " +
        hash,
    );
  });
}

export function repairEffort(q: Queue, t: Task) {
  const grant = q.db
    .prepare(
      `SELECT c.value FROM deliveries d JOIN controls c ON c.name='extra-repair:'||d.root
 WHERE d.job=? AND d.project=?`,
    )
    .get(t.subject ?? t.parent ?? t.id, t.project);
  return grant ? ("max" as const) : undefined;
}

// Only the original correction may follow a verified refresh. Once consumed,
// the grant cannot fund any further review, test or CI correction.
export function extraRepair(q: Queue, t: Task, root: string, feedback: string) {
  const grant = q.db
    .prepare("SELECT value FROM controls WHERE name=?")
    .get("extra-repair:" + root);
  if (!grant) return false;
  const g = JSON.parse(String(grant.value));
  return (
    !g.seed &&
    t.work === "issue" &&
    t.boardDigest === g.board &&
    digest(feedback) === g.feedback
  );
}

// Reconstruct the verified tree in a private index. Only the isolated guest
// receives those bytes. The host still exports and verifies the full result.
export function seedExtraRepair(q: Queue, t: Task, worker: string) {
  const grant = q.db
    .prepare(
      `SELECT c.value FROM deliveries d JOIN controls c ON c.name='extra-repair:'||d.root
 WHERE d.job=? AND d.attempt=3 AND d.stage='repairing'`,
    )
    .get(t.id);
  if (!grant) return;
  const { seed } = JSON.parse(String(grant.value));
  const patch = sealedPatch({ ...t, id: seed.job }, seed.hash);
  const { additions } = candidate(t, patch);
  const files = new Map(
    additions.map((a) => [a.path, Buffer.from(a.contents, "base64")]),
  );
  copyCandidate(worker, t, files, [...files.keys()]);
}
