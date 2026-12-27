import { createHash } from "node:crypto";
import type { Queue } from "./state.ts";

export type Target = {
  repo: string;
  branch: string;
  workflow: number;
  jobs: string[];
};
// Trusted adapter normalizes GitHub Actions results, never raw logs.
export type Run = {
  sha: string;
  id: number;
  attempt: number;
  event: string;
  workflow: number;
  jobs: Record<string, string>;
  signals?: Record<string, string>;
  conclusion?: string | null;
};
export type Evidence = {
  sha: string;
  id: number;
  attempt: number;
  at: number;
  link: string;
};
export type Incident = {
  key: string;
  job: string;
  first: Evidence;
  last: Evidence;
  intermediateLinks?: string[];
  bases?: string[];
  affectedPRs?: number[];
};
export type Health = {
  cursor?: number;
  observed?: Record<number, number>;
  tipAttempt?: Pick<Run, "sha" | "id" | "attempt">;
  scanPage?: number;
  tip: string;
  good?: string;
  goodEvidence?: Evidence;
  evidence?: Evidence;
  reason?: string;
  uncertainSince?: number;
  at: number;
  next: number;
  status:
    | "green"
    | "red"
    | "pending"
    | "missing"
    | "cancelled"
    | "unavailable"
    | "stale";
  run?: Run;
  open: Incident[];
};
export function targetKey(t: Target) {
  return JSON.stringify([t.repo, t.branch, t.workflow, t.jobs]);
}
function init(q: Queue) {
  q.db
    .exec(`CREATE TABLE IF NOT EXISTS target_health(target TEXT PRIMARY KEY,value TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS incident_history(target TEXT NOT NULL,incident TEXT NOT NULL,recovery TEXT NOT NULL);`);
}
export function health(q: Queue, t: Target): Health | undefined {
  if (q.readOnly && !q.hasTable("target_health")) return;
  if (!q.readOnly) init(q);
  const row = q.db
    .prepare("SELECT value FROM target_health WHERE target=?")
    .get(targetKey(t));
  if (!row) return;
  const state: Health = JSON.parse(String(row.value));
  // A missing or unavailable legacy poll retained the last run on the
  // same tip. Recover its ordering without changing the current status.
  const run = state.run;
  if (
    state.goodEvidence === undefined &&
    (state.status === "green" ||
      state.status === "unavailable" ||
      state.status === "missing") &&
    state.open?.length === 0 &&
    run &&
    run.event === "push" &&
    run.workflow === t.workflow &&
    typeof run.sha === "string" &&
    /^[a-f0-9]{40}$/.test(run.sha) &&
    run.sha === state.tip &&
    run.sha === state.good &&
    Number.isSafeInteger(run.id) &&
    run.id > 0 &&
    Number.isSafeInteger(run.attempt) &&
    run.attempt > 0 &&
    Number.isSafeInteger(state.at) &&
    state.at >= 0 &&
    (state.observed?.[run.id] === undefined ||
      state.observed[run.id] === run.attempt) &&
    (run.conclusion === undefined || run.conclusion === "success") &&
    t.jobs.length > 0 &&
    t.jobs.every((job) => run.jobs?.[job] === "success")
  )
    state.goodEvidence = link(t, run, state.at);
  return state;
}
type Attempt = Pick<Run, "id" | "attempt">;
function newer(a: Attempt, b: Attempt) {
  return a.id > b.id || (a.id === b.id && a.attempt > b.attempt);
}
export function incidentId(project: string, i: Incident) {
  return createHash("sha256")
    .update(JSON.stringify([project, i.first.id, i.first.attempt, i.key]))
    .digest("hex");
}

export function alertIncident(
  q: Queue,
  project: string,
  branch: string,
  i: Incident,
  recovery?: Evidence,
) {
  if (
    q.db
      .prepare("INSERT OR IGNORE INTO controls VALUES(?,?)")
      .run("main-alert:" + incidentId(project, i), i.first.link).changes
  )
    q.notice(
      "main-" + project,
      `${project}/${branch} push failed (${i.job}). ` +
        (recovery
          ? `${i.first.link} Recovered on a verified push. ${recovery.link}`
          : "Operator should inspect the failure and any in-flight integrations in main-health. " +
            i.first.link),
    );
}

function link(t: Target, r: Run, at: number): Evidence {
  return {
    sha: r.sha,
    id: r.id,
    attempt: r.attempt,
    at,
    link:
      "https://github.com/" +
      t.repo +
      "/actions/runs/" +
      r.id +
      "/attempts/" +
      r.attempt,
  };
}
function failedJobs(t: Target, run: Run) {
  return t.jobs
    .filter(
      (job) => run.jobs[job] === "failure" || run.jobs[job] === "timed_out",
    )
    .map((job) => ({
      job,
      key: JSON.stringify([job, run.signals?.[job] ?? null]),
    }));
}
function extendIncident(current: Incident, evidence: Evidence) {
  // Keep links for queued operator fixes, including late historical runs.
  const latest = newer(evidence, current.last);
  const other = latest ? current.last : evidence;
  if (latest) current.last = evidence;
  if (other.link !== current.first.link && other.link !== current.last.link) {
    const links = (current.intermediateLinks ??= []);
    if (!links.includes(other.link)) links.push(other.link);
  }
  current.bases = [
    ...new Set([...(current.bases ?? [current.first.sha]), evidence.sha]),
  ].slice(-100);
}
function appendRecovered(q: Queue, t: Target, run: Run, at: number) {
  // A signal can recur. Only amend the incident spanning this attempt.
  for (const { key } of failedJobs(t, run)) {
    const row = q.db
      .prepare(
        `SELECT rowid, incident FROM incident_history
       WHERE target=? AND json_extract(incident,'$.key')=?
       AND (json_extract(incident,'$.first.id'), json_extract(incident,'$.first.attempt')) <= (?,?)
       AND (json_extract(recovery,'$.id'), json_extract(recovery,'$.attempt')) > (?,?)
       ORDER BY rowid DESC LIMIT 1`,
      )
      .get(targetKey(t), key, run.id, run.attempt, run.id, run.attempt);
    if (!row) continue;
    const incident: Incident = JSON.parse(String(row.incident));
    extendIncident(incident, link(t, run, at));
    q.db
      .prepare("UPDATE incident_history SET incident=? WHERE rowid=?")
      .run(JSON.stringify(incident), row.rowid!);
  }
}
function failures(t: Target, state: Health, run: Run) {
  const failed = failedJobs(t, run);
  const evidence = link(t, run, state.at);
  for (const { job, key } of failed) {
    const current = state.open.find(
      (i) =>
        i.key === key ||
        (i.job === job &&
          i.last.id === run.id &&
          i.last.attempt === run.attempt),
    );
    if (current) extendIncident(current, evidence);
    else state.open.push({ key, job, first: evidence, last: evidence });
  }
  return failed.length > 0;
}
export type Poll = {
  project: string;
  missed: Run[];
  cursor: number;
  observed: Record<number, number>;
  tipAttempt?: Pick<Run, "sha" | "id" | "attempt">;
  scanPage?: number;
  reason?: string;
};
export function observe(
  q: Queue,
  t: Target,
  sha: string,
  runs: Run[] | null,
  now: number,
  poll?: Poll,
) {
  const save = () => {
    const previous = health(q, t);
    if (previous && previous.at > now) return previous;
    const state: Health = {
      ...previous,
      tip: sha,
      at: now,
      next: now + 120000,
      status: runs ? "missing" : "unavailable",
      open: previous?.open ?? [],
    };
    delete state.reason;
    delete state.evidence;
    if (poll) {
      state.observed = poll.observed;
      state.cursor = poll.cursor;
      if (
        poll.tipAttempt &&
        (state.tipAttempt?.sha !== poll.tipAttempt.sha ||
          newer(poll.tipAttempt, state.tipAttempt))
      )
        state.tipAttempt = poll.tipAttempt;
      if (poll.scanPage) state.scanPage = poll.scanPage;
      else delete state.scanPage;
      // History supplies negative evidence only. Never replace the live tip
      // or its attempt watermark while replaying an older failure.
      for (const r of poll.missed) {
        if (state.goodEvidence && newer(state.goodEvidence, r))
          appendRecovered(q, t, r, now);
        else failures(t, state, r);
      }
    }
    if (previous?.tip !== sha) delete state.run;
    const matching = runs
      ?.filter(
        (r) => r.sha === sha && r.workflow === t.workflow && r.event === "push",
      )
      .sort((a, b) => b.id - a.id || b.attempt - a.attempt);
    const run = matching?.[0];
    if (
      run &&
      ((state.run && newer(state.run, run)) ||
        (state.tipAttempt?.sha === sha && newer(state.tipAttempt, run)))
    ) {
      state.status = previous?.status === "cancelled" ? "cancelled" : "stale";
    } else if (run) {
      const old = state.run;
      state.run = run;
      state.evidence = link(t, run, now);
      const results = t.jobs.map((job) => run.jobs[job]);
      const red = failures(t, state, run);
      // A completed failure cannot turn green on the same attempt, even
      // after an outage. A rerun needs its own complete evidence.
      const conflict =
        old &&
        !newer(run, old) &&
        t.jobs.some(
          (job) =>
            ["failure", "timed_out", "cancelled"].includes(old.jobs[job]!) &&
            old.jobs[job] !== run.jobs[job],
        );
      if (conflict) state.run = old;
      if (red) state.status = "red";
      else if (conflict) state.status = "stale";
      else if (results.includes("pending")) state.status = "pending";
      else if (results.includes("cancelled")) state.status = "cancelled";
      else if (
        !poll?.reason &&
        results.length &&
        results.every((r) => r === "success") &&
        (run.conclusion === undefined || run.conclusion === "success")
      )
        state.status = state.open.some((i) => !newer(run, i.last))
          ? "stale"
          : "green";
    }
    if (state.status === "green") {
      state.good = sha;
      state.goodEvidence = state.evidence!;
      for (const incident of state.open) {
        // The same incident key suppresses a second notice for prior alerts.
        if (poll)
          alertIncident(
            q,
            poll.project,
            t.branch,
            incident,
            state.goodEvidence,
          );
        q.db
          .prepare("INSERT INTO incident_history VALUES(?,?,?)")
          .run(
            targetKey(t),
            JSON.stringify(incident),
            JSON.stringify(state.evidence),
          );
      }
      if (poll && state.open.length)
        q.event(
          "main-" + poll.project,
          "Verified target recovery on " + sha + " " + state.evidence!.link,
        );
      state.open = [];
    }
    if (state.status === "green" || state.status === "red")
      delete state.uncertainSince;
    else {
      state.uncertainSince ??= now;
      state.reason =
        poll?.reason ??
        {
          unavailable: "GitHub access or evidence validation failed",
          missing: run
            ? "Incomplete required push jobs or unsuccessful workflow"
            : "No matching push run for the target tip",
          pending: "Waiting for push checks",
          cancelled: "Push run cancelled. Await a complete run",
          stale: "Older or inconsistent run attempt",
        }[state.status];
    }
    if (poll && state.open.length) {
      // These PRs are waiting behind the hold. This is not attribution.
      const prs = q.db
        .prepare(
          "SELECT DISTINCT pr FROM deliveries WHERE project=? AND stage IN ('ci','merging') AND pr IS NOT NULL ORDER BY pr",
        )
        .all(poll.project);
      for (const incident of state.open) {
        incident.affectedPRs = [
          ...new Set([
            ...(incident.affectedPRs ?? []),
            ...prs.map((p) => Number(p.pr)),
          ]),
        ];
        alertIncident(q, poll.project, t.branch, incident);
      }
    }
    q.db
      .prepare("INSERT OR REPLACE INTO target_health VALUES(?,?)")
      .run(targetKey(t), JSON.stringify(state));
    return state;
  };
  return q.db.isTransaction ? save() : q.tx(save);
}
