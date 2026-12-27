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
};
export type Health = {
  cursor?: number;
  observed?: Record<number, number>;
  tip: string;
  good?: string;
  at: number;
  next: number;
  status: "green" | "red" | "pending" | "missing" | "cancelled" | "unavailable";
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
  return row ? JSON.parse(String(row.value)) : undefined;
}
function newer(a: Run, b: Run) {
  return a.id > b.id || (a.id === b.id && a.attempt > b.attempt);
}
export function observe(
  q: Queue,
  t: Target,
  sha: string,
  runs: Run[] | null,
  now: number,
  cursor?: number,
  observed?: Record<number, number>,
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
    if (observed) state.observed = observed;
    if (cursor !== undefined) state.cursor = cursor;
    if (previous?.tip !== sha) delete state.run;
    let matching = false;
    for (const run of runs ?? []) {
      if (
        run.sha !== sha ||
        run.workflow !== t.workflow ||
        run.event !== "push"
      )
        continue;
      matching = true;
      const old = state.run;
      if (
        old &&
        (newer(old, run) ||
          (!newer(run, old) &&
            previous?.status !== "pending" &&
            previous?.status !== "missing" &&
            previous?.status !== "unavailable"))
      )
        continue;
      state.run = run;
    }
    const run = state.run;
    if (run && matching) {
      const evidence = {
        sha,
        id: run.id,
        attempt: run.attempt,
        at: now,
        link:
          "https://github.com/" +
          t.repo +
          "/actions/runs/" +
          run.id +
          "/attempts/" +
          run.attempt,
      };
      const failed = t.jobs.filter((job) => run.jobs[job] === "failure");
      const results = t.jobs.map((job) => run.jobs[job]);
      state.status = failed.length
        ? "red"
        : results.length && results.every((r) => r === "success")
          ? "green"
          : results.includes("pending")
            ? "pending"
            : results.includes("cancelled")
              ? "cancelled"
              : "missing";
      for (const job of failed) {
        const key = JSON.stringify([job, run.signals?.[job] ?? null]);
        const current = state.open.find((i) => i.key === key);
        if (current) {
          // A single poll can replay several failures before recovery checks queued jobs.
          const link = current.last.link;
          if (link !== current.first.link && link !== evidence.link) {
            const links = (current.intermediateLinks ??= []);
            if (!links.includes(link)) links.push(link);
          }
          current.last = evidence;
          current.bases = [
            ...new Set([...(current.bases ?? [current.first.sha]), sha]),
          ].slice(-100);
        } else state.open.push({ key, job, first: evidence, last: evidence });
      }
      if (state.status === "green") {
        state.good = sha;
        for (const incident of state.open)
          q.db
            .prepare("INSERT INTO incident_history VALUES(?,?,?)")
            .run(
              targetKey(t),
              JSON.stringify(incident),
              JSON.stringify(evidence),
            );
        state.open = [];
      }
    }
    q.db
      .prepare("INSERT OR REPLACE INTO target_health VALUES(?,?)")
      .run(targetKey(t), JSON.stringify(state));
    return state;
  };
  return q.db.isTransaction ? save() : q.tx(save);
}
