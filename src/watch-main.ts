import { createHash } from "node:crypto";
import {
  concurrentFailures,
  health,
  observe,
  type Health,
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
  "conductor:main": ["check (ubuntu-24.04)", "lifecycle (ubuntu-24.04)"],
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

export function failureSignal(
  get: Get,
  id: number,
  exclude?: (reason: "infrastructure" | "prerequisites" | "flaky") => void,
) {
  const notes = get<
    {
      annotation_level: string;
      path: string;
      start_line: number;
      message?: string;
      title?: string | null;
    }[]
  >("check-runs/" + id + "/annotations?per_page=100");
  if (!Array.isArray(notes)) return;
  // Untrusted annotations may veto a repair, never authorize one. Retain
  // only the category. Do not store messages, environment values or logs.
  if (exclude)
    for (const note of notes) {
      if (
        note.annotation_level !== "failure" ||
        typeof note.message !== "string"
      )
        continue;
      const message = note.message.slice(0, 2000);
      if (
        /\b(?:runner (?:lost communication|disconnected|unavailable)|service unavailable|connection timed out|ECONNRESET|ENOTFOUND|no space left on device|HTTP 50[234])\b/i.test(
          message,
        )
      )
        exclude("infrastructure");
      else if (
        /\b(?:command not found|(?:ERR_)?MODULE_NOT_FOUND|cannot find (?:module|package)|module not found|ModuleNotFoundError|no module named|missing (?:required )?(?:dependency|prerequisite|environment variable)|executable file not found)\b/i.test(
          message,
        )
      )
        exclude("prerequisites");
      else if (
        /\b(?:flaky test|passed on retry|passed after retry)\b/i.test(message)
      )
        exclude("flaky");
    }
  if (notes.length >= 100) return;
  const diagnostics: string[] = [];
  for (const n of notes) {
    if (n.annotation_level === "warning" || n.annotation_level === "notice")
      continue;
    if (
      n.annotation_level !== "failure" ||
      typeof n.path !== "string" ||
      !valid(n.start_line) ||
      typeof n.message !== "string" ||
      !n.message.trim() ||
      (n.title != null && typeof n.title !== "string")
    )
      return;
    // Actions also emits a step exit summary alongside source diagnostics.
    // Ignore only that routine envelope. It cannot identify a failure alone.
    if (/^Process completed with exit code [1-9]\d*\.$/.test(n.message)) {
      if (n.path !== ".github" || (n.title && n.title !== "Run")) return;
      continue;
    }
    // Every other failure must be a meaningful repository source diagnostic.
    if (
      !/^[\w./-]+\.(ts|tsx|js|py)$/.test(n.path) ||
      n.path.startsWith(".github/") ||
      n.path.split("/").some((part) => !part || part === "." || part === "..")
    )
      return;
    diagnostics.push(
      JSON.stringify([
        n.path,
        n.start_line,
        n.title ?? "",
        n.message.replace(/\r\n/g, "\n"),
      ]),
    );
  }
  // Keep diagnostic text in memory only. Legacy location hashes cannot qualify.
  if (diagnostics.length)
    return createHash("sha256")
      .update(JSON.stringify(["diagnostic-v2", diagnostics.sort()]))
      .digest("hex");
}
export function evidence(t: Source, get: Get, r: Summary): Run {
  const jobs: Record<string, string> = Object.create(null),
    signals: Record<string, string> = Object.create(null);
  const result: Run = {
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
        const signal = failureSignal(
          get,
          j.id,
          r.event === "push"
            ? (reason) => {
                (result.barriers ??= Object.create(null))[j.name] ??= reason;
              }
            : undefined,
        );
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
  const unfinished = new Map(previous?.unfinished?.map((r) => [r.id, r]));
  const poll: Poll = {
    project: t.project,
    missed: [],
    observed,
    unfinished: [],
    cursor: previous?.cursor ?? 0,
  };
  const scan = previous?.scanPage ?? 1;
  let current = previous?.tip ?? "";
  let live: Run[] | null = null;
  const readAttempt = (r: Summary, liveTip = false) => {
    const run = evidence(t, get, r);
    const reported = Object.values(run.jobs);
    if (reported.some(failed)) poll.missed.push(run);
    // Older workflows and partial reruns can legitimately report fewer jobs.
    // History supplies failures only. A truncated page still fails in evidence()
    // and only observe() can verify recovery against the full required set.
    const expected =
      liveTip && r.run_attempt === 1
        ? t.jobs.map((job) => run.jobs[job])
        : reported;
    if (
      r.status === "completed" &&
      failed(r.conclusion) &&
      expected.some((result) => !result || result === "pending")
    )
      throw Error("Incomplete failed attempt");
    return run;
  };
  // Keep unresolved attempts independently of the rolling list. Pin their SHA
  // before further reads can fail, including during the recovery recheck.
  const known = Object.keys(observed)
    .map(Number)
    .sort((a, b) => b - a);
  const floor = known[99] ?? 0;
  const seenAttempt = (r: Summary) =>
    observed[r.id] ?? (r.id <= poll.cursor && r.id < floor ? r.run_attempt : 0);
  const complete = (id: number, attempt: number) => {
    observed[id] = attempt;
    if ((unfinished.get(id)?.attempt ?? 0) <= attempt) unfinished.delete(id);
  };
  const track = (r: Summary) => {
    const pending = unfinished.get(r.id);
    if (pending && pending.sha !== r.head_sha)
      throw Error("Conflicting push SHA");
    if (pending && pending.attempt >= r.run_attempt) {
      if (pending.attempt === r.run_attempt && r.status === "completed")
        pending.completed = true;
      return;
    }
    const seen = seenAttempt(r);
    const completed = r.status === "completed";
    if (
      seen < r.run_attempt &&
      (!completed || failed(r.conclusion) || seen + 1 < r.run_attempt)
    ) {
      observed[r.id] = seen;
      unfinished.set(r.id, {
        id: r.id,
        sha: r.head_sha,
        attempt: r.run_attempt,
        completed,
      });
    }
  };
  const readTipAttempt = (r: Summary) => {
    // Keep trusted ordering even if jobs or the final ref read fail.
    // Only completed history advances observed.
    poll.tipAttempt = { sha: r.head_sha, id: r.id, attempt: r.run_attempt };
    track(r);
    return readAttempt(r, true);
  };
  const replay = (id: number, sha: string, attempt: number) => {
    const prior = get<Summary>("actions/runs/" + id + "/attempts/" + attempt);
    if (
      !trusted(t, prior) ||
      prior.id !== id ||
      prior.head_sha !== sha ||
      prior.run_attempt !== attempt
    )
      throw Error("Invalid previous attempt");
    if (prior.status !== "completed") return false;
    track(prior);
    if (failed(prior.conclusion)) readAttempt(prior);
    complete(id, attempt);
    return true;
  };
  const unique = new Map<number, Summary>();
  let latest: Summary | undefined;
  let result: Run | undefined;
  const collect = (items: Summary[]) => {
    for (const r of items) {
      if (!trusted(t, r)) continue;
      track(r);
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
    // Rotate off-page attempts even on errors. Reserve at least half the
    // history budget for listed pushes so a long-running build cannot starve them.
    let unavailable = false;
    for (const r of previous?.unfinished ?? []) {
      if (unique.has(r.id)) continue;
      if (budget <= 2) break;
      budget--;
      unfinished.delete(r.id);
      unfinished.set(r.id, r);
      try {
        replay(r.id, r.sha, (observed[r.id] ?? 0) + 1);
      } catch {
        unavailable = true;
      }
    }
    const order = new Map(
      [...unfinished.keys()].map((id, index) => [id, index]),
    );
    for (const r of runs.sort(
      (a, b) => (order.get(a.id) ?? Infinity) - (order.get(b.id) ?? Infinity),
    )) {
      const seen = seenAttempt(r);
      if (seen >= r.run_attempt) continue;
      // The list exposes only the newest attempt. A cancelled or pending
      // rerun can otherwise hide a failure completed during an outage.
      try {
        let attempt = seen;
        while (attempt + 1 < r.run_attempt && budget > 0) {
          budget--;
          if (!replay(r.id, r.head_sha, ++attempt))
            throw Error("Incomplete previous attempt");
        }
        if (attempt + 1 < r.run_attempt || r.status !== "completed") continue;
        if (r !== latest && failed(r.conclusion)) {
          if (!budget) continue;
          budget--;
          readAttempt(r);
        }
        complete(r.id, r.run_attempt);
      } catch {
        unavailable = true;
        const retry = unfinished.get(r.id);
        if (retry) {
          unfinished.delete(r.id);
          unfinished.set(r.id, retry);
        }
      }
    }
    // An unresolved completed attempt or gap cannot be treated as just a
    // pending build while waiting its turn in the off-page rotation.
    const backlog = [...unfinished.values()].some(
      (r) => r.completed || (observed[r.id] ?? 0) + 1 < r.attempt,
    );
    if (more || backlog) {
      poll.scanPage = backlog ? scan : scan + 1;
      poll.reason = "Catching up on earlier push attempts";
    } else {
      poll.cursor = Math.max(poll.cursor, ...runs.map((r) => r.id));
      for (const id of Object.keys(observed)
        .map(Number)
        .sort((a, b) => b - a)
        .slice(100))
        if (!unfinished.has(id)) delete observed[id];
    }
    if (unavailable)
      poll.reason = "GitHub access or evidence validation failed";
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
    } else if (unavailable) {
      live = null;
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
  poll.unfinished = [...unfinished.values()];
  // Keep database errors outside the API catch. Failure to persist the alert
  // must roll back the incident, cursor and recovery together.
  return q.tx(() => {
    const prior = health(q, t);
    if (prior && (prior.at >= now || prior.at !== previous?.at))
      return concurrentFailures(q, t, prior, poll);
    poll.missed.sort((a, b) => a.id - b.id || a.attempt - b.attempt);
    return observe(q, t, current, live, now, poll);
  });
}

export function targetAction(state: Health | undefined, stale: boolean) {
  if (state?.open.length)
    return {
      owner: "operator",
      action:
        "Inspect failing push jobs and in-flight integrations. External and already submitted merges can still land. Verify all required checks on the current tip.",
    };
  if (stale || state?.status !== "green")
    return {
      owner: "operator",
      action: "Verify push workflow, job coverage and access",
    };
  return { owner: "supervisor", action: "Observe next push" };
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
        ...targetAction(state, stale),
        status: stale ? "stale" : (state?.status ?? "missing"),
        reason: stale
          ? "Observation overdue. Check discovery and GitHub access"
          : state?.reason,
      };
    });
}
