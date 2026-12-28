import { snapshots } from "./candidates.ts";
import {
  checkRepair,
  managedRepair,
  requireLiveRepair,
} from "./main-repair.ts";
import { candidate, digest } from "./publisher.ts";
import { current, flow, onOutcome, registerBuildReview } from "./delivery.ts";
import { dispatchImages } from "./intake.ts";
import { isolatedEngine } from "./registry.ts";
import { verifyBuild } from "./projects.ts";
import { checkTask, type Task } from "./policy.ts";

import type { Queue } from "./state.ts";

async function verifySaved(q: Queue, t: Task) {
  const patch = snapshots(t).read();
  let images;
  try {
    if (patch) images = dispatchImages(q, t);
  } catch {
    // Keep command output out of the saved verification result.
  }
  if (!patch || !images) throw Error("Missing patch or verification image");
  current(q, t);
  const verified = await verifyBuild(
    t,
    isolatedEngine(t.project) ? images : undefined,
    patch,
  );
  current(q, t);
  return verified;
}

// CLI recovery is for a first verification hold. A prior delivery has its
// own recovery path, including any review veto or outstanding repair.
export async function reverifySaved(
  q: Queue,
  id: string,
  active: () => boolean,
  check = verifySaved,
  request?: {
    owns(): boolean;
    draft: boolean;
    reserve(): void;
    reserved(): void;
    settle(passed: boolean): void;
  },
) {
  if (
    q.db
      .prepare("SELECT 1 FROM integrations WHERE job=? AND mode='diagnostic'")
      .get(id)
  )
    throw Error("Diagnostic only. Inspect the original draft.");
  if (id.startsWith("draft-dashboard-"))
    throw Error("Directed drafts require their original draft review path");
  const enabled = active();
  let managed = false;
  let patch = "";
  let draft = false;
  const untracked = () => {
    if (
      q.db.prepare("SELECT 1 FROM deliveries WHERE root=? OR job=?").get(id, id)
    )
      throw Error("Delivery already tracked");
  };
  await q.reverify(
    id,
    async (t) => {
      if (q.paused(t.project)) throw Error("Project paused");
      managed = managedRepair(q, t.project, id);
      if (managed) {
        if (!enabled || !active()) throw Error("Main repair paused");
        requireLiveRepair(q, t, id);
      }
      patch = await check(q, t);
      if (managed) requireLiveRepair(q, t, id);
    },
    (t) => {
      untracked();
      if (q.paused(t.project) || (enabled && !active()))
        throw Error("Delivery paused during verification");
      if (managed !== managedRepair(q, t.project, id))
        throw Error("Main repair assignment changed");
      if (managed) checkRepair(q, t.project, id, t.paths, patch);
      registerBuildReview(q, t, patch, enabled);
      draft = flow(q, t)?.stage === "draft";
      if (request && draft && !request.draft)
        throw Error("Draft outside displayed continuation");
    },
    () => {
      untracked();
      request?.reserve();
    },
    request,
  );
  return draft;
}

// These local grants are separate from the historical approvals. They identify
// the old bytes and authorize a new round of verification and review.
type Grant = {
  id: string;
  hash: string;
  project: string;
  supersededBy?: string;
  fixture?: Task["fixture"];
  extension?: string;
};
export function restored(t: Task, g: Grant): Task {
  if (
    t.id !== g.id ||
    t.project !== g.project ||
    g.supersededBy ||
    t.kind !== "build" ||
    t.generation ||
    t.lineage ||
    t.manual ||
    t.publish ||
    t.lane ||
    t.proposal ||
    t.planning ||
    t.specialist ||
    t.subject ||
    (!t.boardDigest && t.issue)
  )
    throw Error("Invalid recovery identity");
  const task: Task = {
    ...t,
    ...(t.boardDigest ? {} : { publish: true as const }),
    ...(g.fixture ? { manual: true as const, fixture: g.fixture } : {}),
    ...(g.extension ? { objective: g.extension } : {}),
  };
  if (g.extension && (t.boardDigest || !g.fixture))
    throw Error("Cannot replace issue contract");
  checkTask(task);
  return task;
}
export function prepareRecovery(q: Queue, entries: Grant[], apply = false) {
  if (
    !Array.isArray(entries) ||
    !entries.length ||
    entries.length > 32 ||
    new Set(entries.map((e) => e.id)).size !== entries.length
  )
    throw Error("Expected unique named artifacts");
  const todo = entries.map((g) => {
    const row = q.db
      .prepare("SELECT task,status FROM jobs WHERE id=?")
      .get(g.id);
    const review = q.db
      .prepare("SELECT task,status FROM jobs WHERE id=?")
      .get(g.id + "-review");
    if (
      !row ||
      !review ||
      row.status !== "ready" ||
      review.status !== "ready" ||
      JSON.parse(String(review.task)).parent !== g.id
    )
      throw Error("Missing historical approval " + g.id);
    const t: Task = JSON.parse(String(row.task));
    checkTask(t);
    const patch = snapshots(t).read();
    if (g.project !== t.project || digest(patch) !== g.hash)
      throw Error("Historical bytes changed " + g.id);
    const key = "restore:" + t.id;
    const existing = q.db
      .prepare("SELECT value FROM controls WHERE name=?")
      .get(key);
    if (existing) {
      if (existing.value !== JSON.stringify(g))
        throw Error("Recovery grant changed");
      return;
    }
    if (
      flow(q, t) ||
      q.db.prepare("SELECT 1 FROM controls WHERE name=?").get("local:" + t.id)
    )
      throw Error("Delivery already tracked");
    if (g.supersededBy) {
      const replacement = entries.find((e) => e.id === g.supersededBy);
      if (
        !replacement ||
        replacement.supersededBy ||
        replacement.project !== t.project ||
        replacement.id === g.id
      )
        throw Error("Missing consolidated candidate");
    } else candidate(restored(t, g), patch);
    return { g, t, patch, key };
  });
  if (apply)
    q.tx(() => {
      for (const item of todo) {
        if (!item) continue;
        const { g, t, patch, key } = item;
        q.db
          .prepare("INSERT INTO controls VALUES(?,?)")
          .run(key, JSON.stringify(g));
        if (g.supersededBy) {
          q.event(t.id, "Superseded by " + g.supersededBy);
          continue;
        }
        onOutcome(q, t, "review", patch, undefined, true);
        q.db
          .prepare("UPDATE deliveries SET stage='refresh' WHERE job=?")
          .run(t.id);
        q.event(t.id, "Authorized for revalidation before delivery");
      }
    });
  return todo.flatMap((item) =>
    item
      ? [item.g.id + " " + (item.g.supersededBy ? "consolidated" : "recheck")]
      : [],
  );
}
