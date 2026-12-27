import { join } from "node:path";
import { snapshots } from "./candidates.ts";
import { control, flow, stage, ciBlocks } from "./delivery.ts";
import {
  advanceDirectedDraft,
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
import { pilotKey, pilotProject as project } from "./pilot-scope.ts";
import { ensureMirror, reviewContext } from "./projects.ts";
import { publication } from "./publication.ts";
import { github, guards, digest } from "./publisher.ts";
import { recoveryRestrictions } from "./recovery-restrictions.ts";
import { spec } from "./registry.ts";
import type { Task } from "./policy.ts";
import type { Queue } from "./state.ts";

const key = (job: string) => "draft-proof:" + job;
type Grant = ReturnType<typeof permission>;
function permission(
  issue: Issue,
  base: string,
  app: NonNullable<ReturnType<typeof publisherApp>>,
) {
  const t = assignment(issue, base);
  const { appId, installationId, slug } = app;
  publisherPin(project, app);
  return {
    id: "draft-dashboard-" + issue.number,
    base,
    hash: t.brief!.hash,
    objective: t.objective,
    source: "operator-draft",
    publishDraft: true,
    ci: true,
    repairs: 1,
    publisher: { appId, installationId, slug },
    repository: spec(project).repository,
    copy: publication({
      title: issue.title,
      summary:
        "Implements the requested dashboard change and its regression coverage. This draft is awaiting independent review.",
      verification:
        "The supervisor verified this revision locally. GitHub checks run separately.",
    }),
  };
}

// A new assignment, never an upgrade of a private build or its saved output.
export function admitDraft(
  q: Queue,
  issue: Issue,
  base: string,
  app: Grant["publisher"],
  active: () => boolean,
) {
  const grant = permission(issue, base, app);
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
      if (prior !== JSON.stringify(grant))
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
    if (q.db.prepare("SELECT 1 FROM jobs WHERE id=?").get(grant.id))
      throw Error("Draft assignment collision");
    q.db
      .prepare("INSERT INTO controls VALUES(?,?)")
      .run(name, JSON.stringify(grant));
    q.add(task);
    q.event(
      task.id,
      "Operator authorized one draft with CI and one in-scope correction. No readiness, merge or release.",
    );
    return grant.id;
  });
}

export function requestDraft(q: Queue, args: string[], enabled: () => boolean) {
  const [number, base, hash, mode] = args;
  if (
    args.length !== 4 ||
    !number ||
    !/^\d+$/.test(number) ||
    !base ||
    !hash ||
    !["--preview", "--draft-ci"].includes(mode!)
  )
    throw Error(
      "Expected dashboard-draft ISSUE MAIN_SHA ISSUE_SHA256 --preview or --draft-ci",
    );
  const active = () => !!selectedRelease() && enabled() && !q.paused(project);
  const app = publisherApp();
  if (
    !active() ||
    !app ||
    github(project, active)<{ id: number }>("user").id !== operator
  )
    throw Error("Expected the selected supervisor and operator");
  const issue = detail(project, Number(number));
  const grant = permission(issue, base, app);
  if (
    issue.number !== Number(number) ||
    grant.hash !== hash ||
    trustedTip(project) !== base ||
    pullConflict(issue, openPulls(project))
  )
    throw Error("Issue, main or competing PR changed");
  const preview = {
    ...grant,
    paths: assignment(issue, base).paths,
    ready: false,
    merge: false,
    release: false,
  };
  if (mode === "--preview") return preview;
  guards(project);
  ensureMirror(project);
  const ready = prepare(q, assignment(issue, base), true);
  if (ready !== "eligible") throw Error(ready);
  if (trustedTip(project) !== base) throw Error("Main advanced");
  return { job: admitDraft(q, issue, base, app, active), ...preview };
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
    grant.base !== t.base ||
    grant.hash !== t.brief!.hash ||
    grant.objective !== t.objective ||
    grant.repairs !== 1
  )
    throw Error("Missing current draft permission");
  return grant;
}

export function verifiedDraft(q: Queue, t: Task, patch: string, repo?: string) {
  const grant = grantFor(q, t);
  const saved = snapshots(t, false, repo).inspect();
  if (saved.patch !== patch) throw Error("Verified draft bytes changed");
  const correction = control(q, "directed-correction:" + t.id);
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
    if (!active() || q.paused(project) || job !== t.id) return;
    const receipt: DraftReceipt = JSON.parse(control(q, key(job)) ?? "null");
    if (receipt?.id === digest(JSON.stringify(grantFor(q, t)))) return receipt;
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
  if (!f || !["draft", "publishing", "repair"].includes(f.stage)) return;
  if (control(q, "freeze:" + f.root)) return;
  const active = () => !!selectedRelease() && enabled() && !q.paused(project);
  if (!active()) return;
  try {
    advanceDirectedDraft(q, t.id, {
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
  } catch (error) {
    q.tx(() => {
      const live = flow(q, t);
      if (
        !live ||
        live.job !== t.id ||
        live.stage !== f.stage ||
        live.updated !== f.updated
      )
        return;
      stage(
        q,
        live,
        "held",
        "Inspect directed draft: " + (error as Error).message.slice(0, 140),
      );
    });
  }
}
