import { recordOutcome } from "./outcomes.ts";
import { assignmentRoots } from "./decision-api.ts";
import { decision, type Context, type DecisionView } from "./decision.ts";
import { control, eligible, flow, save } from "./delivery.ts";
import { requireInspection } from "./assignment-gates.ts";
import { receiptTransaction } from "./project-control.ts";
import { digest } from "./publisher.ts";
import { history } from "./review-history.ts";
import { directedBuild, pilotKey } from "./pilot-scope.ts";
import type { Queue } from "./state.ts";
import type { Task } from "./policy.ts";

export class AssignmentRefused extends Error {}
export const hash = (data: unknown) => digest(JSON.stringify(data));
export const pendingKey = (root: string) => "assignment-pending:" + root;
const receiptKey = (id: string) => "assignment-receipt:" + id;
const sourceKey = (key: string) => "assignment-source:" + key;
const latest = (root: string) => "assignment-latest:" + root;
const pauseKey = (root: string) => "assignment-pause:" + root;
export const keyPattern = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
export const actions = {
  pause: "Pause remaining work. An active turn or submitted write may finish.",
  resume:
    "Lift this assignment pause only. Preserve budget, saved instructions and all other holds.",
  unfreeze:
    "Release only the recorded GitHub hold on this PR head. Existing work may continue under its existing permissions and other holds.",
  cancel:
    "End remaining work. Keep history, saved edits and any PR. Reconcile submitted writes separately.",
  changes:
    "Request changes within the approved scope and ordinary budget. Repeat authorized verification and independent review.",
  extra:
    "Allow one more repair to this candidate for these findings. No new verification, publication, merge or release permission.",
  approve:
    "Approve readiness for this reviewed draft only. Start CI under existing permissions. Keep merge and feedback gates.",
  retry:
    "Retry recovery of this owned PR. Continue under existing delivery permissions after fresh checks.",
  inspect:
    "Release Stop for my review on this candidate only. Preserve separate approvals and delivery limits.",
};
type Action = keyof typeof actions;
export type Intent = {
  root: string;
  selection: string;
  action: Action;
  feedback: string;
  stop: boolean;
};
type Receipt = Intent & {
  protocol: 1;
  id: string;
  actor: "operator";
  selector: string;
  release: string;
  at: number;
  target: DecisionView["target"];
  candidate: DecisionView["candidate"];
  revision: string;
  spent: number;
  binding: string;
  effects: string;
  inspection: boolean;
  state: "recorded" | "waiting" | "applied" | "rejected" | "cancelled";
  next: string;
  updated: number;
  runningWriter: boolean;
};
export function stored(q: Queue, id: string): Receipt | undefined {
  const raw = control(q, receiptKey(id));
  if (raw) return JSON.parse(raw);
}
export function lookupAssignment(q: Queue, key: string) {
  const id = keyPattern.test(key)
    ? JSON.parse(control(q, sourceKey(key)) ?? "null")?.id
    : key;
  if (!id) return;
  const receipt = stored(q, id);
  if (!receipt) return;
  const paused = !!control(q, pauseKey(receipt.root));
  const pending =
    receipt.state !== "rejected" && control(q, pendingKey(receipt.root)) === id;
  return {
    ...receipt,
    state: paused && pending ? "paused" : receipt.state,
    next:
      paused && pending
        ? "Resume this assignment to continue the saved request."
        : receipt.next,
  };
}
export function transition(
  q: Queue,
  r: Receipt,
  state: Receipt["state"],
  next: string,
) {
  if (r.state === state && r.next === next) return;
  save(
    q,
    receiptKey(r.id),
    JSON.stringify({ ...r, state, next, updated: Date.now() }),
  );
  q.event(
    r.target.attempt,
    "Local request " + r.id + " · " + r.action + " · " + state + " · " + next,
  );
}
export function buildTask(q: Queue, v: DecisionView): Task {
  return JSON.parse(
    String(
      q.db.prepare("SELECT task FROM jobs WHERE id=?").get(v.target.attempt)
        ?.task,
    ),
  );
}
export function assignmentBinding(q: Queue, v: DecisionView, t: Task) {
  const { root, attempt } = v.target;
  const d = flow(q, t);
  const rounds = history(q, root);
  const saved = control(q, "export:" + attempt);
  const records = q.db
    .prepare(
      "SELECT p.*,c.value FROM panel_results p LEFT JOIN controls c ON c.name='review-input:'||p.job WHERE p.subject=? ORDER BY p.role",
    )
    .all(attempt);
  const draft = control(q, "draft:" + root);
  return {
    draft,
    rounds,
    records,
    saved,
    binding: hash([
      v.target,
      v.policy,
      v.candidate,
      v.repairs,
      t,
      d,
      draft,
      rounds,
      records,
      saved,
      control(q, "intent:" + attempt),
      t.brief && control(q, pilotKey(t.brief.issue, t)),
      control(q, "extra-repair:" + root),
      control(q, "grant:" + attempt),
      control(q, "recovery:" + attempt),
      control(q, "inspection:" + root),
      control(q, "inspected:" + root),
      control(q, "approved:" + root),
      v.history,
      v.feedback,
      v.human,
      v.local,
      q.db
        .prepare(
          "SELECT kind,id,hash,outcome FROM discussion WHERE root=? ORDER BY rowid",
        )
        .all(root),
    ]),
  };
}
export function writing(v: DecisionView) {
  return v.active.some(
    (j) =>
      j.kind === "build" && ["running", "verifying"].includes(String(j.status)),
  );
}
export function uncertain(v: DecisionView) {
  return v.blockers.some((b) => b.id === "reconcile");
}
export function canEdit(v: DecisionView, extra = false) {
  return (
    !v.retired &&
    !v.recovery &&
    !v.blockers.some(
      (b) =>
        b.affects.includes("edit") &&
        ![
          "in-flight",
          "assignment-pending",
          ...(extra ? ["budget"] : []),
        ].includes(b.id),
    )
  );
}
export function readiness(q: Queue, v: DecisionView) {
  return (
    v.stage === "held" &&
    v.candidate.recorded &&
    !v.unresolvedFindings &&
    v.jobs.some((j) => j.kind === "build" && j.status === "ready") &&
    v.jobs.some((j) => j.kind === "review" && j.status === "ready") &&
    !!q.db
      .prepare(
        "SELECT 1 FROM events WHERE job=? AND time>=? AND detail LIKE 'Review passed. Waiting for operator approval%'",
      )
      .get(v.target.attempt, Number(v.updated))
  );
}

function staleCorrection(q: Queue, root: string, release: string) {
  const id = control(q, pendingKey(root));
  const r = id ? stored(q, id) : undefined;
  return r &&
    r.root === root &&
    r.id === id &&
    r.action === "changes" &&
    (r.state === "rejected" ||
      ((r.state === "recorded" || r.state === "waiting") &&
        r.release !== release))
    ? r
    : undefined;
}

function offers(
  q: Queue,
  v: DecisionView,
  t: Task,
  draft: string | undefined,
  replace: boolean,
) {
  const list: Action[] = [];
  const { root, attempt, pr } = v.target;
  if (v.ended || v.restrictions.includes("diagnostic")) return list;
  const paused = control(q, pauseKey(root));
  if (paused)
    return (uncertain(v) ? ["cancel"] : ["resume", "cancel"]) as Action[];
  list.push("pause", "cancel");
  const d = flow(q, t);
  if (
    !uncertain(v) &&
    !v.retired &&
    d?.pr &&
    d.head &&
    d.head === v.candidate.head &&
    d.root === root &&
    control(q, "freeze:" + root) === d.head &&
    !control(q, "ambiguous-notice:" + root) &&
    v.receipts.findLast(
      (r) =>
        r.head === d.head &&
        (r.outcome === "paused" || r.outcome === "resumed"),
    )?.outcome === "paused"
  )
    list.push("unfreeze");
  if (
    uncertain(v) ||
    (!replace && control(q, pendingKey(root))) ||
    v.context.paused ||
    !v.context.delivery ||
    directedBuild(t) ||
    v.restrictions.some(
      (r) =>
        !["inspection", "ci-stop"].includes(r) &&
        !(replace && r === "assignment-pending"),
    ) ||
    v.recovery ||
    v.failedVerification ||
    v.needsDecision ||
    v.imageWait ||
    v.jobs.some((j) => j.specialist && j.status === "held") ||
    control(q, "ambiguous-notice:" + root) ||
    control(q, "extension:" + attempt) ||
    control(q, "restore:" + attempt) ||
    v.pull?.state === "closed" ||
    v.pull?.state === "merged"
  )
    return list;
  const owned = !!(
    pr &&
    d &&
    eligible(q, t, d) &&
    v.candidate.recorded &&
    ["yes", "no"].includes(draft ?? "")
  );
  const idle = ["held", "local"].includes(v.stage) && !v.active.length;
  const complete = !!(
    d?.digest &&
    d.digest === v.candidate.patch &&
    (owned || (!pr && v.candidate.exported === d.digest))
  );
  if (
    canEdit(v) &&
    v.repairs.spent < 2 &&
    !control(q, "grant:" + attempt) &&
    ((complete &&
      (idle ||
        ["ci", "publish", "draft", "review", "repair"].includes(v.stage))) ||
      (!pr &&
        v.active.some(
          (j) =>
            j.kind === "build" &&
            ["queued", "running", "verifying"].includes(String(j.status)),
        )))
  )
    list.unshift("changes");
  if (replace || !idle || !complete || !d || !canEdit(v, true)) return list;
  const stop = v.restrictions.includes("inspection");
  if (
    stop &&
    v.jobs.some((j) => j.kind === "review" && j.status === "ready") &&
    !v.unresolvedFindings
  )
    list.push("inspect");
  if (
    owned &&
    draft === "yes" &&
    readiness(q, v) &&
    !v.blockers.some(
      (b) =>
        b.affects.includes("ready") &&
        !["inspection", "approval"].includes(b.id),
    )
  )
    list.unshift("approve");
  if (
    owned &&
    v.stage === "held" &&
    !stop &&
    !v.unresolvedFindings &&
    !control(q, "requested-repair:" + attempt) &&
    !control(q, "grant:" + attempt) &&
    (draft === "yes" ||
      v.jobs.some((j) => j.kind === "review" && j.status === "ready")) &&
    !readiness(q, v)
  )
    list.unshift("retry");
  if (
    v.stage === "held" &&
    d.attempt >= 2 &&
    d.attempt < v.repairs.ceiling &&
    !control(q, "extra-repair:" + root) &&
    !control(q, "grant:" + attempt) &&
    !control(q, "recovery:" + attempt) &&
    ((owned &&
      v.unresolvedFindings &&
      !!(
        d.feedback?.trim() || v.findings.some((f) => f.decision === "repair")
      )) ||
      (!pr &&
        t.project === "conductor" &&
        t.brief &&
        d.attempt === 2 &&
        v.reviews.at(-1)?.reason === "confirmed budget limit" &&
        v.reviews.at(-1)?.phase === "adjudication"))
  )
    list.unshift("extra");
  return list;
}

function preview(q: Queue, v: DecisionView, release: string) {
  const t = buildTask(q, v);
  const { root, attempt } = v.target;
  const { binding, draft, rounds, records, saved } = assignmentBinding(q, v, t);
  const prior = control(q, latest(root));
  const pending = control(q, pendingKey(root));
  const inspection = v.restrictions.includes("inspection");
  const snapshot = saved && v.candidate.exported ? JSON.parse(saved) : null;
  const replace = !!staleCorrection(q, root, release);
  const options = offers(q, v, t, draft, replace).map((action) => {
    let effect = actions[action];
    if (replace && action === "changes")
      effect =
        "Replace the stale correction with these instructions. The prior result stays blocked. " +
        effect;
    if (["changes", "extra", "retry"].includes(action)) {
      if (v.target.pr)
        effect +=
          draft === "yes"
            ? " May update this draft after refreshing the base."
            : action === "retry"
              ? " Recheck CI or convert to draft for a stale base."
              : " Convert to draft before editing.";
      effect += v.local
        ? " Private work stays private."
        : " Existing draft, readiness and integration permissions still apply.";
      if (inspection) effect += " Stop for my review remains required.";
    }
    if (action === "approve" && inspection)
      effect += " Release Stop for my review for these bytes.";
    return { action, effect };
  });
  return {
    root,
    objective: t.objective,
    decision: v,
    draft,
    inspection,
    commit: snapshot?.commit ?? null,
    tree: snapshot?.tree ?? v.candidate.tree,
    findings: rounds
      .filter((r) => r.pin.job === attempt)
      .flatMap((r) => r.inputs.flatMap((i) => i.findings)),
    reports: records
      .filter((r) => r.decision === "repair")
      .map((r) => String(r.report).slice(0, 2000)),
    options,
    selection: hash([release, v.revision, binding, prior, pending, options]),
    receipts: [...new Set([pending, prior])]
      .filter((id) => id)
      .map((id) => lookupAssignment(q, id!)),
  };
}

export function assignmentPreview(
  q: Queue,
  selector: string,
  context: Context,
) {
  q.db.exec("BEGIN");
  try {
    const roots = assignmentRoots(q, selector);
    if (!roots.length)
      throw new AssignmentRefused(
        "No assignment found. Check the source link.",
      );
    const choices = roots.map((root) => {
      const v = decision(q, root, context);
      if (!v)
        throw new AssignmentRefused(
          "Assignment unavailable. Inspect its history.",
        );
      return preview(q, v, context.release);
    });
    return { protocol: 1, selector, release: context.release, choices };
  } finally {
    q.db.exec("ROLLBACK");
  }
}

function validate(input: Intent, key: string, source: string) {
  if (
    !input ||
    typeof input !== "object" ||
    Object.keys(input).sort().join(",") !==
      "action,feedback,root,selection,stop" ||
    typeof input.root !== "string" ||
    !/^[-a-z0-9]{1,80}$/.test(input.root) ||
    typeof input.selection !== "string" ||
    !/^[a-f0-9]{64}$/.test(input.selection) ||
    typeof input.action !== "string" ||
    !Object.hasOwn(actions, input.action) ||
    typeof input.stop !== "boolean" ||
    typeof input.feedback !== "string" ||
    (input.action === "changes"
      ? !input.feedback.trim() ||
        input.feedback.length > 3000 ||
        /[\x00-\x08\x0b-\x1f\x7f]/.test(input.feedback)
      : input.feedback !== "" || input.stop) ||
    !keyPattern.test(key) ||
    !["dashboard", "cli"].includes(source)
  )
    throw new AssignmentRefused(
      "Invalid request. Select an offered action and supply correction text only for Request changes.",
    );
}

export function submitAssignment(
  q: Queue,
  selector: string,
  input: Intent,
  key: string,
  source: string,
  current: () => Context,
) {
  validate(input, key, source);
  const { root, selection, action, feedback, stop } = input;
  const id = hash([1, root, selection, action, feedback, stop]);
  return receiptTransaction(q, () => {
    const context = current();
    const alias = control(q, sourceKey(key));
    if (alias) {
      const prior = JSON.parse(alias);
      if (
        prior.id !== id ||
        prior.selector !== selector ||
        prior.source !== source
      )
        throw new AssignmentRefused(
          "Request key already used for a different selection.",
        );
      return lookupAssignment(q, id)!;
    }
    if (!assignmentRoots(q, selector).includes(root))
      throw new AssignmentRefused("Assignment link changed.");
    const previous = stored(q, id);
    const at = Date.now();
    q.db
      .prepare("INSERT INTO controls VALUES(?,?)")
      .run(sourceKey(key), JSON.stringify({ id, source, selector, at }));
    if (previous) return lookupAssignment(q, id)!;
    const v = decision(q, root, context);
    if (!v) throw new AssignmentRefused("Unknown assignment.");
    const offer = preview(q, v, context.release);
    const choice = offer.options.find((o) => o.action === action);
    if (!choice || selection !== offer.selection)
      throw new AssignmentRefused(
        "Assignment or permissions changed. Refresh before acting.",
      );
    const { binding } = assignmentBinding(q, v, buildTask(q, v));
    const record: Receipt = {
      protocol: 1,
      id,
      actor: "operator",
      selector,
      root,
      selection,
      action,
      feedback,
      stop,
      release: context.release,
      at,
      updated: at,
      target: v.target,
      candidate: v.candidate,
      spent: v.repairs.spent,
      binding,
      revision: v.revision,
      effects: choice.effect,
      inspection: stop || offer.inspection,
      runningWriter: writing(v),
      state: "recorded",
      next: "Supervisor will recheck the assignment. No new worker reserved.",
    };
    const immediate = ["pause", "resume", "cancel", "unfreeze"].includes(
      action,
    );
    if (action === "pause") save(q, pauseKey(root), id);
    else if (action === "resume")
      q.db.prepare("DELETE FROM controls WHERE name=?").run(pauseKey(root));
    else if (action === "unfreeze") {
      if (
        !v.candidate.head ||
        !q.db
          .prepare("DELETE FROM controls WHERE name=? AND value=?")
          .run("freeze:" + root, v.candidate.head).changes
      )
        throw new AssignmentRefused(
          "GitHub hold changed. Inspect the revision.",
        );
    } else if (action === "cancel") {
      save(q, "assignment-cancel:" + root, id);
      const pending = control(q, pendingKey(root));
      if (pending) {
        const prior = stored(q, pending)!;
        if (prior.state !== "rejected")
          transition(q, prior, "cancelled", "Cancelled before dispatch.");
        q.db.prepare("DELETE FROM controls WHERE name=?").run(pendingKey(root));
      }
    } else {
      // Exchange the fence inside the receipt transaction. The old candidate
      // must never become dispatchable between correction requests.
      if (control(q, pendingKey(root))) {
        const prior = staleCorrection(q, root, context.release);
        if (action !== "changes" || !prior)
          throw new AssignmentRefused(
            "Pending request changed. Refresh the assignment.",
          );
        if (prior.state !== "rejected")
          transition(
            q,
            prior,
            "rejected",
            "Release changed. Superseded by correction " + id + ".",
          );
      }
      save(q, pendingKey(root), id);
      if (stop) requireInspection(q, root, id);
      record.binding = assignmentBinding(q, v, buildTask(q, v)).binding;
    }
    if (immediate) {
      record.state = "applied";
      record.next =
        choice.effect +
        (uncertain(v)
          ? " Reconcile the pending write before assuming its outcome."
          : "");
    }
    save(q, latest(root), id);
    save(q, receiptKey(id), JSON.stringify(record));
    // Only a new receipt can reach this point. Replays and rollbacks do
    // not contribute an intervention or alter recovery attribution.
    recordOutcome(q.db, v.target.attempt, {
      kind: "request",
      code: "recorded",
      actor: "operator",
      link: "assignment:" + id,
    });
    q.event(
      v.target.attempt,
      "Local operator · " +
        source +
        " · " +
        action +
        " · " +
        id +
        " · " +
        record.state,
    );
    return lookupAssignment(q, id)!;
  });
}
