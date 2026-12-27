import { requireClear } from "./denials.ts";
import { isDeepStrictEqual } from "node:util";
import { snapshots } from "./candidates.ts";
import { directedPanel } from "./directed-repair.ts";
import { activity, untracked } from "./discussion.ts";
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
  pilotProject as project,
} from "./pilot-scope.ts";
import { checkTask, localOnly, type Task } from "./policy.ts";
import type { reviewContext } from "./projects.ts";
import { publication, type Publication } from "./publication.ts";
import {
  conflicting,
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
  if (
    !f.pr ||
    !f.head ||
    !f.tree ||
    dest.draft !== draft ||
    dest.legacyOwner ||
    dest.issue ||
    dest.reference !== t.brief!.issue ||
    JSON.stringify(dest.copy) !== JSON.stringify(publication(receipt.copy)) ||
    control(q, "directed-head:" + job) !== f.head ||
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

// Inside the verification completion transaction, before any specialist can
// claim work. A private assignment cannot acquire a draft during repair.
export function registerDirectedReview(
  q: Queue,
  t: Task,
  patch: string,
  receipt?: DraftReceipt,
) {
  const before = flow(q, t);
  const parent = control(q, "pilot-repair-parent:" + t.id);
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
  if (before) {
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
  if (!f || !["draft", "publishing", "repair"].includes(f.stage)) return;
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
        .get(id, String(row.task), expected === "repair" ? "held" : "review") ||
      q.db.prepare("SELECT 1 FROM integrations WHERE job=?").get(id)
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
    checkPilot(q, t, parent);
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
      if (parent) checkRevision(q, t, live, parent, receipt);
      else if (
        live.root !== id ||
        live.attempt ||
        live.pr ||
        live.head ||
        live.tree ||
        q.db.prepare("SELECT 1 FROM revisions WHERE root=?").get(id)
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
  const { commit, tree, patch } = snapshots(t, false, host.repo).inspect();
  if (
    commit !== receipt.commit ||
    tree !== receipt.tree ||
    digest(patch) !== receipt.patch
  )
    throw Error("Saved candidate changed");
  const change = validatePatch(t, patch, host.reviewContext, host.repo);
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
      if (untracked(q, dest, activity(p, api, true)).length)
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
  const headKey = "directed-head:" + id;
  let pr: number;
  if (f.stage === "draft") {
    // Finish read-only preflight before reserving. Once a mutation can
    // have escaped, even an interrupted submission is read-only on retry.
    let reserved = false;
    const api: Endpoint = (path, method, body) => {
      if (method === "POST") {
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
  const confirmed = inspectPublished(
    { ...dest, head, tree, pr },
    host.api,
    f.head,
    undefined,
    expected,
  );
  if (conflicting(confirmed)) throw Error("Draft conflicts with main");
  checkIssue(confirmed.number);
  checkTip();
  q.tx(() => {
    const live = check("publishing");
    if (!live.pr) {
      save(q, "publication:" + f.root, JSON.stringify(copy));
      save(q, "reference:" + f.root, String(reference));
    }
    q.db
      .prepare("UPDATE deliveries SET pr=?,head=?,tree=? WHERE job=?")
      .run(pr, head, tree, id);
    const updated = { ...live, pr, head, tree };
    revision(q, t, updated);
    save(q, "directed-revision:" + id, revisionPin(q, t, updated, id, receipt));
    stage(q, live, "review", "Draft verified on GitHub");
  });
}
