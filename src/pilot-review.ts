import { control, flow } from "./delivery.ts";
import { checkIntent } from "./inflight.ts";
import { detail, openPulls, pullConflict, trustedTip } from "./intake.ts";
import { assignment } from "./pilot.ts";
import {
  checkExportPin,
  checkPilot,
  pilotKey,
  pilotProject,
} from "./pilot-scope.ts";
import { checkTask, type Task } from "./policy.ts";
import { digest, sealedPatch } from "./publisher.ts";
import { recoveryRestrictions } from "./recovery-restrictions.ts";
import type { Queue } from "./state.ts";

const failedFetch =
  "Command failed: git fetch --no-write-fetch-head --depth=1 https://github.com/richard-berg/conductor.git refs/heads/main";
const key = (id: string) => "pilot-review-retry:" + id;

function checkPanel(q: Queue, t: Task, hash: string, stage: string) {
  const f = flow(q, t);
  if (
    !t.brief ||
    t.kind !== "build" ||
    t.project !== pilotProject ||
    !f ||
    f.stage !== stage ||
    f.digest !== hash ||
    f.project !== pilotProject ||
    f.pr !== null ||
    f.tree !== null ||
    f.head !== null ||
    f.feedback ||
    q.paused(pilotProject) ||
    recoveryRestrictions(q.db, pilotProject, f.root, t.id).length ||
    q.db.prepare("SELECT 1 FROM revisions WHERE root=?").get(f.root) ||
    q.db.prepare("SELECT 1 FROM panel_results WHERE subject=?").get(t.id) ||
    !q.db
      .prepare(
        "SELECT 1 FROM jobs WHERE id=? AND status='held' AND reason='Specialist review needs attention' AND task=?",
      )
      .get(t.id, JSON.stringify(t)) ||
    ["restore:", "correction:", "grant:", "recovery:"].some(
      (k) => control(q, k + t.id) !== undefined,
    )
  )
    throw Error("Expected an unpublished pilot interrupted before review");
  checkTask(t);
  const replay = q.db
    .prepare("SELECT previous FROM integrations WHERE job=? AND mode='replay'")
    .get(t.id);
  // A repair after replay starts on the replayed base, which may
  // differ from the root. Earlier direct repairs only have the root.
  const repair = control(q, "pilot-repair-parent:" + t.id);
  if (replay && repair !== undefined)
    throw Error("Ambiguous pilot predecessor");
  const previous = replay ? String(replay.previous) : (repair ?? f.root);
  if (
    previous !== f.root &&
    recoveryRestrictions(q.db, pilotProject, f.root, previous).length
  )
    throw Error("Restricted predecessor");
  checkPilot(q, t, previous);
  checkIntent(q, t);
  const saved = JSON.parse(control(q, "export:" + t.id) ?? "null");
  const grant = JSON.parse(control(q, pilotKey(t.brief.issue)) ?? "null");
  if (
    !["operator", "operator-tables"].includes(grant?.source) ||
    saved?.task !== digest(JSON.stringify(t)) ||
    saved.patch !== hash
  )
    throw Error("Pilot evidence changed");
  const reviews = q.db
    .prepare(
      `SELECT j.status,j.reason,json_extract(j.task,'$.specialist') role,
   EXISTS(SELECT 1 FROM history h WHERE h.job=j.id AND h.phase='model') launched FROM jobs j
   WHERE json_extract(j.task,'$.subject')=? OR json_extract(j.task,'$.parent')=?`,
    )
    .all(t.id, t.id);
  if (
    !reviews.some((r) => r.role && r.reason === failedFetch) ||
    reviews.some(
      (r) =>
        r.status !== "held" ||
        r.launched ||
        ![
          failedFetch,
          "Review subject is no longer active",
          "Specialist review needs attention",
        ].includes(String(r.reason)),
    )
  )
    throw Error("Only a checkout failure before any review turn can retry");
  return f;
}

function observe(t: Task, base: string, hash: string) {
  const issue = detail(pilotProject, t.brief!.issue);
  const fresh = assignment(issue, base, !!t.brief!.tables);
  if (
    fresh.brief?.issue !== t.brief!.issue ||
    fresh.brief?.hash !== t.brief!.hash ||
    pullConflict(issue, openPulls(pilotProject)) ||
    digest(sealedPatch(t, hash)) !== hash ||
    trustedTip(pilotProject) !== base
  )
    throw Error("Reassess the issue, saved patch and main");
}

// Explicit operator reassessment of the same sealed bytes on one reviewed
// main. The normal replay must still prove an identical patch and reverify.
export function requestPilotReview(
  q: Queue,
  id: string,
  hash: string,
  base: string,
  active: () => boolean,
  inspect = observe,
) {
  if (!active() || !/^[a-f0-9]{64}$/.test(hash) || !/^[a-f0-9]{40}$/.test(base))
    throw Error(
      "Expected active supervisor, patch digest and reviewed main SHA",
    );
  const t: Task = JSON.parse(
    String(
      q.db.prepare("SELECT task FROM jobs WHERE id=?").get(id)?.task ?? "null",
    ),
  );
  if (!t || t.id !== id || t.base === base)
    throw Error("Expected a pilot on an older base");
  checkPanel(q, t, hash, "held");
  inspect(t, base, hash);
  return q.tx(() => {
    if (!active()) throw Error("Delivery paused");
    const f = checkPanel(q, t, hash, "held");
    // Bind the export to this issue, including successor IDs created by
    // replay or recovery after an interruption. Never replace a prior pin.
    q.db
      .prepare("INSERT INTO controls VALUES(?,?)")
      .run("pilot-export-base:" + t.brief!.issue, base);
    q.db
      .prepare("INSERT INTO controls VALUES(?,?)")
      .run(key(id), JSON.stringify({ base, hash }));
    if (
      !q.db
        .prepare(
          "UPDATE deliveries SET stage='refresh',updated=? WHERE job=? AND stage='held' AND digest=?",
        )
        .run(Date.now(), id, hash).changes
    )
      throw Error("Lost delivery");
    q.event(
      id,
      "Operator requested fresh verification and review of " +
        hash +
        " on " +
        base,
    );
    return { id, base, hash, attempt: f.attempt };
  });
}

export function reviewedPilotBase(q: Queue, t: Task, base: string) {
  checkExportPin(q, t, base);
  const value = control(q, key(t.id));
  if (value === undefined) return;
  const pin = JSON.parse(value);
  if (base !== pin.base) throw Error("Reviewed main moved");
  checkPanel(q, t, pin.hash, "replaying");
  return base;
}
