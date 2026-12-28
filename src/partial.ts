import { snapshots } from "./candidates.ts";
import { run } from "./host.ts";
import { exportWorker, type GuestImages } from "./linux.ts";
import { checkTask, type Task } from "./policy.ts";
import { saveDraft, work } from "./projects.ts";
import { digest } from "./publisher.ts";
import { WorkerBlocker } from "./response.ts";
import { bindFiles } from "./scope.ts";
import type { Queue } from "./state.ts";
import { isDeepStrictEqual } from "node:util";

const key = (id: string) => "partial:" + id;
const messages = {
  empty: "Worker reported no edits. No draft saved.",
  partial:
    "Saved incomplete, unverified work privately. Original blocker remains.",
  scope: "Draft scope rejected. Inspect the report before rebuilding.",
  export: "Draft export failed. Inspect the report before rebuilding.",
  storage:
    "Draft storage interrupted. Inspect private evidence before rebuilding.",
};

function partialIdentity(t: Task, job: { root?: unknown; attempt?: unknown }) {
  return {
    project: t.project,
    job: t.id,
    root: job.root ?? t.id,
    attempt: job.attempt ?? 0,
    base: t.base,
    revision: t.boardDigest ?? t.brief?.hash,
    assignment: digest(JSON.stringify(t)),
  };
}

// Legacy blockers can predate capture. If evidence exists, only the exact
// empty receipt for the original, unbound board job permits manual resume.
export function boardPartialAllowed(q: Queue, prior: Task, manual: boolean) {
  const row = q.db
    .prepare("SELECT value FROM controls WHERE name=?")
    .get(key(prior.id));
  if (!row) return true;
  if (!manual) return false;
  try {
    return isDeepStrictEqual(JSON.parse(String(row.value)), {
      ...partialIdentity(prior, {}),
      state: "empty",
    });
  } catch {
    return false;
  }
}

// Reserve the attempt before touching the export. A crash between the Git
// and SQLite writes leaves an explicit failure, never a reusable candidate.
export function captureBlocked(
  q: Queue,
  t: Task,
  worker: string,
  error: unknown,
  { conflicts, images }: {
    conflicts?: string[] | undefined;
    images?: GuestImages | undefined;
  } = {},
  cwd = work(t.id),
  transfer = exportWorker,
) {
  if (
    !(error instanceof WorkerBlocker) ||
    t.kind !== "build" ||
    (t.work && t.work !== "issue")
  )
    return;
  try {
    const job = q.db
      .prepare(
        `SELECT j.task,d.root,d.attempt FROM jobs j
      LEFT JOIN deliveries d ON d.job=j.id
      WHERE j.id=? AND j.project=? AND j.status='running'`,
      )
      .get(t.id, t.project);
    if (!job || job.task !== JSON.stringify(t)) return;
    const identity = partialIdentity(t, job);
    const pending = JSON.stringify({
      ...identity,
      state: "failed",
      reason: "storage",
    });
    if (
      !q.db
        .prepare("INSERT OR IGNORE INTO controls VALUES(?,?)")
        .run(key(t.id), pending).changes
    )
      return;
    let phase: "scope" | "export" | "storage" = "scope";
    let result;
    try {
      checkTask(t);
      if (
        t.work &&
        !conflicts &&
        Array.isArray(error.edits) &&
        !error.edits.length
      ) {
        result = { state: "empty" as const };
      } else {
        // Keep pre-assigned and conflict exports restricted to host-selected
        // files. A blocked report cannot widen a previous repair's scope.
        const bound =
          t.work && !conflicts
            ? bindFiles(
                t,
                error.edits,
                run("git", ["ls-tree", "-rz", t.base], cwd),
              )
            : t;
        checkTask(bound);
        if (t.paths.length && bound.paths.some((p) => !t.paths.includes(p)))
          throw Error("Outside original scope");
        phase = "export";
        transfer(bound, cwd, worker, conflicts, images);
        phase = "storage";
        const { paths, patch } = saveDraft(bound, cwd);
        result = {
          state: "partial" as const,
          paths,
          digest: digest(patch),
          ...(bound.remove?.length ? { remove: bound.remove } : {}),
        };
      }
    } catch {
      result = { state: "failed" as const, reason: phase };
    }
    q.tx(() => {
      const updated = q.db
        .prepare("UPDATE controls SET value=? WHERE name=? AND value=?")
        .run(JSON.stringify({ ...identity, ...result }), key(t.id), pending);
      if (updated.changes === 1)
        q.event(
          t.id,
          messages[result.state === "failed" ? result.reason : result.state],
        );
    });
  } catch {
    // Even a full disk or a failed event write must not mask the blocker.
  }
}

// Private discovery only. Callers must independently establish current
// authority, scope and base compatibility before any replay or verification.
export function inspectPartial(q: Pick<Queue, "db">, t: Task, repo?: string) {
  const row = q.db
    .prepare("SELECT value FROM controls WHERE name=?")
    .get(key(t.id));
  if (!row) return { state: "unknown" as const };
  try {
    const record = JSON.parse(String(row.value));
    if (
      record.assignment !== digest(JSON.stringify(t)) ||
      record.job !== t.id ||
      record.project !== t.project ||
      record.base !== t.base ||
      record.revision !== (t.boardDigest ?? t.brief?.hash)
    )
      throw Error("Assignment mismatch");
    if (record.state === "empty") return { state: "empty" as const };
    const reason: unknown = record.reason;
    if (
      record.state === "failed" &&
      (reason === "storage" || reason === "scope" || reason === "export")
    )
      return { state: "failed" as const, reason: messages[reason] };
    checkTask(t);
    if (record.state !== "partial" || t.kind !== "build")
      throw Error("Invalid draft");
    const patch = snapshots(t, true, repo).read();
    const paths = Array.from(
      patch.matchAll(/^diff --git a\/(\S+) b\/\1$/gm),
      (m) => m[1]!,
    );
    if (
      !paths.length ||
      digest(patch) !== record.digest ||
      JSON.stringify(paths) !== JSON.stringify(record.paths)
    )
      throw Error("Invalid draft evidence");
    const remove = Array.from(
      patch.matchAll(/^diff --git a\/(\S+) b\/\1\ndeleted file mode 100644$/gm),
      (m) => m[1]!,
    );
    if (
      JSON.stringify(remove.sort()) !==
      JSON.stringify([...(record.remove ?? [])].sort())
    )
      throw Error("Partial deletion inventory changed");
    return {
      state: "partial" as const,
      paths,
      patch,
      ...(remove.length ? { remove } : {}),
    };
  } catch {
    return {
      state: "failed" as const,
      reason:
        "Missing or inconsistent partial work. Inspect private evidence before rebuilding.",
    };
  }
}
