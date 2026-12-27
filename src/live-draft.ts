import { join } from "node:path";
import { snapshots } from "./candidates.ts";
import { control, flow, stage, ciBlocks } from "./delivery.ts";
import {
  advanceDirectedDraft,
  checkIntermediateSync,
  observeDirected,
  registerDirectedReview,
  type DraftHost,
  type DraftReceipt,
} from "./directed-draft.ts";
import { data, selectedRelease } from "./writer.ts";
import { operator, publisherApp, publisherPin } from "./identity.ts";
import {
  detail,
  openPulls,
  prepare,
  pullConflict,
  trustedTip,
  type Issue,
} from "./intake.ts";
import { assignment } from "./pilot.ts";
import {
  checkPilot,
  directedBuild,
  pilotKey,
  pilotProject as project,
} from "./pilot-scope.ts";
import { ensureMirror, reviewContext } from "./projects.ts";
import { publication } from "./publication.ts";
import { github, guards, digest } from "./publisher.ts";
import { recoveryRestrictions } from "./recovery-restrictions.ts";
import { checkIntent } from "./inflight.ts";
import { permitsDraftReplay } from "./pilot-scope.ts";
import { spec } from "./registry.ts";
import { checkTask, type Task } from "./policy.ts";
import type { Queue } from "./state.ts";

const key = (job: string) => "draft-proof:" + job;
type Options = { stopForReview?: boolean; cleanReplay?: boolean };
type Grant = ReturnType<typeof permission>;
function permission(
  issue: Issue,
  base: string,
  app: NonNullable<ReturnType<typeof publisherApp>>,
  options: Options = {},
) {
  const t = assignment(issue, base);
  checkTask(t);
  const { appId, installationId, slug } = app;
  publisherPin(project, app);
  return {
    id: "draft-dashboard-" + issue.number,
    base,
    hash: t.brief!.hash,
    objective: t.objective,
    source: "operator-draft",
    start: true,
    publishDraft: true,
    ci: true,
    ready: false,
    merge: false,
    release: false,
    stopForReview: options.stopForReview === true,
    cleanReplay: options.cleanReplay === true,
    repairs: 1,
    publisher: { appId, installationId, slug },
    repository: spec(project).repository,
    copy: publication({
      title: issue.title,
      summary:
        "Implements the requested dashboard change and its regression coverage.",
      verification:
        "The supervisor verified this revision locally. GitHub checks run separately.",
    }),
  };
}

// Preview is read-only. Bind the public copy, scope, policy and stopping
// point as well as the issue body. A preview alone is never a grant.
export function previewDirected(
  issue: Issue,
  base: string,
  app?: Grant["publisher"],
  options: Options = {},
) {
  const t = assignment(issue, base);
  checkTask(t);
  const registration = spec(project);
  const plan = {
    ...(app
      ? permission(issue, base, app, options)
      : {
          id: t.id,
          hash: t.brief!.hash,
          base,
          objective: t.objective,
          repository: registration.repository,
          start: true,
          publishDraft: false,
          ci: false,
          ready: false,
          merge: false,
          release: false,
          stopForReview: options.stopForReview === true,
          cleanReplay: true,
          repairs: 2,
        }),
    issue: issue.number,
    title: issue.title,
    priority: t.priority,
    paths: t.paths,
    create: t.create,
    verification: registration.verification,
    checks: app ? registration.checks : [],
    boundary: app ? "Reviewed draft only" : "Private candidate only",
  };
  return { ...plan, preview: digest(JSON.stringify([plan, registration])) };
}

// Follow one admission even when a repair or replay owns the delivery.
export function directedReceipt(q: Queue, root: string) {
  const row = q.db
    .prepare(
      `SELECT j.task,j.status,j.reason,d.job,d.stage,d.attempt,d.pr,d.head,d.digest
    FROM jobs j LEFT JOIN deliveries d ON d.root=?
    WHERE j.id=coalesce(d.job,?) AND j.project='conductor'`,
    )
    .get(root, root);
  if (!row) return;
  const task: Task = JSON.parse(String(row.task));
  if (!task.brief || !directedBuild(task)) return;
  const grant = grantFor(q, task);
  if (grant.id !== root) throw Error("Directed receipt changed");
  const restrictions = recoveryRestrictions(q.db, project, root, task.id);
  if (q.paused(project)) restrictions.push("project paused");
  const reason = q.db
    .prepare("SELECT detail FROM notices WHERE job=? ORDER BY id DESC LIMIT 1")
    .get(task.id)?.detail;
  const stage = String(row.stage ?? row.status);
  const ci: {
    head: string;
    base: string;
    checks: { name: string; state: string }[];
    observed: number;
  } | null = JSON.parse(control(q, "directed-ci:" + task.id) ?? "null");
  return {
    receipt: digest(JSON.stringify(grant)),
    assignment: root,
    job: task.id,
    stage,
    status: row.status,
    pr: row.pr,
    head: row.head,
    base: task.base,
    patch: row.digest,
    spent: row.attempt ?? 0,
    restrictions,
    checks: ci && ci.head === row.head && ci.base === task.base ? ci : null,
    operatorReviewRequired:
      control(q, "directed-rereview:" + root) !== undefined,
    permissions: {
      start: true,
      publishDraft: true,
      ci: true,
      repairs: grant.repairs,
      cleanReplay: grant.cleanReplay === true,
      ready: false,
      merge: false,
      release: false,
    },
    stopForReview: grant.stopForReview === true,
    boundary: "Reviewed draft only",
    reason: stage === "held" ? (reason ?? row.reason) : null,
    next: restrictions.length
      ? "Inspect the recorded restrictions."
      : ["publishing", "sync"].includes(stage)
        ? "Reconcile the pending write before retry."
        : stage === "held"
          ? "Inspect the draft and the recorded hold."
          : "Follow the assignment.",
  };
}

// A new assignment, never an upgrade of a private build or its saved output.
export function admitDraft(
  q: Queue,
  issue: Issue,
  base: string,
  app: Grant["publisher"],
  active: () => boolean,
  selection?: Options & { preview: string },
) {
  const grant = permission(issue, base, app, selection);
  const preview = previewDirected(issue, base, app, selection).preview;
  if (selection && preview !== selection.preview)
    throw Error("Directed preview changed. Inspect the new plan.");
  const task = { ...assignment(issue, base), id: grant.id };
  const name = pilotKey(issue.number, task);
  return q.tx(() => {
    if (
      !active() ||
      q.paused(project) ||
      ciBlocks(q).some((b) => b.project === project)
    )
      throw Error("Delivery unavailable");
    const prior = control(q, name);
    if (prior !== undefined) {
      if (
        prior !== JSON.stringify(grant) ||
        control(q, "draft-preview:" + grant.id) !== preview
      )
        throw Error("Draft assignment changed");
      return grant.id;
    }
    const privateId = assignment(issue, base).id;
    if (
      control(q, pilotKey(issue.number)) !== undefined &&
      (!q.db
        .prepare(
          "SELECT 1 FROM deliveries WHERE root=? AND stage='local' AND pr IS NULL",
        )
        .get(privateId) ||
        recoveryRestrictions(q.db, project, privateId, privateId).length)
    )
      throw Error("Resolve existing private assignment first");
    if (
      q.db.prepare("SELECT 1 FROM jobs WHERE id=?").get(grant.id) ||
      recoveryRestrictions(q.db, project, grant.id, grant.id).length
    )
      throw Error("Draft assignment collision");
    q.db
      .prepare("INSERT INTO controls VALUES(?,?)")
      .run(name, JSON.stringify(grant));
    q.db
      .prepare("INSERT INTO controls VALUES(?,?)")
      .run("draft-preview:" + grant.id, preview);
    q.add(task);
    q.event(
      task.id,
      "Operator authorized one draft with CI and one in-scope correction. No readiness, merge or release.",
    );
    return grant.id;
  });
}

// Match the original admission even when a replay now owns the delivery.
// A receipt lookup must never turn a different submission into a success.
export function duplicateDraft(
  q: Queue,
  issue: Issue,
  base: string,
  hash: string,
  app: Grant["publisher"],
  selection: Options & { preview: string },
) {
  const plan = previewDirected(issue, base, app, selection);
  if (plan.hash !== hash || plan.preview !== selection.preview)
    throw Error("Directed preview changed. Inspect the new plan.");
  const prior = directedReceipt(q, plan.id);
  if (!prior) return;
  const expected = permission(issue, base, app, selection);
  if (
    prior.receipt !== digest(JSON.stringify(expected)) ||
    control(q, "draft-preview:" + plan.id) !== selection.preview
  )
    throw Error("Draft assignment changed. Inspect the recorded admission.");
  return prior;
}

export function requestDraft(q: Queue, args: string[], enabled: () => boolean) {
  const [number, base, hash, mode, choice, ...flags] = args;
  const options = mode === "--preview" ? args.slice(4) : flags;
  if (
    (mode === "--draft-ci" && !/^[a-f0-9]{64}$/.test(choice ?? "")) ||
    options.some((o) => !["--stop-for-review", "--clean-replay"].includes(o)) ||
    new Set(options).size !== options.length ||
    !number ||
    !/^\d+$/.test(number) ||
    !base ||
    !hash ||
    !["--preview", "--draft-ci"].includes(mode!)
  )
    throw Error(
      "Expected dashboard-draft ISSUE MAIN_SHA ISSUE_SHA256 --preview or --draft-ci PREVIEW",
    );
  const active = () => !!selectedRelease() && enabled() && !q.paused(project);
  const app = publisherApp();
  if (
    !active() ||
    !app ||
    github(project, active)<{ id: number }>("user").id !== operator
  )
    throw Error("Expected the selected supervisor and operator");
  const selected = {
    stopForReview: options.includes("--stop-for-review"),
    cleanReplay: options.includes("--clean-replay"),
  };
  const issue = detail(project, Number(number));
  const preview = previewDirected(issue, base, app, selected);
  if (issue.number !== Number(number) || preview.hash !== hash)
    throw Error("Issue changed");
  if (mode === "--draft-ci") {
    const prior = duplicateDraft(q, issue, base, hash, app, {
      ...selected,
      preview: choice!,
    });
    if (prior) return prior;
  }
  if (trustedTip(project) !== base || pullConflict(issue, openPulls(project)))
    throw Error("Issue, main or competing PR changed");
  if (mode === "--preview") return preview;
  if (!choice || preview.preview !== choice)
    throw Error("Directed preview changed");
  guards(project);
  ensureMirror(project);
  const ready = prepare(q, assignment(issue, base), true);
  if (ready !== "eligible") throw Error(ready);
  const fresh = detail(project, issue.number);
  if (pullConflict(fresh, openPulls(project)) || trustedTip(project) !== base)
    throw Error("Main or competing PR changed");
  const id = admitDraft(q, fresh, base, app, active, {
    ...selected,
    preview: choice,
  });
  return directedReceipt(q, id);
}

function grantFor(q: Queue, t: Task) {
  const grant: Grant = JSON.parse(
    control(q, pilotKey(t.brief!.issue, t)) ?? "null",
  );
  const root = flow(q, t)?.root ?? t.id;
  if (
    !grant ||
    grant.id !== root ||
    grant.source !== "operator-draft" ||
    grant.publishDraft !== true ||
    grant.ci !== true ||
    !directedBuild(t) ||
    (grant.base !== t.base && grant.cleanReplay !== true) ||
    grant.start === false ||
    grant.ready ||
    grant.merge ||
    grant.release ||
    grant.hash !== t.brief!.hash ||
    grant.objective !== t.objective ||
    grant.repairs !== 1
  )
    throw Error("Missing current draft permission");
  if (grant.base !== t.base) {
    const prior = q.db
      .prepare(
        "SELECT previous FROM integrations WHERE job=? AND mode='replay'",
      )
      .get(t.id);
    checkPilot(
      q,
      t,
      prior
        ? String(prior.previous)
        : control(q, "pilot-repair-parent:" + t.id),
    );
  }
  return grant;
}

// A published build's dispatch intent names the head it replaced, not its
// own later publication. Require the confirmed revision in that case.
export function checkDraftReplay(q: Queue, t: Task) {
  const f = flow(q, t);
  const grant = grantFor(q, t);
  const saved = JSON.parse(control(q, "export:" + t.id) ?? "null");
  const intent = JSON.parse(control(q, "intent:" + t.id) ?? "null");
  if (
    !f ||
    f.stage !== "replaying" ||
    control(q, "protected-ready:" + t.id) !== undefined ||
    !permitsDraftReplay(q, t) ||
    !f.digest ||
    saved?.task !== digest(JSON.stringify(t)) ||
    saved.patch !== f.digest ||
    intent?.pilot !== digest(JSON.stringify(grant)) ||
    intent.root !== f.root ||
    intent.attempt !== f.attempt ||
    q.paused(project) ||
    recoveryRestrictions(q.db, project, f.root, t.id).length ||
    control(q, "feedback:" + f.root) !== undefined
  )
    throw Error("Directed replay permission or export changed");
  const proof: DraftReceipt | null = JSON.parse(
    control(q, key(t.id)) ?? "null",
  );
  const intermediate = !!proof && checkIntermediateSync(q, t, f, proof);
  if (
    !intermediate &&
    control(q, "directed-sync:" + t.id) !== undefined &&
    control(q, "directed-head:" + t.id) !== f.head
  )
    throw Error("Directed replay synchronization changed");
  if (
    !intermediate &&
    (!f.pr || control(q, "directed-head:" + t.id) !== f.head)
  )
    checkIntent(q, t);
  else {
    if (
      !proof ||
      proof.id !== intent.pilot ||
      (!intermediate && proof.tree !== f.tree) ||
      proof.patch !== f.digest ||
      proof.job !== t.id ||
      proof.base !== t.base ||
      control(q, "directed-draft:" + t.id) !==
        digest(JSON.stringify([proof, f.branch]))
    )
      throw Error("Directed replay revision changed");
  }
}

export function verifiedDraft(
  q: Queue,
  t: Task,
  patch: string,
  repo?: string,
  inspect = () => snapshots(t, false, repo).inspect(),
) {
  const grant = grantFor(q, t);
  const saved = inspect();
  if (saved.patch !== patch) throw Error("Verified draft bytes changed");
  const correction = control(q, "directed-correction:" + t.id);
  const replay = q.db
    .prepare("SELECT previous,digest,mode FROM integrations WHERE job=?")
    .get(t.id);
  const f = flow(q, t);
  if (
    replay &&
    (!permitsDraftReplay(q, t) ||
      !f ||
      correction ||
      replay.mode !== "replay" ||
      replay.digest !== digest(patch))
  )
    throw Error("Directed replay bytes or permission changed");
  const published =
    replay && f?.pr
      ? q.db
          .prepare(
            "SELECT job,base FROM revisions WHERE root=? AND pr=? AND head=? AND tree=?",
          )
          .get(f.root, f.pr, f.head, f.tree)
      : undefined;
  if (replay && f?.pr && !published)
    throw Error("Unproven prior draft revision");
  const receipt: DraftReceipt = {
    id: digest(JSON.stringify(grant)),
    publisher: grant.publisher,
    repository: grant.repository,
    job: t.id,
    requirements: grant.hash,
    base: t.base,
    commit: saved.commit,
    tree: saved.tree,
    patch: digest(patch),
    publishDraft: true,
    ci: true,
    copy: grant.copy,
    ...(correction ? { previous: JSON.parse(correction) } : {}),
    ...(replay
      ? {
          replay: {
            job: String(replay.previous),
            ...(published
              ? {
                  published: {
                    job: String(published.job),
                    base: String(published.base),
                  },
                }
              : {}),
          },
        }
      : {}),
  };
  registerDirectedReview(q, t, patch, receipt);
  q.db
    .prepare("INSERT INTO controls VALUES(?,?)")
    .run(key(t.id), JSON.stringify(receipt));
}

export function draftAuthority(
  q: Queue,
  t: Task,
  active: () => boolean,
): Pick<DraftHost, "current" | "correction"> {
  function current(job: string) {
    if (!directedBuild(t) || !active() || q.paused(project) || job !== t.id)
      return;
    const receipt: DraftReceipt | null = JSON.parse(
      control(q, key(job)) ?? "null",
    );
    if (receipt && receipt.id === digest(JSON.stringify(grantFor(q, t))))
      return receipt;
  }
  return {
    current,
    correction(job) {
      const f = flow(q, t);
      if (!current(job) || !f?.head || !f.feedback || f.attempt !== 0) return;
      return {
        id: "repair-" + digest(f.head + f.feedback),
        job,
        head: f.head,
        feedback: digest(f.feedback),
        repair: true,
      };
    },
  };
}

export function dispatchDraft(q: Queue, t: Task, enabled: () => boolean) {
  const f = flow(q, t);
  if (
    !f ||
    !["draft", "publishing", "repair", "sync", "review", "held"].includes(
      f.stage,
    )
  )
    return;
  if (
    control(q, "freeze:" + f.root) ||
    control(q, "protected-ready:" + t.id) !== undefined
  )
    return;
  const active = () => !!selectedRelease() && enabled() && !q.paused(project);
  if (!active()) return;
  if (["review", "held"].includes(f.stage)) {
    if (!f.pr || !f.head || control(q, "directed-head:" + t.id) !== f.head)
      return;
    const polled = "polled:" + f.root;
    if (Date.now() - Number(control(q, polled) ?? 0) < 60000) return;
    q.db
      .prepare("INSERT OR REPLACE INTO controls VALUES(?,?)")
      .run(polled, String(Date.now()));
  }
  runDraft(q, t, {
    ...draftAuthority(q, t, active),
    repo: join(data, "repos", project + ".git"),
    api: github(project, active),
    publisherApp,
    guards,
    trustedTip,
    detail,
    openPulls,
    reviewContext,
  });
}

export function runDraft(q: Queue, t: Task, host: DraftHost) {
  const f = flow(q, t);
  if (
    !f ||
    q.paused(project) ||
    control(q, "freeze:" + f.root) ||
    control(q, "protected-ready:" + t.id) !== undefined
  )
    return;
  try {
    if (["review", "held", "repair"].includes(f.stage))
      observeDirected(q, t, host);
    advanceDirectedDraft(q, t.id, host);
  } catch (error) {
    q.tx(() => {
      const live = flow(q, t);
      if (
        !live ||
        live.job !== t.id ||
        live.stage !== f.stage ||
        live.updated !== f.updated ||
        q.paused(project) ||
        control(q, "freeze:" + f.root)
      )
        return;
      const reason =
        "Inspect directed draft: " +
        (error as Error).message.split("\n")[0]!.slice(0, 140);
      if (live.stage === "held") {
        if (
          q.db
            .prepare("INSERT OR IGNORE INTO controls VALUES(?,?)")
            .run("draft-observation:" + t.id, reason).changes
        )
          q.notice(t.id, reason);
        return;
      }
      if (["publishing", "sync"].includes(live.stage)) {
        if (Date.now() - live.updated < 15 * 60000) {
          if (
            q.db
              .prepare("INSERT OR IGNORE INTO controls VALUES(?,?)")
              .run("draft-wait:" + t.id + ":" + live.stage, reason).changes
          )
            q.notice(t.id, reason + ". Reconciling without another write.");
          return;
        }
        q.db
          .prepare("INSERT OR IGNORE INTO controls VALUES(?,?)")
          .run("ambiguous:" + t.id, live.stage);
      }
      stage(q, live, "held", reason);
    });
  }
}
