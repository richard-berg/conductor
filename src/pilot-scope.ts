import type { Task } from "./policy.ts";
import type { Queue } from "./state.ts";

export const pilotProject = "conductor";

// This is a host policy. Neither issue text nor a candidate selects paths.
export function dashboardScope(issue: number) {
  const test = "test/dashboard-issue-" + issue + ".test.ts";
  return {
    paths: ["src/dashboard-help.js", "src/dashboard.html", test],
    create: [test],
  };
}

export const pilotKey = (issue: number) => "pilot:dashboard:" + issue;

export function checkPilot(q: Queue, t: Task, retryOf?: string) {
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
  const scope = dashboardScope(n);
  if (
    JSON.stringify(t.paths) !== JSON.stringify(scope.paths) ||
    JSON.stringify(t.create) !== JSON.stringify(scope.create)
  )
    throw Error("Outside the approved dashboard scope");
  const row = q.db
    .prepare("SELECT value FROM controls WHERE name=?")
    .get(pilotKey(n));
  if (!row) throw Error("Missing directed pilot approval");
  const grant = JSON.parse(String(row.value));
  // Only the host retry and repair paths supply a predecessor. Review
  // tasks inherit the same issue from their recorded build.
  const predecessor = t.kind === "build" ? retryOf : (t.parent ?? t.subject);
  if (
    ((t.kind !== "build" || t.id !== grant.id) &&
      (!predecessor ||
        !q.db
          .prepare(
            "SELECT 1 FROM jobs WHERE id=? AND project=? AND json_extract(task,'$.kind')='build' AND json_extract(task,'$.brief.issue')=? AND json_extract(task,'$.base')=? AND json_extract(task,'$.brief.hash')=?",
          )
          .get(predecessor, pilotProject, n, t.base, grant.hash))) ||
    grant.hash !== t.brief!.hash ||
    grant.base !== t.base ||
    (!t.specialist && grant.objective !== t.objective)
  )
    throw Error("Pilot assignment changed");
}
