import { snapshots } from "./candidates.ts";
import { decision } from "./decision.ts";
import { assignmentRoots } from "./decision-api.ts";
import { control, flow, registerBuildReview, save, stage } from "./delivery.ts";
import { checkIntent } from "./inflight.ts";
import { assertBoardCurrent, checkSavedImage, trackedIssue } from "./intake.ts";
import { UncertainGuest, type GuestImages } from "./linux.ts";
import type { Task } from "./policy.ts";
import { verify } from "./projects.ts";
import { digest } from "./publisher.ts";
import { imageApprovals } from "./reverify-host.ts";
import type { Queue } from "./state.ts";
import { installed, selectedRelease } from "./writer.ts";

const checks = {
  release: () => (installed ? selectedRelease() : "development"),
  inspect: (t: Task) => snapshots(t).inspect(),
  current: assertBoardCurrent,
  image: checkSavedImage,
  verify: (t: Task, patch: string, images: GuestImages) =>
    verify(t, patch, undefined, undefined, images),
};

// A replacement owns its branch before its first export. Only that exact
// reservation can return to normal build completion, never an existing draft,
// a repair, or a review hold. Read under the queue's write transaction.
function replacement(q: Queue, id: string, release: string) {
  const row = q.db
    .prepare("SELECT task,reason,started FROM jobs WHERE id=?")
    .get(id);
  const raw = control(q, "replacement:" + id);
  if (!row || !raw) throw Error("Missing board replacement");
  const t: Task = JSON.parse(String(row.task));
  const f = flow(q, t);
  const plan = JSON.parse(raw);
  const root = "board-" + t.project + "-" + t.issue;
  if (
    !f ||
    f.root !== root ||
    f.job !== id ||
    f.project !== t.project ||
    f.stage !== "held" ||
    f.pr !== null ||
    f.head !== null ||
    f.tree !== null ||
    f.digest !== null ||
    !/^conductor\/[a-f0-9]{24}$/.test(f.branch) ||
    t.id !== id ||
    t.kind !== "build" ||
    t.work !== "issue" ||
    !t.issue ||
    !t.boardDigest ||
    !t.paths.length ||
    t.finding ||
    t.lineage ||
    t.generation ||
    t.proposal ||
    t.project === "conductor" ||
    !/^[a-f0-9]{64}$/.test(plan.receipt) ||
    id !== "replace-" + plan.receipt.slice(0, 32) ||
    plan.project !== t.project ||
    plan.issue !== t.issue ||
    plan.base !== t.base ||
    plan.revision !== t.boardDigest ||
    plan.attempt !== f.attempt ||
    !["rebuild", "continue-partial"].includes(plan.action) ||
    (plan.until !== undefined &&
      (!Number.isSafeInteger(plan.until) || Date.now() >= plan.until)) ||
    control(q, "replacement-receipt:" + plan.receipt) !== id ||
    control(q, "superseded:" + plan.id) !== id ||
    control(q, "binding:" + id) !== digest(JSON.stringify(t))
  )
    throw Error(
      "Expected the original held board replacement and its unexpired receipt",
    );
  checkIntent(q, t);
  const prior = q.db
    .prepare(
      "SELECT task FROM jobs WHERE id=? AND project=? AND status='held' AND reason='Worker reported a blocker. See result.md'",
    )
    .get(plan.id, t.project);
  const old: Task | undefined = prior && JSON.parse(String(prior.task));
  if (
    !old ||
    old.id !== plan.id ||
    old.kind !== "build" ||
    old.work !== "issue" ||
    old.issue !== t.issue ||
    old.project !== t.project ||
    old.base !== plan.previousBase ||
    old.boardDigest !== plan.previousRevision ||
    trackedIssue(q, t.project, t.issue)?.id !== id ||
    assignmentRoots(q, t.project + "/issues/" + t.issue).join() !== root
  )
    throw Error("Replacement lineage or competing assignment changed");

  const view = decision(q, root, { paused: false, delivery: true, release });
  if (
    !view ||
    view.target.attempt !== id ||
    !view.candidate.exported ||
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
    view.blockers.some(
      (b) => b.id !== "in-flight" && b.affects.includes("verify"),
    ) ||
    q.db
      .prepare(
        `WITH RECURSIVE lineage(job) AS (
        VALUES(?),(?)
        UNION SELECT substr(name,12) FROM controls JOIN lineage ON value=job WHERE name GLOB 'superseded:*'
      )
      SELECT 1 FROM revisions WHERE root=? OR job IN lineage
      UNION ALL SELECT 1 FROM integrations WHERE job IN lineage OR previous IN lineage
      UNION ALL SELECT 1 FROM panel_results WHERE subject IN lineage
      UNION ALL SELECT 1 FROM pull_status WHERE job IN lineage
      UNION ALL SELECT 1 FROM jobs WHERE json_extract(task,'$.parent') IN lineage OR json_extract(task,'$.subject') IN lineage
      UNION ALL SELECT 1 FROM discussion WHERE root=?
      UNION ALL SELECT 1 FROM controls JOIN lineage ON name IN
        ('review-hold:'||job,'extra-repair:'||job,'approved:'||job,'grant:'||job,
         'single:'||job,'maintenance-hold:'||job,'ci-stop:'||job,
         'safe-ci:'||job,'draft:'||job,'publication:'||job,'routine:'||job)
        OR (job!=? AND name IN ('local:'||job,'human:'||job))
      LIMIT 1`,
      )
      .get(root, id, root, root, root)
  )
    throw Error(
      "Inspect prior review, delivery or restrictions before reverification",
    );
  const approvals = imageApprovals(q, t);
  return {
    f,
    approvals,
    hash: view.candidate.exported,
    failed: view.failedVerification,
    pin: digest(
      JSON.stringify([
        row,
        f,
        raw,
        prior,
        view.revision,
        approvals,
        control(q, "human:" + root),
        control(q, "intent:" + id),
        control(q, "project-request:" + t.project),
      ]),
    ),
  };
}

export function reverifyTarget([id, ...options]: string[]) {
  const replacement = !!id && /^replace-[a-f0-9]{32}$/.test(id);
  if (
    !id ||
    (options.length &&
      (!replacement ||
        options.length !== 2 ||
        options[0] !== "--inspected-commit" ||
        !/^[a-f0-9]{40}$/.test(options[1]!)))
  )
    throw Error("Use reverify BUILD_ID [--inspected-commit FULL_SHA]");
  return { id, replacement, inspectedCommit: options[1] };
}

export async function reverifyReplacement(
  q: Queue,
  id: string,
  active: () => boolean,
  inspectedCommit?: string,
  live = checks,
) {
  const exportKey = "export:" + id;
  let reserved: ReturnType<typeof replacement>;
  let sealed: string;
  let legacy: boolean;
  let patch = "",
    needsInspection = false,
    draft = false;
  const observe = () => {
    if (!active()) throw Error("Board recovery paused");
    const release = live.release();
    if (!release) throw Error("Check the selected Conductor release");
    return replacement(q, id, release);
  };
  const unchanged = () => {
    if (control(q, exportKey) !== sealed || observe().pin !== reserved.pin)
      throw Error("Replacement changed during verification");
  };
  await q.reverify(
    id,
    async (t) => {
      const saved = live.inspect(t);
      const { commit, tree } = saved;
      const assertIdentity = (other: { commit: string; tree: string }) => {
        if (other.commit !== commit || other.tree !== tree) {
          needsInspection = true;
          throw Error(
            "Saved replacement identity changed. Inspect the export.",
          );
        }
      };
      const exported = JSON.parse(sealed);
      if (!legacy) assertIdentity(exported);
      if (inspectedCommit !== undefined && inspectedCommit !== commit)
        throw Error("Inspected commit does not match the saved replacement");
      if (
        !saved.patch ||
        saved.patch.length > 80000 ||
        digest(saved.patch) !== reserved.hash ||
        ![commit, tree].every((v) => /^[a-f0-9]{40}$/.test(v))
      )
        throw Error("Saved replacement differs from sealed export");
      // inspect checked the parent against the task bound by the export.
      // Pin the operator-inspected legacy commit before any suite can fail.
      if (legacy)
        q.tx(() => {
          unchanged();
          sealed = JSON.stringify({ ...exported, commit, tree });
          save(q, exportKey, sealed);
        });
      const validate = () => {
        const images = live.image(t, new Map(reserved.approvals));
        live.current(t, reserved.f);
        return images;
      };
      const images = validate();
      q.tx(unchanged);
      try {
        patch = await live.verify(t, saved.patch, images);
      } catch (error) {
        needsInspection = error instanceof UncertainGuest;
        throw error;
      }
      if (patch !== saved.patch)
        throw Error("Verifier returned different bytes");
      q.tx(unchanged);
      const fresh = validate();
      const after = live.inspect(t);
      assertIdentity(after);
      if (
        fresh.id !== images.id ||
        fresh.engine !== images.engine ||
        after.patch !== patch
      )
        throw Error("Saved replacement or verification inputs changed");
    },
    (t) => {
      // This transition, sealing, panel, draft gate and general review all
      // commit together. No new delivery or publication permission is created.
      stage(q, reserved.f, "repairing");
      registerBuildReview(q, t, patch, true);
      draft = flow(q, t)?.stage === "draft";
    },
    () => {
      if (control(q, "interrupted:" + id) !== undefined)
        throw Error("Inspect the interrupted verification before retrying");
      if (!observe().failed)
        throw Error("Expected a held first verification failure");
    },
    {
      reserved() {
        // A crash here must not turn a failed verification into an automatic
        // interrupted-export replay. Leave it for inspection on restart.
        q.db
          .prepare("INSERT INTO controls VALUES(?,?)")
          .run("interrupted:" + id, "inspect");
        reserved = observe();
        sealed = control(q, exportKey)!;
        const exported = JSON.parse(sealed);
        legacy = exported.commit === undefined && exported.tree === undefined;
        if (legacy && !inspectedCommit)
          throw Error(
            "Inspect the original replacement and supply --inspected-commit FULL_SHA",
          );
      },
      settle(passed) {
        if (passed) unchanged();
        else if (needsInspection || control(q, exportKey) !== sealed) return;
        if (
          !q.db
            .prepare("DELETE FROM controls WHERE name=? AND value='inspect'")
            .run("interrupted:" + id).changes
        )
          throw Error("Lost replacement verification reservation");
      },
    },
  );
  return draft;
}
