import type { Queue } from "./state.ts";
import type { SnapshotExport } from "./candidates.ts";
import { checkTask, type Task } from "./policy.ts";
import { pilotKey, directedBuild, permitsDraftReplay } from "./pilot-scope.ts";
import { digest, sealedPatch } from "./publisher.ts";
import { control, flow, onOutcome, save } from "./delivery.ts";
import { bindFiles, discoveryAllowed } from "./scope.ts";
import { deferRefresh } from "./replay.ts";
import { managedRepair } from "./main-repair.ts";
import { checkExportReservation } from "./preflight.ts";
import { ceiling } from "./repair-budget.ts";
import { recoveryRestrictions } from "./recovery-restrictions.ts";

function authority(q: Queue, t: Task) {
  const f = flow(q, t);
  const root = f?.root ?? t.id;
  const pilot =
    t.project === "conductor" && t.brief
      ? control(q, pilotKey(t.brief.issue, t))
      : undefined;
  if (
    t.kind !== "build" ||
    (t.remove?.length && managedRepair(q, t.project, root)) ||
    q.paused(t.project) ||
    q.maintenanceHold(t) ||
    !discoveryAllowed(t.project, t.work) ||
    (t.project === "conductor" && !pilot) ||
    control(q, "freeze:" + root) ||
    control(q, "review-hold:" + t.id) ||
    [root, t.id].some(
      (id) => control(q, "veto:" + id) || control(q, "rejected:" + id),
    ) ||
    control(q, "ambiguous:" + t.id) ||
    control(q, "superseded:" + t.id) ||
    control(q, "partial:" + t.id)
  )
    throw Error(
      "Recovery authority changed. Inspect assignment and restrictions.",
    );
  return {
    root,
    attempt: f?.attempt ?? 0,
    pr: f?.pr ?? null,
    head: f?.head ?? null,
    local: !!control(q, "local:" + root),
    pilot: pilot ? digest(pilot) : null,
  };
}
// A preflight repin can change the base, never the correction's scope or
// authority. Return both counts so only preflight can prove a legacy refund.
export function retainedRepair(q: Queue, t: Task) {
  const entry = control(q, "intent:" + t.id);
  if (entry === undefined) return;
  const { task, attempt, root } = JSON.parse(entry);
  const f = flow(q, t);
  if (!f && attempt === 0 && root === t.id) return;
  const original = { ...t, base: task.base };
  const { pin } = dispatchIntent(q, original);
  if (
    !f ||
    f.project !== t.project ||
    !Number.isSafeInteger(f.attempt) ||
    !Number.isSafeInteger(attempt) ||
    attempt < 0 ||
    attempt > ceiling ||
    !/^[a-f0-9]{40}$/.test(task.base) ||
    JSON.stringify(task) !== JSON.stringify(original) ||
    JSON.stringify(pin) !== JSON.stringify({ ...authority(q, t), attempt })
  )
    throw Error(
      "Dispatch scope or permission changed. Inspect repair reservation.",
    );
  return { reserved: Number(attempt), base: task.base, delivery: f };
}

// Durable before checkout. The worker can bind output paths but cannot
// alter the brief, scope envelope, delivery restrictions or repair count.
export function rememberBuild(q: Queue, t: Task) {
  checkTask(t);
  const remember = () => {
    const row = q.db
      .prepare(
        "SELECT task FROM jobs WHERE id=? AND status IN ('running','verifying','held')",
      )
      .get(t.id);
    if (row?.task !== JSON.stringify(t))
      throw Error("Build reservation changed");
    const prior = retainedRepair(q, t);
    if (prior && prior.delivery.attempt !== prior.reserved)
      throw Error("Repair reservation changed");
    save(q, "intent:" + t.id, JSON.stringify({ task: t, ...authority(q, t) }));
  };
  if (q.db.isTransaction) remember();
  else q.tx(remember);
}
// Product repairs inherit the prior file list as context. A successful
// writer still reports its entire change, including any new regression
// tests. Bind that list once, before export, without changing the grant.
export function bindOutput(q: Queue, t: Task, edits: unknown, tree: string) {
  const bound = bindFiles(t, edits, tree);
  checkTask(bound);
  return q.tx(() => {
    checkIntent(q, t);
    // An existing assignment can be nominated for a main repair after
    // planning. Enforce its host-recorded role before accepting the output.
    if (bound.remove?.length) authority(q, bound);
    const key = "binding:" + t.id;
    if (
      control(q, key) ||
      control(q, "export:" + t.id) ||
      (t.paths.length &&
        flow(q, t)?.stage !== "repairing" &&
        JSON.stringify(bound) !== JSON.stringify(t))
    )
      throw Error("Build output already bound or inactive");
    const task = JSON.stringify(bound);
    if (
      !q.db
        .prepare(
          "UPDATE jobs SET task=? WHERE id=? AND task=? AND status='running'",
        )
        .run(task, t.id, JSON.stringify(t)).changes
    )
      throw Error("Lost build reservation");
    save(q, key, digest(task));
    return bound;
  });
}
// The reservation precedes the writer's file binding. An ancestry check
// needs that original task even after the delivery has advanced.
export function dispatchIntent(q: Queue, t: Task) {
  const entry = control(q, "intent:" + t.id);
  if (!entry) throw Error("Missing dispatch intent. Reassess the assignment.");
  const { task, ...pin } = JSON.parse(entry);
  const binding = control(q, "binding:" + t.id);
  const bound =
    t.work && (binding || !task.paths.length)
      ? {
          ...task,
          paths: t.paths,
          ...(t.create ? { create: t.create } : {}),
          ...(binding && t.remove ? { remove: t.remove } : {}),
        }
      : task;
  if (
    (binding && binding !== digest(JSON.stringify(t))) ||
    JSON.stringify(bound) !== JSON.stringify(t)
  )
    throw Error(
      "Dispatch scope or permission changed. Reassess before replay.",
    );
  return { task: task as Task, pin };
}
export function checkIntent(q: Queue, t: Task) {
  const { pin } = dispatchIntent(q, t);
  if (JSON.stringify(authority(q, t)) !== JSON.stringify(pin))
    throw Error(
      "Dispatch scope or permission changed. Reassess before replay.",
    );
}
export function recordExport(
  q: Queue,
  t: Task,
  patch: string,
  snapshot?: SnapshotExport,
) {
  checkIntent(q, t);
  const key = "export:" + t.id;
  const evidence = { task: digest(JSON.stringify(t)), patch: digest(patch) };
  const matched =
    snapshot && snapshot.base === t.base && snapshot.patch === patch
      ? snapshot
      : undefined;
  const replacement = control(q, "replacement:" + t.id);
  if (
    replacement &&
    (!matched?.created ||
      ![matched.commit, matched.tree].every((v) => /^[a-f0-9]{40}$/.test(v)))
  )
    throw Error(
      "Expected a new replacement snapshot matching the base and export",
    );
  const value = JSON.stringify(
    matched?.created && (replacement || t.project === "conductor")
      ? { ...evidence, commit: matched.commit, tree: matched.tree }
      : evidence,
  );
  const persist = () => {
    if (replacement)
      q.db.prepare("INSERT INTO controls VALUES(?,?)").run(key, value);
    else save(q, key, value);
    if (matched)
      save(
        q,
        "review-snapshot:" + t.id,
        JSON.stringify({
          base: t.base,
          commit: matched.commit,
          tree: matched.tree,
          patch: evidence.patch,
        }),
      );
  };
  if (q.db.isTransaction) persist();
  else q.tx(persist);
}
// Called from the existing finish transaction. Only a specific stale-base
// failure can select this path. Failed checks and vetoes stay held.
export function staleBuild(q: Queue, t: Task, patch: string) {
  const job = t.subject ?? t.parent ?? t.id;
  const build: Task = JSON.parse(
    String(q.db.prepare("SELECT task FROM jobs WHERE id=?").get(job)?.task),
  );
  const f = flow(q, build);
  // An incident grant cannot follow main. Let the ordinary failure path
  // hold the job and its delivery, including stale specialist results.
  if (managedRepair(q, build.project, f?.root ?? job)) return false;
  if (
    (directedBuild(build) || directedBuild(t)) &&
    !permitsDraftReplay(q, build)
  )
    return false;
  if (
    build.project === "conductor" &&
    build.brief &&
    recoveryRestrictions(q.db, build.project, f?.root ?? job, job).length
  )
    return false;
  if (
    control(q, "single:" + job) ||
    control(q, "review-hold:" + job) ||
    control(q, "freeze:" + (f?.root ?? job))
  )
    return false;
  if (f?.stage === "refresh" && !patch) return true;
  if (f && f.stage !== (patch ? "repairing" : "review")) return false;
  if (!f?.pr || (directedBuild(build) && patch)) {
    try {
      checkExportReservation(q, build);
      checkIntent(q, build);
      const exported = JSON.parse(control(q, "export:" + job) ?? "null");
      if (
        !exported ||
        exported.task !== digest(JSON.stringify(build)) ||
        exported.patch !== (patch ? digest(patch) : f?.digest)
      )
        return false;
    } catch {
      return false;
    }
  }
  if (patch) onOutcome(q, build, "review", patch, undefined, true);
  const owner = flow(q, build);
  if (!owner?.digest) return false;
  deferRefresh(q, owner.root, Date.now());
  const moved = q.db
    .prepare(
      "UPDATE deliveries SET stage='refresh',updated=? WHERE job=? AND digest=? AND stage='review'",
    )
    .run(Date.now(), job, owner.digest);
  if (!moved.changes) throw Error("Lost stale delivery reservation");
  q.event(
    job,
    control(q, "interrupted:" + job) === "reserved"
      ? "Interrupted export recovered. Saved candidate queued for fresh verification and review."
      : "Main moved. Saved candidate queued for fresh verification and review.",
  );
  return true;
}

// Bind the interruption to the exact dispatch, export and delivery. A held
// job or an interruption marker alone cannot authorize a same-base draft.
export function interruptedDraftPin(
  q: Queue,
  t: Task,
  f: NonNullable<ReturnType<typeof flow>>,
) {
  return digest(
    JSON.stringify([
      t,
      f.root,
      f.branch,
      f.attempt,
      control(q, "intent:" + t.id),
      control(q, "export:" + t.id),
      control(q, "pilot-parent:" + t.id),
    ]),
  );
}

// A killed supervisor may have saved the immutable export before recording
// the test result. Never treat that export as having passed verification.
export function interruptedExport(q: Queue, load = sealedPatch) {
  const holdInterrupted = (
    project: string,
    root: string,
    job: string,
    build?: Task,
  ) => {
    let reason = "Interrupted main repair. Reassess the incident.";
    if (!managedRepair(q, project, root)) {
      if (!build) return false;
      try {
        checkExportReservation(q, build);
        return false;
      } catch {
        reason = "Cannot confirm original assignment controls for export";
      }
    }
    if (
      !q.db
        .prepare(
          "INSERT OR IGNORE INTO controls SELECT ?,'inspect' FROM jobs WHERE id=? AND status='held' AND reason='Interrupted. Inspect checkout before requeue.'",
        )
        .run("interrupted:" + job, job).changes
    )
      return true;
    q.db
      .prepare(
        "UPDATE deliveries SET stage='held',updated=? WHERE root=? AND job=? AND stage='repairing'",
      )
      .run(Date.now(), root, job);
    q.notice(job, reason);
    return true;
  };
  // Before the new export exists, only the last sealed predecessor
  // can be retried. Its original branch and budget remain unchanged.
  const abandoned = q.db
    .prepare(
      `SELECT d.project,d.job,d.root,i.previous,i.digest FROM deliveries d
    JOIN jobs j ON j.id=d.job JOIN integrations i ON i.job=j.id AND i.mode='replay'
    JOIN controls c ON c.name='intent:'||i.previous
    WHERE d.pr IS NULL AND d.head IS NULL AND d.digest IS NULL AND d.stage IN ('repairing','held')
    AND j.status='held' AND j.reason='Interrupted. Inspect checkout before requeue.'
    AND NOT EXISTS(SELECT 1 FROM controls WHERE name IN ('single:'||i.previous,'freeze:'||d.root,'export:'||j.id,'ambiguous:'||j.id,'interrupted:'||j.id))
    AND d.project NOT IN (SELECT project FROM paused_projects) LIMIT 1`,
    )
    .get();
  if (abandoned)
    q.tx(() => {
      if (
        holdInterrupted(
          String(abandoned.project),
          String(abandoned.root),
          String(abandoned.job),
        )
      )
        return;
      if (
        q.db
          .prepare(
            "UPDATE deliveries SET job=?,digest=?,stage='refresh',updated=? WHERE job=? AND stage IN ('held','repairing') AND digest IS NULL AND pr IS NULL",
          )
          .run(
            abandoned.previous!,
            abandoned.digest!,
            Date.now(),
            abandoned.job!,
          ).changes
      ) {
        save(q, "retry-replay:" + abandoned.previous, String(abandoned.job));
        q.event(
          String(abandoned.job),
          "Replay interrupted before export. Retry from sealed predecessor.",
        );
      }
    });
  const row = q.db
    .prepare(
      `SELECT j.task,c.value FROM jobs j JOIN controls c ON c.name='export:'||j.id
 WHERE j.status='held' AND j.reason='Interrupted. Inspect checkout before requeue.'
 AND NOT EXISTS(SELECT 1 FROM deliveries WHERE (job=j.id OR root=j.id) AND (pr IS NOT NULL OR digest IS NOT NULL OR stage NOT IN ('repairing','held')))
 AND NOT EXISTS(SELECT 1 FROM jobs r WHERE r.id=j.id||'-review' OR json_extract(r.task,'$.subject')=j.id)
 AND NOT EXISTS(SELECT 1 FROM controls WHERE name IN ('interrupted:'||j.id,'freeze:'||j.id,'single:'||j.id))
 AND j.project NOT IN (SELECT project FROM paused_projects) LIMIT 1`,
    )
    .get();
  if (!row) return;
  const t: Task = JSON.parse(String(row.task));
  try {
    if (
      q.tx(() =>
        holdInterrupted(t.project, flow(q, t)?.root ?? t.id, t.id, t),
      )
    )
      return;
    const saved = JSON.parse(String(row.value));
    checkIntent(q, t);
    const patch = load(t, saved.patch);
    q.tx(() => {
      if (
        !q.db
          .prepare(
            "SELECT 1 FROM jobs WHERE id=? AND status='held' AND task=? AND reason='Interrupted. Inspect checkout before requeue.'",
          )
          .get(t.id, row.task!)
      )
        return;
      if (
        !q.db
          .prepare("INSERT OR IGNORE INTO controls VALUES(?,?)")
          .run("interrupted:" + t.id, "reserved").changes
      )
        return;
      const f = flow(q, t);
      if (f?.stage === "held" && !f.pr && !f.digest)
        q.db
          .prepare("UPDATE deliveries SET stage='repairing' WHERE job=?")
          .run(t.id);
      if (!staleBuild(q, t, patch)) throw Error("Inactive interrupted export");
      if (directedBuild(t)) {
        if (!patch || control(q, "export:" + t.id) !== row.value)
          throw Error("Interrupted draft export changed");
        q.db
          .prepare("INSERT INTO controls VALUES(?,?)")
          .run(
            "interrupted-draft:" + t.id,
            interruptedDraftPin(q, t, flow(q, t)!),
          );
      }
    });
  } catch {
    if (
      q.db
        .prepare("INSERT OR IGNORE INTO controls VALUES(?,?)")
        .run("interrupted:" + t.id, "inspect").changes
    )
      q.notice(
        t.id,
        "Interrupted export cannot be verified. Inspect original scope, intent and saved bytes.",
      );
  }
}
