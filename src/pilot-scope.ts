import { isDeepStrictEqual } from "node:util";
import { maintenance } from "./registry.ts";
import { benefitPrompt } from "./benefit.ts";
import type { Task } from "./policy.ts";
import type { Queue } from "./state.ts";

export const pilotProject = "conductor";

// This is a host policy. Neither issue text nor a candidate selects paths.
export function dashboardScope(issue: number, tables = false) {
  const existing = "test/dashboard-issue-7.test.ts";
  if (tables && issue === 7)
    throw Error("Cannot recreate the existing dashboard test");
  const test = "test/dashboard-issue-" + issue + ".test.ts";
  return {
    paths: [
      "src/dashboard-help.js",
      "src/dashboard.html",
      ...(tables ? ["src/issues.js", "src/table-tools.js", existing] : []),
      test,
    ],
    create: [test],
  };
}

export const directedBuild = (task: Task) =>
  task.project === pilotProject &&
  (task.parent ?? task.subject ?? task.id).startsWith("draft-dashboard-");
export const pilotKey = (issue: number, task?: Task) =>
  (task && directedBuild(task) ? "draft:dashboard:" : "pilot:dashboard:") +
  issue;
const basePin = (t: Task, base: string) =>
  (directedBuild(t) ? "draft-pin:" : "pilot-pin:") + t.brief!.issue + ":" + base;

// Fixed-base decisions, including every legacy draft, stay fixed. Only a
// separately selected supervisor decision can enter clean reconciliation.
export function permitsDraftReplay(q: Queue, t: Task) {
  if (!directedBuild(t) || !t.brief) return false;
  const raw = q.db.prepare("SELECT value FROM controls WHERE name=?").get(pilotKey(t.brief.issue,t));
  const grant = JSON.parse(String(raw?.value ?? "null"));
  return grant?.source === "operator-draft" &&
    grant.id === "draft-dashboard-" + t.brief.issue &&
    grant.start === true && grant.cleanReplay === true &&
    grant.publishDraft === true && grant.ci === true &&
    grant.ready === false && grant.merge === false && grant.release === false &&
    grant.hash === t.brief.hash && grant.objective === t.objective;
}

// A directed reporting grant covers one fixed read-only task shape. Keep
// private pilot briefs, prior reviewer feedback and queue history out of it.
export function conductorReport(base: string, stamp: string): Task {
  return {
    id: "reserve-conductor-" + stamp,
    project: pilotProject,
    base,
    kind: "audit",
    planning: true,
    paths: [],
    priority: 6,
    objective:
      "Read only the pinned source and tests. Report reproducible deviations from documented behavior. Never propose new features or change policy. Keep sensitive evidence private. Do not implement fixes. Return report as a plain JSON array of up to four findings, [] if none. Each item contains only mode (fix, maintenance or test), title, acceptance, source (tracked file), line (positive number), dependsOn and decision (both null), and benefit. " +
      benefitPrompt,
  };
}
export function isConductorReport(t: Task) {
  if (t.project !== pilotProject || maintenance(t.project) !== "report")
    return false;
  const stamp = /^reserve-conductor-([a-z0-9]+)$/.exec(t.id)?.[1];
  return !!stamp && isDeepStrictEqual(t, conductorReport(t.base, stamp));
}
export function checkPilot(q: Queue, t: Task, retryOf?: string) {
  if (isConductorReport(t)) return;
  const n = t.brief?.issue;
  if (
    !n ||
    !t.manual ||
    t.publish ||
    t.issue ||
    t.fixture ||
    t.regression !== undefined ||
    t.lane ||
    t.proposal ||
    t.reviewSources ||
    t.work ||
    t.planning ||
    (t.kind === "audit" && !t.specialist)
  )
    throw Error("Conductor requires a directed local pilot assignment");
  const row = q.db
    .prepare("SELECT value FROM controls WHERE name=?")
    .get(pilotKey(n, t));
  if (!row) throw Error("Missing directed pilot approval");
  const grant = JSON.parse(String(row.value));
  const tables = grant.source === "operator-tables";
  const scope = dashboardScope(n, tables);
  if (
    t.brief!.tables !== (tables ? true : undefined) ||
    JSON.stringify(t.paths) !== JSON.stringify(scope.paths) ||
    JSON.stringify(t.create) !== JSON.stringify(scope.create)
  )
    throw Error("Outside the approved dashboard scope");
  // Only the host retry and repair paths supply a predecessor. Review
  // tasks inherit the same issue from their recorded build.
  const predecessor = t.kind === "build" ? retryOf : (t.parent ?? t.subject);
  const parent = q.db
    .prepare("SELECT value FROM controls WHERE name=?")
    .get("pilot-parent:" + t.id);
  const pins = parent ? JSON.parse(String(parent.value)) : undefined;
  const previousBase =
    pins && pins[0] === predecessor && pins[2] === t.base ? pins[1] : t.base;
  if (
    ((t.kind !== "build" || t.id !== grant.id) &&
      (!predecessor ||
        !q.db
          .prepare(
            "SELECT 1 FROM jobs WHERE id=? AND project=? AND json_extract(task,'$.kind')='build' AND json_extract(task,'$.brief.issue')=? AND json_extract(task,'$.base')=? AND json_extract(task,'$.brief.hash')=?",
          )
          .get(predecessor, pilotProject, n, previousBase, grant.hash))) ||
    grant.hash !== t.brief!.hash ||
    (grant.base !== t.base &&
      !q.db
        .prepare("SELECT 1 FROM controls WHERE name=? AND value=?")
        .get(basePin(t,t.base), row.value!)) ||
    (!t.specialist && grant.objective !== t.objective)
  )
    throw Error("Pilot assignment changed");
}
export function checkExportPin(q: Queue, t: Task, base: string) {
  if (t.project !== pilotProject || !t.brief) return;
  const pin = q.db
    .prepare("SELECT value FROM controls WHERE name=?")
    .get((directedBuild(t) ? "draft-export-base:" : "pilot-export-base:") + t.brief.issue);
  if (pin && pin.value !== base)
    throw Error("Operator-reviewed pilot export base moved");
}
// A replay derives a pin only from an existing assignment and its
// original grant. The operator's grant is immutable, including the old base.
export function pinPilot(q: Queue, prior: Task, next: Task) {
  if (prior.project !== "conductor") return;
  checkExportPin(q, prior, next.base);
  const n = prior.brief?.issue;
  const grant =
    n &&
    q.db.prepare("SELECT value FROM controls WHERE name=?").get(pilotKey(n, prior))
      ?.value;
  const source = q.db.prepare("SELECT task FROM jobs WHERE id=?").get(prior.id);
  if (
    !grant ||
    directedBuild(prior) !== directedBuild(next) ||
    (directedBuild(prior) && (!permitsDraftReplay(q,prior) ||
      !q.db.isTransaction || !q.db.prepare("SELECT 1 FROM deliveries WHERE job=? AND stage='replaying' AND root=?").get(prior.id,"draft-dashboard-"+n))) ||
    source?.task !== JSON.stringify(prior) ||
    q.paused(prior.project) ||
    next.publish ||
    next.project !== prior.project ||
    next.objective !== prior.objective ||
    next.brief?.issue !== n ||
    next.brief?.hash !== prior.brief?.hash ||
    next.brief?.tables !== prior.brief?.tables ||
    JSON.stringify(next.paths) !== JSON.stringify(prior.paths) ||
    JSON.stringify(next.create) !== JSON.stringify(prior.create)
  )
    throw Error("Pilot replay scope changed");
  const old = JSON.parse(String(grant));
  if (
    old.hash !== prior.brief?.hash ||
    old.objective !== prior.objective ||
    (old.base !== prior.base &&
      !q.db
        .prepare("SELECT 1 FROM controls WHERE name=? AND value=?")
        .get(basePin(prior,prior.base), grant))
  )
    throw Error("Pilot grant changed");
  q.db
    .prepare("INSERT OR REPLACE INTO controls VALUES(?,?)")
    .run(basePin(next,next.base), grant);
  if (prior.id !== next.id)
    q.db
      .prepare("INSERT INTO controls VALUES(?,?)")
      .run(
        "pilot-parent:" + next.id,
        JSON.stringify([prior.id, prior.base, next.base]),
      );
}
