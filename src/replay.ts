import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env } from "./host.ts";
import { work } from "./projects.ts";
import { conflictSource, flow } from "./delivery.ts";
import { sealedPatch } from "./publisher.ts";
import type { Task } from "./policy.ts";
import type { Queue } from "./state.ts";
import { candidate, checkPartialReplay, digest } from "./publisher.ts";

// Only an unmerged index identifies a content conflict. Missing objects,
// policy failures and malformed exports must never dispatch a repair.
export function replayPatch(
  previous: Task,
  next: Task,
  patch: string,
  cwd: string,
) {
  const dir = mkdtempSync(join(tmpdir(), "conductor-replay-"));
  try {
    const options = {
      cwd,
      env: { ...env(), GIT_INDEX_FILE: join(dir, "index") },
      windowsHide: true,
      encoding: "utf8" as const,
      maxBuffer: 2000000,
    };
    const git = (...args: string[]) =>
      execFileSync("git", args, { ...options, stdio: "pipe" });
    if (
      JSON.stringify(previous.remove ?? []) !==
      JSON.stringify(next.remove ?? [])
    )
      throw Error("Replay deletion inventory changed");
    if (next.remove?.length) {
      if (previous.work !== next.work || previous.proposal !== next.proposal)
        throw Error("Replay deletion authority changed");
      // Never discard edits from main, even if applying the old patch would
      // produce a clean deletion or a conflict that a worker could resolve.
      const entries = (ref: string) =>
        git("ls-tree", "-rz", ref, "--", ...next.remove!);
      if (entries(previous.base) !== entries(next.base))
        throw Error("Deletion target changed on main");
    }
    git("read-tree", next.base);
    const apply = (input: string, ...args: string[]) =>
      spawnSync(
        "git",
        ["apply", "--cached", "--whitespace=error", ...args, "-"],
        { ...options, input },
      );
    if (apply(patch, "--check").status === 0) {
      candidate(next, patch, cwd);
      return { patch, files: [] as string[] };
    }
    // Materialize the old blobs from sealed bytes, even in a shallow clone.
    const original = candidate(previous, patch, cwd);
    const full = git(
      "diff",
      "--no-ext-diff",
      "--no-renames",
      "--full-index",
      previous.base,
      original.tree,
    );
    const result = apply(full, "--3way");
    if (result.status !== 0) {
      const files = git(
        "diff",
        "--cached",
        "--name-only",
        "--diff-filter=U",
        "-z",
      )
        .split("\0")
        .filter(Boolean);
      if (
        result.status !== 1 ||
        !files.length ||
        files.some((p) => !next.paths.includes(p))
      )
        throw Error("Cannot reconstruct verified change on new base");
      const partial = git(
        "diff",
        "--cached",
        "--no-ext-diff",
        "--no-renames",
        "--no-color",
        "--diff-filter=AMD",
        next.base,
      );
      if (
        next.remove?.length &&
        (!partial || files.some((p) => next.remove!.includes(p)))
      )
        throw Error("Conflicting deletion");
      if (partial) checkPartialReplay(next, partial, cwd, files);
      return { patch, files, partial };
    }
    const merged = git(
      "diff",
      "--cached",
      "--no-ext-diff",
      "--no-renames",
      "--no-color",
      next.base,
    );
    if (!merged) throw Error("No remaining change on current main");
    candidate(next, merged, cwd);
    return { patch: merged, files: [] as string[] };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const hour = 3600000;
export function beginRefresh(q: Queue, root: string, now: number) {
  const row = q.db
    .prepare(
      `INSERT INTO refresh_budget VALUES(?,?,1,0,0)
    ON CONFLICT(root) DO UPDATE SET tries=tries+1,due=0
    WHERE tries<12 AND started>? AND due<=? RETURNING tries`,
    )
    .get(root, now, now - 6 * hour, now);
  if (!row) throw Error("Reconciliation reached 12 attempts or six hours");
  return Number(row.tries);
}
export function deferRefresh(q: Queue, root: string, now: number) {
  q.db
    .prepare(
      "UPDATE refresh_budget SET due=?+min(300000,30000*(1 << min(tries,4))) WHERE root=?",
    )
    .run(now, root);
}
export function reserveConflict(
  q: Queue,
  root: string,
  t: Task,
  files: string[],
  now: number,
) {
  if (!files.length || files.some((p) => !t.paths.includes(p)))
    throw Error("Expected scoped conflicts");
  const changed = q.db
    .prepare(
      `UPDATE refresh_budget SET turns=turns+1
    WHERE root=? AND turns<6 AND started>? AND
    (SELECT count(*) FROM refresh_conflicts WHERE root=? AND base=?)<2`,
    )
    .run(root, now - 6 * hour, root, t.base);
  if (!changed.changes) throw Error("Conflict resolution budget exhausted");
  q.db
    .prepare("INSERT INTO refresh_conflicts VALUES(?,?,?,?)")
    .run(t.id, root, t.base, JSON.stringify(files));
}
export function conflictFiles(q: Queue, id: string): string[] | undefined {
  const r = q.db
    .prepare("SELECT files FROM refresh_conflicts WHERE job=?")
    .get(id);
  if (r) return JSON.parse(String(r.files));
}
// Seed only the automatically merged files in the isolated worker. These
// exact bytes remain on the host. Only conflicting paths are exported.
export function seedConflict(q: Queue, t: Task, files: string[]) {
  const row = q.db
    .prepare(
      "SELECT j.task,i.digest FROM integrations i JOIN jobs j ON j.id=i.previous WHERE i.job=? AND i.mode='conflict'",
    )
    .get(t.id);
  if (!row) throw Error("Missing conflict origin");
  const previous: Task = JSON.parse(String(row.task));
  const cwd = work(t.id);
  const result = replayPatch(
    previous,
    t,
    sealedPatch(previous, String(row.digest)),
    cwd,
  );
  if (JSON.stringify(result.files) !== JSON.stringify(files))
    throw Error("Conflict set changed");
  if (!result.partial) return [];
  return applyConflictSeed(t, result.partial, cwd, files);
}

export function applyConflictSeed(
  t: Task,
  partial: string,
  cwd: string,
  conflicts: string[],
) {
  // Git 2.43 stages deletions with apply --intent-to-add. Keep the index
  // clean and record intent only for new paths in the validated partial.
  const created = checkPartialReplay(t, partial, cwd, conflicts);
  const opts = { cwd, env: env(), windowsHide: true, stdio: "pipe" as const };
  execFileSync("git", ["apply", "--whitespace=error", "-"], {
    ...opts,
    input: partial,
  });
  if (created.length)
    execFileSync("git", ["add", "-N", "--", ...created], opts);
  return execFileSync(
    "git",
    ["diff", "--name-only", "--no-renames", "-z", "HEAD", "--"],
    opts,
  )
    .toString()
    .split("\0")
    .filter(Boolean);
}

// Called inside Queue.finish. Only verification failures get a second turn.
// An explicit worker blocker, policy rejection or lost review stays held.
export function retryConflict(
  q: Queue,
  t: Task,
  message: string,
  now = Date.now(),
) {
  const files = conflictFiles(q, t.id);
  if (!files) return false;
  const f = flow(q, t);
  if (!f || (f.pr ? !conflictSource(q, t, f) : !!f.head)) return false;
  const row = q.db
    .prepare(
      `SELECT d.root,d.feedback,i.previous,i.digest FROM deliveries d JOIN integrations i ON i.job=d.job
    JOIN refresh_budget b ON d.root=b.root
    WHERE d.job=? AND d.stage='repairing' AND d.digest IS NULL AND i.mode='conflict'
      AND b.turns<6 AND b.started>? AND (SELECT count(*) FROM refresh_conflicts WHERE root=d.root AND base=?)<2`,
    )
    .get(t.id, now - 6 * hour, t.base);
  if (!row?.feedback) return false;
  const next = { ...t, id: "refresh-" + digest(t.id + ":retry").slice(0, 28) };
  reserveConflict(q, String(row.root), next, files, now);
  q.add(next, undefined, {previous:t.id,reason:"retry"});
  q.db
    .prepare("INSERT INTO controls SELECT ?,value FROM controls WHERE name=?")
    .run("correction:" + next.id, "correction:" + t.id);
  q.db
    .prepare("INSERT INTO integrations VALUES(?,?,?,'conflict')")
    .run(next.id, row.previous!, row.digest!);
  q.db
    .prepare("UPDATE deliveries SET job=?,updated=?,feedback=? WHERE job=?")
    .run(
      next.id,
      now,
      "Previous resolution failed verification. " +
        message.slice(0, 300) +
        "\n" +
        row.feedback,
      t.id,
    );
  q.event(
    next.id,
    "Retry conflict resolution after verification failure in " + t.id,
  );
  return true;
}
