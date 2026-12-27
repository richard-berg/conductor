import { createHash } from "node:crypto";
import { health, observe, type Run, type Target } from "./main-health.ts";
import { projectNames, spec } from "./registry.ts";
import type { Queue } from "./state.ts";
import { run } from "./host.ts";

// Pin the Actions workflow and repository independently of PR check contexts.
export const identities: Record<string, [number, number]> = {
  "beancount-household": [1510616676, 467316706],
  "cantori-attendance": [699453300, 466621676],
  conductor: [1511736007, 469590479],
  "honest-onions": [1414638260, 433243141],
  "monday-to-azure": [681437098, 466621631],
  tactus: [1413816771, 381683338],
};
type Source = Target & { repositoryId: number };
export function targetFor(project: string): Source | undefined {
  const entry = spec(project),
    ids = identities[project];
  if (!ids || entry.branch !== "main" || !entry.checks.length) return;
  return {
    repo: entry.repository,
    branch: entry.branch,
    repositoryId: ids[0],
    workflow: ids[1],
    jobs: entry.checks.filter(
      (name) => project !== "honest-onions" || name !== "docker",
    ),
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
  name: string;
  run_id: number;
  run_attempt: number;
  head_sha: string;
  conclusion: string | null;
};
const sha = /^[a-f0-9]{40}$/;
const valid = (n: number) => Number.isSafeInteger(n) && n > 0;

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
  if (page.jobs.length !== page.total_count) return result;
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
    jobs[j.name] = j.conclusion ?? "pending";
    if (j.conclusion === "failure") {
      const signal = failureSignal(get, j.id);
      if (signal) signals[j.name] = signal;
    }
  }
  return result;
}
export function pollMain(q: Queue, t: Source, get: Get, now: number) {
  const previous = health(q, t);
  const tip = () =>
    get<{ sha: string }>("commits/" + encodeURIComponent(t.branch)).sha;
  let current = previous?.tip ?? "";
  try {
    const start = tip();
    if (!sha.test(start)) throw Error("Unexpected tip");
    current = start;
    const repo = (r: Repo) =>
      r?.id === t.repositoryId && r.full_name === t.repo;
    const page = get<{ workflow_runs: Summary[] }>(
      "actions/workflows/" +
        t.workflow +
        "/runs?event=push&branch=" +
        encodeURIComponent(t.branch) +
        (previous?.cursor ? "&per_page=100" : "&per_page=20"),
    );
    const runs = page.workflow_runs
      .filter(
        (r) =>
          repo(r.repository) &&
          repo(r.head_repository) &&
          r.head_branch === t.branch &&
          r.event === "push" &&
          r.workflow_id === t.workflow &&
          sha.test(r.head_sha) &&
          valid(r.id) &&
          valid(r.run_attempt),
      )
      .sort((a, b) => b.id - a.id || b.run_attempt - a.run_attempt);
    const latest = runs.find((r) => r.head_sha === current);
    const cursor = previous?.cursor ?? 0;
    // Replay missed failures only. A historical success may never release a hold.
    const missed = runs
      .filter(
        (r) =>
          (r.id > cursor ||
            (previous?.observed?.[r.id] ?? Infinity) < r.run_attempt) &&
          r.head_sha !== current &&
          r.status === "completed" &&
          r.conclusion === "failure",
      )
      .reverse();
    const batch = missed.slice(0, 4).map((r) => evidence(t, get, r));
    const backlog = missed.length > batch.length;
    const live = latest && !backlog ? [evidence(t, get, latest)] : [];
    // Keep unfinished and rerun attempts below the high-water mark visible.
    // An unprocessed failure must remain eligible until its evidence is saved.
    const observed: Record<number, number> = { ...previous?.observed };
    for (const r of runs) {
      if (
        r.status !== "completed" ||
        (missed.includes(r) && !batch.some((b) => b.id === r.id))
      )
        observed[r.id] = r.run_attempt - 1;
      else observed[r.id] = Math.max(r.run_attempt, observed[r.id] ?? 0);
    }
    for (const id of Object.keys(observed)
      .map(Number)
      .sort((a, b) => b - a)
      .slice(100))
      delete observed[id];
    if (tip() !== current) throw Error("Changed tip");
    return q.tx(() => {
      const prior = health(q, t);
      if (prior && prior.at >= now) return prior;
      for (const run of batch) observe(q, t, run.sha, [run], now);
      return observe(
        q,
        t,
        current,
        live,
        now,
        backlog
          ? batch.at(-1)!.id
          : Math.max(
              cursor,
              ...runs.filter((r) => r.status === "completed").map((r) => r.id),
            ),
        observed,
      );
    });
  } catch {
    return observe(q, t, current, null, now);
  }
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
        return { project, status: "Configure trusted post-merge workflow" };
      const prior = health(q, target);
      const now = Date.now();
      const state =
        poll && now < deadline && (!prior || prior.next <= now)
          ? pollMain(
              q,
              target,
              (path) =>
                JSON.parse(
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
                ),
              now,
            )
          : prior;
      return {
        project,
        branch: target.branch,
        ...state,
        action: state?.open.length
          ? "Inspect failing push jobs"
          : !state || state.status !== "green"
            ? "Verify push workflow, job coverage and access"
            : "Observe next push",
      };
    });
}
