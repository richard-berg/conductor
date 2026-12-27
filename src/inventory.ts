import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { run } from "./host.ts";

import { spec, projects, maintenance, observer } from "./registry.ts";
import { snapshots } from "./candidates.ts";
import { digest } from "./publisher.ts";
import { replayBytes } from "./failed-replay.ts";
import { recoveryRestrictions } from "./recovery-restrictions.ts";
import { inspectPartial } from "./partial.ts";
import { maintenanceBlock, discoveryAllowed } from "./scope.ts";
import { checkTask, type Task } from "./policy.ts";
import {
  decisionScope,
  requirementBindings,
  questionReview,
} from "./product-policy.ts";
import { decisionHistory, type Outcome } from "./decision-history.ts";

type Delivery = {
  project: string;
  root: string;
  job: string;
  stage: string;
  pr: number | null;
  head: string | null;
  tree: string | null;
  branch: string;
  digest: string | null;
  attempt: number;
  updated: number;
};
type Entry = {
  id: string;
  task: Task;
  status: string;
  reason: string | null;
  ended: number | null;
};
const terminal = ["merged", "closed", "superseded"];
const busy = ["running", "verifying", "review", "queued", "waiting"];

// A new worker report may raise a different question on unchanged requirements.
// Require a resolution on this hold, and keep private journal text out of previews.
function resolvedQuestions(
  db: DatabaseSync,
  root: string,
  active: Entry,
  d?: Delivery,
) {
  const t = active.task;
  if (
    active.status !== "held" ||
    active.reason !== "Worker reported a blocker. See result.md" ||
    t.kind !== "build" ||
    t.work !== "issue" ||
    !t.boardDigest ||
    t.finding ||
    root !== "board-" + t.project + "-" + t.issue ||
    (d
      ? d.stage !== "held" || d.pr || d.head || d.tree || d.digest
      : t.id !== root)
  )
    return;
  try {
    checkTask(t);
    const journal = decisionHistory({ db }, t.project, root);
    const { current, history } = journal;
    const { scope } = decisionScope(t, root);
    const { questions, applies } = questionReview(
      scope,
      requirementBindings(t),
      { db, journal },
    );
    if (!questions.length) return;
    const observed = db
      .prepare("SELECT value FROM controls WHERE name=?")
      .get("product-observed:" + t.id)?.value;
    const sameQuestion = questions.some(
      ({ event }) =>
        observed ===
        JSON.stringify({
          question: event.id,
          revision: scope,
          ended: d?.updated ?? active.ended,
        }),
    );
    // A late answer records the active attempt even for an older question.
    // Match both ends of the transition to this worker report.
    const onHold = (event: Outcome) =>
      event.attempt === t.id && event.recorded >= (active.ended ?? 0);
    const openings = new Set(
      history
        .filter(
          ({ event }) =>
            event.reason === "product-question" &&
            (event.outcome === "opened" || event.outcome === "reopened") &&
            onHold(event),
        )
        .map(({ event }) => event.id),
    );
    if (
      questions.some(
        (entry) => !applies(entry) || entry.event.outcome !== "resolved",
      ) ||
      (!sameQuestion &&
        !questions.some(
          ({ event }) =>
            onHold(event) &&
            event.supersedes !== null &&
            openings.has(event.supersedes),
        ))
    )
      return;
    return {
      sequences: questions.map(({ event }) => event.sequence),
      imageMissing: current.some(
        ({ event }) =>
          event.reason === "image-missing" && event.attempt === t.id,
      ),
    };
  } catch {
    // Invalid assignments and inconsistent journals cannot settle a hold.
    return;
  }
}

function artifact(
  db: DatabaseSync,
  t: Task,
  d: Delivery | undefined,
  folder: string,
) {
  const repo = join(folder, "repos", t.project + ".git");
  if (!Object.hasOwn(projects, t.project) || !/^[-a-z0-9]{1,90}$/.test(t.id))
    return { kind: "unknown" };
  const legacy = String(
    db.prepare("SELECT value FROM controls WHERE name=?").get("partial:" + t.id)
      ?.value,
  );
  if (/^[0-9a-f]{64}$/.test(legacy)) {
    try {
      return {
        kind:
          digest(snapshots(t, true, repo).read()) === legacy
            ? "legacy partial"
            : "missing or corrupt",
      };
    } catch {
      return { kind: "missing or corrupt" };
    }
  }
  const partial = inspectPartial({ db }, t, repo);
  if (partial.state !== "unknown") return { kind: partial.state };
  if (
    d?.pr &&
    !d.digest &&
    db
      .prepare(
        "SELECT 1 FROM jobs WHERE id=? AND reason IN ('Saved patch verification failed','Saved commit verification failed')",
      )
      .get(t.id)
  ) {
    try {
      const proof = replayBytes(db, t, (job, expected) =>
        snapshots(job, false, repo).read(expected),
      );
      return { kind: "unverified replay", replayDigest: proof.hash };
    } catch {
      return { kind: "unconfirmed replay" };
    }
  }
  const result = { kind: "unknown", tree: "" };
  if (d?.digest && !d.pr) {
    try {
      const saved = snapshots(t, false, repo);
      result.tree = run("git", ["rev-parse", saved.ref + "^{tree}"], repo);
      if (digest(saved.read(result.tree)) !== d.digest) throw Error("digest");
      result.kind = "sealed";
    } catch {
      result.kind = "missing or corrupt";
      result.tree = "";
    }
  } else if (d?.digest) result.kind = "recorded digest";
  else {
    const evidence = db
      .prepare("SELECT value FROM controls WHERE name=?")
      .get("export:" + t.id);
    if (evidence) {
      try {
        result.kind =
          digest(snapshots(t, false, repo).read()) ===
          JSON.parse(String(evidence.value)).patch
            ? "exported"
            : "missing or corrupt";
      } catch {
        result.kind = "missing or corrupt";
      }
    } else
      try {
        const answer = JSON.parse(
          readFileSync(join(folder, "runs", t.id, "answer.json"), "utf8"),
        );
        if (answer.verdict === "blocked" && Array.isArray(answer.edits)) {
          try {
            result.kind = snapshots(t, true, repo).read()
              ? "legacy partial"
              : "unknown";
          } catch {
            result.kind = answer.edits.length
              ? "paths only"
              : "no reported edits";
          }
        }
      } catch {
        /* Legacy attempts may lack a report. */
      }
  }
  return result;
}

// Preserve every related attempt. A delivery remains a separate action even
// when another branch names the same issue. Never infer success from age.
export function inventory(
  db: DatabaseSync,
  folder: string,
  only?: string,
  now = Date.now(),
  pinned?: {
    root: string;
    artifact: string;
    savedTree: string | undefined;
    replayDigest: string | undefined;
  },
) {
  const rows = db
    .prepare(
      "SELECT id,project,task,status,reason,ended FROM jobs WHERE (? IS NULL OR project=?) ORDER BY rowid",
    )
    .all(only ?? null, only ?? null);
  const jobs = new Map<string, Entry>();
  for (const row of rows) {
    let task: Task;
    try {
      task = JSON.parse(String(row.task));
      if (
        task.project !== row.project ||
        task.id !== row.id ||
        typeof task.kind !== "string"
      )
        throw Error();
    } catch {
      task = {
        project: row.project,
        id: row.id,
        kind: "unknown",
      } as unknown as Task;
    }
    jobs.set(String(row.id), { ...row, task } as Entry);
  }
  const controls = new Map(
    db
      .prepare(
        "SELECT name,value FROM controls WHERE name NOT LIKE 'upgrade:%' AND name NOT LIKE 'sample:%'",
      )
      .all()
      .map((r) => [String(r.name), String(r.value)]),
  );
  const deliveries = db
    .prepare("SELECT * FROM deliveries WHERE (? IS NULL OR project=?)")
    .all(only ?? null, only ?? null) as Delivery[];
  const owners = new Map<string, string>();
  for (const d of deliveries) {
    owners.set(d.root, d.root);
    owners.set(d.job, d.root);
  }
  for (const r of db.prepare("SELECT job,root FROM revisions").all())
    owners.set(String(r.job), String(r.root));
  const links = new Map<string, string>();
  for (const r of db.prepare("SELECT job,previous FROM integrations").all())
    links.set(String(r.job), String(r.previous));
  for (const [key, id] of controls)
    if (key.startsWith("superseded:")) links.set(key.slice(11), id);
  const panels = db
    .prepare("SELECT job,subject,decision FROM panel_results")
    .all();
  const reviews = new Map(panels.map((r) => [r.job, r.decision]));
  const findings = new Set(
    panels
      .filter((r) => r.decision === "changes" || r.decision === "repair")
      .map((r) => r.subject),
  );
  const sorted = deliveries
    .map((d) => d.root)
    .sort((a, b) => b.length - a.length);
  function group(t: Task) {
    let id = t.subject ?? t.parent ?? t.id;
    if (owners.has(t.id)) return owners.get(t.id)!;
    const seen = new Set<string>();
    while (links.has(id) && !owners.has(id) && !seen.has(id)) {
      seen.add(id);
      id = links.get(id)!;
    }
    const build = jobs.get(id)?.task ?? t;
    return (
      owners.get(id) ??
      owners.get(build.lineage ?? "") ??
      sorted.find((r) => id.startsWith(r + "-fix-")) ??
      (build.work === "issue" && build.issue
        ? "board-" + build.project + "-" + build.issue
        : (build.lineage ?? id))
    );
  }
  const groups = new Map<string, Entry[]>();
  for (const entry of jobs.values()) {
    const key = group(entry.task);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(entry);
  }
  for (const d of deliveries) {
    if (!jobs.has(d.job)) {
      const task = {
        id: d.job,
        project: d.project,
        kind: "unknown",
      } as unknown as Task;
      jobs.set(d.job, {
        id: d.job,
        task,
        status: "unknown",
        reason: null,
        ended: null,
      });
      if (!groups.has(d.root)) groups.set(d.root, []);
    }
  }
  const paused = new Set(
    db
      .prepare("SELECT project FROM paused_projects")
      .all()
      .map((r) => r.project),
  );
  const result = [];
  for (const [root, attempts] of groups) {
    if (pinned && pinned.root !== root) continue;
    const d = deliveries.find((r) => r.root === root);
    const active = d
      ? jobs.get(d.job)
      : (attempts.findLast((e) => e.task.kind === "build") ?? attempts.at(-1));
    if (!active) continue;
    const t = active.task;
    if (
      !d &&
      !attempts.some((e) => e.status === "held" || busy.includes(e.status))
    )
      continue;
    if (d && terminal.includes(d.stage)) continue;
    const known = Object.hasOwn(projects, t.project);
    const restrictions = [];
    if (
      !known ||
      !["audit", "review", "build"].includes(t.kind) ||
      t.id !== active.id ||
      (d && d.job !== active.id)
    )
      restrictions.push("unknown identity");
    if (d && d.project !== t.project) restrictions.push("unknown identity");
    if (known && (paused.has(t.project) || observer(t.project)))
      restrictions.push("paused");
    restrictions.push(...recoveryRestrictions(db, t.project, root, t.id));
    if (
      known &&
      (maintenanceBlock(t, root) || !discoveryAllowed(t.project, t.work))
    )
      restrictions.push("policy");
    const artifactInfo = pinned
      ? {
          kind: pinned.artifact,
          tree: pinned.savedTree,
          replayDigest: pinned.replayDigest,
        }
      : t.kind === "build" || d?.pr
        ? artifact(db, t, d, folder)
        : { kind: "none" };
    const pending = controls.get("replace-wait:" + t.id);
    let authority:
      | {
          revision: string;
          until: number;
          requested: number;
          action: "continue-partial" | "rebuild";
        }
      | undefined;
    let intent = "none",
      request: string | undefined,
      due: number | undefined;
    if (pending)
      try {
        const r = JSON.parse(pending);
        if (
          r.id !== t.id ||
          !Number.isSafeInteger(r.until) ||
          !Number.isSafeInteger(r.due) ||
          !/^[0-9a-f]{64}$/.test(r.receipt)
        )
          throw Error("Invalid intent");
        intent =
          r.until <= now ? "expired" : r.due <= now ? "pending" : "backoff";
        if (
          r.project === t.project &&
          r.issue === t.issue &&
          /^[0-9a-f]{64}$/.test(r.revision) &&
          Number.isSafeInteger(r.requested) &&
          r.requested < r.until &&
          ["continue-partial", "rebuild"].includes(r.action)
        )
          authority = {
            revision: r.revision,
            until: r.until,
            requested: r.requested,
            action: r.action,
          };
        request = r.receipt;
        due = r.due;
      } catch {
        intent = "unknown";
      }
    const issue = t.brief?.issue ?? t.issue;
    if (
      issue &&
      rows.some((row) => {
        const other = jobs.get(String(row.id))!;
        return (
          other.task.project === t.project &&
          busy.includes(other.status) &&
          other.task.issue === issue &&
          group(other.task) !== root
        );
      })
    )
      restrictions.push("competing assignment");
    const before = d?.stage ?? active.status;
    result.push({
      root,
      job: t.id,
      project: t.project,
      issue,
      base: t.base,
      revision: t.boardDigest ?? t.brief?.hash,
      before,
      scheduled:
        busy.includes(active.status) ||
        (!!d &&
          [
            "repair",
            "repairing",
            "refresh",
            "sync",
            "ci",
            "publish",
            "publishing",
            "review",
          ].includes(d.stage)),
      role: t.kind,
      origin: t.work ?? (t.manual ? "directed" : "legacy"),
      delivery: d && {
        root: d.root,
        job: d.job,
        stage: d.stage,
        pr: d.pr,
        head: d.head,
        tree: d.tree,
        branch: d.branch,
        digest: d.digest,
        attempt: d.attempt,
        updated: d.updated,
      },
      restrictions,
      lastSkippedBatch: controls.get("recovery-skip:" + t.id),
      findings: findings.has(t.id),
      resolvedQuestions:
        pending === undefined && !restrictions.length && !findings.has(t.id)
          ? resolvedQuestions(db, root, active, d)
          : undefined,
      intent,
      authority,
      policy: known ? digest(JSON.stringify(spec(t.project))) : undefined,
      repository: known ? spec(t.project).repository : undefined,
      branch: known ? spec(t.project).branch : undefined,
      request,
      due,
      artifact: artifactInfo.kind,
      replayDigest:
        "replayDigest" in artifactInfo ? artifactInfo.replayDigest : undefined,
      savedTree: "tree" in artifactInfo ? artifactInfo.tree : undefined,
      local:
        !!controls.get("local:" + root) ||
        !(t.publish || t.boardDigest) ||
        !known ||
        !spec(t.project).automaticDelivery,
      maintenance: known ? maintenance(t.project) : "unknown",
      human: controls.has("human:" + root),
      legacy: controls.get("legacy-owner:" + root),
      attempts: attempts.map((e) => ({
        job: e.id,
        status: e.status,
        role: e.task.specialist ?? e.task.kind,
        ended: e.ended,
        review: reviews.get(e.id),
        supersededBy: controls.get("superseded:" + e.id),
      })),
      competing: attempts.some((e) => busy.includes(e.status) && e.id !== t.id),
      blocker:
        active.reason === "Worker reported a blocker. See result.md"
          ? "worker"
          : /review|specialist|veto/i.test(active.reason ?? "")
            ? "review"
            : /image|prerequisite|dependenc/i.test(active.reason ?? "")
              ? "prerequisite"
              : "unknown",
    });
  }
  return result;
}
export type Item = ReturnType<typeof inventory>[number];
