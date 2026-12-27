import type { Queue } from "./state.ts";
import { spec } from "./registry.ts";
import { digest } from "./publisher.ts";
import { checkTask, localOnly, type Task } from "./policy.ts";
import { control, requiresHuman } from "./delivery.ts";
import { panel, risk } from "./risk.ts";
import { recoveryRestrictions } from "./recovery-restrictions.ts";
import { discoveryAllowed } from "./scope.ts";
import { reviewRecords } from "./review-history.ts";
import { ceiling } from "./repair-budget.ts";
import { operator } from "./identity.ts";

type Delivery = {
  root: string;
  project: string;
  job: string;
  stage: string;
  pr: number | null;
  head: string | null;
  tree: string | null;
  digest: string | null;
  updated: number;
  attempt: number;
};

// requestReplacement permits reassessing one receipt under its original
// limits. Only replaceBoard can prove that the plan and saved bytes match.
function recovery(q: Queue, t: Task, now: number) {
  const raw = control(q, "replace-wait:" + t.id);
  if (raw === undefined) return null;
  try {
    const r = JSON.parse(raw);
    if (
      t.work === "issue" &&
      t.issue &&
      r.id === t.id &&
      r.project === t.project &&
      r.issue === t.issue &&
      /^[0-9a-f]{64}$/.test(r.receipt) &&
      /^[0-9a-f]{64}$/.test(r.revision) &&
      ["continue-partial", "rebuild"].includes(r.action) &&
      typeof r.rebuild === "boolean" &&
      [r.requested, r.due, r.until].every(Number.isSafeInteger) &&
      r.requested <= now &&
      r.due >= r.requested &&
      r.until > r.requested
    )
      return {
        state: now >= r.until ? "expired" : r.due > now ? "backoff" : "pending",
        receipt: String(r.receipt),
        action: String(r.action),
        requirements: String(r.revision),
        requested: Number(r.requested),
        due: Number(r.due),
        until: Number(r.until),
      };
  } catch {
    /* A malformed legacy request conveys no permission. */
  }
  return { state: "unknown" };
}

// Require an exact root. A former job, another assignment on the same issue
// and an unrelated PR with the same number must never select a successor.
export function evidence(q: Queue, root: string, now: number) {
  if (!/^[-a-z0-9]{1,80}$/.test(root)) return;
  const d = q.db.prepare("SELECT * FROM deliveries WHERE root=?").get(root) as
    Delivery | undefined;
  const row = q.db
    .prepare("SELECT project,task,status,reason,ended FROM jobs WHERE id=?")
    .get(d?.job ?? root);
  if (!row) return;
  const t: Task = JSON.parse(String(row.task));
  if (
    t.kind !== "build" ||
    t.id !== (d?.job ?? root) ||
    row.project !== t.project ||
    (d && d.project !== t.project) ||
    (!d &&
      q.db
        .prepare(
          "SELECT 1 FROM deliveries WHERE job=? UNION SELECT 1 FROM revisions WHERE job=?",
        )
        .get(root, root))
  )
    return;
  let valid = true;
  try {
    checkTask(t);
  } catch {
    valid = false;
  }
  const { id, project, base } = t;
  const registration = spec(project);
  const policy = digest(JSON.stringify(registration));
  const issue = t.issue ?? t.brief?.issue ?? null;
  const requirements =
    t.boardDigest ??
    t.brief?.hash ??
    digest(JSON.stringify([t.objective, t.paths]));
  const scope = digest(
    JSON.stringify([
      registration.repository,
      registration.branch,
      root,
      issue,
      requirements,
      policy,
    ]),
  );
  const target = {
    project,
    repository: registration.repository,
    branch: registration.branch,
    root,
    attempt: id,
    issue,
    pr: d?.pr ?? null,
    requirements,
    scope,
    paths: t.paths,
  };
  const has = (key: string) =>
    !!q.db.prepare("SELECT 1 FROM controls WHERE name=?").get(key);
  const restrictions = recoveryRestrictions(q.db, project, root, id);
  if (!valid) restrictions.push("invalid-assignment");
  if (q.paused(project)) restrictions.push("project-pause");
  if (q.maintenanceHold(t) || !discoveryAllowed(project, t.work))
    restrictions.push("policy");
  if (has("partial:" + id)) restrictions.push("partial");
  if (
    q.db
      .prepare("SELECT 1 FROM integrations WHERE job=? AND mode='diagnostic'")
      .get(id)
  )
    restrictions.push("diagnostic");
  if (has("ci-stop:" + id)) restrictions.push("ci-stop");
  if (
    [root, id].some((job) => control(q, "review-hold:" + job) === "veto") &&
    !restrictions.includes("veto")
  )
    restrictions.push("veto");

  const jobs = q.db
    .prepare(
      `SELECT id,status,ended,json_extract(task,'$.specialist') AS specialist,
    json_extract(task,'$.kind') AS kind, reason='Independent test failed. Inspect challenge.log' AS failedTest
    FROM jobs WHERE project=? AND (id=? OR json_extract(task,'$.subject')=? OR json_extract(task,'$.parent')=?) ORDER BY id`,
    )
    .all(project, id, id, id);
  const findings = q.db
    .prepare(
      "SELECT job,role,decision FROM panel_results WHERE subject=? ORDER BY job",
    )
    .all(id);
  const { rounds, followUps } = reviewRecords(q, root);
  const reviews = rounds.map(({ pin, phase, decision }) => ({
    attempt: pin.job,
    revision: pin.revision,
    phase,
    action: decision.action,
    reason: decision.reason,
    blockers: decision.blockers.length,
  }));
  const latest = reviews.findLast((r) => r.attempt === id);
  if (
    reviews.some((r) => r.attempt === id && r.reason === "veto") &&
    !restrictions.includes("veto")
  )
    restrictions.push("veto");
  const pull =
    q.db
      .prepare("SELECT state,checked,verified FROM pull_status WHERE job=?")
      .get(id) ?? null;
  const recorded = !!(
    d?.head &&
    d.tree &&
    d.pr &&
    [d.head, d.tree].every((v) => /^[0-9a-f]{40}$/.test(v)) &&
    q.db
      .prepare(
        "SELECT 1 FROM revisions WHERE root=? AND job=? AND base=? AND head=? AND tree=? AND pr=?",
      )
      .get(root, id, base, d.head, d.tree, d.pr)
  );
  let exported: string | null = null;
  if (has("export:" + id)) {
    try {
      const pin = JSON.parse(control(q, "export:" + id)!);
      if (
        pin.task === digest(JSON.stringify(t)) &&
        typeof pin.patch === "string" &&
        /^[a-f0-9]{64}$/.test(pin.patch)
      )
        exported = pin.patch;
    } catch {
      /* Unreadable evidence stays unresolved. */
    }
    if (!exported || (d?.digest && exported !== d.digest))
      restrictions.push("export-mismatch");
  }
  const candidate = {
    base,
    head: d?.head ?? null,
    tree: d?.tree ?? null,
    patch: d?.digest && /^[0-9a-f]{64}$/.test(d.digest) ? d.digest : exported,
    exported,
    recorded,
    bytes: "not inspected",
  };
  const human = requiresHuman(q, t, root);
  const approval = !!(
    recorded &&
    d?.digest &&
    candidate.patch === d.digest &&
    control(q, "approved:" + root) === [d.head, base, d.digest].join(":")
  );
  const feedback = has("feedback:" + root);
  const local =
    has("local:" + root) ||
    !(t.publish || t.boardDigest) ||
    !registration.automaticDelivery ||
    !!(
      localOnly(t) &&
      (!t.work ||
        !d?.digest ||
        control(q, "safe-ci:" + id) !== base + ":" + d.digest)
    );
  // These outcomes were authenticated at ingress. No historical body,
  // rejected input, bot feedback or display note is interpreted here.
  const receipts = q.db
    .prepare(
      `SELECT id,head,actor,outcome FROM discussion
    WHERE root=? AND actor=? AND kind='issue' AND outcome IN
    ('approval recorded','paused','resumed','repair queued','verification and repair queued','verification and review queued','CI recheck queued')
    ORDER BY rowid`,
    )
    .all(root, operator);

  return {
    target,
    candidate,
    policy,
    risk: risk(t),
    specialists: panel(t),
    human,
    approval,
    feedback,
    local,
    stage: d?.stage ?? String(row.status),
    updated: d?.updated ?? row.ended ?? null,
    repairs: { spent: d?.attempt ?? 0, ordinary: 2, ceiling },
    jobs,
    findings,
    reviews,
    followUps: followUps.length,
    receipts,
    pull,
    restrictions,
    recovery: recovery(q, t, now),
    failedVerification:
      row.status === "held" &&
      [
        "Saved patch verification failed",
        "Saved commit verification failed",
      ].includes(String(row.reason)),
    imageWait:
      d?.stage === "image-wait" ||
      (row.status === "held" &&
        row.reason === "needs reviewed validation image"),
    unresolvedFindings: latest
      ? ["repair", "held"].includes(latest.action)
      : findings.some(
          (r) => r.decision === "repair" || r.decision === "changes",
        ) && !jobs.some((r) => r.kind === "review" && r.status === "ready"),
  };
}
export type Evidence = NonNullable<ReturnType<typeof evidence>>;
