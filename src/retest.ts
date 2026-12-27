import { route, nativeState } from "./native-queue.ts";
import type { Queue } from "./state.ts";
import { health, targetKey, type Incident } from "./main-health.ts";
import { targetFor, evidence, type Summary } from "./watch-main.ts";
import { spec } from "./registry.ts";
import { operator } from "./identity.ts";
import { github, type Endpoint, type Check } from "./publisher.ts";

export type RetestPolicy = { operatorUpdates: boolean; managed: boolean };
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
  init(q);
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
    const bound = (r: Workflow, sha: string, base: string) =>
      r.head_sha === sha &&
      r.pull_requests?.some(
        (x) =>
          x.number === pr &&
          x.head.sha === sha &&
          x.base.ref === t.branch &&
          x.base.sha === base,
      );
    const pending = q.db
      .prepare(
        "SELECT * FROM retests WHERE project=? AND pr=? AND tip=? AND status IN ('submitted','pending','managed') ORDER BY updated DESC LIMIT 1",
      )
      .get(project, pr, tip);
    const incident = history.find((i) =>
      pending
        ? pending.incident === i.first.id
        : runs.some(
            (r) =>
              r.conclusion === "failure" &&
              [i.first.sha, i.last.sha, ...(i.bases ?? [])].some((sha) =>
                bound(r, head, sha),
              ),
          ),
    );
    if (!incident) continue;
    const original = String(pending?.head ?? head);
    const key = [project, pr, incident.first.id, original, tip];
    const prior = q.db
      .prepare(
        "SELECT status FROM retests WHERE project=? AND pr=? AND incident=? AND head=? AND tip=?",
      )
      .get(...key);
    if (prior && !pending && !String(prior.status).startsWith("Authorize"))
      continue;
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
    if (!pending) {
      const failed = runs.find(
        (r) =>
          incident.bases?.some((sha) => bound(r, head, sha)) ||
          bound(r, head, incident.first.sha) ||
          bound(r, head, incident.last.sha),
      );
      if (!failed || failed.conclusion !== "failure") continue;
      const run = evidence({ ...t, jobs: spec(project).checks }, api, failed);
      const signal = run.signals?.[incident.job];
      if (
        !signal ||
        run.jobs[incident.job] !== "failure" ||
        JSON.stringify([incident.job, signal]) !== incident.key ||
        spec(project).checks.some(
          (name) => name !== incident.job && run.jobs[name] !== "success",
        )
      )
        continue;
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
    const fresh = runs.find((r) => bound(r, head, tip));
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
        save("Inspect uncertain refresh or missing checks", true);
      continue;
    }
    if (writes >= 2) continue;
    if (
      q.db
        .prepare(
          "SELECT 1 FROM retests WHERE project=? AND pr=? AND head=? AND status='submitted'",
        )
        .get(project, pr, head)
    )
      continue;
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
