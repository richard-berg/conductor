import type { Queue } from "./state.ts";
import { localOnly, type Task } from "./policy.ts";
import { reviewPanel, risk } from "./risk.ts";
import { digest, sealedPatch } from "./publisher.ts";
import { publicFindings, type Finding } from "./discussion.ts";

export const ceiling = 4;
type Revision = {
  root: string;
  job: string;
  attempt: number;
  head?: string | null;
  tree?: string | null;
  digest: string | null;
  pr?: number | null;
};
type Evidence = {
  base: string;
  source: string;
  tree: string;
  patch: string;
  files: Record<string, string>;
  issues: Record<string, string>;
};
function read(q: Queue, name: string) {
  return q.db.prepare("SELECT value FROM controls WHERE name=?").get(name)
    ?.value as string | undefined;
}
function binding(f: Revision, feedback: string) {
  return digest(
    JSON.stringify([
      f.root,
      f.job,
      f.pr,
      f.head,
      f.tree,
      f.digest,
      f.attempt,
      feedback,
    ]),
  );
}
export function extended(q: Queue, f: Revision, feedback: string) {
  return (
    f.attempt >= 2 &&
    f.attempt < ceiling &&
    read(q, "recovery:" + f.job) === binding(f, feedback)
  );
}

// Only the transaction completing independent review records a sample.
// A new base, missing sample, repeated candidate or unchanged blocker count
// cannot earn another attempt. Keep fingerprints, never raw patch content.
export function progress(current: Evidence, prior: Evidence[]) {
  const last = prior.at(-1);
  if (
    !last ||
    last.base !== current.base ||
    last.source !== current.source ||
    prior.some((p) => p.tree === current.tree || p.patch === current.patch)
  )
    return false;
  const remaining = Object.keys(current.issues);
  if (!remaining.length || remaining.length >= Object.keys(last.issues).length)
    return false;
  if (
    remaining.some(
      (k) => !(k in last.issues) && prior.some((p) => k in p.issues),
    )
  )
    return false;
  return Object.entries(last.issues).some(
    ([k, path]) =>
      !(k in current.issues) &&
      current.files[path] &&
      current.files[path] !== last.files[path],
  );
}
export function assess(
  q: Queue,
  id: string,
  feedback: string,
  final: boolean,
  loadPatch = sealedPatch,
) {
  const f = q.db
    .prepare(
      "SELECT d.*,j.task FROM deliveries d JOIN jobs j ON j.id=d.job JOIN revisions r ON r.root=d.root AND r.job=d.job AND r.head=d.head AND r.tree=d.tree AND r.pr=d.pr AND r.base=json_extract(j.task,'$.base') WHERE d.job=? AND d.stage='review' AND j.status='review'",
    )
    .get(id) as (Revision & { task: string }) | undefined;
  if (
    !f?.pr ||
    !f.digest ||
    !f.tree ||
    f.attempt >= ceiling ||
    read(q, "draft:" + f.root) !== "yes" ||
    read(q, "freeze:" + f.root) ||
    read(q, "human:" + f.root) ||
    read(q, "local:" + f.root) ||
    read(q, "ambiguous:" + id) ||
    read(q, "extra-repair:" + f.root)
  )
    return false;
  const t: Task = JSON.parse(f.task);
  if (
    t.kind !== "build" ||
    risk(t) >= "R3" ||
    localOnly(t) ||
    !(t.publish || t.boardDigest)
  )
    return false;
  if (
    final &&
    !q.db
      .prepare(
        "SELECT 1 FROM jobs WHERE id=? AND status='held' AND json_extract(task,'$.parent')=? AND json_extract(task,'$.base')=? AND json_extract(task,'$.kind')='review'",
      )
      .get(id + "-review", id, t.base)
  )
    return false;
  const roles = reviewPanel(q, t);
  const rows = q.db
    .prepare(
      "SELECT p.job,p.role,p.decision,j.task FROM panel_results p JOIN jobs j ON j.id=p.job WHERE p.subject=? AND j.status='complete'",
    )
    .all(id);
  if (
    rows.length !== roles.length ||
    !roles.every((role) =>
      rows.some((row) => {
        const a: Task = JSON.parse(String(row.task));
        return (
          row.role === role &&
          a.subject === id &&
          a.kind === "audit" &&
          a.specialist === role &&
          a.base === t.base &&
          a.project === t.project &&
          (row.decision === "complete" ||
            (!final && role !== "challenge" && row.decision === "repair"))
        );
      }),
    )
  )
    return false;
  const fixes = final
    ? [{ job: id + "-review", role: "review" }]
    : rows.filter((r) => r.decision === "repair");
  if (!fixes.length) return false;
  const patch = loadPatch(t, f.digest);
  const files: Record<string, string> = {},
    issues: Record<string, string> = {};
  for (const section of patch.split(/^diff --git /m)) {
    const path = /^\+\+\+ b\/(.+)$/m.exec(section)?.[1];
    if (path && t.paths.includes(path))
      files[path] = digest(
        section
          .split("\n")
          .filter((s) => /^[+-]/.test(s))
          .join("\n"),
      );
  }
  for (const row of fixes) {
    const values: Finding[] = JSON.parse(
      read(q, "findings:" + row.job) ?? "[]",
    );
    if (!Array.isArray(values) || !values.length || values.length > 12)
      return false;
    for (const v of values) {
      const note = publicFindings(String(row.role), [v], patch)[0];
      if (
        !note?.path ||
        !files[note.path] ||
        v.summary.length < 50 ||
        !/\b(?:add|change|check|ensure|fix|guard|handle|keep|limit|move|preserve|prevent|reject|remove|replace|require|restore|return|skip|stop|use|validate)\b/i.test(
          v.summary,
        )
      )
        return false;
      const key = digest(
        note.path + " " + v.summary.toLowerCase().replace(/[^a-z]+/g, " "),
      );
      if (key in issues) return false;
      issues[key] = note.path;
    }
  }
  const sample = {
    base: t.base,
    source: fixes
      .map((r) => r.role)
      .sort()
      .join(","),
    tree: f.tree,
    patch: f.digest,
    files,
    issues,
  };
  const key = "progress:" + f.root + ":";
  const prior: Evidence[] = [];
  for (let i = 0; i < f.attempt; i++) {
    const previous = read(q, key + i);
    if (previous) prior.push(JSON.parse(previous));
  }
  if (
    !q.db
      .prepare("INSERT OR IGNORE INTO controls VALUES(?,?)")
      .run(key + f.attempt, JSON.stringify(sample)).changes ||
    f.attempt < 2 ||
    !read(q, key + (f.attempt - 1)) ||
    !progress(sample, prior)
  )
    return false;
  q.db
    .prepare("INSERT INTO controls VALUES(?,?)")
    .run("recovery:" + id, binding(f, feedback));
  q.event(
    id,
    "Independent review confirmed fewer blockers on a changed revision. Granted one more repair within the four-attempt limit.",
  );
  return true;
}
