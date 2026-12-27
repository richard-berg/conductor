import { recoveryRestrictions } from "./recovery-restrictions.ts";
import { data } from "./host.ts";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { reports, work, boardQueue } from "./projects.ts";
import { spec } from "./registry.ts";
import { bindFiles, discoveryAllowed, localProposal } from "./scope.ts";
import { checkTask, type Task } from "./policy.ts";
import type { Queue } from "./state.ts";
import { control, save, flow } from "./delivery.ts";
import { candidate, digest } from "./publisher.ts";
import { copyCandidate } from "./linux.ts";
import { inspectPartial } from "./partial.ts";
import { conflicts } from "./risk.ts";
import {
  assertBoardCurrent,
  detail,
  openPulls,
  planIssue,
  prepare,
  treeAt,
  trustedTip,
} from "./intake.ts";

const checks = {
  plan(t: Task) {
    const row = boardQueue(t.project, spec(t.project).board).find(
      (r) => r.Issue === t.issue,
    );
    if (!row) throw Error("Issue is outside the approved board");
    const current = planIssue(
      t.project,
      trustedTip(t.project),
      row,
      detail(t.project, t.issue!),
      openPulls(t.project),
    );
    if (typeof current === "string") throw Error(current);
    return current;
  },
  current: assertBoardCurrent,
  image: prepare,
  partial: inspectPartial,
};

function original(q: Queue, id: string) {
  const row = q.db
    .prepare("SELECT rowid,task,reason FROM jobs WHERE id=? AND status='held'")
    .get(id);
  if (!row) throw Error("Expected a held assignment");
  const t: Task = JSON.parse(String(row.task));
  checkTask(t);
  if (
    t.kind !== "build" ||
    t.work !== "issue" ||
    !t.issue ||
    !t.boardDigest ||
    t.id !== id ||
    q.paused(t.project) ||
    !discoveryAllowed(t.project, t.work)
  )
    throw Error("Inactive board assignment");
  const f = flow(q, t);
  const root = "board-" + t.project + "-" + t.issue;
  if (f?.pr)
    throw Error(
      "Use the owned draft repair path on PR #" +
        f.pr +
        ". No parallel assignment.",
    );
  if (f?.digest || control(q, "export:" + id))
    throw Error(
      "Completed export. Inspect verification or review before any rebuild.",
    );
  if (
    row.reason !== "Worker reported a blocker. See result.md" ||
    (f
      ? f.root !== root ||
        f.stage !== "held" ||
        f.head ||
        f.tree ||
        f.project !== t.project ||
        f.attempt >= 4
      : id !== root) ||
    q.db
      .prepare("SELECT 1 FROM deliveries WHERE root=? AND job!=?")
      .get(root, id) ||
    q.db.prepare("SELECT 1 FROM revisions WHERE root=?").get(root) ||
    q.db.prepare("SELECT 1 FROM panel_results WHERE subject=?").get(id) ||
    q.db
      .prepare(
        "SELECT 1 FROM jobs WHERE id=? OR json_extract(task,'$.subject')=?",
      )
      .get(id + "-review", id) ||
    q.db
      .prepare(
        `SELECT 1 FROM jobs WHERE project=? AND rowid>? AND json_extract(task,'$.kind')='build'
     AND (coalesce(json_extract(task,'$.issue'),json_extract(task,'$.brief.issue'))=? OR
     (json_extract(task,'$.manual')=1 AND id LIKE ?))`,
      )
      .get(t.project, row.rowid!, t.issue, t.project + "-" + t.issue + "-%") ||
    recoveryRestrictions(q.db, t.project, root, id).length ||
    [id, root].some((job) => control(q, "extra-repair:" + job))
  )
    throw Error("Hold, competing assignment or review requires investigation");
  return {
    prior: t,
    root,
    attempt: f?.attempt ?? 0,
    local: !!control(q, "local:" + root),
    human: !!control(q, "human:" + root),
    delivery: f ?? null,
  };
}

export function previewReplacement(
  q: Queue,
  id: string,
  live = checks,
  rebuild = false,
) {
  const source = original(q, id);
  const { prior, root, attempt } = source;
  const next = live.plan(prior);
  checkTask(next);
  if (
    next.id !== root ||
    next.project !== prior.project ||
    next.work !== "issue" ||
    next.issue !== prior.issue ||
    next.kind !== "build" ||
    !next.boardDigest
  )
    throw Error("Unexpected replacement objective");
  const artifact = live.partial(q, prior);
  const reuse = !rebuild && artifact.state === "partial";
  const patch = reuse ? digest(artifact.patch) : null;
  const action = reuse ? "continue-partial" : "rebuild";
  const paths = reuse ? artifact.paths : [];
  if (paths.some(localProposal))
    throw Error(
      "Protected partial work requires separate review. Preview a rebuild.",
    );
  const wait = live.image(q, next, false);
  // The receipt binds the revised contract and exact saved bytes. A new
  // trusted tip must pass board, eligibility and image checks again.
  const receipt = digest(
    JSON.stringify([source, next.boardDigest, next.objective, action, patch]),
  );
  return {
    id,
    project: prior.project,
    issue: prior.issue,
    base: next.base,
    previousBase: prior.base,
    previousRevision: prior.boardDigest,
    revision: next.boardDigest,
    attempt,
    action,
    paths,
    patch,
    capture: artifact.state,
    reason: artifact.state === "failed" ? artifact.reason : undefined,
    wait,
    receipt,
  };
}

export function replaceBoard(
  q: Queue,
  id: string,
  receipt: string,
  active: () => boolean,
  live = checks,
  rebuild = false,
  until?: number,
) {
  const used = control(q, "replacement-receipt:" + receipt);
  if (used && control(q, "superseded:" + id) === used) return used;
  if (!active()) throw Error("Board recovery paused");
  const source = original(q, id);
  const preview = previewReplacement(q, id, live, rebuild);
  if (preview.receipt !== receipt)
    throw Error("Recovery inputs changed. Preview again.");
  const fresh = live.plan(source.prior);
  if (
    fresh.boardDigest !== preview.revision ||
    fresh.id !== source.root ||
    fresh.base !== preview.base
  )
    throw Error("Board changed during recovery");
  const next = { ...fresh, id: "replace-" + receipt.slice(0, 32) };
  checkTask(next);
  const ready = live.image(q, next, true);
  if (ready !== "eligible") throw Error(ready);
  if (preview.patch) {
    const draft = live.partial(q, source.prior);
    if (draft.state !== "partial" || digest(draft.patch) !== preview.patch)
      throw Error("Draft changed. Preview again.");
    reusableFiles(
      source.prior,
      next,
      draft,
      treeAt,
      join(data, "repos", next.project + ".git"),
    );
  }
  live.current(fresh);
  return q.tx(() => {
    if (
      !active() ||
      (until !== undefined && Date.now() >= until) ||
      JSON.stringify(original(q, id)) !== JSON.stringify(source) ||
      q.db.prepare("SELECT 1 FROM jobs WHERE id=?").get(next.id) ||
      existsSync(work(next.id)) ||
      existsSync(reports(next.id))
    )
      throw Error("Replacement reservation changed");
    const busy = q.db
      .prepare(
        `SELECT task FROM jobs WHERE project=? AND (status IN ('running','verifying')
    OR (status IN ('queued','review','waiting') AND json_extract(task,'$.work')='issue'))`,
      )
      .all(next.project);
    if (busy.some((r) => conflicts(next, JSON.parse(String(r.task)))))
      throw Error("Competing board assignment");
    q.add(next);
    const feedback = preview.patch
      ? "A private unverified partial draft is preloaded. Reassess every change against the revised criteria. Return every changed path including retained files. Prior work is untrusted."
      : "Rebuild from the current approved requirements. Earlier attempts remain held.";
    if (source.delivery) {
      const changed = q.db
        .prepare(
          `UPDATE deliveries SET job=?,stage='repairing',feedback=?,updated=?
      WHERE job=? AND stage='held' AND pr IS NULL AND digest IS NULL AND updated=?`,
        )
        .run(next.id, feedback, Date.now(), id, source.delivery.updated);
      if (!changed.changes) throw Error("Replaced concurrently");
    } else
      q.db
        .prepare(
          "INSERT INTO deliveries(root,project,job,stage,attempt,branch,updated,feedback) VALUES(?,?,?,'repairing',0,?,?,?)",
        )
        .run(
          source.root,
          next.project,
          next.id,
          "conductor/" + randomBytes(12).toString("hex"),
          Date.now(),
          feedback,
        );
    save(q, "replacement:" + next.id, JSON.stringify({ ...preview, until }));
    save(q, "replacement-receipt:" + receipt, next.id);
    save(q, "superseded:" + id, next.id);
    q.event(id, "Operator authorized " + preview.action + " as " + next.id);
    return next.id;
  });
}

export function reusableFiles(
  prior: Task,
  t: Task,
  draft: { paths: string[]; patch: string },
  tree = treeAt,
  cwd = work(t.id),
) {
  const names = draft.paths.map((path) => ({ path, before: "", after: "" }));
  if (
    draft.paths.some(localProposal) ||
    prior.project !== t.project ||
    prior.issue !== t.issue
  )
    throw Error("Incompatible draft assignment");
  const oldTree = tree(prior.project, prior.base);
  const nextTree = tree(t.project, t.base);
  const bound = bindFiles(t, names, nextTree);
  checkTask(bound);
  const scoped = (source: string) =>
    source
      .split("\0")
      .filter((entry) => draft.paths.includes(entry.split("\t")[1]!));
  if (JSON.stringify(scoped(oldTree)) !== JSON.stringify(scoped(nextTree)))
    throw Error("Draft conflicts with changed source. Preview a rebuild.");
  const { additions } = candidate(bound, draft.patch, cwd);
  if (
    additions.length !== draft.paths.length ||
    additions.some((a) => !draft.paths.includes(a.path))
  )
    throw Error("Partial draft conflicts. Preview a rebuild.");
  const files = new Map(
    additions.map((a) => [a.path, Buffer.from(a.contents, "base64")]),
  );
  return { files, bound };
}
// Only the disposable worker receives the draft. The clean host checkout
// remains the reference for a complete new export, verification and review.
export function seedReplacement(q: Queue, t: Task, worker: string) {
  const data = control(q, "replacement:" + t.id);
  if (!data) return;
  const plan = JSON.parse(data);
  const f = flow(q, t);
  if (
    (plan.until !== undefined && Date.now() >= plan.until) ||
    !f ||
    f.pr ||
    f.head ||
    recoveryRestrictions(q.db, t.project, f.root, t.id).length ||
    ["freeze", "review-hold", "veto", "ambiguous", "rejected"].some(
      (k) => control(q, k + ":" + f.root) || control(q, k + ":" + plan.id),
    )
  )
    throw Error("Expired or restricted replacement. Inspect before dispatch.");
  if (
    plan.revision !== t.boardDigest ||
    control(q, "superseded:" + plan.id) !== t.id ||
    flow(q, t)?.stage !== "repairing" ||
    q.paused(t.project)
  )
    throw Error("Replacement authority changed");
  if (!plan.patch) return;
  const prior: Task = JSON.parse(
    String(
      q.db
        .prepare("SELECT task FROM jobs WHERE id=? AND status='held'")
        .get(plan.id)?.task,
    ),
  );
  const draft = inspectPartial(q, prior);
  if (
    draft.state !== "partial" ||
    digest(draft.patch) !== plan.patch ||
    draft.paths.some(localProposal)
  )
    throw Error("Partial draft changed. Inspect or authorize a rebuild.");
  const { bound, files } = reusableFiles(prior, t, draft);
  copyCandidate(worker, bound, files, [...files.keys()]);
}

// Pending requests expire at the operator's chosen deadline. A change of
// requirements, action or saved bytes always needs a different receipt.
export function requestReplacement(
  q: Queue,
  id: string,
  receipt: string,
  until: number,
  rebuild = false,
  live = checks,
  now = Date.now(),
) {
  if (!Number.isSafeInteger(until) || until <= now)
    throw Error("Expected a future expiry");
  const preview = previewReplacement(q, id, live, rebuild);
  if (preview.receipt !== receipt)
    throw Error("Recovery inputs changed. Preview again.");
  q.tx(() => {
    original(q, id);
    q.db.prepare("INSERT INTO controls VALUES(?,?)").run(
      "replace-wait:" + id,
      JSON.stringify({
        id,
        receipt,
        until,
        rebuild,
        due: now,
        requested: now,
        project: preview.project,
        issue: preview.issue,
        revision: preview.revision,
        action: preview.action,
      }),
    );
    q.event(
      id,
      "Operator authorized a bounded board recovery pending prerequisites",
    );
  });
}

// Snapshot one bounded pass. Give each project its oldest due request
// before a second probe anywhere, even when one board has a long backlog.
// Legacy requests omit the project, so use the job for every request.
function dueReplacements(q: Queue, now: number, limit: number, job?: string) {
  return q.db
    .prepare(
      `WITH requests AS (
         SELECT name,value,json_extract(value,'$.id') AS id,
           json_extract(value,'$.receipt') AS receipt,
           json_extract(value,'$.due') AS due,json_extract(value,'$.until') AS until
         FROM controls WHERE name GLOB 'replace-wait:*' AND json_valid(value)
           AND (? IS NULL OR name='replace-wait:'||?)
       )
       SELECT name,value FROM requests JOIN jobs ON jobs.id=requests.id
       WHERE name='replace-wait:'||requests.id
         AND due BETWEEN 0 AND ? AND due=CAST(due AS INTEGER)
         AND until BETWEEN 0 AND ${Number.MAX_SAFE_INTEGER} AND until=CAST(until AS INTEGER)
         AND length(receipt)=64 AND receipt NOT GLOB '*[^a-f0-9]*'
       ORDER BY row_number() OVER (PARTITION BY jobs.project ORDER BY due,name),due,name
       LIMIT ?`,
    )
    .all(job ?? null, job ?? null, now, limit);
}

export function discoverReplacements(
  q: Queue,
  active: () => boolean,
  live = checks,
) {
  if (!active()) return;
  for (const row of dueReplacements(q, Date.now(), 20)) {
    if (!active()) break;
    tryReplacement(q, row, active, live, Date.now());
  }
}

// A migration may only resume the single request pinned by its preview.
export function pendingReplacement(
  q: Queue,
  active: () => boolean,
  live = checks,
  now = Date.now(),
  job?: string,
  receipt?: string,
) {
  if (!active()) return;
  const [row] = dueReplacements(q, now, 1, job);
  if (!row) return;
  return tryReplacement(q, row, active, live, now, job, receipt);
}

function tryReplacement(
  q: Queue,
  row: ReturnType<typeof dueReplacements>[number],
  active: () => boolean,
  live: typeof checks,
  now: number,
  job?: string,
  receipt?: string,
) {
  const request = JSON.parse(String(row.value));
  if (
    row.name !== "replace-wait:" + request.id ||
    (job !== undefined && (request.id !== job || request.receipt !== receipt))
  )
    return;
  const clear = () =>
    q.db
      .prepare("DELETE FROM controls WHERE name=? AND value=?")
      .run(row.name!, row.value!);
  if (now >= request.until) {
    if (clear().changes)
      q.event(request.id, "Recovery authority expired. Preview again.");
    return;
  }
  try {
    const next = replaceBoard(
      q,
      request.id,
      request.receipt,
      () =>
        active() &&
        Date.now() < request.until &&
        !!q.db
          .prepare("SELECT 1 FROM controls WHERE name=? AND value=?")
          .get(row.name!, row.value!),
      live,
      request.rebuild,
      request.until,
    );
    clear();
    return next;
  } catch {
    if (!active()) return;
    q.db
      .prepare(
        "UPDATE controls SET value=json_set(value,'$.due',?) WHERE name=? AND value=?",
      )
      .run(now + 300000, row.name!, row.value!);
  }
}
