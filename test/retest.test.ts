import test from "node:test";
import assert from "node:assert/strict";
import { scenario } from "./scenario.ts";
import { retest, results } from "../src/retest.ts";
import { targetFor, failureSignal } from "../src/watch-main.ts";
import { observe } from "../src/main-health.ts";
import { operator } from "../src/identity.ts";
import { spec } from "../src/registry.ts";
import type { Endpoint } from "../src/publisher.ts";

test("retest inherited #636 and managed CI only, once after restart", (t) => {
  const s = scenario(t),
    project = "honest-onions",
    target = targetFor(project)!;
  const repo = { id: target.repositoryId, full_name: target.repo };
  const bad = "b".repeat(40),
    tip = "f".repeat(40),
    updated = "9".repeat(40);
  const note = {
    annotation_level: "failure",
    path: "apps/api/test/draft-concurrent.test.ts",
    start_line: 68,
  };
  const signal = failureSignal((): any => [note], 1)!;
  const record = (sha: string, id: number, red: boolean) =>
    observe(
      s.q,
      target,
      sha,
      [
        {
          sha,
          id,
          attempt: 1,
          event: "push",
          workflow: target.workflow,
          jobs: {
            ...Object.fromEntries(target.jobs.map((n) => [n, "success"])),
            test: red ? "failure" : "success",
          },
          signals: { test: signal },
        },
      ],
      s.now,
    );
  const pulls = Array.from({ length: 7 }, (_, i) => ({
    number: 636 + i,
    changed_files: 1,
    user: { id: operator },
    draft: false,
    state: "open",
    mergeable: i !== 3,
    base: { repo, ref: "main", sha: tip },
    head: {
      ref: "pr-" + i,
      repo: i === 5 ? { ...repo, id: 99 } : repo,
      sha: String(i + 1).repeat(40),
    },
  }));
  const head = pulls[0]!.head.sha;
  const runs = pulls.map((p, i) => ({
    id: i + 1,
    repository: repo,
    head_repository: repo,
    head_sha: p.head.sha,
    event: "pull_request",
    workflow_id: target.workflow,
    run_attempt: 1,
    status: "completed",
    conclusion: "failure",
    pull_requests: [
      {
        number: p.number,
        head: { sha: p.head.sha },
        base: { sha: bad, ref: "main" },
      },
    ],
  }));
  const fresh = (i: number, sha: string) => ({
    ...runs[i]!,
    id: i + 20,
    head_sha: sha,
    conclusion: "success",
    pull_requests: [
      { number: 636 + i, head: { sha }, base: { sha: tip, ref: "main" } },
    ],
  });
  runs.unshift(fresh(2, pulls[2]!.head.sha));
  const api: Endpoint = <T>(
    path: string,
    method?: string,
    body?: unknown,
  ): T => {
    if (method === "PUT") {
      s.effect(path, body);
      throw Error("lost response");
    }
    if (path.startsWith("pulls?")) return pulls as T;
    if (path.includes("/files?"))
      return [
        {
          filename: path.includes("/642/")
            ? ".github/workflows/ci.yml"
            : "src/example.ts",
        },
      ] as T;
    if (path.startsWith("pulls/"))
      return pulls[Number(path.split("/")[1]) - 636] as T;
    if (path.startsWith("actions/workflows"))
      return { workflow_runs: runs } as T;
    if (path.includes("/jobs?")) {
      const id = Number(path.split("/")[2]);
      const r = runs.find((x) => x.id === id)!;
      const jobs = spec(project).checks.map((name, i) => ({
        id: id * 100 + i,
        name,
        head_sha: r.head_sha,
        run_id: id,
        run_attempt: 1,
        conclusion: id < 20 && name === "test" ? "failure" : "success",
      }));
      return { jobs, total_count: jobs.length } as T;
    }
    if (path.includes("annotations"))
      return [
        Math.floor(Number(path.split("/")[1]) / 100) === 5
          ? { ...note, start_line: 69 }
          : note,
      ] as T;
    if (path === "commits/main") return { sha: tip } as T;
    if (path === "git/commits/" + updated)
      return { parents: [{ sha: head }, { sha: tip }] } as T;
    if (path.includes("check-runs?")) {
      const check_runs = spec(project).checks.map((name) => ({
        name,
        app: { id: 15368 },
        head_sha: path.split("/")[1],
        status: "completed",
        conclusion: "success",
      }));
      return { check_runs, total_count: check_runs.length } as T;
    }
    throw Error(path);
  };
  const poll = () =>
    retest(s.q, project, api, { operatorUpdates: true, managed: true }, s.now);
  s.q.db
    .prepare(
      "INSERT INTO deliveries(root,project,job,stage,pr,head,branch,updated) VALUES('a',?,'j','held',637,?,'pr-1',?)",
    )
    .run(project, pulls[1]!.head.sha, s.now);
  s.q.db
    .prepare("INSERT INTO controls VALUES('ci-stop:j',?)")
    .run(JSON.stringify({ head: pulls[1]!.head.sha }));
  s.q.db.exec("UPDATE deliveries SET digest='test',tree='tree'");
  for (const job of ["j", "j-review"])
    s.q.db
      .prepare(
        "INSERT INTO jobs(id,project,task,priority,status) VALUES(?,?,?,1,'ready')",
      )
      .run(job, project, JSON.stringify({ base: bad, publish: true }));
  s.q.db
    .prepare("INSERT INTO events VALUES(?, 'j','Inspect CI checks test')")
    .run(s.now);
  record(bad, 1, true);
  poll();
  assert.equal(s.effects.length, 0);
  record(tip, 2, false);
  retest(s.q, project, api, { operatorUpdates: false, managed: false }, s.now);
  assert.equal(s.effects.length, 0);
  assert.equal(
    s.q.db.prepare("SELECT stage FROM deliveries").get()?.stage,
    "held",
  );
  s.restart();
  poll();
  s.restart();
  poll();
  assert.equal(
    s.q.db.prepare("SELECT stage FROM deliveries").get()?.stage,
    "ci",
  );
  assert.deepEqual(
    s.effects.map((e) => [e.kind, e.value]),
    [["pulls/636/update-branch", { expected_head_sha: head }]],
  );
  pulls[0]!.head.sha = updated;
  runs.unshift(fresh(0, updated));
  poll();
  assert.equal(s.effects.length, 1);
  assert.ok(
    results(s.q, project).some(
      (r) => r.pr === 642 && String(r.status).includes("workflow"),
    ),
  );
  assert.equal(
    results(s.q, project).filter((r) => r.status === "verified").length,
    2,
  );
  assert.equal(s.q.db.prepare("SELECT count(*) n FROM jobs").get()?.n, 2);
});
