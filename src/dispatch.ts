import { taskBlocked } from "./assignment-gates.ts";
import { capacityWait } from "./outcomes.ts";
import type { Lane, Meter, Task } from "./policy.ts";
import { available } from "./router.ts";
import type { Queue } from "./state.ts";

type Options = {
  stopped: () => boolean;
  read: (lane: Lane) => Promise<Meter>;
  // null means the interrupted job is back in the queue. Re-probe on refill.
  execute: (task: Task, lane: Lane, before: Meter) => Promise<string | null>;
  imageReady: (task: Task) => boolean;
  clock?: () => number;
  deadline: number;
  reviewDeadline?: number;
  limit: number;
};

// One process per scheduled cycle. SQLite enforces cross-process reservations.
// Recheck usage on each refill, including a build's independent review.
export async function dispatch(db: Queue, options: Options) {
  const { stopped, read, execute, deadline, limit, clock = Date.now } = options;
  const running = new Map<number, Promise<number>>();
  const failed = new Set<Lane>();
  const readyBuilds = new Set<string>();
  const followups = new Set<string>();
  const reviewDeadline = options.reviewDeadline ?? deadline;
  const images = new Map<string, boolean>();
  const results: string[] = [];
  let started = 0;
  let idle = "paused";
  const open = () =>
    !stopped() &&
    started < limit &&
    // A verifier may still own the build when the new-work window closes.
    // Wait for its result before deciding whether there is a review to rank.
    (clock() < deadline ||
      ((followups.size > 0 || running.size > 0) && clock() < reviewDeadline));
  try {
    if (open()) db.recover(clock());
    refill: while (open()) {
      const queued = db.db
        .prepare("SELECT task FROM jobs WHERE status='queued'")
        .all()
        .map((row) => JSON.parse(String(row.task)) as Task)
        .filter((t) => !db.paused(t.project) && !taskBlocked(db, t))
        .filter(
          (t) =>
            clock() < deadline || (t.kind === "review" && followups.has(t.id)),
        );
      // Probe outside the SQLite write transaction, once per pinned revision.
      for (const task of queued) {
        if (task.kind !== "build" || !open() || clock() >= deadline) continue;
        // Image identity is shared, issue-specific offline prerequisites are not.
        const key =
          task.project +
          ":" +
          task.base +
          (task.work === "issue" ? ":" + task.id : "");
        if (!images.has(key)) {
          const ready = options.imageReady(task);
          images.set(key, ready);
          if (
            !ready &&
            !db.db
              .prepare("SELECT 1 FROM controls WHERE name=?")
              .get("blocked:" + task.id)
          )
            db.event(
              task.id,
              "Waiting for Docker or local image conductor-" + key,
            );
        }
        if (images.get(key)) {
          readyBuilds.add(task.id);
          db.db
            .prepare("DELETE FROM controls WHERE name=?")
            .run("blocked:" + task.id);
        } else if (images.has(key)) {
          readyBuilds.delete(task.id);
          db.tx(() => {
            capacityWait(db.db, task.id, false);
            db.db
              .prepare("INSERT OR IGNORE INTO controls VALUES(?,?)")
              .run("blocked:" + task.id, key);
          });
        }
      }
      if (
        queued.some((t) => t.kind !== "build" || readyBuilds.has(t.id)) &&
        open()
      ) {
        const profiles = (db.routes() ?? []).filter(
          (lane) => !failed.has(lane),
        );
        const readings = (await available(db, profiles, read, clock)).filter(
          ({ lane }) => !failed.has(lane),
        );
        if (!readings.length && open())
          db.tx(() => {
            for (const t of queued)
              if (
                (t.kind !== "build" || readyBuilds.has(t.id)) &&
                db.db
                  .prepare("SELECT 1 FROM jobs WHERE id=? AND status='queued'")
                  .get(t.id)
              )
                capacityWait(db.db, t.id, true);
          });
        idle = !profiles.length
          ? "no available native profile"
          : !readings.length
            ? "no verified profile with quota"
            : "waiting for quota, project or worker capacity";
        while (open() && readings.length) {
          // A long database suite can outlast the new-work window. Only
          // review builds finished by this cycle after that window closes.
          const at = clock();
          if (at >= deadline && at >= reviewDeadline) break;
          const claim = db.route(
            readings,
            at,
            at < deadline ? undefined : followups,
            readyBuilds,
          );
          if (!claim) break;
          const { task, lane, before } = claim;
          const followup = followups.delete(task.id);

          const turn = ++started;
          running.set(
            turn,
            execute(task, lane, before).then(
              (result) => {
                if (result === null) {
                  if (followup) followups.add(task.id);
                  results.push(task.id + " requeued after quota exhaustion");
                  return turn;
                }
                if (task.kind === "build") followups.add(task.id + "-review");
                results.push(result);
                return turn;
              },
              () => {
                failed.add(lane);
                return turn;
              },
            ),
          );
          // Re-probe on each claim. A settled turn may have exhausted
          // the profile or queued its own review in this interval.
          await Promise.resolve();
          continue refill;
        }
      } else
        idle = queued.length
          ? "waiting for Docker or pinned image"
          : "queue empty";
      if (!running.size) break;
      running.delete(await Promise.race(running.values()));
    }
  } finally {
    // A stop, deadline or scheduler error must not close SQLite under a worker.
    await Promise.all(running.values());
  }
  if (failed.size)
    throw Error(
      "Worker failed. Inspect held jobs on " + [...failed].join(", "),
    );
  return (
    results.join(", ") ||
    (stopped() ? "paused" : clock() >= deadline ? "dispatch deadline" : idle)
  );
}
