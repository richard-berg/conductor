import { snapshots } from "./candidates.ts";
import {
  ciBlocks,
  control,
  flow,
  registerBuildReview,
  revision,
  save,
  stage,
  target,
  validatePatch,
} from "./delivery.ts";
import { author, operator, type publisherApp } from "./identity.ts";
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
import { spec } from "./registry.ts";
import { risk } from "./risk.ts";
import type { Queue } from "./state.ts";

// Supervisor input only. A future receipt resolver supplies the same current,
// authenticated decision at registration and dispatch. Never read worker copy,
// task flags, a Reverify success or a legacy pilot grant as this permission.
export type DraftReceipt = {
  id: string;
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

// No live composition. Only the disposable supervisor supplies these I/O ports.
export type DraftHost = {
  // Local lookup only, including inside the write reservation. Return no
  // permission if delivery is disabled or the operator decision is stale.
  current(job: string): DraftReceipt | undefined;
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

// Inside the verification completion transaction, before any specialist can
// claim work. Only the first implementation can take this continuation.
export function registerDirectedReview(
  q: Queue,
  t: Task,
  patch: string,
  receipt?: DraftReceipt,
) {
  if (
    !q.db.isTransaction ||
    t.project !== project ||
    t.kind !== "build" ||
    !t.brief ||
    flow(q, t)
  )
    throw Error("Expected first directed verification");
  checkPilot(q, t);
  registerBuildReview(q, t, patch, false);
  if (!receipt) return;
  const f = flow(q, t)!;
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
  if (!f || (f.stage !== "draft" && f.stage !== "publishing")) return;
  const receipt = host.current(id);
  if (!receipt || binding !== pin(receipt, f.branch))
    throw Error("Draft permission changed");
  const copy = publication(receipt.copy);
  const reference = t.brief!.issue;
  const check = (expected: "draft" | "publishing") => {
    const live = flow(q, t);
    const current = host.current(id);
    if (
      !live ||
      live.stage !== expected ||
      live.root !== id ||
      live.job !== id ||
      live.project !== project ||
      live.branch !== f.branch ||
      live.attempt ||
      live.head ||
      live.pr ||
      live.tree ||
      live.digest !== receipt.patch ||
      !current ||
      pin(current, live.branch) !== binding ||
      control(q, key(id)) !== binding ||
      !q.db
        .prepare("SELECT 1 FROM jobs WHERE id=? AND task=? AND status='review'")
        .get(id, String(row.task)) ||
      q.db.prepare("SELECT 1 FROM revisions WHERE root=?").get(id) ||
      q.db.prepare("SELECT 1 FROM integrations WHERE job=?").get(id)
    )
      throw Error("Directed draft reservation changed");
    const restricted = recoveryRestrictions(q.db, project, id, id);
    if (restricted.length)
      throw Error("Draft restricted by " + restricted.join(", "));
    if (q.paused(project)) throw Error("Project paused");
    if (ciBlocks(q).some((b) => b.project === project))
      throw Error("Project CI blocked");
    if (
      !spec(project).automaticDelivery ||
      localOnly(t) ||
      risk(t) === "R4" ||
      control(q, "local:" + id) !== undefined
    )
      throw Error("Local-only assignment");
    checkPilot(q, t);
    checkExportPin(q, t, t.base);
    checkIntent(q, t);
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
  const app = host.publisherApp();
  if (!app || host.api<{ id: number }>("user").id !== operator)
    throw Error("GitHub identity mismatch");
  host.guards(project);
  const dest = { ...target(q, t, f), copy, reference, draft: true };
  const checkIssue = (confirmed?: Pull) => {
    const issue = host.detail(project, reference);
    const fresh = assignment(issue, t.base, !!t.brief!.tables);
    if (fresh.id !== id || fresh.brief!.hash !== receipt.requirements)
      throw Error("Directed issue changed");
    const others = host
      .openPulls(project)
      .filter(
        (p) =>
          !confirmed ||
          p.number !== confirmed.number ||
          p.headRefName !== confirmed.head.ref,
      );
    if (dest.issue || pullConflict(issue, others))
      throw Error("Competing issue link or PR");
    if (host.trustedTip(project) !== t.base) throw Error("Main advanced");
  };
  const headKey = "directed-head:" + id;
  let pr: number;
  if (f.stage === "draft") {
    checkIssue();
    q.tx(() => stage(q, check("draft"), "publishing"));
    const api: Endpoint = (path, method, body) => {
      check("publishing");
      return host.api(path, method, body);
    };
    pr = publish(dest, change, api, (head) => {
      q.db.prepare("INSERT INTO controls VALUES(?,?)").run(headKey, head);
    }).pr;
  } else {
    // A lost ref or commit response cannot prove ownership. Never adopt a
    // matching tree or repeat any part of an uncertain submission.
    if (!control(q, headKey)) throw Error("Unconfirmed branch write");
    const pulls = host.api<Pull[]>(
      "pulls?state=all&head=" + encodeURIComponent("richard-berg:" + f.branch),
    );
    if (pulls.length !== 1) throw Error("Unconfirmed directed draft");
    pr = pulls[0]!.number;
  }
  const head = control(q, headKey)!;
  if (!Number.isSafeInteger(pr) || pr <= 0) throw Error("Invalid draft number");
  const confirmed = inspectPublished(
    { ...dest, head, tree, pr },
    host.api,
    null,
    undefined,
    author(app),
  );
  if (conflicting(confirmed)) throw Error("Draft conflicts with main");
  checkIssue(confirmed);
  q.tx(() => {
    const live = check("publishing");
    save(q, "publication:" + id, JSON.stringify(copy));
    save(q, "reference:" + id, String(reference));
    q.db
      .prepare("UPDATE deliveries SET pr=?,head=?,tree=? WHERE job=?")
      .run(pr, head, tree, id);
    revision(q, t, { ...live, pr, head, tree });
    stage(q, live, "review", "Draft verified on GitHub");
  });
}
