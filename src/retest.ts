import { assignmentBlocked, inspectionRequired } from "./assignment-gates.ts";
import { route, nativeState } from "./native-queue.ts";
import type { Queue } from "./state.ts";
import { health, targetKey, type Incident } from "./main-health.ts";
import { targetFor, evidence, type Summary } from "./watch-main.ts";
import { spec } from "./registry.ts";
import { operator } from "./identity.ts";
import { github, type Endpoint, type Check } from "./publisher.ts";

export type RetestPolicy = { operatorUpdates: boolean; managed: boolean };
const uncertainRefresh = "Inspect uncertain refresh or missing checks";
type Repo = { id: number; full_name: string };
type Pull = {
  changed_files: number;
  number: number;
  state: string;
  draft: boolean;
  mergeable: boolean | null;
  user: { id: number };
  base: { ref: string; sha: string; repo: Repo };
  head: { sha: string; ref: string; repo: Repo };
};
type Workflow = Summary & {
  pull_requests: {
    number: number;
    head: { sha: string };
    base: { sha: string; ref: string };
  }[];
};
function init(q: Queue) {
  q.db
    .exec(`CREATE TABLE IF NOT EXISTS retests(project TEXT,pr INTEGER,incident INTEGER,head TEXT,tip TEXT,status TEXT,updated INTEGER,
 PRIMARY KEY(project,pr,incident,head,tip))`);
}
export function results(q: Queue, project: string) {
  if (q.readOnly && !q.hasTable("retests")) return [];
  if (!q.readOnly) init(q);
  return q.db
    .prepare(
      "SELECT * FROM retests WHERE project=? ORDER BY updated DESC LIMIT 100",
    )
    .all(project);
}
function counted(api: Endpoint, project: string, head: string) {
  const page = api<{ total_count: number; check_runs: Check[] }>(
    "commits/" + head + "/check-runs?per_page=100",
  );
  return (
    page.total_count === page.check_runs.length &&
    spec(project).checks.every((name) => {
      const jobs = page.check_runs.filter((j) => j.name === name);
      return (
        jobs.length === 1 &&
        jobs[0]?.head_sha === head &&
        jobs[0].app.id === 15368 &&
        jobs[0].status === "completed" &&
        jobs[0].conclusion === "success"
      );
    })
  );
}
export function retest(
  q: Queue,
  project: string,
  api: Endpoint,
  policy: RetestPolicy,
  now: number,
) {
  const t = targetFor(project);
  if (!t || q.paused(project)) return;
  const h = health(q, t);
  if (!h || h.status !== "green" || h.open.length || now > h.next) return;
  const tip = h.tip;
  const history = q.db
    .prepare(
      "SELECT incident FROM incident_history WHERE target=? ORDER BY rowid DESC LIMIT 20",
    )
    .all(targetKey(t))
    .map((row) => JSON.parse(String(row.incident)) as Incident);
  if (!history.length) return;
  const byBase = new Map<string, Incident[]>();
  for (const i of history) {
    for (const sha of new Set([i.first.sha, i.last.sha, ...(i.bases ?? [])])) {
      const incidents = byBase.get(sha) ?? [];
      incidents.push(i);
      byBase.set(sha, incidents);
    }
  }
  init(q);
  const priorStatus = q.db.prepare(
    "SELECT status FROM retests WHERE project=? AND pr=? AND incident=? AND head=? AND tip=?",
  );
  // A rerun can match a different incident without resolving the prior PUT.
  const unresolved = q.db.prepare(
    `SELECT 1 FROM retests WHERE project=? AND pr=? AND head=?
 AND (status='submitted' OR (tip=? AND status=?))`,
  );
  const same = (repo: Repo) =>
    repo?.id === t.repositoryId && repo.full_name === t.repo;
  const pulls = api<Pull[]>(
    "pulls?state=open&base=" + encodeURIComponent(t.branch) + "&per_page=100",
  );
  const runs = api<{ workflow_runs: Workflow[] }>(
    "actions/workflows/" + t.workflow + "/runs?event=pull_request&per_page=100",
  )
    .workflow_runs.filter(
      (r) =>
        r.event === "pull_request" &&
        r.workflow_id === t.workflow &&
        same(r.repository) &&
        same(r.head_repository) &&
        Number.isSafeInteger(r.id) &&
        Number.isSafeInteger(r.run_attempt),
    )
    .sort((a, b) => b.id - a.id || b.run_attempt - a.run_attempt);
  let writes = 0;
  for (const p of pulls) {
    if (
      !same(p.head?.repo) ||
      !same(p.base.repo) ||
      p.base.ref !== t.branch ||
      p.base.sha !== tip ||
      p.state !== "open" ||
      !Number.isSafeInteger(p.number) ||
      !/^[a-f0-9]{40}$/.test(p.head.sha)
    )
      continue;
    const pr = p.number,
      head = p.head.sha;
    const associated = runs.flatMap((run) => {
      if (run.head_sha !== head) return [];
      const refs = run.pull_requests?.filter(
        (x) =>
          x.number === pr && x.head.sha === head && x.base.ref === t.branch,
      );
      if (!refs?.length) return [];
      const base = refs[0]!.base.sha;
      return [
        { run, base, ambiguous: refs.some((ref) => ref.base.sha !== base) },
      ];
    });
    // Conflicting base associations cannot identify what this run tested.
    if (associated.some(({ ambiguous }) => ambiguous)) continue;
    const pending = q.db
      .prepare(
        "SELECT * FROM retests WHERE project=? AND pr=? AND tip=? AND status IN ('submitted','pending','managed') ORDER BY updated DESC LIMIT 1",
      )
      .get(project, pr, tip);
    const fresh = associated.find(({ base }) => base === tip)?.run;
    const refreshBlocked = () =>
      unresolved.get(project, pr, head, tip, uncertainRefresh);
    let incident: Incident | undefined;
    if (pending) {
      incident = history.find((i) => pending.incident === i.first.id);
    } else {
      // Tip checks reconcile separately below. Even a base outside incident
      // history supersedes all earlier runs on the same PR head.
      const latest = associated.find(({ base }) => base !== tip);
      if (latest?.run.conclusion !== "failure") continue;
      const candidates = byBase.get(latest.base);
      if (!candidates) continue;
      const held = (i: Incident) => {
        const prior = priorStatus.get(project, pr, i.first.id, head, tip);
        return prior && !String(prior.status).startsWith("Authorize");
      };
      if (candidates.every(held) || (!fresh && refreshBlocked())) continue;
      const checks = spec(project).checks;
      let run;
      try {
        run = evidence({ ...t, jobs: checks }, api, latest.run);
      } catch {
        q.event(
          "retest-" + project,
          "Cannot verify failed checks for PR #" + pr,
        );
        continue;
      }
      const matches = candidates.filter((i) => {
        const signal = run.signals?.[i.job];
        return (
          signal &&
          run.jobs[i.job] === "failure" &&
          JSON.stringify([i.job, signal]) === i.key &&
          checks.every((name) => name === i.job || run.jobs[name] === "success")
        );
      });
      // A rerun can record the same failure twice. A hold on either
      // incident still applies to this PR, head and recovered tip.
      if (matches.some(held)) continue;
      incident = matches[0];
    }
    if (!incident) continue;
    const original = String(pending?.head ?? head);
    const key = [project, pr, incident.first.id, original, tip];
    function save(status: string, notify = false) {
      const changed = q.db
        .prepare(
          `INSERT INTO retests VALUES(?,?,?,?,?,?,?) ON CONFLICT(project,pr,incident,head,tip)
 DO UPDATE SET status=excluded.status,updated=excluded.updated WHERE status<>excluded.status AND (excluded.status<>'submitted' OR status LIKE 'Authorize%')`,
        )
        .run(...key, status, now);
      if (notify && changed.changes)
        q.notice(
          "retest-" + project + "-" + pr,
          "PR #" +
            pr +
            " " +
            status +
            " https://github.com/" +
            t!.repo +
            "/pull/" +
            pr,
        );
      return !!changed.changes;
    }
    const d = q.db
      .prepare("SELECT * FROM deliveries WHERE project=? AND pr=?")
      .get(project, pr);
    if (!d && p.user.id !== operator) continue;
    if (d && d.head !== head && !pending) continue;
    if (pending && original !== head) {
      const commit = api<{ parents: { sha: string }[] }>("git/commits/" + head);
      if (
        commit.parents.length !== 2 ||
        commit.parents[0]?.sha !== original ||
        commit.parents[1]?.sha !== tip
      ) {
        save("Head changed. Reassess current revision", true);
        continue;
      }
    }
    if (fresh) {
      if (fresh.status !== "completed") {
        save("pending");
        continue;
      }
      if (
        fresh.conclusion === "success" &&
        counted(api, project, head) &&
        api<{ sha: string }>("commits/" + encodeURIComponent(t.branch)).sha ===
          tip &&
        health(q, t)?.status === "green" &&
        health(q, t)?.tip === tip
      )
        save("verified");
      else save("Inspect fresh PR checks", true);
      continue;
    }
    if (pending) {
      if (now - Number(pending.updated) > 30 * 60000)
        save(uncertainRefresh, true);
      continue;
    }
    if (writes >= 2) continue;
    if (refreshBlocked()) continue;
    const live = api<Pull>("pulls/" + pr);
    if (
      live.state !== "open" ||
      live.head.sha !== head ||
      live.head.ref !== p.head.ref ||
      live.draft !== p.draft ||
      live.base.ref !== t.branch ||
      live.base.sha !== tip ||
      !same(live.head.repo) ||
      !same(live.base.repo) ||
      api<{ sha: string }>("commits/" + encodeURIComponent(t.branch)).sha !==
        tip
    )
      continue;
    if (live.mergeable === null) continue;
    if (!live.mergeable) {
      save("Resolve conflict separately", true);
      continue;
    }
    if (route(project).mode === "native") {
      const node = nativeState(api, {
        project,
        repository: t.repositoryId,
        pr,
        head,
        branch: t.branch,
      });
      if (node.isInMergeQueue) {
        save("pending");
        continue;
      }
      if (node.timelineItems.nodes[0]?.beforeCommit?.oid === head) {
        save("Inspect prior ejection before refreshing", true);
        continue;
      }
    }
    if (d) {
      if (!policy.managed || d.head !== head || d.branch !== live.head.ref)
        continue;
      q.tx(() => {
        if (
          q.paused(project) ||
          assignmentBlocked(q,String(d.root)) || inspectionRequired(q,String(d.root)) ||
          health(q, t)?.status !== "green" ||
          health(q, t)?.tip !== tip
        )
          return;
        const updated = q.db
          .prepare(
            `UPDATE deliveries SET stage='ci',updated=? WHERE project=? AND pr=? AND head=? AND job=? AND stage='held'
 AND digest IS NOT NULL AND tree IS NOT NULL
 AND EXISTS(SELECT 1 FROM jobs j JOIN jobs r ON r.id=j.id||'-review' WHERE j.id=deliveries.job AND j.status='ready' AND r.status='ready' AND json_extract(j.task,'$.base')<>? AND coalesce(json_extract(j.task,'$.manual'),0)=0 AND (json_extract(j.task,'$.publish')=1 OR json_extract(j.task,'$.boardDigest') IS NOT NULL))
 AND EXISTS(SELECT 1 FROM events WHERE job=deliveries.job AND time>=deliveries.updated AND detail LIKE 'Inspect CI checks %')
 AND EXISTS(SELECT 1 FROM controls WHERE name='ci-stop:'||deliveries.job AND json_extract(value,'$.head')=deliveries.head)
 AND NOT EXISTS(SELECT 1 FROM controls WHERE name IN ('freeze:'||deliveries.root,'ambiguous:'||deliveries.job,'human:'||deliveries.root,'local:'||deliveries.root,'feedback:'||deliveries.root))`,
          )
          .run(now, project, pr, head, d.job!, tip);
        if (updated.changes) {
          q.db
            .prepare("DELETE FROM controls WHERE name IN (?,?)")
            .run("approved:" + d.root, "ci-stop:" + d.job);
          save("managed");
          writes++;
        }
      });
      continue;
    }
    if (!policy.operatorUpdates) {
      save("Authorize a same-repository operator branch update", true);
      continue;
    }
    if (
      live.user.id !== operator ||
      live.head.ref === t.branch ||
      live.head.ref.startsWith("conductor/")
    )
      continue;
    // Updating an operator branch triggers automation. Require a complete
    // diff and keep workflow or local action changes under manual control.
    const files = api<{ filename: string; previous_filename?: string }[]>(
      "pulls/" + pr + "/files?per_page=100",
    );
    if (
      !files.length ||
      files.length !== live.changed_files ||
      files.some((f) =>
        [f.filename, f.previous_filename ?? ""].some((name) =>
          /^\.github\/(?:workflows|actions)\//i.test(name),
        ),
      )
    ) {
      save(
        "Check workflow changes or incomplete file inventory manually",
        true,
      );
      continue;
    }
    if (
      api<{ sha: string }>("commits/" + encodeURIComponent(t.branch)).sha !==
      tip
    )
      continue;
    const claimed = q.tx(
      () =>
        !q.paused(project) &&
        health(q, t)?.status === "green" &&
        health(q, t)?.tip === tip &&
        !refreshBlocked() &&
        !q.db
          .prepare("SELECT 1 FROM deliveries WHERE project=? AND pr=?")
          .get(project, pr) &&
        save("submitted"),
    );
    if (claimed) {
      writes++;
      try {
        api("pulls/" + pr + "/update-branch", "PUT", {
          expected_head_sha: head,
        });
      } catch {
        /* Reconcile parents and fresh checks on next poll. */
      }
    }
  }
}

export function checkRecovered(
  q: Queue,
  project: string,
  policy: RetestPolicy,
  active: () => boolean,
) {
  try {
    retest(q, project, github(project, active), policy, Date.now());
  } catch {
    q.event(
      "retest-" + project,
      "Cannot verify recovered PRs. Recheck GitHub access",
    );
  }
}
