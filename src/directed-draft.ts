import { requireClear } from "./denials.ts";
import { isDeepStrictEqual } from "node:util";
import { snapshots } from "./candidates.ts";
import { directedPanel } from "./directed-repair.ts";
import { activity, record, untracked } from "./discussion.ts";
import { mergeFeedback } from "./integration.ts";
import {
  ciBlocks,
  control,
  flow,
  registerBuildReview,
  repair,
  revision,
  save,
  stage,
  target,
  validatePatch,
} from "./delivery.ts";
import {
  author,
  operator,
  publisherPin,
  type publisherApp,
} from "./identity.ts";
import { checkIntent } from "./inflight.ts";
import {
  pullConflict,
  type detail,
  type openPulls,
  type trustedTip,
} from "./intake.ts";
import { assignment } from "./pilot.ts";
import {
  checkExportPin,
  checkPilot,
  permitsDraftReplay,
  pilotProject as project,
} from "./pilot-scope.ts";
import { checkTask, localOnly, type Task } from "./policy.ts";
import type { reviewContext } from "./projects.ts";
import { publication, type Publication } from "./publication.ts";
import {
  conflicting,
  confirmSync,
  inspect,
  syncBranch,
  candidate,
  type Check,
  digest,
  inspectPublished,
  publish,
  type Endpoint,
  type guards,
  type Pull,
} from "./publisher.ts";
import { recoveryRestrictions } from "./recovery-restrictions.ts";
import { classify } from "./review-convergence.ts";
import { history } from "./review-history.ts";
import { spec } from "./registry.ts";
import { risk } from "./risk.ts";
import type { Queue } from "./state.ts";

// Supervisor input only. The receipt resolver supplies the same current,
// authenticated decision at registration and dispatch. Never read worker copy,
// task flags, a Reverify success or a legacy pilot grant as this permission.
export type DraftReceipt = {
  id: string;
  publisher: { appId: number; installationId: number; slug: string };
  previous?: { job: string; pr: number; head: string; correction: string };
  replay?: { job: string; published?: { job: string; base: string } };
  repository: string;
  job: string;
  requirements: string;
  base: string;
  commit: string;
  tree: string;
  patch: string;
  publishDraft: true;
  ci: true;
  copy: Publication;
};

// The selected supervisor supplies the GitHub transport and local permissions.
export type DraftHost = {
  // Local lookup only, including inside the write reservation. Return no
  // permission if delivery is disabled or the operator decision is stale.
  current(job: string): DraftReceipt | undefined;
  // Separate, current editing permission for one independent review outcome.
  correction(job: string):
    | {
        id: string;
        job: string;
        head: string;
        feedback: string;
        repair: true;
      }
    | undefined;
  repo: string;
  api: Endpoint;
  publisherApp: typeof publisherApp;
  guards: typeof guards;
  trustedTip: typeof trustedTip;
  detail: typeof detail;
  openPulls: typeof openPulls;
  reviewContext: typeof reviewContext;
  // Host-only local I/O. Production always reconstructs from the private index.
  snapshot?(t: Task): { commit: string; tree: string; patch: string };
  reconstruct?: typeof candidate;
};

const key = (id: string) => "directed-draft:" + id;
const pin = (receipt: DraftReceipt, branch: string) =>
  digest(JSON.stringify([receipt, branch]));

type Flow = NonNullable<ReturnType<typeof flow>>;

// A legacy panel can put the delivery in repair without a structured ruling.
// Require the actual decision and its inputs again when spending the attempt.
function checkRepairDecision(q: Queue, t: Task, f: Flow) {
  const rounds = history(q, f.root);
  const latest = rounds.at(-1);
  const final = latest?.phase === "review";
  const { last: panel } = directedPanel(q, t, rounds.at(final ? -2 : -1), {
    root: f.root,
    job: f.job,
    base: t.base,
    patch: f.digest!,
    head: f.head,
    attempt: f.attempt,
  });
  if (final) {
    const reviewer = t.id + "-review";
    if (
      panel.decision.action !== "final-review" ||
      !isDeepStrictEqual(latest.pin, panel.pin) ||
      latest.inputs.length !== 1 ||
      latest.inputs[0]?.role !== "review" ||
      latest.inputs[0].job !== reviewer ||
      !q.db
        .prepare(
          "SELECT 1 FROM jobs WHERE id=? AND status='held' AND json_extract(task,'$.parent')=? AND json_extract(task,'$.kind')='review' AND json_extract(task,'$.base')=?",
        )
        .get(reviewer, t.id, t.base)
    )
      throw Error("Incomplete or changed final review evidence");
  }
  if (
    latest?.decision.action !== "repair" ||
    latest.decision.revision !== panel.pin.revision ||
    !latest.decision.blockers.length ||
    !latest.decision.blockers.every((id) =>
      latest.inputs.some(
        (input) =>
          input.verdict === "changes" &&
          input.disposition === "repair" &&
          input.findings.some(
            (finding) => finding.id === id && classify(finding) === "block",
          ),
      ),
    )
  )
    throw Error("Missing current directed repair decision");
}

// The managed revision row pins the remote bytes. Preserve the public
// contract and publisher across attempts even if local settings change.
export function revisionPin(
  q: Queue,
  t: Task,
  f: Flow,
  job: string,
  receipt: DraftReceipt,
  draft = true,
) {
  const dest = target(q, t, f);
  const source = control(q, "directed-sync-source:" + job);
  const publishedHead = control(q, "directed-head:" + job);
  if (
    !f.pr ||
    !f.head ||
    !f.tree ||
    dest.draft !== draft ||
    dest.legacyOwner ||
    dest.issue ||
    dest.reference !== t.brief!.issue ||
    JSON.stringify(dest.copy) !== JSON.stringify(publication(receipt.copy)) ||
    (source === undefined
      ? publishedHead !== f.head
      : publishedHead !== undefined ||
        control(q, "directed-sync:" + job) !== f.head ||
        !(
          receipt.replay?.published?.job === job ||
          (receipt.job === job && receipt.replay?.published)
        )) ||
    !q.db
      .prepare(
        "SELECT 1 FROM revisions WHERE root=? AND job=? AND pr=? AND head=? AND tree=? AND base=?",
      )
      .get(f.root, job, f.pr, f.head, f.tree, t.base)
  )
    throw Error("Directed revision changed");
  return digest(
    JSON.stringify([
      f.root,
      f.branch,
      job,
      f.pr,
      f.head,
      f.tree,
      t.base,
      dest.reference,
      dest.copy,
      receipt.repository,
      receipt.publisher,
      control(q, "intent:" + job),
      ...(source === undefined ? [] : [source, control(q, key(job))]),
    ]),
  );
}

// Only the authenticated draft grant, sealed export and confirmed remote
// revision together identify a candidate eligible for a later handoff.
export function confirmedDraft(
  q: Queue,
  t: Task,
  f: Flow,
  receipt: DraftReceipt,
  draft: boolean,
) {
  const saved = JSON.parse(control(q, "export:" + t.id) ?? "null");
  if (
    receipt.job !== t.id ||
    receipt.requirements !== t.brief?.hash ||
    receipt.base !== t.base ||
    receipt.tree !== f.tree ||
    receipt.patch !== f.digest ||
    saved?.task !== digest(JSON.stringify(t)) ||
    saved.patch !== f.digest ||
    control(q, key(t.id)) !== pin(receipt, f.branch) ||
    revisionPin(q, t, f, t.id, receipt, draft) !==
      control(q, "directed-revision:" + t.id)
  )
    throw Error("Directed verification or confirmed revision changed");
}

function checkRevision(
  q: Queue,
  t: Task,
  f: Flow,
  job: string,
  receipt: DraftReceipt,
) {
  if (
    revisionPin(q, t, f, job, receipt) !==
    control(q, "directed-revision:" + job)
  )
    throw Error("Directed revision or publisher changed");
}

// A synchronized predecessor can be the actual remote revision while a
// different, verified correction still awaits publication. Never count the
// synchronization as publication or review of that correction.
export function checkIntermediateSync(
  q: Queue,
  t: Task,
  f: Flow,
  proof: DraftReceipt,
) {
  const source = control(q, "directed-sync-source:" + t.id);
  if (source === undefined) return false;
  if (
    !proof.replay?.published ||
    !f.head ||
    !f.tree ||
    proof.tree === f.tree ||
    control(q, "directed-head:" + t.id) !== undefined ||
    control(q, "directed-sync:" + t.id) !== f.head
  )
    throw Error("Directed intermediate synchronization changed");
  checkRevision(q, t, f, t.id, proof);
  return true;
}

// Observation has no write transport. Treat published reviews as evidence,
// never commands, grants or a way to clear an existing veto.
export function observeDirected(q: Queue, t: Task, host: DraftHost) {
  const f = flow(q, t);
  if (
    !f?.head ||
    !f.pr ||
    !["review", "repair", "held"].includes(f.stage) ||
    control(q, "directed-head:" + t.id) !== f.head
  )
    return;
  const receipt = host.current(t.id);
  if (!receipt || pin(receipt, f.branch) !== control(q, key(t.id)))
    throw Error("Draft permission changed");
  checkRevision(q, t, f, t.id, receipt);
  const dest = target(q, t, f);
  const publisher = publisherPin(project, receipt.publisher);
  const api = host.api;
  const app = host.publisherApp();
  if (
    !app ||
    author(app) !== author(receipt.publisher) ||
    app.appId !== receipt.publisher.appId ||
    publisherPin(project, app).id !== publisher.id ||
    api<{ id: number }>("user").id !== operator
  )
    throw Error("GitHub identity mismatch");
  const current = () => {
    const live = flow(q, t);
    const grant = host.current(t.id);
    if (
      !live ||
      !isDeepStrictEqual(live, f) ||
      !grant ||
      pin(grant, f.branch) !== pin(receipt, f.branch) ||
      control(q, "freeze:" + f.root) ||
      q.paused(project)
    )
      throw Error("Draft observation changed");
    checkRevision(q, t, live, t.id, receipt);
  };
  const ciKey = "directed-ci:" + t.id;
  const invalidateChecks = () =>
    q.tx(() => {
      current();
      q.db.prepare("DELETE FROM controls WHERE name=?").run(ciKey);
    });
  const tip = host.trustedTip(project);
  // Invalidate before inspecting the PR. A lagging PR response, conflict or
  // failed discussion read must not leave green evidence on a stale base.
  if (tip !== t.base) invalidateChecks();
  const pull = inspect(
    { ...dest, base: tip, discussion: () => {} },
    api,
    t.base,
    author(receipt.publisher),
  );
  if (
    pull.user.type !== "Bot" ||
    pull.head.repo.id !== publisher.repoId ||
    pull.base.repo.id !== publisher.repoId
  )
    throw Error("GitHub draft identity mismatch");
  if (conflicting(pull)) throw Error("Draft conflicts with main");
  const items = activity(pull, api, true).filter(
    ({ kind, c }) => kind !== "review" || c.state !== "PENDING",
  );
  const fresh = untracked(q, dest, items);
  if (fresh.length)
    q.tx(() => {
      current();
      let requested = false;
      for (const item of untracked(q, dest, items)) {
        const { kind, c } = item;
        const human =
          c.user.id === operator &&
          c.user.type === "User" &&
          c.user.login === "richard-berg";
        if (kind === "review" && human && c.state === "CHANGES_REQUESTED") {
          requested = true;
          save(
            q,
            "directed-rereview:" + f.root,
            JSON.stringify({
              head: f.head,
              review: c.id,
              reviewed: c.commit_id,
            }),
          );
        }
        record(q, dest, item, "feedback");
      }
      // The existing one-repair grant requires a structured independent
      // decision. Unassessed GitHub feedback cannot replace that decision.
      save(q, "feedback:" + f.root, f.head!);
      q.db
        .prepare("DELETE FROM controls WHERE name=?")
        .run("approved:" + f.root);
      const reason = requested
        ? "Operator requested changes. Inspect scope and correction permission. Operator re-review required."
        : "Inspect published draft feedback before another update.";
      if (f.stage === "repair") stage(q, f, "held", reason);
      else q.notice(t.id, reason);
    });
  if (tip !== t.base || (f.stage === "repair" && fresh.length)) return;
  const page = api<{ total_count: number; check_runs: Check[] }>(
    "commits/" + f.head + "/check-runs?per_page=100",
  );
  const runs = page.check_runs;
  const complete =
    page.total_count === runs.length &&
    runs.every((r) => r.head_sha === f.head);
  const checks = spec(project).checks.map((name) => {
    const matches = runs.filter((r) => r.name === name);
    const run = matches[0];
    const state =
      !complete || matches.length > 1 || (run && run.app?.id !== 15368)
        ? "unconfirmed"
        : !run || run.status !== "completed"
          ? "pending"
          : run.conclusion === "success"
            ? "passed"
            : "failed";
    return { name, state };
  });
  if (host.trustedTip(project) !== t.base) {
    invalidateChecks();
    return;
  }
  q.tx(() => {
    current();
    save(
      q,
      ciKey,
      JSON.stringify({
        head: f.head,
        base: t.base,
        checks,
        observed: Date.now(),
      }),
    );
  });
}

function checkReplay(q: Queue, t: Task, f: Flow, receipt: DraftReceipt) {
  const replay = receipt.replay;
  const integration = q.db
    .prepare("SELECT previous,mode,digest FROM integrations WHERE job=?")
    .get(t.id);
  if (!integration && !replay) return;
  const prior = replay?.published;
  if (
    !replay ||
    !permitsDraftReplay(q, t) ||
    receipt.previous ||
    integration?.mode !== "replay" ||
    integration.previous !== replay.job ||
    integration.digest !== receipt.patch ||
    !!f.pr !== !!prior ||
    !q.db
      .prepare(
        "SELECT 1 FROM jobs j JOIN controls c ON c.name='pilot-parent:'||? WHERE j.id=? AND j.project=? AND json_extract(c.value,'$[0]')=j.id AND json_extract(c.value,'$[1]')=json_extract(j.task,'$.base') AND json_extract(c.value,'$[2]')=?",
      )
      .get(t.id, replay.job, project, t.base)
  )
    throw Error("Directed replay provenance changed");
  if (prior)
    checkRevision(q, { ...t, base: prior.base }, f, prior.job, receipt);
}

// Inside the verification completion transaction, before any specialist can
// claim work. A private assignment cannot acquire a draft during repair.
export function registerDirectedReview(
  q: Queue,
  t: Task,
  patch: string,
  receipt?: DraftReceipt,
) {
  const before = flow(q, t);
  const parent =
    receipt?.replay?.job ?? control(q, "pilot-repair-parent:" + t.id);
  if (
    !q.db.isTransaction ||
    t.project !== project ||
    t.kind !== "build" ||
    !t.brief ||
    (before ? before.stage !== "repairing" || !parent : !!parent)
  )
    throw Error("Expected directed verification");
  checkPilot(q, t, parent);
  registerBuildReview(q, t, patch, false);
  const f = flow(q, t)!;
  if (!receipt) {
    if (before?.pr)
      stage(q, f, "held", "Missing directed draft update permission");
    return;
  }
  if (receipt.replay) {
    if (!before) throw Error("Missing directed replay");
    checkReplay(q, t, f, receipt);
  } else if (before) {
    const prior = receipt.previous;
    if (
      !prior ||
      !prior.correction ||
      prior.job !== parent ||
      prior.pr !== f.pr ||
      prior.head !== f.head ||
      control(q, "directed-correction:" + t.id) !== JSON.stringify(prior)
    )
      throw Error("Missing same-draft repair permission");
    checkRevision(q, t, f, prior.job, receipt);
    if (receipt.tree === f.tree) throw Error("Repair did not change the tree");
  } else if (receipt.previous) throw Error("Unexpected previous draft");
  publisherPin(project, receipt.publisher);
  if (
    !receipt.id ||
    receipt.publishDraft !== true ||
    receipt.ci !== true ||
    receipt.repository !== spec(project).repository ||
    receipt.job !== t.id ||
    receipt.requirements !== t.brief.hash ||
    receipt.base !== t.base ||
    receipt.patch !== f.digest ||
    !/^[a-f0-9]{40}$/.test(receipt.commit) ||
    !/^[a-f0-9]{40}$/.test(receipt.tree)
  )
    throw Error("Expected explicit draft and CI permission for this candidate");
  publication(receipt.copy);
  q.db
    .prepare("INSERT INTO controls VALUES(?,?)")
    .run(key(t.id), pin(receipt, f.branch));
  stage(q, f, "draft");
}

export function advanceDirectedDraft(q: Queue, id: string, host: DraftHost) {
  const binding = control(q, key(id));
  if (!binding) return;
  const row = q.db
    .prepare("SELECT task FROM jobs WHERE id=? AND project=?")
    .get(id, project);
  if (!row) throw Error("Missing directed assignment");
  const t: Task = JSON.parse(String(row.task));
  const f = flow(q, t);
  if (!f || !["draft", "publishing", "repair", "sync"].includes(f.stage))
    return;
  const receipt = host.current(id);
  if (!receipt || binding !== pin(receipt, f.branch))
    throw Error("Draft permission changed");
  const copy = publication(receipt.copy);
  const reference = t.brief!.issue;
  const parent = receipt.previous?.job;
  const check = (expected: string) => {
    const live = flow(q, t);
    const current = host.current(id);
    if (
      !live ||
      live.stage !== expected ||
      live.root !== f.root ||
      live.job !== id ||
      t.id !== id ||
      live.project !== project ||
      live.branch !== f.branch ||
      live.attempt !== f.attempt ||
      live.feedback !== f.feedback ||
      live.head !== f.head ||
      live.pr !== f.pr ||
      live.tree !== f.tree ||
      live.digest !== receipt.patch ||
      !current ||
      pin(current, live.branch) !== binding ||
      control(q, key(id)) !== binding ||
      !q.db
        .prepare("SELECT 1 FROM jobs WHERE id=? AND task=? AND status=?")
        .get(id, String(row.task), expected === "repair" ? "held" : "review")
    )
      throw Error("Directed draft reservation changed");
    const restricted = recoveryRestrictions(q.db, project, f.root, id);
    if (restricted.length)
      throw Error("Draft restricted by " + restricted.join(", "));
    if (q.paused(project)) throw Error("Project paused");
    if (ciBlocks(q).some((b) => b.project === project))
      throw Error("Project CI blocked");
    if (
      !spec(project).automaticDelivery ||
      localOnly(t) ||
      risk(t) === "R4" ||
      control(q, "local:" + f.root) !== undefined
    )
      throw Error("Local-only assignment");
    checkPilot(q, t, receipt.replay?.job ?? parent);
    checkExportPin(q, t, t.base);
    if (
      parent &&
      (control(q, "pilot-repair-parent:" + id) !== parent ||
        control(q, "directed-correction:" + id) !==
          JSON.stringify(receipt.previous))
    )
      throw Error("Repair provenance changed");
    if (expected === "repair") {
      checkRevision(q, t, live, id, receipt);
      if (live.tree !== receipt.tree) throw Error("Reviewed tree changed");
    } else {
      checkIntent(q, t);
      checkReplay(q, t, live, receipt);
      if (parent) checkRevision(q, t, live, parent, receipt);
      else if (receipt.replay?.published) {
        if (!live.pr || !live.head || !live.tree)
          throw Error("Missing directed prior revision");
      } else if (
        (!receipt.replay && live.root !== id) ||
        live.attempt ||
        live.pr ||
        live.head ||
        live.tree ||
        q.db.prepare("SELECT 1 FROM revisions WHERE root=?").get(live.root)
      )
        throw Error("Expected first directed draft");
    }
    if (
      live.head &&
      (mergeFeedback(q, live.root, live.head) ||
        control(q, "feedback:" + live.root) !== undefined)
    )
      throw Error("Outstanding PR feedback requires inspection");
    const saved = JSON.parse(control(q, "export:" + id) ?? "null");
    if (
      saved?.task !== digest(JSON.stringify(t)) ||
      saved.patch !== live.digest
    )
      throw Error("Verified export changed");
    return live;
  };
  checkTask(t);
  check(f.stage);
  const snapshot =
    host.snapshot ??
    ((task: Task) => snapshots(task, false, host.repo).inspect());
  const { commit, tree, patch } = snapshot(t);
  if (
    commit !== receipt.commit ||
    tree !== receipt.tree ||
    digest(patch) !== receipt.patch
  )
    throw Error("Saved candidate changed");
  const change = validatePatch(
    t,
    patch,
    host.reviewContext,
    host.repo,
    host.reconstruct,
  );
  if (change.tree !== tree) throw Error("Reconstructed tree changed");
  const publisher = publisherPin(project, receipt.publisher);
  const expected = author(receipt.publisher);
  const identity = () => {
    const app = host.publisherApp();
    if (
      !app ||
      app.appId !== receipt.publisher.appId ||
      author(app) !== expected ||
      publisherPin(project, app).id !== publisher.id ||
      host.api<{ id: number }>("user").id !== operator
    )
      throw Error("GitHub identity mismatch");
    host.guards(project);
  };
  identity();
  const dest = {
    ...target(q, t, f),
    copy,
    reference,
    draft: true,
    discussion(p: Pull, api: Endpoint) {
      if (
        p.user.type !== "Bot" ||
        p.head.repo.id !== publisher.repoId ||
        p.base.repo.id !== publisher.repoId
      )
        throw Error("GitHub draft identity mismatch");
      if (
        untracked(
          q,
          dest,
          activity(p, api, true).filter(
            ({ kind, c }) => kind !== "review" || c.state !== "PENDING",
          ),
        ).length
      )
        throw Error("Unprocessed GitHub feedback");
    },
  };
  const checkIssue = (pr?: number) => {
    const issue = host.detail(project, reference);
    const fresh = assignment(issue, t.base, !!t.brief!.tables);
    if (
      (fresh.id !== f.root && f.root !== "draft-dashboard-" + issue.number) ||
      fresh.brief!.hash !== receipt.requirements ||
      (f.root.startsWith("draft-dashboard-") && issue.title !== copy.title)
    )
      throw Error("Directed issue changed");
    const others = host
      .openPulls(project)
      .filter((p) => !pr || p.number !== pr || p.headRefName !== f.branch);
    if (
      dest.issue ||
      others.some((p) => p.headRefName === f.branch) ||
      pullConflict(issue, others)
    )
      throw Error("Competing issue link or PR");
  };
  const checkTip = () => {
    if (host.trustedTip(project) !== t.base) throw Error("Main advanced");
  };
  const headKey = "directed-head:" + id;
  const syncKey = "directed-sync:" + id;
  const synced = control(q, syncKey);
  const prior = receipt.replay?.published;
  // Only before reservation. Once a write may have escaped, reconcile
  // that effect first, even when a later main is already visible.
  if (
    ["draft", "repair"].includes(f.stage) &&
    !synced &&
    permitsDraftReplay(q, t) &&
    host.trustedTip(project) !== t.base
  ) {
    checkIssue(f.pr ?? undefined);
    q.tx(() => {
      const live = check(f.stage);
      if (f.stage === "repair") checkRepairDecision(q, t, live);
      stage(q, live, "refresh");
      q.event(id, "Main moved. Reverify the saved change before fresh review.");
    });
    return;
  }
  // Replaying a saved repair may require two distinct effects. First
  // synchronize the exact published tree, then apply the verified repair
  // against that acknowledged head. Never repeat an uncertain PUT.
  if (prior && f.stage !== "repair") {
    const source = control(q, "directed-sync-source:" + prior.job);
    const origin: { job: string; base: string } =
      source === undefined ? prior : JSON.parse(source);
    const old: Task = JSON.parse(
      String(
        q.db.prepare("SELECT task FROM jobs WHERE id=?").get(origin.job)?.task,
      ),
    );
    const saved = snapshot(old);
    const proof: DraftReceipt = JSON.parse(
      control(q, "draft-proof:" + origin.job) ?? "null",
    );
    if (
      old.base !== origin.base ||
      old.id !== origin.job ||
      (source === undefined && saved.tree !== f.tree) ||
      proof?.commit !== saved.commit ||
      proof.tree !== saved.tree ||
      proof.patch !== digest(saved.patch) ||
      proof.id !== receipt.id ||
      control(q, key(old.id)) !== pin(proof, f.branch)
    )
      throw Error("Published replay source changed");
    const reconstruct = host.reconstruct ?? candidate;
    if (source !== undefined) {
      const previous: Task = JSON.parse(
        String(
          q.db
            .prepare("SELECT task FROM jobs WHERE id=? AND project=?")
            .get(prior.job, project)?.task,
        ),
      );
      if (
        previous.id !== prior.job ||
        previous.base !== prior.base ||
        reconstruct(previous, saved.patch, host.repo).tree !== f.tree
      )
        throw Error("Synchronized predecessor tree changed");
    }
    const combined = reconstruct(t, saved.patch, host.repo).tree;
    if ((combined === tree) !== (saved.patch === patch))
      throw Error("Inconsistent replay tree");
    if (f.stage === "draft" && !synced) {
      checkIssue(f.pr!);
      host.api.prepareWrite?.();
      syncBranch(
        dest,
        <T>(path: string, method?: string, body?: unknown) => {
          if (method === "PUT") {
            identity();
            checkIssue(f.pr!);
            checkTip();
            q.tx(() => {
              requireClear(q, f.project, f.root, "publishDraft");
              stage(q, check("draft"), "sync");
            });
          }
          return host.api<T>(path, method, body);
        },
        prior.base,
        expected,
      );
      return;
    }
    if (f.stage === "sync") {
      const sha = confirmSync(dest, combined, host.api, expected, () =>
        host.trustedTip(project),
      );
      if (!sha) {
        if (Date.now() - f.updated > 600000)
          throw Error("Directed branch synchronization timed out");
        return;
      }
      if (!/^[0-9a-f]{40}$/.test(sha)) throw Error("Invalid synchronized head");
      checkIssue(f.pr!);
      q.tx(() => {
        const live = check("sync");
        q.db.prepare("INSERT INTO controls VALUES(?,?)").run(syncKey, sha);
        if (combined === tree)
          q.db.prepare("INSERT INTO controls VALUES(?,?)").run(headKey, sha);
        stage(q, live, combined === tree ? "publishing" : "draft");
      });
      return;
    }
    if (!synced || !/^[0-9a-f]{40}$/.test(synced))
      throw Error("Missing confirmed synchronization");
    if (f.stage === "draft" && host.trustedTip(project) !== t.base) {
      // The correction has not escaped. Pin the synchronized predecessor
      // separately so the next clean replay uses its real head and tree.
      if (
        !permitsDraftReplay(q, t) ||
        combined === tree ||
        control(q, headKey) !== undefined
      )
        throw Error("Main advanced before directed correction");
      const confirmed = confirmSync(dest, combined, host.api, expected, () =>
        host.trustedTip(project),
      );
      if (confirmed !== synced) throw Error("Synchronized draft changed");
      checkIssue(f.pr!);
      q.tx(() => {
        const live = check("draft");
        if (control(q, syncKey) !== synced || control(q, headKey) !== undefined)
          throw Error("Directed synchronization reservation changed");
        q.db
          .prepare("INSERT INTO controls VALUES(?,?)")
          .run("directed-sync-source:" + id, JSON.stringify(origin));
        q.db
          .prepare("UPDATE deliveries SET head=?,tree=? WHERE job=?")
          .run(synced, combined, id);
        const updated = { ...live, head: synced, tree: combined };
        revision(q, t, updated);
        save(
          q,
          "directed-revision:" + id,
          revisionPin(q, t, updated, id, receipt),
        );
        q.db
          .prepare("DELETE FROM controls WHERE name=?")
          .run("approved:" + f.root);
        stage(q, updated, "refresh");
        q.event(
          id,
          "Synchronization confirmed. Main moved again before the correction. Reverify the saved change.",
        );
      });
      return;
    }
    dest.head = synced;
    dest.tree = combined;
  } else if (f.stage === "sync") throw Error("Unexpected directed sync");
  const preflight = () => {
    checkIssue(f.pr ?? undefined);
    if (f.pr) {
      const prior = inspectPublished(dest, host.api, null, undefined, expected);
      if (conflicting(prior)) throw Error("Draft conflicts with main");
    }
    // Keep this the last remote read. expectedHeadOid guards only the topic.
    checkTip();
  };
  if (f.stage === "repair") {
    const grant = host.correction(id);
    if (
      !grant?.id ||
      grant.job !== id ||
      grant.repair !== true ||
      grant.head !== f.head ||
      !f.pr ||
      !f.feedback ||
      grant.feedback !== digest(f.feedback) ||
      f.attempt >= 2
    )
      throw Error("Missing current directed correction permission");
    const permission = JSON.stringify(grant);
    preflight();
    repair(q, t, f, f.feedback, patch, (next) => {
      const live = check("repair");
      if (JSON.stringify(host.correction(id)) !== permission)
        throw Error("Directed correction permission changed");
      checkRepairDecision(q, t, live);
      q.db.prepare("INSERT INTO controls VALUES(?,?)").run(
        "directed-correction:" + next.id,
        JSON.stringify({
          job: id,
          pr: f.pr,
          head: f.head,
          correction: grant.id,
        }),
      );
    });
    return;
  }
  let pr: number;
  if (f.stage === "draft") {
    // Finish read-only preflight before reserving. Once a mutation can
    // have escaped, even an interrupted submission is read-only on retry.
    let reserved = false;
    const api: Endpoint = (path, method, body) => {
      if (method === "POST") {
        host.api.prepareWrite?.();
        identity();
        preflight();
        if (path === "pulls") {
          const head = control(q, headKey);
          if (
            !head ||
            host.api<{ object: { sha: string } }>("git/ref/heads/" + f.branch)
              .object.sha !== head
          )
            throw Error("Directed branch changed before draft creation");
        }
        if (!reserved) {
          q.tx(() => {
            requireClear(q, f.project, f.root, "publishDraft");
            stage(q, check("draft"), "publishing");
          });
          reserved = true;
        } else {
          check("publishing");
          requireClear(q, f.project, f.root, "publishDraft");
        }
      }
      return host.api(path, method, body);
    };
    pr = publish(
      dest,
      change,
      api,
      (head) => {
        q.db.prepare("INSERT INTO controls VALUES(?,?)").run(headKey, head);
      },
      expected,
    ).pr;
  } else {
    if (!control(q, headKey)) throw Error("Unconfirmed branch write");
    if (f.pr) pr = f.pr;
    else {
      const pulls = host.api<Pull[]>(
        "pulls?state=all&head=" +
          encodeURIComponent(publisher.account.login + ":" + f.branch),
      );
      if (pulls.length !== 1) throw Error("Unconfirmed directed draft");
      pr = pulls[0]!.number;
    }
  }
  const head = control(q, headKey)!;
  if (!Number.isSafeInteger(pr) || pr <= 0 || head === f.head)
    throw Error("Invalid directed draft revision");
  const observedBase = permitsDraftReplay(q, t)
    ? host.trustedTip(project)
    : t.base;
  const confirmed = inspectPublished(
    { ...dest, base: observedBase, head, tree, pr },
    host.api,
    dest.head,
    undefined,
    expected,
  );
  if (conflicting(confirmed)) throw Error("Draft conflicts with main");
  checkIssue(confirmed.number);
  const moved = observedBase !== t.base || host.trustedTip(project) !== t.base;
  if (moved && !permitsDraftReplay(q, t)) throw Error("Main advanced");
  q.tx(() => {
    const live = check("publishing");
    if (moved && !permitsDraftReplay(q, t))
      throw Error("Directed replay permission changed");
    if (!live.pr) {
      save(q, "publication:" + f.root, JSON.stringify(copy));
      save(q, "reference:" + f.root, String(reference));
    }
    q.db
      .prepare("UPDATE deliveries SET pr=?,head=?,tree=? WHERE job=?")
      .run(pr, head, tree, id);
    const updated = { ...live, pr, head, tree };
    revision(q, t, updated);
    q.db.prepare("DELETE FROM controls WHERE name=?").run("approved:" + f.root);
    save(q, "directed-revision:" + id, revisionPin(q, t, updated, id, receipt));
    if (moved) {
      stage(q, updated, "refresh");
      q.event(
        id,
        "Draft revision confirmed. Main moved again. Reverify before fresh review.",
      );
    } else stage(q, live, "review", "Draft verified on GitHub");
  });
}
