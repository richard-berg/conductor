import { recordOutcome } from "./outcomes.ts";
import { assignmentRoots } from "./decision-api.ts";
import { decision, type Context } from "./decision.ts";
import { checkIntent } from "./inflight.ts";
import { control, save } from "./delivery.ts";
import { digest } from "./publisher.ts";
import { projectControl, receiptTransaction } from "./project-control.ts";
import { reverifySaved } from "./recovery.ts";
import { imageApprovals, UncertainVerification } from "./reverify-host.ts";
import type { Task } from "./policy.ts";
import type { Queue } from "./state.ts";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { relative } from "node:path";

// Supervisor dependencies only. Installed composition stays disabled until
// legacy writers are isolated. Never accept checks or policy from HTTP.
export type ReverifyHost = {
  context(): Context | undefined;
  inspect(task: Task): Promise<{ commit: string; tree: string; patch: string }>;
  // Refresh trusted base, board approval, competing work and validation inputs.
  validate(task: Task): Promise<void>;
  verify(task: Task, patch: string): Promise<string>;
};

export class Refused extends Error {}
const receiptKey = (id: string) => "reverify-receipt:" + id;
const sourceKey = (key: string) => "reverify-source:" + key;
const hash = (value: unknown) => digest(JSON.stringify(value));

function subject(q: Queue, selector: string, host: ReverifyHost) {
  const context = host.context();
  if (!context?.release || context.paused)
    throw new Refused("Supervisor paused or release unavailable.");
  const roots = assignmentRoots(q, selector);
  if (roots.length !== 1)
    throw new Refused(
      roots.length
        ? "Multiple assignments. Inspect the issue before selecting work."
        : "No current assignment for this issue.",
    );
  const root = roots[0]!;
  if (
    q.db
      .prepare(
        `SELECT 1 FROM controls WHERE name GLOB 'reverify-receipt:*'
     AND json_extract(value,'$.root')=? AND json_extract(value,'$.state')='reconciling'`,
      )
      .get(root)
  )
    throw new Refused("Reconcile interrupted verification before any retry.");
  const view = decision(q, root, context);
  if (!view) throw new Refused("Assignment unavailable. Refresh the issue.");
  const { candidate, target } = view;
  const guard = projectControl(q, target.project, context.release);
  const restriction = view.blockers.find((b) => b.affects.includes("verify"));
  if (restriction) throw new Refused(restriction.resolution);
  if (
    view.restrictions.length ||
    view.needsDecision ||
    view.recovery ||
    view.feedback ||
    view.reviews.length ||
    view.findings.length ||
    view.jobs.length !== 1 ||
    view.pull ||
    view.receipts.length ||
    view.stage !== "held" ||
    !view.failedVerification ||
    !candidate.exported ||
    !guard ||
    q.db
      .prepare(
        "SELECT 1 FROM deliveries WHERE root=? OR job=? UNION SELECT 1 FROM integrations WHERE job=? OR previous=? UNION SELECT 1 FROM revisions WHERE root=? OR job=?",
      )
      .get(root, root, root, root, root, root)
  )
    throw new Refused(
      "Requires a saved first verification failure before review or delivery. Inspect existing holds.",
    );
  const row = q.db
    .prepare("SELECT task,reason FROM jobs WHERE id=?")
    .get(root)!;
  const task: Task = JSON.parse(String(row.task));
  if (
    task.work !== "issue" ||
    !task.issue ||
    task.id !== "board-" + task.project + "-" + task.issue ||
    task.finding ||
    !task.boardDigest ||
    !task.paths.length ||
    task.project === "conductor" ||
    task.lineage ||
    task.generation
  )
    throw new Refused(
      "Requires an original board assignment with a complete export.",
    );
  try {
    checkIntent(q, task);
  } catch {
    throw new Refused(
      "Dispatch scope or permissions changed. Inspect the assignment.",
    );
  }
  const pin = {
    protocol: 1 as const,
    action: "reverify" as const,
    actor: "operator" as const,
    selector,
    root,
    release: context.release,
    revision: view.revision,
    projectControl: guard.id,
    taskDigest: hash(task),
    validation: hash(imageApprovals(q, task)),
    base: candidate.base,
    patch: candidate.exported,
    requirements: target.requirements,
    failure: String(row.reason),
    scope: target.paths,
    delivery: context.delivery,
    restrictions: view.blockers.map((b) => b.id),
    continuation:
      (context.delivery && !view.local && view.risk !== "R4"
        ? "A pass can queue an authorized draft and independent review."
        : "A pass can queue independent review. No draft publication.") +
      (view.human ? " Manual merge remains required." : "") +
      " No edits, repair charge or new permissions.",
  };
  return { task, pin };
}
type Pin = ReturnType<typeof subject>["pin"];
function preview(q: Queue, pin: Pin, commit: string, tree: string) {
  const subjectId = hash([pin, commit, tree]);
  const previous = control(q, "reverify-retry:" + subjectId);
  const id = previous ? hash([subjectId, previous]) : subjectId;
  return {
    ...pin,
    subjectId,
    previous,
    commit,
    tree,
    id,
    selection: [id, commit, tree].join("."),
    url: "/api/v1/requests/" + id,
  };
}
type Receipt = ReturnType<typeof preview> & {
  state:
    | "recorded"
    | "running"
    | "succeeded"
    | "failed"
    | "superseded"
    | "reconciling";
  recorded: number;
  updated: number;
  next: string;
};
function receipt(q: Queue, id: string): Receipt | undefined {
  const raw = control(q, receiptKey(id));
  if (raw) return JSON.parse(raw);
}
function write(
  q: Queue,
  r: ReturnType<typeof preview> & { recorded: number },
  state: Receipt["state"],
  next: string,
) {
  const result: Receipt = { ...r, state, next, updated: Date.now() };
  save(q, receiptKey(r.id), JSON.stringify(result));
  recordOutcome(q.db, r.root, {kind:"request",code:state,link:r.id,candidate:r.patch,
    actor:state==="recorded" ? "operator" : "supervisor",at:result.updated});
  q.event(r.root, "Reverify saved commit · " + r.id + " · " + state);
  return result;
}
function assertSnapshot(
  r: ReturnType<typeof preview>,
  saved: Awaited<ReturnType<ReverifyHost["inspect"]>>,
) {
  if (
    !saved.patch ||
    digest(saved.patch) !== r.patch ||
    saved.commit !== r.commit ||
    saved.tree !== r.tree ||
    ![saved.commit, saved.tree].every((v) => /^[a-f0-9]{40}$/.test(v))
  )
    throw new Refused("Saved commit changed. Inspect the export.");
}

export function reverifyRequests(q: Queue, host: ReverifyHost) {
  // Restrict this composition to the #38 disposable fixture. A checkout,
  // release, or copied client cannot select an installed database here.
  const path = q.db.location();
  if (
    !path ||
    !/^conductor-scenario-[\w-]+[\\/]queue\.sqlite$/.test(
      relative(realpathSync(tmpdir()), realpathSync(path)),
    )
  )
    throw Error("Expected a disposable supervisor queue");
  const current = (r: Receipt) => {
    const { task, pin } = subject(q, r.selector, host);
    if (preview(q, pin, r.commit, r.tree).id !== r.id)
      throw new Refused("Selection changed. Inspect the assignment.");
    return task;
  };
  function reconcile(r: Receipt) {
    if (receipt(q, r.id)?.state === "running")
      write(
        q,
        r,
        "reconciling",
        "Interrupted verification. Inspect the reservation before any retry.",
      );
  }
  async function resolve(r: Receipt) {
    let running: string | undefined;
    let uncertain = false;
    try {
      const task = current(r);
      assertSnapshot(r, await host.inspect(task));
      current(r);
      await host.validate(task);
      // Compare the same verifying observation before and after slow work.
      const observation = () => {
        const context = host.context();
        if (
          !context ||
          context.release !== r.release ||
          context.paused ||
          context.delivery !== r.delivery ||
          hash(imageApprovals(q, task)) !== r.validation ||
          q.db.prepare("SELECT task FROM jobs WHERE id=?").get(r.root)?.task !==
            JSON.stringify(task) ||
          projectControl(q, task.project, r.release)?.id !== r.projectControl ||
          assignmentRoots(q, r.selector).join() !== r.root
        )
          throw new Refused("Assignment or supervisor changed.");
        checkIntent(q, task);
        const view = decision(q, r.root, context);
        if (
          !view ||
          view.stage !== "verifying" ||
          view.candidate.exported !== r.patch
        )
          throw new Refused("Verification reservation changed.");
        return view.revision;
      };
      const assertReserved = () => {
        if (receipt(q, r.id)?.state !== "running" || running !== observation())
          throw new Refused("Decision changed during verification.");
      };
      await reverifySaved(
        q,
        r.root,
        () => r.delivery,
        async (_, t) => {
          const saved = await host.inspect(t);
          assertSnapshot(r, saved);
          assertReserved();
          // #24 rehydrates the reserved task. Consume the original validation
          // only for the identical task and the same running receipt.
          if (hash(t) !== r.taskDigest || hash(task) !== r.taskDigest)
            throw new Refused("Reserved task changed.");
          const verified = await host
            .verify(task, saved.patch)
            .catch((error) => {
              uncertain = error instanceof UncertainVerification;
              throw error;
            });
          if (verified !== saved.patch)
            throw new Refused("Verifier returned different bytes.");
          assertReserved();
          await host.validate(t);
          assertSnapshot(r, await host.inspect(t));
          return verified;
        },
        {
          reserve() {
            if (receipt(q, r.id)?.state !== "recorded")
              throw new Refused("Already reserved.");
            current(r);
          },
          reserved() {
            running = observation();
            write(q, r, "running", "Verifying the saved commit.");
          },
          settle(passed) {
            if (receipt(q, r.id)?.state !== "running")
              throw new Refused("Lost request reservation.");
            if (uncertain) return reconcile(r);
            if (control(q, "superseded:" + r.root)) {
              if (passed) throw new Refused("Assignment superseded.");
              write(q, r, "superseded", "Inspect the successor assignment.");
              return;
            }
            if (passed && (!running || running !== observation()))
              throw new Refused("Decision changed during verification.");
            write(
              q,
              r,
              passed ? "succeeded" : "failed",
              passed
                ? "Verification passed. Inspect review and remaining delivery gates."
                : "Inspect verification evidence and remaining holds.",
            );
          },
        },
      );
    } catch (error) {
      q.tx(() => {
        // A replaced task or lost completion transaction can prevent #24
        // from settling. Only the resolver that reserved may fence it here.
        if (running) reconcile(r);
        if (receipt(q, r.id)?.state === "recorded") {
          // "recorded" proves no reservation committed. Even a refusal can be
          // transient. Advance only the next eligible preview, preserving the
          // original selection and receipt for replays.
          save(q, "reverify-retry:" + r.subjectId, r.id);
          write(
            q,
            r,
            error instanceof Refused ? "superseded" : "failed",
            error instanceof Refused
              ? error.message
              : "Preflight or reservation failed. Check evidence and capacity, then inspect the saved commit for a fresh choice.",
          );
        }
      });
    }
  }
  function schedule(r: Receipt) {
    setImmediate(
      () =>
        void resolve(r).catch(() => {
          // A storage failure leaves the last durable state for reconciliation.
        }),
    );
  }
  return {
    resume() {
      for (const row of q.db
        .prepare(
          "SELECT value FROM controls WHERE name GLOB 'reverify-receipt:*' AND json_extract(value,'$.state') IN ('recorded','running')",
        )
        .all()) {
        const r: Receipt = JSON.parse(String(row.value));
        if (r.state === "recorded") schedule(r);
        else q.tx(() => reconcile(r));
      }
    },
    lookup(key: string) {
      const source = control(q, sourceKey(key));
      return receipt(q, source ? JSON.parse(source).id : key);
    },
    async preview(selector: string) {
      const { task, pin } = subject(q, selector, host);
      const saved = await host.inspect(task);
      const offer = preview(q, pin, saved.commit, saved.tree);
      assertSnapshot(offer, saved);
      return receipt(q, offer.id) ?? offer;
    },
    submit(selector: string, selection: string, key: string, source: string) {
      const ingress = Date.now();
      const [id, commit, tree] = selection.split(".") as [
        string,
        string,
        string,
      ];
      const result = receiptTransaction(q, () => {
        const link = control(q, sourceKey(key));
        const prior = link && JSON.parse(link);
        const existing = receipt(q, id);
        if (prior && (prior.id !== id || prior.source !== source || !existing))
          throw new Refused("Retry key conflicts with a different request.");
        if (
          existing &&
          (existing.selector !== selector || existing.selection !== selection)
        )
          throw new Refused("Selection conflicts with a recorded request.");
        if (!prior)
          save(
            q,
            sourceKey(key),
            JSON.stringify({ id, source, recorded: Date.now() }),
          );
        if (existing) {
          recordOutcome(q.db,existing.root,{kind:"request",code:"duplicate",link:id,candidate:existing.patch});
          return { receipt: existing, fresh: false };
        }
        const { pin } = subject(q, selector, host);
        const offer = preview(q, pin, commit, tree);
        if (offer.id !== id)
          throw new Refused("Selection changed. Refresh before acting.");
        recordOutcome(q.db,offer.root,{kind:"request",code:"received",link:id,started:ingress,candidate:offer.patch});
        const recorded = Date.now();
        const next =
          "Supervisor will check the saved commit and current approval. No work queued.";
        return {
          receipt: write(q, { ...offer, recorded }, "recorded", next),
          fresh: true,
        };
      });
      if (result.fresh) schedule(result.receipt);
      return result.receipt;
    },
  };
}
