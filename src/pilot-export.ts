import { isDeepStrictEqual } from "node:util";
import { checkIntent } from "./inflight.ts";
import {
  detail,
  openPulls,
  prepare,
  pullConflict,
  trustedTip,
  type Issue,
} from "./intake.ts";
import { assignment } from "./pilot.ts";
import {
  checkPilot,
  pilotKey,
  pilotProject as project,
  pinPilot,
} from "./pilot-scope.ts";
import { ensureMirror } from "./projects.ts";
import { recoveryRestrictions } from "./recovery-restrictions.ts";
import type { Queue } from "./state.ts";

// Operator reauthorization for a fresh checkout after the original worker
// failed to export. No import of partial bytes, edits to history or transfer
// of verification or review evidence. Never a way to restart a repair.
export function retryPilotExport(
  q: Queue,
  issue: number,
  base: string,
  active: () => boolean,
  observe = observePilot,
) {
  if (
    !Number.isSafeInteger(issue) ||
    issue < 1 ||
    !/^[a-f0-9]{40}$/.test(base) ||
    !active() ||
    q.paused(project)
  )
    throw Error("Expected an active pilot, issue and reviewed main SHA");
  const row = q.db
    .prepare("SELECT value FROM controls WHERE name=?")
    .get(pilotKey(issue));
  const grant = JSON.parse(String(row?.value ?? "{}"));
  if (!["operator", "operator-tables"].includes(grant.source))
    throw Error("Expected an operator pilot");
  const fresh = observe(q, issue, base, grant.source === "operator-tables");
  if (fresh.number !== issue) throw Error("Unexpected pilot issue");
  const approved = assignment(
    fresh,
    grant.base,
    grant.source === "operator-tables",
  );
  const id = approved.id;
  return q.tx(() => {
    if (
      !active() ||
      q.paused(project) ||
      row?.value !==
        q.db
          .prepare("SELECT value FROM controls WHERE name=?")
          .get(pilotKey(issue))?.value
    )
      throw Error("Pilot authority changed");
    const jobs = q.db
      .prepare(
        `SELECT id,status,reason,task FROM jobs WHERE project=?
      AND json_extract(task,'$.brief.issue')=?`,
      )
      .all(project, issue);
    const job = jobs[0];
    const prior = JSON.parse(String(job?.task ?? "null"));
    const next = { ...approved, id: id + "-export-retry", base };
    if (
      jobs.length !== 1 ||
      job?.id !== id ||
      job.status !== "held" ||
      !/^Command failed: pwsh -NoProfile -File [^\r\n]+[\\/]validation[\\/]save\.ps1 -Container [a-f0-9]{64} -Files /.test(
        String(job.reason),
      ) ||
      !isDeepStrictEqual(prior, { ...approved, base: prior?.base }) ||
      q.db
        .prepare("SELECT 1 FROM deliveries WHERE job=? OR root=?")
        .get(id, id) ||
      q.db.prepare("SELECT 1 FROM revisions WHERE root=?").get(id) ||
      q.db.prepare("SELECT 1 FROM integrations WHERE job=?").get(id) ||
      q.db
        .prepare("SELECT 1 FROM controls WHERE name IN (?,?,?,?,?)")
        .get(
          "export:" + id,
          "partial:" + id,
          "grant:" + id,
          "recovery:" + id,
          "extra-repair:" + id,
        ) ||
      recoveryRestrictions(q.db, project, id, id).length
    )
      throw Error(
        "Expected one unchanged failed pilot export without a delivery or hold",
      );
    checkPilot(q, prior);
    checkIntent(q, prior);
    q.db
      .prepare("INSERT INTO controls VALUES(?,?)")
      .run("pilot-export-base:" + issue, base);
    pinPilot(q, prior, next);
    q.add(next, id, {previous:id,reason:"retry",operator:true});
    q.event(
      next.id,
      "Operator requested fresh local build after failed export of " +
        id +
        " on " +
        base,
    );
    return { id: next.id, base, paths: next.paths };
  });
}

function observePilot(
  q: Queue,
  issue: number,
  base: string,
  tables: boolean,
): Issue {
  const current = detail(project, issue);
  const t = assignment(current, base, tables);
  if (current.number !== issue || pullConflict(current, openPulls(project)))
    throw Error("Check issue and open pulls");
  ensureMirror(project);
  const ready = prepare(q, t, true);
  if (ready !== "eligible") throw Error(ready);
  if (trustedTip(project) !== base) throw Error("Reviewed main moved");
  return current;
}
