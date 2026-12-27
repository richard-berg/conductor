import { createHash } from "node:crypto";
import {
  health,
  observe,
  type Poll,
  type Run,
  type Target,
} from "./main-health.ts";
import { projectNames, spec } from "./registry.ts";
import type { Queue } from "./state.ts";
import { run } from "./host.ts";
import { identities } from "./repository-identity.ts";
export { identities };
type Source = Target & { repositoryId: number; project: string };
// Push coverage is reviewed separately from PR and merge_group checks.
// Keep the existing ordering for persisted target keys.
const pushJobs: Record<string, string[]> = {
  "beancount-household:main": ["lint", "test", "typecheck"],
  "cantori-attendance:main": ["typecheck", "lint", "test"],
  "conductor:main": ["check (ubuntu-24.04)", "check (windows-2025)"],
  "honest-onions:main": [
    "typecheck",
    "lint",
    "test",
    "fixtures",
    "format",
    "action-pins",
  ],
  "monday-to-azure:main": ["typecheck", "lint", "test"],
  "tactus:main": [
    "typecheck",
    "lint",
    "test",
    "format",
    "action-pins",
    "migrations",
  ],
};
export function targetFor(project: string): Source | undefined {
  const entry = spec(project),
    ids = identities[project];
  const jobs = pushJobs[project + ":" + entry.branch];
  if (!ids || !jobs?.length) return;
  return {
    project,
    repo: entry.repository,
    branch: entry.branch,
    repositoryId: ids[0],
    workflow: ids[1],
    jobs: [...jobs],
  };
}
type Get = <T>(path: string) => T;
type Repo = { id: number; full_name: string };
export type Summary = {
  id: number;
  workflow_id: number;
  run_attempt: number;
  head_sha: string;
  head_branch: string;
  event: string;
  status: string;
  conclusion: string | null;
  repository: Repo;
  head_repository: Repo;
};
type Job = {
  id: number;
  status?: string;
  name: string;
  run_id: number;
  run_attempt: number;
  head_sha: string;
  conclusion: string | null;
};
const sha = /^[a-f0-9]{40}$/;
const valid = (n: number) => Number.isSafeInteger(n) && n > 0;
const failed = (result: string | null) =>
  result === "failure" || result === "timed_out";

export function failureSignal(get: Get, id: number) {
  const notes = get<
    { annotation_level: string; path: string; start_line: number }[]
  >("check-runs/" + id + "/annotations?per_page=100");
  const sites = notes
    .filter(
      (n) =>
        n.annotation_level === "failure" &&
        /^[\w./-]+\.(ts|tsx|js|py)$/.test(n.path) &&
        valid(n.start_line),
    )
    .map((n) => n.path + ":" + n.start_line)
    .sort();
  if (sites.length && notes.length < 100)
    return createHash("sha256").update(JSON.stringify(sites)).digest("hex");
}
export function evidence(t: Source, get: Get, r: Summary): Run {
  const jobs: Record<string, string> = Object.create(null),
    signals: Record<string, string> = Object.create(null);
  const result = {
    sha: r.head_sha,
    id: r.id,
    attempt: r.run_attempt,
    event: r.event,
    workflow: r.workflow_id,
    conclusion: r.conclusion ?? null,
    jobs,
    signals,
  };
  if (r.status !== "completed" || r.conclusion === "cancelled") {
    for (const job of t.jobs)
      jobs[job] = r.status === "completed" ? "cancelled" : "pending";
    return result;
  }
  const page = get<{ jobs: Job[]; total_count: number }>(
    "actions/runs/" +
      r.id +
      "/attempts/" +
      r.run_attempt +
      "/jobs?per_page=100",
  );
  // A partial rerun can have a complete page with only a subset of jobs.
  // Retry truncated failed pushes before advancing the history cursor.
  if (page.jobs.length !== page.total_count) {
    if (r.event === "push" && failed(r.conclusion))
      throw Error("Truncated attempt jobs");
    return result;
  }
  for (const j of page.jobs) {
    if (!t.jobs.includes(j.name)) continue;
    if (
      !valid(j.id) ||
      j.run_id !== r.id ||
      j.run_attempt !== r.run_attempt ||
      j.head_sha !== r.head_sha ||
      Object.hasOwn(jobs, j.name)
    )
      throw Error("Untrusted job");
    jobs[j.name] =
      j.status !== undefined && j.status !== "completed"
        ? "pending"
        : (j.conclusion ?? "pending");
    if (jobs[j.name] === "failure") {
      try {
        const signal = failureSignal(get, j.id);
        if (signal) signals[j.name] = signal;
      } catch (error) {
        // Push failures stand on their own. PR retests require annotations.
        if (r.event !== "push") throw error;
      }
    }
  }
  return result;
}
function trusted(t: Source, r: Summary) {
  const repo = (r: Repo) => r?.id === t.repositoryId && r.full_name === t.repo;
  return (
    repo(r.repository) &&
    repo(r.head_repository) &&
    r.head_branch === t.branch &&
    r.event === "push" &&
    r.workflow_id === t.workflow &&
    sha.test(r.head_sha) &&
    valid(r.id) &&
    valid(r.run_attempt)
  );
}

export function pollMain(q: Queue, t: Source, get: Get, now: number) {
  const previous = health(q, t);
  const tip = () => {
    const value = get<{ sha: string }>(
      "commits/" + encodeURIComponent(t.branch),
    ).sha;
    if (!sha.test(value)) throw Error("Unexpected tip");
    return value;
  };
  const path =
    "actions/workflows/" +
    t.workflow +
    "/runs?event=push&branch=" +
    encodeURIComponent(t.branch) +
    "&per_page=100";
  const page = (n: number) =>
    get<{ workflow_runs: Summary[] }>(path + (n === 1 ? "" : "&page=" + n))
      .workflow_runs;
  const observed = { ...previous?.observed };
  const poll: Poll = {
    project: t.project,
    missed: [],
    observed,
    cursor: previous?.cursor ?? 0,
  };
  const scan = previous?.scanPage ?? 1;
  let current = previous?.tip ?? "";
  let live: Run[] | null = null;
  const readAttempt = (r: Summary) => {
    const run = evidence(t, get, r);
    const reported = Object.values(run.jobs);
    if (reported.some(failed)) poll.missed.push(run);
    // A rerun of one job can pass while another job remains failed.
    // Only observe() can verify recovery against the full required set.
    const expected =
      r.run_attempt > 1 ? reported : t.jobs.map((job) => run.jobs[job]);
    if (
      r.status === "completed" &&
      failed(r.conclusion) &&
      expected.some((result) => !result || result === "pending")
    )
      throw Error("Incomplete failed attempt");
    return run;
  };
  const readTipAttempt = (r: Summary) => {
    // Keep trusted ordering even if jobs or the final ref read fail.
    // Only completed history advances observed.
    poll.tipAttempt = { sha: r.head_sha, id: r.id, attempt: r.run_attempt };
    return readAttempt(r);
  };
  const unique = new Map<number, Summary>();
  let latest: Summary | undefined;
  let result: Run | undefined;
  const collect = (items: Summary[]) => {
    for (const r of items) {
      if (!trusted(t, r)) continue;
      const prior = unique.get(r.id);
      if (
        prior &&
        (prior.head_sha !== r.head_sha ||
          (prior.run_attempt === r.run_attempt &&
            prior.status === "completed" &&
            r.status === "completed" &&
            prior.conclusion !== r.conclusion))
      )
        throw Error("Conflicting push evidence");
      if (
        !prior ||
        prior.run_attempt < r.run_attempt ||
        (prior.run_attempt === r.run_attempt && prior.status !== "completed")
      )
        unique.set(r.id, r);
    }
    const runs = [...unique.values()].sort((a, b) => a.id - b.id);
    const tipRun = runs.findLast((r) => r.head_sha === current);
    if (tipRun !== latest) {
      latest = tipRun;
      result =
        latest && latest.run_attempt >= (observed[latest.id] ?? 0)
          ? readTipAttempt(latest)
          : undefined;
    }
    return runs;
  };
  try {
    current = tip();
    // Capture page one's tip before an older page can time out. Overlapping
    // pages still share conflict checks and can supply a newer attempt.
    let older = page(1);
    let runs = collect(older);
    if (scan > 1) {
      older = page(scan);
      runs = collect(older);
    }
    const more =
      poll.cursor > 0 &&
      older.length === 100 &&
      !older.some((r) => trusted(t, r) && r.id <= poll.cursor);
    let budget = 4;
    let backlog = false;
    // A delayed run can appear below the cursor without ever having been
    // listed as pending. Reconsider unknown IDs within the rolling window.
    const known = Object.keys(previous?.observed ?? {}).map(Number);
    const floor = known.length >= 100 ? Math.min(...known) : 0;
    for (const r of runs) {
      const seen =
        observed[r.id] ??
        (r.id <= poll.cursor && r.id < floor ? r.run_attempt : 0);
      if (seen >= r.run_attempt) continue;
      // The list exposes only the newest attempt. A cancelled or pending
      // rerun can otherwise hide a failure completed during an outage.
      let attempt = seen;
      while (attempt + 1 < r.run_attempt && budget > 0) {
        budget--;
        const prior = get<Summary>(
          "actions/runs/" + r.id + "/attempts/" + (attempt + 1),
        );
        if (
          !trusted(t, prior) ||
          prior.id !== r.id ||
          prior.head_sha !== r.head_sha ||
          prior.run_attempt !== attempt + 1 ||
          prior.status !== "completed"
        )
          throw Error("Invalid previous attempt");
        if (failed(prior.conclusion)) readAttempt(prior);
        observed[r.id] = ++attempt;
      }
      if (attempt + 1 < r.run_attempt) {
        backlog = true;
        continue;
      }
      if (r.status !== "completed") {
        observed[r.id] = attempt;
        continue;
      }
      if (r !== latest && failed(r.conclusion)) {
        if (!budget) {
          backlog = true;
          continue;
        }
        budget--;
        readAttempt(r);
      }
      observed[r.id] = r.run_attempt;
    }
    if (more || backlog) {
      poll.scanPage = backlog ? scan : scan + 1;
      poll.reason = "Catching up on earlier push attempts";
    } else {
      poll.cursor = Math.max(poll.cursor, ...runs.map((r) => r.id));
      for (const id of Object.keys(observed)
        .map(Number)
        .sort((a, b) => b - a)
        .slice(100))
        delete observed[id];
    }
    // A rerun can supersede a successful response without moving the ref.
    // Confirm that it is still the latest attempt before releasing a hold.
    if (
      !poll.reason &&
      result?.conclusion === "success" &&
      (previous?.open.length || poll.missed.length)
    ) {
      const latestNow = page(1)
        .filter((r) => trusted(t, r) && r.head_sha === current)
        .sort((a, b) => b.id - a.id || b.run_attempt - a.run_attempt)[0];
      if (
        latestNow?.id !== result.id ||
        latestNow.run_attempt !== result.attempt ||
        latestNow.status !== "completed" ||
        latestNow.conclusion !== "success"
      ) {
        poll.reason = "Push evidence changed during recovery";
        if (
          latestNow &&
          (latestNow.id > result.id ||
            (latestNow.id === result.id &&
              latestNow.run_attempt > result.attempt))
        )
          result = readTipAttempt(latestNow);
      }
    }
    const end = tip();
    if (end !== current) {
      current = end;
      poll.reason = "Target changed during observation";
      live = [];
    } else if (latest && !result) {
      live = [];
      poll.reason = "Older attempt returned by GitHub";
    } else {
      live = result ? [result] : [];
    }
  } catch {
    if (scan > 1) poll.scanPage = scan;
    poll.reason = "GitHub access or evidence validation failed";
  }
  // Keep database errors outside the API catch. Failure to persist the alert
  // must roll back the incident, cursor and recovery together.
  return q.tx(() => {
    const prior = health(q, t);
    if (prior && (prior.at >= now || prior.at !== previous?.at)) return prior;
    poll.missed.sort((a, b) => a.id - b.id || a.attempt - b.attempt);
    return observe(q, t, current, live, now, poll);
  });
}

export function mainReport(q: Queue, poll = false, deadline = Infinity) {
  const due = (project: string) => {
    const t = targetFor(project);
    return t ? (health(q, t)?.next ?? 0) : Infinity;
  };
  return [...projectNames]
    .sort((a, b) => due(a) - due(b))
    .map((project) => {
      const target = targetFor(project);
      if (!target)
        return {
          project,
          branch: spec(project).branch,
          hold: false,
          owner: "operator",
          status: "Configure trusted post-merge workflow",
        };
      const prior = health(q, target);
      const now = Date.now();
      const state =
        poll && now < deadline && (!prior || prior.next <= now)
          ? pollMain(
              q,
              target,
              (path) => {
                if (Date.now() >= deadline) throw Error("Polling deadline");
                return JSON.parse(
                  run(
                    "gh",
                    [
                      "api",
                      "--hostname",
                      "github.com",
                      "repos/" + target.repo + "/" + path,
                    ],
                    undefined,
                    Math.max(1, Math.min(10000, deadline - Date.now())),
                  ),
                );
              },
              now,
            )
          : prior;
      const stale = !!state && now > state.next;
      const hold = !!state?.open.length && spec(project).automaticDelivery;
      return {
        project,
        branch: target.branch,
        repository: target.repo,
        workflow: target.workflow,
        event: "push",
        jobs: target.jobs,
        ...state,
        hold,
        owner:
          state?.open.length || stale || state?.status !== "green"
            ? "operator"
            : "supervisor",
        status: stale ? "stale" : (state?.status ?? "missing"),
        reason: stale
          ? "Observation overdue. Check discovery and GitHub access"
          : state?.reason,
        action: state?.open.length
          ? "Inspect failing push jobs and in-flight entries. External and already submitted merges can still land"
          : stale || !state || state.status !== "green"
            ? "Verify push workflow, job coverage and access"
            : "Observe next push",
      };
    });
}
