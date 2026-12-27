import { recordOutcome } from "./outcomes.ts";
import { assignmentRoots } from "./decision-api.ts";
import { decision, type Context } from "./decision.ts";
import { checkIntent } from "./inflight.ts";
import { control, enabled, save } from "./delivery.ts";
import { digest } from "./publisher.ts";
import { projectControl, receiptTransaction } from "./project-control.ts";
import { reverifySaved } from "./recovery.ts";
import {
  imageApprovals,
  reverifyHost,
  UncertainVerification,
  CheckFailed,
} from "./reverify-host.ts";
import { cutoff, type Task } from "./policy.ts";
import { data, installed, selectedRelease, admitWriter } from "./writer.ts";
import { stopFile } from "./host.ts";
import type { Queue } from "./state.ts";
import { existsSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

// Supervisor dependencies only. Never accept checks or policy from HTTP.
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

function priorWork(q: Queue, root: string) {
  return q.db
    .prepare(
      `SELECT 1 FROM deliveries WHERE root=$id OR job=$id
    UNION ALL SELECT 1 FROM integrations WHERE job=$id OR previous=$id
    UNION ALL SELECT 1 FROM revisions WHERE root=$id OR job=$id
    UNION ALL SELECT 1 FROM discussion WHERE root=$id
    UNION ALL SELECT 1 FROM controls WHERE name IN
      ('extra-repair:'||$id,'grant:'||$id,'approved:'||$id,'draft:'||$id,
       'publication:'||$id,'safe-ci:'||$id,'routine:'||$id)
    LIMIT 1`,
    )
    .get({ $id: root });
}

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
  if (restriction?.id === "candidate")
    throw new Refused(
      "No complete saved candidate. A report or file list alone cannot be reverified. Inspect recovery options.",
    );
  if (restriction) throw new Refused(restriction.resolution);
  if (control(q, "interrupted:" + root) !== undefined)
    throw new Refused("Inspect interrupted execution before any retry.");
  if (
    view.restrictions.length ||
    view.needsDecision ||
    view.recovery ||
    view.feedback ||
    view.reviews.length ||
    view.followUps ||
    view.findings.length ||
    view.jobs.length !== 1 ||
    view.pull ||
    view.receipts.length ||
    view.stage !== "held" ||
    !view.failedVerification ||
    !candidate.exported ||
    !guard ||
    priorWork(q, root)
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
    task.regression ||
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
  const draft = context.delivery && !view.local && view.risk !== "R4";
  const pin = {
    protocol: 1 as const,
    action: "reverify" as const,
    actor: "operator" as const,
    selector,
    repository: target.repository,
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
    draft,
    restrictions: view.blockers.map((b) => b.id),
    continuation:
      (draft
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
  recordOutcome(q.db, r.root, {
    kind: "request",
    code: state,
    link: r.id,
    candidate: r.patch,
    actor: state === "recorded" ? "operator" : "supervisor",
    at: result.updated,
  });
  q.event(r.root, "Reverify saved commit · " + r.id + " · " + state);
  return result;
}
function assertSnapshot(
  r: ReturnType<typeof preview>,
  saved: Awaited<ReturnType<ReverifyHost["inspect"]>>,
) {
  if (
    !saved.patch ||
    saved.patch.length > 80000 ||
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
  return resolver(q, host, () => true);
}

// Called only by the installed scheduler. A copied source tree, a staged
// release and a disposable queue cannot opt into the live composition.
export function installedReverifyRequests(
  q: Queue,
  selected: () => string | undefined,
  draining: () => boolean,
) {
  const release = selectedRelease();
  const file = q.db.location();
  if (
    !installed ||
    !release ||
    q.readOnly ||
    !file ||
    relative(
      realpathSync.native(admitWriter(join(data, "conductor.sqlite"))),
      realpathSync.native(file),
    ) !== ""
  )
    throw Error("Expected the selected supervisor queue");
  let lost = false;
  const owns = () => {
    if (!lost && selected() === release && selectedRelease() === release)
      return true;
    lost = true;
    return false;
  };
  const host = reverifyHost(q, () =>
    owns()
      ? {
          release,
          delivery: enabled(),
          paused: draining() || existsSync(stopFile) || Date.now() >= cutoff,
        }
      : undefined,
  );
  return resolver(q, host, owns);
}

function resolver(q: Queue, host: ReverifyHost, owns: () => boolean) {
  const pending = new Set<Promise<unknown>>();
  let closing = false,
    resumed = false;
  function track<T>(work: Promise<T>) {
    pending.add(work);
    const done = () => pending.delete(work);
    void work.then(done, done);
    return work;
  }
  function requireOwner() {
    if (!owns()) throw new Refused("Supervisor release unavailable.");
  }
  function outstanding(selector: string) {
    const row = q.db
      .prepare(
        `SELECT value FROM controls WHERE name GLOB 'reverify-receipt:*'
       AND json_extract(value,'$.selector')=?
       AND json_extract(value,'$.state') IN ('recorded','running')`,
      )
      .get(selector);
    if (row) return JSON.parse(String(row.value)) as Receipt;
  }
  const current = (r: Receipt) => {
    const { task, pin } = subject(q, r.selector, host);
    const offer = preview(q, pin, r.commit, r.tree);
    if (
      offer.id !== r.id ||
      offer.selection !== r.selection ||
      Object.entries(offer).some(
        ([key, value]) =>
          JSON.stringify(r[key as keyof Receipt]) !== JSON.stringify(value),
      )
    )
      throw new Refused("Selection changed. Inspect the assignment.");
    return task;
  };
  function releaseFence(r: Receipt) {
    if (!q.db.isTransaction) throw Error("Expected a receipt transaction");
    return q.db
      .prepare("DELETE FROM controls WHERE name=? AND value=?")
      .run("interrupted:" + r.root, r.id).changes;
  }
  function reconcile(r: Receipt) {
    requireOwner();
    if (receipt(q, r.id)?.state === "running") {
      // Also fence the ordinary interrupted-export sweep after stale recovery.
      q.db
        .prepare("INSERT OR IGNORE INTO controls VALUES(?,?)")
        .run("interrupted:" + r.root, r.id);
      write(
        q,
        r,
        "reconciling",
        "Verification outcome uncertain. Inspect the job, saved commit, run evidence and guest cleanup before any retry.",
      );
    }
  }
  async function resolve(r: Receipt) {
    let running: string | undefined;
    let preflight = false;
    let uncertain = false;
    let failure =
      "Inspect the saved export and approved validation inputs before retrying.";
    // Capture uncertainty before #24 settles the reservation, including
    // validation after a successful suite. Preflight has no reservation yet.
    async function checked<T>(operation: () => Promise<T>): Promise<T> {
      try {
        return await operation();
      } catch (error) {
        if (error instanceof UncertainVerification) uncertain = true;
        if (error instanceof CheckFailed) failure = error.message;
        throw error;
      }
    }
    try {
      requireOwner();
      if (receipt(q, r.id)?.state !== "recorded") return;
      const task = current(r);
      assertSnapshot(r, await host.inspect(task));
      requireOwner();
      // Commit the interruption fence before validation can launch a guest.
      // Only an untouched recorded receipt is safe to resume automatically.
      q.tx(() => {
        requireOwner();
        if (receipt(q, r.id)?.state !== "recorded") return;
        current(r);
        q.db
          .prepare("INSERT INTO controls VALUES(?,?)")
          .run("interrupted:" + r.root, r.id);
        write(
          q,
          r,
          "running",
          "Checking current approval and validation inputs.",
        );
        preflight = true;
      });
      if (!preflight) return;
      requireOwner();
      failure =
        "Preflight failed. Check current approval, base, competing work and validation inputs.";
      await checked(() => host.validate(task));
      requireOwner();
      failure =
        "Reservation failed. Check project and worker capacity before retrying.";
      // Compare the same verifying observation before and after slow work.
      const observation = () => {
        const context = host.context();
        if (
          !context ||
          context.release !== r.release ||
          context.paused ||
          context.delivery !== r.delivery ||
          priorWork(q, r.root) ||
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
        if (
          receipt(q, r.id)?.state !== "running" ||
          control(q, "interrupted:" + r.root) !== r.id ||
          running !== observation()
        )
          throw new Refused("Decision changed during verification.");
      };
      await reverifySaved(
        q,
        r.root,
        () => r.delivery,
        async (_, t) => {
          failure =
            "Saved commit or decision changed. Reassess the assignment before retrying.";
          assertReserved();
          const saved = await host.inspect(t);
          assertSnapshot(r, saved);
          assertReserved();
          // #24 rehydrates the reserved task. Consume the original validation
          // only for the identical task and the same running receipt.
          if (hash(t) !== r.taskDigest || hash(task) !== r.taskDigest)
            throw new Refused("Reserved task changed.");
          failure =
            "Verification failed. Inspect the saved checkout and private run evidence before retrying.";
          const verified = await checked(() => host.verify(task, saved.patch));
          if (verified !== saved.patch)
            throw new Refused("Verifier returned different bytes.");
          assertReserved();
          failure =
            "Verification passed but current approval, base or validation inputs could not be confirmed. Inspect before retrying.";
          await checked(() => host.validate(t));
          assertReserved();
          assertSnapshot(r, await host.inspect(t));
          failure =
            "Verification passed but review registration failed. Inspect the assignment and remaining holds.";
          return verified;
        },
        {
          owns,
          draft: r.draft,
          reserve() {
            requireOwner();
            // Remove only our own fence inside #24's reservation transaction.
            // reserved() restores it before commit. Rollback preserves preflight.
            if (receipt(q, r.id)?.state !== "running" || !releaseFence(r))
              throw new Refused("Lost preflight reservation.");
            current(r);
          },
          reserved() {
            q.db
              .prepare("INSERT INTO controls VALUES(?,?)")
              .run("interrupted:" + r.root, r.id);
            running = observation();
            write(q, r, "running", "Verifying the saved commit.");
          },
          settle(passed) {
            requireOwner();
            if (receipt(q, r.id)?.state !== "running")
              throw new Refused("Lost request reservation.");
            if (uncertain) return reconcile(r);
            if (!releaseFence(r)) throw new Refused("Lost interruption fence.");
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
                : failure,
            );
          },
        },
      );
    } catch (error) {
      if (!owns()) return;
      q.tx(() => {
        requireOwner();
        // A replaced task or lost completion transaction can prevent #24
        // from settling. Only the resolver that reserved may fence it here.
        if (running !== undefined) return reconcile(r);
        if (receipt(q, r.id)?.state === (preflight ? "running" : "recorded")) {
          // A successor may already have reconciled this receipt. Only a
          // definite pre-reservation outcome can release our fence and
          // advance the next eligible preview in the same transaction.
          if (preflight && (uncertain || !releaseFence(r))) return reconcile(r);
          save(q, "reverify-retry:" + r.subjectId, r.id);
          write(
            q,
            r,
            error instanceof Refused ? "superseded" : "failed",
            error instanceof Refused || error instanceof CheckFailed
              ? error.message
              : failure,
          );
        }
      });
    }
  }
  function schedule(r: Receipt) {
    // Track even the turn between receipt commit and the start of preflight.
    track(
      new Promise<void>((start) => setImmediate(start)).then(() => resolve(r)),
    );
  }
  function report(r: Receipt) {
    if (r.state !== "succeeded") return r;
    // Keep the historical outcome distinct from current delivery progress.
    // A later attempt or an unconfirmed publication is not this commit's PR.
    const context = host.context();
    const view = context && decision(q, r.root, context);
    if (
      !view ||
      view.target.attempt !== r.root ||
      view.target.repository !== r.repository ||
      view.candidate.base !== r.base ||
      view.candidate.patch !== r.patch
    )
      return r;
    return {
      ...r,
      progress: {
        stage: view.stage,
        pr:
          view.candidate.recorded && view.candidate.tree === r.tree
            ? view.target.pr
            : null,
        reviews: view.jobs
          .filter((j) => j.kind === "review" || j.specialist)
          .map((j) => ({ role: j.specialist ?? j.kind, status: j.status })),
        next: view.next.action,
      },
    };
  }
  async function inspect(selector: string) {
    const active = outstanding(selector);
    if (active) return active;
    const { task, pin } = subject(q, selector, host);
    let saved;
    try {
      saved = await host.inspect(task);
    } catch {
      throw new Refused(
        "Saved commit unavailable. Inspect the export. A report or file list alone cannot be reverified.",
      );
    }
    requireOwner();
    const concurrent = outstanding(selector);
    if (concurrent) return concurrent;
    const offer = preview(q, pin, saved.commit, saved.tree);
    assertSnapshot(offer, saved);
    if (hash(subject(q, selector, host).pin) !== hash(pin))
      throw new Refused("Selection changed. Refresh before acting.");
    return receipt(q, offer.id) ?? offer;
  }
  return {
    context: host.context,
    async drain() {
      closing = true;
      await Promise.allSettled(pending);
    },
    resume() {
      if (resumed || closing || !owns()) return;
      resumed = true;
      for (const row of q.db
        .prepare(
          "SELECT name,value FROM controls WHERE name GLOB 'reverify-receipt:*' AND json_extract(value,'$.state') IN ('recorded','running')",
        )
        .all()) {
        const r: Receipt = JSON.parse(String(row.value));
        if (
          row.name !== receiptKey(r.id) ||
          !/^[a-f0-9]{64}$/.test(r.id) ||
          r.protocol !== 1 ||
          r.action !== "reverify" ||
          r.actor !== "operator"
        )
          throw Error("Inspect damaged Reverify receipt before startup.");
        if (r.state === "recorded") schedule(r);
        else q.tx(() => reconcile(r));
      }
    },
    lookup(key: string) {
      const source = control(q, sourceKey(key));
      const r = receipt(q, source ? JSON.parse(source).id : key);
      return r && report(r);
    },
    preview(selector: string) {
      if (closing || !owns())
        return Promise.reject(new Refused("Supervisor draining."));
      return track(inspect(selector));
    },
    submit(selector: string, selection: string, key: string, source: string) {
      const ingress = Date.now();
      const [id, commit, tree] = selection.split(".") as [
        string,
        string,
        string,
      ];
      const result = receiptTransaction(q, () => {
        requireOwner();
        if (closing) throw new Refused("Supervisor draining.");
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
          recordOutcome(q.db, existing.root, {
            kind: "request",
            code: "duplicate",
            link: id,
            candidate: existing.patch,
          });
          return { receipt: existing, fresh: false };
        }
        if (outstanding(selector))
          throw new Refused("Another request is pending. Inspect its receipt.");
        const { pin } = subject(q, selector, host);
        const offer = preview(q, pin, commit, tree);
        if (offer.id !== id)
          throw new Refused("Selection changed. Refresh before acting.");
        recordOutcome(q.db, offer.root, {
          kind: "request",
          code: "received",
          link: id,
          started: ingress,
          candidate: offer.patch,
        });
        const recorded = Date.now();
        const next =
          "Supervisor will check the saved commit and current approval. No work queued.";
        return {
          receipt: write(q, { ...offer, recorded }, "recorded", next),
          fresh: true,
        };
      });
      if (result.fresh) schedule(result.receipt);
      return report(result.receipt);
    },
  };
}
