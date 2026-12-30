import { session as planSession } from "./plan-bridge.ts";
import { observeGithub } from "./github-monitor.ts";
import { changePause, monitoring, stopAll } from "./monitoring.ts";
import { saveFeedback } from "./autonomy-report.ts";
import { assignmentCli } from "./assignment-cli.ts";
import {
  checkExtraDispatch,
  processAssignments,
} from "./assignment-execution.ts";
import { taskBlocked } from "./assignment-gates.ts";
import {
  measure,
  measureAsync,
  measureModel,
  observeOperatorAction,
  timer,
} from "./outcomes.ts";
import { jobLimit } from "./risk.ts";
import { configuredRoute } from "./native-queue.ts";
import { entry as integrationEntry } from "./integration.ts";
import { results as retestResults } from "./retest.ts";
import {
  recoverTargets,
  blocked,
  effort,
  authority,
  managedRepair,
  repairVerification,
  checkRepairTip,
  checkRepairPaths,
  checkRepair,
} from "./main-repair.ts";
import { mainReport } from "./watch-main.ts";
import { requestDraft, verifiedDraft } from "./live-draft.ts";
import { directedBuild } from "./pilot-scope.ts";
import { retryPilotExport } from "./pilot-export.ts";
import { pilotSource, requestPilot, scanPilots } from "./pilot.ts";
import { buildImage } from "../adapters/images.ts";
import { summary } from "./report.ts";
import { projectCheck, onboard } from "./onboarding.ts";
import { pythonProject, projectNames } from "./registry.ts";
import { collectSessions } from "./sessions.ts";
import { collectWorkspace } from "./openrouter.ts";
import { captureBlocked } from "./partial.ts";
import { treeAt } from "./intake.ts";
import { commission } from "./commission.ts";
import { collectIncidental, processFindings } from "./tickets.ts";
import { replenish } from "./reserve.ts";
import {
  previewReplacement,
  previewDraftRevision,
  authorizeDraftRevision,
  replaceBoard,
  requestReplacement,
  discoverReplacements,
  seedReplacement,
} from "./replacement.ts";
import { recoverBoardPreflight, resumeBoard } from "./board-recovery.ts";
import { finishExtension } from "./extension.ts";
import {
  resumeUnstarted,
  deferInfrastructure,
  settleFailedTurn,
  wakeRetries,
} from "./preflight.ts";
import { authorizeRepair, seedExtraRepair } from "./extra-repair.ts";
import { checkReplay } from "./failed-replay.ts";
import { prepareRecovery, reverifySaved } from "./recovery.ts";
import { reverifyReplacement, reverifyTarget } from "./reverify-replacement.ts";
import {
  conflictFiles,
  retryConflict,
  seedConflict,
  deferRefresh,
} from "./replay.ts";
import { reconcile, adopt } from "./reconcile.ts";
import { planned, registerGoal, strategize } from "./planner.ts";
import { qualityContext, challenge, finishPanel } from "./quality.ts";
import {
  bindOutput,
  rememberBuild,
  recordExport,
  staleBuild,
} from "./inflight.ts";
import { readBrief } from "./projects.ts";
import { flow, deferPublishedConflict } from "./delivery.ts";
import {
  writeFileSync,
  existsSync,
  readFileSync,
  mkdirSync,
  unlinkSync,
  statSync,
} from "node:fs";
import { finalPlan, reviewRecords } from "./review-history.ts";
import { WorkerBlocker } from "./response.ts";
import { workerQuestion, productContext } from "./product-questions.ts";
import { finishReview, holdReview } from "./quality.ts";
import { basename, join } from "node:path";
import {
  lanes,
  cutoff,
  validReading,
  type Project,
  type Lane,
  type Task,
  type Meter,
} from "./policy.ts";
import { migrate, observeUpgrade, selectedRelease } from "./upgrade.ts";
import { reconcilePilot } from "./pilot-merge.ts";
import { reconcileHandoffs } from "./handoffs.ts";
import {
  available,
  connect,
  enrollMissing,
  routeReport,
  pollMeters,
} from "./router.ts";
import { exportWorker, inWorker, prewarm, UncertainGuest } from "./linux.ts";
import { data, stopFile, probe, runCodex, CommandDeclined } from "./host.ts";
import { holdDeclinedCommand } from "./command-hold.ts";
import {
  assertCurrent,
  assertScope,
  checkout,
  archiveInterrupted,
  scan,
  work,
  verifyBuild,
  reviewContext,
  reports,
} from "./projects.ts";
import { Queue } from "./state.ts";
import { watch } from "./watch.ts";
import { dispatch } from "./dispatch.ts";
import {
  approveImage,
  trustedTip,
  dispatchImageReady,
  engineImages,
  intake,
  intakeFlag,
  refreshBrief,
} from "./intake.ts";
import {
  advance,
  recheckCI,
  buildContext,
  modelEffort,
  checkEvidence,
  current,
  approveProposal,
  deliveryFlag,
  enabled as deliveryEnabled,
  registerBuildReview,
  feedbackContext,
  onOutcome,
  type Decision,
} from "./delivery.ts";
import { migratePull } from "./migrate.ts";
import { recheckHeld, openHeld } from "./backfill.ts";
import { notify } from "./notify.ts";
import { inbox } from "./inbox.ts";
import {
  acknowledgement,
  acknowledgeLive,
  inboxPage,
  inboxUsage,
  markRead,
} from "./inbox-cli.ts";
import { inventory, seal } from "./commissioning.ts";
import { run as runHost } from "./host.ts";
import { boardOverview } from "./projects.ts";
import { githubReport } from "./github.ts";
import { decisionCli } from "./decision-cli.ts";
import { privateOutcome } from "./new-work.ts";
import { newWorkCli } from "./new-work-cli.ts";
import { admitWriter, installed } from "./writer.ts";
if (process.platform !== "linux") throw Error("Conductor requires Linux");
if (process.argv[2] === "assignment" || process.argv[2]?.startsWith("https://"))
  process.exit(
    await assignmentCli(
      process.argv.slice(process.argv[2] === "assignment" ? 3 : 2),
    ),
  );
if (process.argv[2] === "decision")
  process.exit(await decisionCli(process.argv.slice(3)));
if (process.argv[2] === "new-work")
  process.exit(await newWorkCli(process.argv.slice(3)));
const [command = "status", arg] = process.argv.slice(2);
// Stop before a potentially contended or damaged SQLite open.
if (command === "emergency-stop") {
  admitWriter(join(data, "conductor.sqlite"));
  changePause(stopAll);
  process.exit(0);
}
// File-only readers never open the assignment database or run migrations.
if (["monitor-github", "openrouter", "sessions"].includes(command)) {
  admitWriter(join(data, "conductor.sqlite"));
  const current = () => !!arg && monitoring().current() === arg;
  if (!current()) process.exit(0);
  try {
    if (command === "monitor-github") await observeGithub(current);
    else if (command === "openrouter") await collectWorkspace(current);
    else collectSessions(current);
  } catch {
    console.error(
      "Observation unavailable. Check the private cache and enrollment.",
    );
    process.exit(1);
  }
  process.exit(0);
}
if (command === "commission-preview") {
  if (process.argv.length !== 3) throw Error("Use commission-preview");
  console.log(
    JSON.stringify(
      inventory((args) => runHost("gh", args), boardOverview),
      null,
      2,
    ),
  );
  process.exit(0);
}
const marking = command === "inbox" && (arg === "ack" || arg === "ack-through");
// Only the installed CLI may address the operator dashboard. A checkout
// pointed at bound state must fail admission before making a network call.
const liveInbox = marking && installed;
if (liveInbox) admitWriter(join(data, "conductor.sqlite"));
const inspect =
  ["status", "report", "review-history"].includes(command) ||
  (command === "inbox" && (!marking || liveInbox)) ||
  (command === "main-health" && arg !== "--poll");
const file = join(data, "conductor.sqlite");
if (
  installed &&
  command === "reverify" &&
  !/^replace-[a-f0-9]{32}$/.test(arg ?? "")
) {
  admitWriter(file);
  console.error(
    "Use decision ISSUE_URL --reverify through the running supervisor.",
  );
  process.exit(1);
}
if (!inspect && !existsSync(data)) {
  admitWriter(file);
  mkdirSync(data, { recursive: true });
}
const db =
  liveInbox || (inspect && !existsSync(file))
    ? new Queue(":memory:")
    : new Queue(file, undefined, { readOnly: inspect });
function stopped() {
  return existsSync(stopFile) || Date.now() >= cutoff;
}
// Cancellation and error reporting must fail closed without masking the
// original failure when an open queue has lost writer admission.
function writerAdmitted() {
  try {
    admitWriter(file);
    return true;
  } catch {
    return false;
  }
}
function resumeScheduler(stamp: bigint, detail: string) {
  admitWriter(file);
  if (
    Date.now() >= cutoff ||
    statSync(stopFile, { bigint: true }).mtimeNs !== stamp
  )
    throw Error("Pause changed during resume");
  if (monitoring().current()) throw Error("Stop monitoring before resume");
  unlinkSync(stopFile);
  db.event("scheduler", detail);
}
function tick(limit = 1, start = Date.now()) {
  return dispatch(db, {
    // A probe can span a release switch. Leave new claims to the selected
    // scheduler, but let execute finish a turn it already owns.
    stopped: () => stopped() || !writerAdmitted(),
    read: probe,
    imageReady: (t) => dispatchImageReady(db, t),
    execute,
    limit,
    deadline: start + 10 * 60000,
    // Reviews have no separate database verification after the model turn.
    reviewDeadline: start + 30 * 60000,
  });
}
async function execute(t: Task, lane: Lane, before: Meter, cancel = stopped) {
  let tokens = 0,
    after: Meter | undefined;
  let evidence = "",
    patch = "",
    decision: Decision | undefined,
    plan: ReturnType<typeof finalPlan> | undefined;
  let phase = "checkout",
    launched = false;
  const conflicts = conflictFiles(db, t.id);
  const recovery = flow(db, t)?.root ?? t.id;
  const verifyRepair =
    t.kind === "build"
      ? repairVerification(
          db,
          t,
          recovery,
          () => !cancel() && deliveryEnabled(),
        )
      : undefined;
  const requireRecovery = () => {
    if (
      managedRepair(db, t.project, recovery) &&
      (!deliveryEnabled() || blocked(db, t.project, recovery))
    )
      throw Error("Recovery no longer authorized");
  };
  let warm: ReturnType<typeof prewarm> | undefined;
  const beat = () =>
    db.db
      .prepare("INSERT OR REPLACE INTO pulses VALUES(?,?,?,?)")
      .run(t.id, Date.now(), phase, process.pid);
  const heartbeat = setInterval(beat, 15000);
  beat();
  const evidenceFor = () =>
    [
      readBrief(t),
      privateOutcome(db, t),
      productContext(db, t),
      t.kind === "build"
        ? String(
            db.db
              .prepare("SELECT value FROM controls WHERE name=?")
              .get("writer-instruction:" + t.id)?.value ?? "",
          )
        : "",
      feedbackContext(db, t),
      t.kind === "build"
        ? buildContext(db, t)
        : [reviewContext(t), qualityContext(db, t)].filter(Boolean).join("\n"),
    ]
      .filter(Boolean)
      .join("\n");
  try {
    if (t.kind === "build") {
      if (command === "once" || !deliveryEnabled())
        db.db
          .prepare("INSERT OR IGNORE INTO controls VALUES(?,?)")
          .run("single:" + t.id, "yes");
      rememberBuild(db, t);
    }
    measure(db.db, t.id, "preflight", () => {
      try {
        planSession(db.home(lane), before.owner);
      } catch {
        throw Error("Separate plan enrollment required before dispatch");
      }
      if (!conflicts) refreshBrief(db, t);
      if (!t.boardDigest) assertCurrent(t);
      requireRecovery();
    });
    const images = t.kind === "build" ? engineImages(db, t) : undefined;
    measure(db.db, t.id, "checkout", () => {
      checkRepairTip(db, t, recovery);
      checkout(t);
    });
    const provisioned =
      t.kind === "build" ? timer(db.db, t.id, "provisioning") : undefined;
    const executeModel = async (worker?: string) => {
      provisioned?.(true);
      if (t.boardDigest || t.finding || flow(db, t)?.pr) current(db, t);
      if (t.kind === "review") checkEvidence(db, t);
      checkExtraDispatch(db, t);
      const effort = modelEffort(db, t);
      if (worker && !conflicts) seedReplacement(db, t, worker);
      if (worker && effort === "max" && !conflicts)
        seedExtraRepair(db, t, worker);
      evidence = evidenceFor();
      phase = t.specialist ?? (t.planning ? "planning" : t.kind);
      beat();
      checkRepairTip(db, t, recovery);
      if (
        !validReading(before, lane, Date.now()) ||
        !db.routes()?.includes(lane) ||
        cancel() ||
        !writerAdmitted() ||
        db.maintenanceHold(t) ||
        db.paused(t.project) ||
        taskBlocked(db, t)
      )
        throw Error("Stopped or reading expired before dispatch");
      if (worker && t.regression && !pythonProject(t.project)) {
        verifyRepair?.();
        warm = prewarm(t, images);
      }
      requireRecovery();
      launched = true;
      db.record(t.id, "model");
      db.db
        .prepare("INSERT OR REPLACE INTO controls VALUES(?,?)")
        .run("effort:" + t.id, effort);
      try {
        tokens = await measureModel(db.db, t.id, (started) =>
          runCodex(
            t,
            work(t.id),
            reports(t.id),
            evidence,
            db.home(lane),
            worker ? { id: worker, images } : undefined,
            effort,
            started,
            before.owner,
          ),
        );
      } catch (e) {
        if (worker) captureBlocked(db, t, worker, e, { conflicts, images });
        throw e;
      }
      if (worker)
        measure(db.db, t.id, "export", () => {
          if (t.work && !conflicts) {
            const { edits } = JSON.parse(
              readFileSync(join(reports(t.id), "answer.json"), "utf8"),
            );
            const bound = bindOutput(db, t, edits, treeAt(t.project, t.base));
            Object.assign(t, bound);
          }
          requireRecovery();
          checkRepairPaths(db, t.project, recovery, t.paths, t.base);
          if (managedRepair(db, t.project, recovery) && t.create?.length)
            throw Error("Main repair cannot create files");
          exportWorker(t, work(t.id), worker, conflicts, images);
        });
    };
    if (t.kind === "build") {
      try {
        const seed = conflicts ? seedConflict(db, t, conflicts) : [];
        verifyRepair?.();
        await inWorker(t, executeModel, seed, images);
      } finally {
        provisioned?.(false);
      }
    } else await executeModel();
    if (t.project !== "conductor") {
      try {
        const { incidental } = JSON.parse(
          readFileSync(join(reports(t.id), "answer.json"), "utf8"),
        );
        if (Array.isArray(incidental) && incidental.length)
          collectIncidental(db, t, incidental, treeAt(t.project, t.base));
      } catch {
        db.event(t.id, "Unable to validate incidental findings");
      }
    }
    after = await measureAsync(db.db, t.id, "meter", async () => {
      const reading = await probe(db.home(lane));
      after = reading;
      if (!validReading(reading, lane, Date.now()))
        throw Error("Unexpected usage reading after job");
      db.refresh(lane, reading);
      return reading;
    });
    if (t.kind === "build" || t.specialist === "challenge") {
      db.release(t, lane);
      phase = "verification";
      beat();
    }
    if (t.specialist === "challenge")
      await measureAsync(db.db, t.id, "offline", () => challenge(db, t));
    let outcome: "complete" | "review" | "ready" | "held" = "complete";
    if (t.kind === "build") {
      patch = await measureAsync(db.db, t.id, "offline", () =>
        verifyBuild(
          t,
          images,
          undefined,
          warm,
          (bytes, snapshot) => recordExport(db, t, bytes, snapshot),
          verifyRepair,
        ),
      );
      outcome = "review";
    } else {
      assertScope(t);
      if (t.kind === "review") {
        checkEvidence(db, t);
        if (evidenceFor() !== evidence)
          throw Error("Review evidence changed during review");
        decision = JSON.parse(
          readFileSync(join(reports(t.id), "answer.json"), "utf8"),
        ) as Decision;
        plan = finalPlan(db, t, decision);
        outcome = plan.status;
      }
    }
    if (
      t.specialist &&
      t.specialist !== "challenge" &&
      evidenceFor() !== evidence
    )
      throw Error("Specialist evidence changed");
    current(db, t);
    verifyRepair?.();
    requireRecovery();
    db.finish(
      t,
      lane,
      outcome,
      "See data/runs/" + t.id,
      tokens,
      before,
      after,
      Date.now(),
      () => {
        if (t.kind === "build") {
          if (!!verifyRepair !== managedRepair(db, t.project, recovery))
            throw Error("Main repair assignment changed");
          checkRepair(db, t.project, recovery, t.paths, patch);
        }
        const pending =
          conflicts &&
          db.db
            .prepare("SELECT value FROM controls WHERE name=?")
            .get("correction:" + t.id);
        const active = command !== "once" && deliveryEnabled();
        if (t.kind === "build" && directedBuild(t))
          return verifiedDraft(db, t, patch);
        if (t.kind === "build" && !pending)
          return registerBuildReview(db, t, patch, active);
        if (t.planning && t.id.startsWith("scope-"))
          finishExtension(
            db,
            t,
            readFileSync(join(reports(t.id), "result.md"), "utf8"),
          );
        else if (t.planning) planned(db, t);
        finishPanel(db, t, true);
        if (plan && decision && finishReview(db, t, decision, plan)) return;
        onOutcome(db, t, outcome, patch, decision, active);
        if (pending) {
          db.db
            .prepare(
              "UPDATE deliveries SET stage='repair',feedback=? WHERE job=? AND stage='review'",
            )
            .run(pending.value!, t.id);
          db.db
            .prepare(
              "UPDATE jobs SET status='held',reason='Pending correction after conflict resolution' WHERE id=?",
            )
            .run(t.id);
        }
      },
    );
    return t.id + " " + outcome;
  } catch (error) {
    const result = await settleFailedTurn(
      db,
      t.id,
      error,
      warm,
      command === "once"
        ? undefined
        : async () => {
            const reading = await probe(db.home(lane));
            return db.retryExhausted(t, lane, reading, Date.now(), () =>
              basename(archiveInterrupted(t)),
            );
          },
    );
    if (result.requeued) return null;
    const e = result.error;
    if (e instanceof CommandDeclined)
      return holdDeclinedCommand(db, t, lane, before, e);
    const message =
      e instanceof Error
        ? (e.message.split("\n")[0]?.slice(0, 230) ?? "failed")
        : "failed";
    const stale =
      command !== "once" &&
      deliveryEnabled() &&
      !cancel() &&
      message.startsWith("Base changed.") &&
      (patch || t.kind === "review" || t.specialist) &&
      !(decision?.disposition === "operator" && decision.verdict === "changes");
    db.finish(
      t,
      lane,
      "held",
      message,
      tokens,
      before,
      after,
      Date.now(),
      () => {
        // Never classify a guest of unknown state by a retryable message.
        if (t.kind === "build" && e instanceof UncertainGuest)
          return onOutcome(db, t, "held", "");
        if (e instanceof WorkerBlocker && e.question)
          workerQuestion(db, t, e.question, {
            release: selectedRelease() ?? "development",
            paused: stopped(),
            delivery: deliveryEnabled(),
          });
        if (
          e instanceof WorkerBlocker &&
          (t.specialist || t.kind === "review")
        ) {
          holdReview(db, (t.subject ?? t.parent)!, "Explicit reviewer veto");
          return;
        }
        if (t.planning && t.id.startsWith("scope-")) finishExtension(db, t, "");
        // A legacy conflict job cannot hand the incident back to an older
        // replay or reserve a new resolution on a different revision.
        if (conflicts && managedRepair(db, t.project, recovery))
          return onOutcome(db, t, "held", "");
        if (
          conflicts &&
          phase === "verification" &&
          !patch &&
          command !== "once" &&
          message.startsWith("Offline verification failed") &&
          retryConflict(db, t, message)
        )
          return;
        if (
          conflicts &&
          (!launched || stale) &&
          message.startsWith("Base changed.")
        ) {
          const f = flow(db, t);
          const source = db.db
            .prepare("SELECT previous,digest FROM integrations WHERE job=?")
            .get(t.id);
          if (f?.pr && deferPublishedConflict(db, t, f)) return;
          if (
            !launched &&
            f &&
            source &&
            f.stage === "repairing" &&
            !f.pr &&
            !f.head
          ) {
            deferRefresh(db, f.root, Date.now());
            db.db
              .prepare(
                "UPDATE deliveries SET job=?,digest=?,stage='refresh',feedback=NULL,updated=? WHERE job=?",
              )
              .run(source.previous!, source.digest!, Date.now(), t.id);
            return;
          }
        }
        if (
          !conflicts &&
          !launched &&
          command !== "once" &&
          !db.db
            .prepare("SELECT 1 FROM controls WHERE name=?")
            .get("replacement:" + t.id) &&
          deferInfrastructure(db, t, message)
        )
          return;
        if (stale && staleBuild(db, t, patch)) return;
        const reviewHold = finishPanel(db, t, false);
        if (!reviewHold) onOutcome(db, t, "held", "");
      },
    );
    throw Error(t.id + " held: " + message);
  } finally {
    clearInterval(heartbeat);
  }
}
function inboxContext() {
  return {
    release: selectedRelease() ?? "development",
    paused: stopped(),
    delivery: deliveryEnabled(),
  };
}
async function sendAlerts() {
  if (!writerAdmitted()) return;
  const context = inboxContext();
  await notify(db, context, {
    active: () =>
      !stopped() &&
      writerAdmitted() &&
      (!installed || selectedRelease() === context.release),
  });
}
async function main() {
  if (command === "monitor") {
    if (arg !== "on" || process.argv.length !== 4)
      throw Error("Use monitor on or stop");
    changePause(() => {
      if (
        db.db
          .prepare("SELECT 1 FROM jobs WHERE status IN ('running','verifying')")
          .get()
      )
        throw Error("Drain active jobs before monitoring");
      admitWriter(file);
      monitoring().enable();
    });
    console.log("Read-only monitoring enabled. Dispatch remains paused.");
    return;
  }
  const grant = monitoring().current();
  if (grant && !inspect && !["stop", "meters"].includes(command))
    throw Error(
      "Read-only monitoring enabled. Use stop before administration.",
    );
  const observing = () =>
    !!arg && monitoring().current() === arg && writerAdmitted();

  if (command === "notify") return sendAlerts();
  if (command === "migrate-pr" && arg && process.argv.length === 5) {
    console.log(
      migratePull(
        db,
        arg,
        Number(process.argv[4]),
        () => !stopped() && deliveryEnabled(),
      ),
    );
    return;
  }
  if (
    (command === "recheck-held" || command === "draft-held") &&
    arg &&
    /^[-a-z0-9]{1,73}$/.test(arg)
  ) {
    const active = () => !stopped() && deliveryEnabled();
    if (command === "recheck-held")
      console.log(await recheckHeld(db, arg, active));
    else
      console.log(
        openHeld(
          db,
          arg,
          JSON.parse(
            readFileSync(join(data, "manifests", arg + ".draft.json"), "utf8"),
          ),
          active,
        ),
      );
    return;
  }
  if (command === "authorize-repair") {
    if (
      !arg ||
      process.argv.length !== 7 ||
      process.argv[5] !== "--effort" ||
      process.argv[6] !== "max"
    )
      throw Error("Use authorize-repair BUILD_ID PATCH_SHA256 --effort max");
    observeOperatorAction(db.db, arg, "authorize-repair");
    authorizeRepair(
      db,
      arg,
      process.argv[4]!,
      () => !stopped() && deliveryEnabled(),
    );
    console.log(
      "Authorized one extra code repair with gpt-6.3-astra --effort max for " +
        arg,
    );
    return;
  }
  if (command === "approve-pr" && arg && process.argv[4]) {
    observeOperatorAction(db.db, arg, "approve-pr");
    approveProposal(db, arg, process.argv[4]);
    return;
  }
  if (command === "dashboard-draft") {
    console.log(
      JSON.stringify(
        requestDraft(
          db,
          process.argv.slice(3),
          () => !stopped() && deliveryEnabled(),
        ),
      ),
    );
    return;
  }
  if (command === "pilot") {
    if (!arg || !/^[1-9]\d*$/.test(arg)) throw Error("Expected issue number");
    if (process.argv[4] === "--retry-export" && process.argv.length === 6) {
      console.log(
        JSON.stringify(
          retryPilotExport(
            db,
            Number(arg),
            process.argv[5]!,
            () => !stopped() && deliveryEnabled(),
          ),
        ),
      );
      return;
    }
    console.log(
      JSON.stringify(
        requestPilot(db, Number(arg), pilotSource(process.argv.slice(4))),
      ),
    );
    return;
  }
  if (command === "onboard") {
    const report = await onboard(db, arg ?? "", process.argv.slice(4));
    console.log(JSON.stringify(report, null, 2));
    if ("check" in report && report.check.failures.length) process.exitCode = 1;
    return;
  }
  if (command === "prepare-image") {
    const base = process.argv[4];
    if (
      !arg ||
      !projectNames.includes(arg) ||
      !base ||
      base !== trustedTip(arg)
    )
      throw Error(
        "Use prepare-image PROJECT REVIEWED_FULL_SHA at the verified branch tip",
      );
    console.log(
      JSON.stringify(buildImage(arg, base, treeAt(arg, base)), null, 2),
    );
    return;
  }
  if (command === "check-project") {
    if (arg && !projectNames.includes(arg as Project))
      throw Error("Unknown project");
    for (const p of projectNames.filter((p) => !arg || p === arg)) {
      const result = projectCheck(db, p);
      console.log(JSON.stringify(result, null, 2));
      if (result.failures.length) process.exitCode = 1;
    }
    return;
  }
  if (command === "recheck-ci" && arg) {
    const args = process.argv.slice(4),
      apply = args.at(-1) === "--resume";
    if (apply) args.pop();
    if (!args.length || args.some((n) => !/^[1-9]\d*$/.test(n)))
      throw Error("Use recheck-ci PROJECT PR... [--resume]");
    for (const n of args)
      console.log(
        recheckCI(
          db,
          arg as Project,
          Number(n),
          () => !stopped() && deliveryEnabled(),
          apply,
        ),
      );
    return;
  }
  if (command === "report") {
    console.log(JSON.stringify(summary(db), null, 2));
    return;
  }
  if (command === "approve-image" && arg) {
    console.log(approveImage(db, arg as Project, process.argv[4] ?? ""));
    return;
  }
  if (command === "resume-unstarted" && arg) {
    resumeUnstarted(db, arg);
    return;
  }
  if (command === "recover-board" && arg) {
    const args = process.argv.slice(4);
    const rebuild = args[0] === "--rebuild";
    if (rebuild) args.shift();
    const active = () =>
      !stopped() && deliveryEnabled() && existsSync(intakeFlag);
    if (!rebuild && args[0] === "--revise-draft") {
      if (args.length === 1)
        console.log(JSON.stringify(previewDraftRevision(db, arg), null, 2));
      else if (args.length === 3 && args[1] === "--draft-ci" && args[2])
        console.log(authorizeDraftRevision(db, arg, args[2], active));
      else
        throw Error(
          "Use recover-board JOB --revise-draft [--draft-ci RECEIPT]",
        );
      return;
    }
    const draftCI = args[0] === "--draft-ci";
    if (draftCI) args.shift();
    if (!args.length)
      console.log(
        JSON.stringify(
          previewReplacement(db, arg, undefined, rebuild, draftCI),
          null,
          2,
        ),
      );
    else if (
      args[0] === "--authorize" &&
      args[1] &&
      /^[a-f0-9]{64}$/.test(args[1]) &&
      args.length === 2
    )
      console.log(
        replaceBoard(
          db,
          arg,
          args[1],
          active,
          undefined,
          rebuild,
          undefined,
          draftCI,
        ),
      );
    else if (
      !draftCI &&
      args[0] === "--until" &&
      args[1] &&
      args[2] &&
      args.length === 3 &&
      /^[a-f0-9]{64}$/.test(args[2]) &&
      active()
    ) {
      requestReplacement(db, arg, args[2], Date.parse(args[1]), rebuild);
      console.log("Registered pending recovery");
    } else
      throw Error(
        "Use recover-board JOB [--rebuild] [--draft-ci] [--authorize RECEIPT] or recover-board JOB [--rebuild] --until ISO_TIME RECEIPT",
      );
    return;
  }
  if (
    command === "resume-board" &&
    arg &&
    process.argv[4] &&
    process.argv.length === 5
  ) {
    console.log(
      resumeBoard(
        db,
        arg,
        process.argv[4],
        () => !stopped() && deliveryEnabled() && existsSync(intakeFlag),
      ),
    );
    return;
  }
  if (command === "connect-all" || command === "connect-meters") {
    const metersOnly = command === "connect-meters";
    const safe = () =>
      !existsSync(intakeFlag) &&
      !deliveryEnabled() &&
      !monitoring().current() &&
      !db.routes()?.length;
    if (
      metersOnly &&
      (process.argv.length !== 3 || !existsSync(stopFile) || !safe())
    )
      throw Error(
        "Use connect-meters with STOP, no dispatch routes and all switches off",
      );
    if (!process.stdin.isTTY || !process.stdout.isTTY || Date.now() >= cutoff)
      throw Error("Use an interactive terminal during the active campaign");
    if (arg && arg !== "--resume") throw Error("Use connect-all [--resume]");
    if (!existsSync(stopFile)) {
      writeFileSync(stopFile, "Paused for native profile enrollment.", {
        flag: "wx",
      });
      db.event("scheduler", "paused for enrollment");
    }
    const stamp = statSync(stopFile, { bigint: true }).mtimeNs;
    const paused = () =>
      (!metersOnly || safe()) &&
      existsSync(stopFile) &&
      statSync(stopFile, { bigint: true }).mtimeNs === stamp &&
      Date.now() < cutoff;
    console.log(
      "Scheduler paused. Verified profiles will be skipped. Rerun this command to continue interrupted setup.",
    );
    if (db.db.prepare("SELECT 1 FROM jobs WHERE status='running'").get())
      throw Error("Wait for running jobs to finish and rerun enrollment.");
    const report = await enrollMissing(
      db,
      (lane) => connect(db, lane, paused, true, metersOnly),
      (lane) => {
        if (!paused()) throw Error("Pause changed during enrollment");
        return probe(lane);
      },
      Date.now,
      metersOnly,
    );
    console.table(report);
    admitWriter(file);
    if (!report.every((r) => r.verified) || !paused())
      throw Error(
        "Six live identities could not be confirmed or the pause changed. No resume.",
      );
    db.event("scheduler", "all six native profiles verified");
    if (metersOnly) {
      console.log("Six meters verified. No dispatch routes enabled.");
      return;
    }
    if (arg === "--resume" && report.some((r) => r.status === "ready")) {
      changePause(() => resumeScheduler(stamp, "resumed after enrollment"));
      console.log("Six profiles verified. Recurring dispatch enabled.");
    } else
      console.log(
        "Six profiles verified. Scheduler remains paused. Use resume when ready.",
      );
    return;
  }
  if (command === "once") {
    const id = process.argv[4];
    const lane = lanes.find((l) => l === arg);
    if (!id || !lane || !db.routes()?.includes(lane) || !existsSync(stopFile))
      throw Error(
        "Once requires a connected profile, exact job ID and paused timer",
      );
    // An explicit single-job authorization never enables the recurring timer.
    const stamp = statSync(stopFile, { bigint: true }).mtimeNs;
    const cancel = () =>
      Date.now() >= cutoff ||
      !existsSync(stopFile) ||
      statSync(stopFile, { bigint: true }).mtimeNs !== stamp;
    const readings = await available(db, [lane]);
    admitWriter(file);
    if (cancel()) throw Error("Pause changed");
    observeOperatorAction(db.db, id, "once");
    const selected = db.route(readings, Date.now(), id);
    if (!selected) throw Error("Requested job or profile is not eligible");
    console.log(await execute(selected.task, lane, selected.before, cancel));
    return;
  }
  if (command === "stop") {
    changePause(() =>
      writeFileSync(stopFile, "Pause new work until explicit resume."),
    );
    db.event("scheduler", "paused");
    return;
  }
  if (command === "resume") {
    if (!existsSync(stopFile)) return;
    const stamp = statSync(stopFile, { bigint: true }).mtimeNs;
    const ready = await available(db, db.routes() ?? []);
    if (!ready.length || Date.now() >= cutoff)
      throw Error("No verified native profile with quota. Still paused.");
    changePause(() => resumeScheduler(stamp, "resumed for native profiles"));
    console.log("Recurring dispatch enabled.");
    return;
  }
  if (command === "connect" || command === "disable") {
    const lane = lanes.find((l) => l === arg);
    if (!lane || !existsSync(stopFile))
      throw Error("Specify a valid lane while stopped");
    if (command === "connect") await connect(db, lane);
    else db.disable(lane);
    return;
  }
  if (command === "commission-seal") {
    const selection = selectedRelease();
    const paused = () =>
      !!selection &&
      installed &&
      selectedRelease() === selection &&
      writerAdmitted() &&
      existsSync(stopFile) &&
      !existsSync(intakeFlag) &&
      !deliveryEnabled();
    if (
      !paused() ||
      process.argv.length !== 4 ||
      !arg ||
      !/^[0-9a-f]{64}$/.test(arg)
    )
      throw Error(
        "Use commission-seal SHA256 from a selected, paused release with board intake and delivery off",
      );
    const report = inventory((args) => runHost("gh", args), boardOverview);
    seal(db, report, arg, paused);
    console.log(
      "Baseline recorded. No assignment, dispatch or delivery authorized.",
    );
    return;
  }
  if (command === "check-github") {
    const report = githubReport();
    for (const { project, failures, manual, queue, queueProblem } of report) {
      console.log(project + " · " + (queue ?? "no route"));
      if (!failures.length && !manual && !queueProblem)
        console.log("  Branch and queue rules match");
      if (queueProblem) console.log("  " + queueProblem);
      for (const failure of failures) console.log("  " + failure);
      if (manual) console.log("  Classic protection requires approval");
    }
    if (report.some((r) => r.failures.length || r.manual || r.queueProblem))
      process.exitCode = 1;
    return;
  }
  if (command === "meters") {
    if (arg ? observing() : !stopped())
      console.log(
        await pollMeters(
          db,
          undefined,
          Date.now,
          arg ? observing : () => !stopped(),
        ),
      );
    return;
  }
  if (command === "observe-upgrade" || command === "migrate-recovery") {
    const version = selectedRelease();
    if (!version || stopped())
      throw Error("Recovery requires the selected running release");
    const current = () => !stopped() && selectedRelease() === version;
    if (command === "observe-upgrade")
      observeUpgrade(db, data, version, current);
    else {
      if (!arg || process.argv.length !== 7 || process.argv[4] !== version)
        throw Error(
          "Use migrate-recovery PROJECT SELECTED_VERSION TOKEN LIMIT",
        );
      console.log(
        migrate(
          db,
          data,
          version,
          arg,
          process.argv[5]!,
          Number(process.argv[6]),
          current,
          undefined,
          () => deliveryEnabled() && existsSync(intakeFlag),
        ),
      );
    }
    return;
  }
  if (command === "handoffs") {
    if (!stopped()) {
      console.log(reconcileHandoffs(db, () => !stopped()));
      reconcilePilot(db, () => !stopped());
    }
    return;
  }
  if (command === "check-routes") {
    if (arg && arg !== "--all") throw Error("Use check-routes [--all]");
    const report = await routeReport(db);
    console.log(
      "Live remaining allowance and reset times (Eastern). Job estimates affect preference only.",
    );
    console.table(report);
    const count = report.filter((r) => r.verified).length;
    console.log(
      count +
        "/6 verified, " +
        report.filter((r) => r.status === "ready").length +
        " ready. Billing controls require separate confirmation.",
    );
    if (!count || (arg === "--all" && count !== lanes.length))
      process.exitCode = 1;
    return;
  }
  if (command === "check-replay") {
    if (!arg || process.argv.length !== 7)
      throw Error("Use check-replay JOB PR_HEAD PATCH_SHA256 MAIN_SHA");
    console.log(
      await checkReplay(
        db,
        arg,
        process.argv[4]!,
        process.argv[5]!,
        process.argv[6]!,
        () => !stopped(),
      ),
    );
    return;
  }
  if (command === "reverify") {
    const { id, replacement, inspectedCommit } = reverifyTarget(
      process.argv.slice(3),
    );
    const active = () => !stopped() && deliveryEnabled();
    observeOperatorAction(db.db, id, "reverify");
    const draft = replacement
      ? await reverifyReplacement(
          db,
          id,
          () => active() && existsSync(intakeFlag),
          inspectedCommit,
        )
      : await reverifySaved(db, id, active);
    console.log(
      draft
        ? "Verified saved commit. Draft queued ahead of independent review."
        : "Verified saved commit and queued independent review.",
    );
    return;
  }
  if (command === "add" && arg) {
    const tasks: Task[] = JSON.parse(readFileSync(arg, "utf8"));
    const manifest = process.argv[4] === "--reviewed-manifest";
    if (process.argv[4] && process.argv[4] !== "--deliver" && !manifest)
      throw Error("Use add FILE [--deliver | --reviewed-manifest]");
    db.tx(() =>
      tasks.forEach((t) => {
        if (
          t.project === "conductor" ||
          t.work !== undefined ||
          t.idea !== undefined ||
          t.adjacent ||
          t.specialist ||
          t.subject ||
          t.planning ||
          t.lineage ||
          t.generation ||
          t.proposal ||
          t.kind === "review"
        )
          throw Error("Reserved internal task");
        if (manifest && (t.kind !== "build" || t.manual !== true))
          throw Error("Expected mandatory review manifest");
        if (!manifest && t.publish !== undefined)
          throw Error("Use --deliver explicitly");
        db.add(process.argv[4] === "--deliver" ? { ...t, publish: true } : t);
      }),
    );
    return;
  }
  if (command === "delivery" && (arg === "on" || arg === "off")) {
    if (arg === "on")
      writeFileSync(
        deliveryFlag,
        "Allow automatic delivery of eligible board work and explicitly selected local builds.",
      );
    else if (deliveryEnabled()) unlinkSync(deliveryFlag);
    db.notice(
      "delivery",
      arg === "on"
        ? "Delivery enabled for eligible new work. No historical patches imported."
        : "Delivery paused. Existing PRs left unchanged.",
    );
    return;
  }
  if (command === "inbox") {
    const args = process.argv.slice(3);
    if (marking) {
      const selection = acknowledgement(args);
      const result = liveInbox
        ? await acknowledgeLive(selection)
        : markRead(db, selection, () => "development");
      if (!result)
        throw Error(
          "Notice unavailable or request refused. Refresh the inbox.",
        );
      console.log(JSON.stringify(result));
      return;
    }
    if (arg === "--help") {
      console.log(inboxUsage);
      return;
    }
    const now = Date.now();
    console.log(
      JSON.stringify(
        inboxPage(await inbox(db, inboxContext(), now), args, now),
        null,
        2,
      ),
    );
    return;
  }
  if (command === "plan") {
    console.log(JSON.stringify(intake(db), null, 2));
    return;
  }
  if (command === "impact-scheduling" && (arg === "on" || arg === "off")) {
    db.setImpactScheduling(arg === "on");
    return;
  }
  if (command === "board-builds" && (arg === "on" || arg === "off")) {
    if (arg === "on")
      writeFileSync(
        intakeFlag,
        "Enable reviewed board scopes for local builds.",
      );
    else if (existsSync(intakeFlag)) unlinkSync(intakeFlag);
    db.event("board-builds", arg);
    return;
  }
  if (command === "scan") {
    console.log(JSON.stringify(scan()));
    return;
  }
  if (command === "tick") {
    console.log(await tick());
    return;
  }
  if (command === "review-history" && arg) {
    console.log(JSON.stringify(reviewRecords(db, arg), null, 2));
    return;
  }
  if (command === "outcome" && arg) {
    saveFeedback(db.db, arg, process.argv.slice(4));
    return;
  }
  if (command === "goal" && arg) {
    registerGoal(db, JSON.parse(readFileSync(arg, "utf8")));
    return;
  }
  if (command === "recover-patches" && arg) {
    const apply = process.argv[4] === "--deliver";
    if (process.argv[4] && !apply)
      throw Error("Use recover-patches FILE [--deliver]");
    console.log(
      prepareRecovery(db, JSON.parse(readFileSync(arg, "utf8")), apply),
    );
    return;
  }
  if (command === "reconcile" && arg) {
    if (process.argv[4] === "--retry-review" && process.argv.length === 7) {
      const { requestPilotReview } = await import("./pilot-review.ts");
      console.log(
        requestPilotReview(
          db,
          arg,
          process.argv[5]!,
          process.argv[6]!,
          () => !stopped() && deliveryEnabled(),
        ),
      );
      return;
    }
    if (process.argv.length !== 4)
      throw Error("Use reconcile JOB [--retry-review PATCH_SHA256 MAIN_SHA]");
    adopt(db, arg);
    return;
  }
  if (command === "work") {
    if (stopped()) return;
    const result = await tick(1);
    if (!/ (?:review|complete|ready|held)$/.test(result)) process.exitCode = 3;
    return;
  }
  if (command === "strategize") {
    if (!stopped()) {
      if (!arg) {
        replenish(db);
        processFindings(db, () => !stopped());
        commission(db, () => !stopped() && existsSync(intakeFlag));
      }
      strategize(db, arg);
    }
    return;
  }
  if (command === "refresh") {
    await reconcile(db, () => !stopped() && deliveryEnabled());
    return;
  }
  if (command === "main-health") {
    console.log(
      JSON.stringify(
        mainReport(db, arg === "--poll" && !stopped()).map((row) => ({
          ...row,
          protect: authority(row.project).protect,
          recovery: effort(db, row.project),
          retests: retestResults(db, row.project),
          queue: configuredRoute(row.project)?.mode ?? "unconfigured",
          reservation: integrationEntry(db, row.project),
        })),
        null,
        2,
      ),
    );
    return;
  }
  if (command === "integrate") {
    const current = () => {
      const release = installed ? selectedRelease() : "development";
      if (release)
        return { release, paused: stopped(), delivery: deliveryEnabled() };
    };
    processAssignments(db, current, undefined, Date.now() + 15000);
    advance(
      db,
      () => !!current() && !stopped() && deliveryEnabled(),
      Date.now() + 45000,
    );
    return;
  }
  if (command === "cycle" || command === "discover") {
    if (stopped()) return;
    const start = Date.now();
    mainReport(db, true, start + 20000);
    wakeRetries(db, start);
    db.event("cycle", "started");
    const active = () => writerAdmitted() && deliveryEnabled() && !stopped();
    if (command === "cycle") advance(db, active, start + 3 * 60000);
    const enabled = () =>
      !stopped() && existsSync(intakeFlag) && Date.now() - start < 5 * 60000;
    discoverReplacements(db, () => enabled() && active());
    recoverBoardPreflight(db, () => enabled() && active());
    recoverTargets(db, () => enabled() && active());
    if (enabled()) intake(db, enabled);
    const path = join(data, "backlog.json");
    let lastScan = NaN;
    try {
      if (existsSync(path))
        lastScan = Date.parse(JSON.parse(readFileSync(path, "utf8")).at);
    } catch {
      db.event("scan", "Unreadable snapshot. Refreshing.");
    }
    if (
      !Number.isFinite(lastScan) ||
      lastScan > start ||
      start - lastScan >= 30 * 60000
    ) {
      const snapshot = scan();
      for (const item of snapshot) {
        if ("error" in item) db.event(item.project, item.error);
      }
      watch(db);
    }
    if (!stopped()) {
      try {
        scanPilots(db);
      } catch {
        db.event("conductor", "Pilot comment scan unavailable. Will retry.");
      }
    }
    if (command === "discover") return;
    const value = await tick(jobLimit, start);
    admitWriter(file);
    db.event("cycle", value);
    // Publish a newly reviewed change promptly. Poll CI once per cycle.
    advance(db, active, start + 65 * 60000, true);
    return;
  }
  if (command === "status") {
    console.log(
      "Mode:",
      stopped() ? (grant ? "paused (monitoring)" : "paused") : "active",
      "Board builds:",
      existsSync(intakeFlag) ? "on" : "off",
      "Impact scheduling:",
      db.impactScheduling ? "on" : "off",
      "Delivery:",
      deliveryEnabled() ? "on" : "off",
      "Unread:",
      db.db.prepare("SELECT count(*) AS n FROM pending_notices").get()?.n,
      "Service:",
      db.db
        .prepare("SELECT phase FROM pulses WHERE id='@supervisor' AND at>?")
        .get(Date.now() - 90000)?.phase ?? "offline",
      "Cutoff:",
      new Date(cutoff).toISOString(),
    );
    const rows = db.db.prepare("SELECT lane,reading FROM workers").all();
    console.table(
      lanes.map((lane) => {
        const row = rows.find((r) => r.lane === lane);
        return {
          lane,
          routing: db.routes()?.includes(lane) ? "native" : "inactive",
          lastKnownRemaining: row
            ? JSON.parse(String(row.reading))
                .map(
                  (w: Meter["windows"][number]) =>
                    String(w.windowDurationMins / 60) +
                    "h " +
                    (100 - w.usedPercent) +
                    "%",
                )
                .join(", ")
            : "offline",
        };
      }),
    );
    console.table(db.status());
    console.table(
      db.db
        .prepare(
          "SELECT job,stage,attempt,pr,branch FROM deliveries ORDER BY updated DESC LIMIT 20",
        )
        .all(),
    );
    console.table(
      db.db
        .prepare(
          "SELECT datetime(time/1000,'unixepoch','localtime') AS time,job,detail FROM events ORDER BY rowid DESC LIMIT 6",
        )
        .all(),
    );
    return;
  }
  throw Error(
    "Use commission-preview, commission-seal SHA256, pilot ISSUE [--scheduled], resume-board BUILD_ID REVIEWED_MAIN_SHA, authorize-repair BUILD_ID PATCH_SHA256 --effort max, approve-pr BUILD_ID PATCH_SHA256, status, report, review-history ROOT, meters, handoffs, strategize [PROJECT], goal FILE, reconcile JOB, inbox --help, delivery on|off, check-project [PROJECT], recheck-ci PROJECT PR... [--resume], check-github, check-routes [--all], connect-meters, connect-all [--resume], connect LANE, disable LANE, once LANE JOB, scan, plan, board-builds on|off, impact-scheduling on|off, add FILE [--deliver | --reviewed-manifest], recover-patches FILE [--deliver], reverify JOB [--inspected-commit FULL_SHA], tick, cycle, monitor on, emergency-stop, stop or resume",
  );
}
try {
  await main();
} catch (e) {
  const msg = e instanceof Error ? e.message.slice(0, 300) : "command failed";
  if (!inspect && !marking && writerAdmitted()) {
    db.event("error", msg);
    if (
      ["cycle", "integrate", "strategize", "refresh", "discover"].includes(
        command,
      ) &&
      !msg.startsWith("Worker failed.") &&
      writerAdmitted()
    )
      db.notice("cycle", "Scheduler failed. Check status.");
  }
  console.error(msg);
  process.exitCode = 1;
} finally {
  if (command === "cycle" && !stopped()) await sendAlerts();
  db.db.close();
}
