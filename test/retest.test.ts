import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { personalOnions, scenario } from "./scenario.ts";
import { finishSync, flow, requiresHuman } from "../src/delivery.ts";
import { recoverTargets, dispatchRecovery } from "../src/main-repair.ts";
import { recoveryCycle } from "../src/recovery-policy.ts";
import type { Task } from "../src/policy.ts";
import { retest, results } from "../src/retest.ts";
import { targetFor, failureSignal, pollMain } from "../src/watch-main.ts";
import { observe } from "../src/main-health.ts";
import { operator } from "../src/identity.ts";
import { spec } from "../src/registry.ts";
import { digest, type Endpoint } from "../src/publisher.ts";
import { route, type Route } from "../src/native-queue.ts";

const runExit = {
  annotation_level: "failure",
  path: ".github",
  start_line: 1,
  title: "Run",
  message: "Process completed with exit code 1.",
};

function fixture(t: TestContext, organization = false) {
  if(!organization)personalOnions(t);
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
    title: "Draft fixture",
    message: "Expected one concurrent draft, received two",
  };
  const signal = failureSignal((): any => [note], 1)!;
  const record = (sha: string, id: number, failures: Record<string, string>) =>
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
          jobs: Object.fromEntries(
            target.jobs.map((n) => [n, n in failures ? "failure" : "success"]),
          ),
          signals: failures,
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
    mergeable_state: "blocked",
    merge_commit_sha: "0".repeat(39) + (i + 1),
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
    failedJob: "test",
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
    if (method && method !== "GET") {
      s.effect(path, body);
      throw Error("Unexpected write");
    }
    if (path === "rules/branches/main")
      return [
        {
          type: "required_status_checks",
          parameters: {
            required_status_checks: spec(project).checks.map((context) => ({
              context,
              integration_id: 15368,
            })),
          },
        },
      ] as T;
    if (path.startsWith("compare/"))
      return { merge_base_commit: { sha: bad } } as T;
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
        run_attempt: r.run_attempt,
        status: "completed",
        conclusion: id < 20 && name === r.failedJob ? "failure" : "success",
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
    const merge = pulls.find(
      (p) => path === "git/commits/" + p.merge_commit_sha,
    );
    if (merge)
      return {
        sha: merge.merge_commit_sha,
        tree: { sha: "c".repeat(40) },
        parents: [{ sha: tip }, { sha: merge.head.sha }],
      } as T;
    if (path === "git/commits/" + updated)
      return {
        sha: updated,
        tree: { sha: "c".repeat(40) },
        parents: [{ sha: head }, { sha: tip }],
      } as T;
    if (path.includes("check-runs?")) {
      const run = runs.find((r) => r.head_sha === path.split("/")[1])!;
      const check_runs = spec(project).checks.map((name, i) => ({
        id: run.id * 100 + i,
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
  const poll = (endpoint: Endpoint = api, route?: Route) =>
    retest(
      s.q,
      project,
      endpoint,
      { operatorUpdates: true, managed: true },
      s.now,
      route,
    );
  s.q.db
    .prepare(
      "INSERT INTO deliveries(root,project,job,stage,pr,head,branch,updated) VALUES('a',?,'j','held',637,?,'pr-1',?)",
    )
    .run(project, pulls[1]!.head.sha, s.now);
  s.q.db.prepare("INSERT INTO controls VALUES('ci-stop:j',?)").run(
    JSON.stringify({
      head: pulls[1]!.head.sha,
      signature: digest(JSON.stringify(["test", 15368, "failure"])),
    }),
  );
  s.q.db.exec("UPDATE deliveries SET digest='test',tree='tree'");
  for (const job of ["j", "j-review"])
    s.q.db
      .prepare(
        "INSERT INTO jobs(id,project,task,priority,status) VALUES(?,?,?,1,'ready')",
      )
      .run(
        job,
        project,
        JSON.stringify({
          id: job,
          project,
          kind: job === "j" ? "build" : "review",
          base: bad,
          publish: true,
        }),
      );
  s.q.db
    .prepare("INSERT INTO events VALUES(?, 'j','Inspect CI checks test')")
    .run(s.now);
  return {
    s,
    project,
    bad,
    tip,
    note,
    signal,
    record,
    head,
    updated,
    pulls,
    runs,
    fresh,
    api,
    poll,
  };
}

test("retest inherited #636 and managed CI only, once after restart", (t) => {
  const {
    s,
    project,
    bad,
    tip,
    signal,
    record,
    head,
    updated,
    pulls,
    runs,
    fresh,
    api,
    poll,
  } = fixture(t);
  record(bad, 1, { test: signal });
  poll();
  assert.equal(s.effects.length, 0);
  record(tip, 2, {});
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

test("a second main failure on the tested base does not mask the inherited incident", (t) => {
  const { s, project, bad, tip, signal, record, head, poll } = fixture(t);
  record("a".repeat(40), 10, { test: signal });
  record(bad, 11, { test: signal, fixtures: "e".repeat(64) });
  record(tip, 12, {});
  s.restart();
  poll();
  s.restart();
  poll();

  assert.deepEqual(
    s.effects.map((e) => [e.kind, e.value]),
    [["pulls/636/update-branch", { expected_head_sha: head }]],
  );
  const rows = results(s.q, project);
  for (const [pr, status] of [
    [636, "submitted"],
    [637, "managed"],
    [638, "verified"],
  ] as const) {
    const matches = rows.filter((r) => r.pr === pr);
    assert.equal(matches.length, 1);
    assert.equal(matches[0]?.incident, 10);
    assert.equal(matches[0]?.status, status);
  }
  assert.ok(!rows.some((r) => r.pr === 640)); // Same job, different annotation.
  assert.equal(
    s.q.db.prepare("SELECT stage FROM deliveries").get()?.stage,
    "ci",
  );
  assert.equal(s.q.db.prepare("SELECT count(*) n FROM jobs").get()?.n, 2);
});

test("overlapping incidents cannot borrow evidence from another base or release a frozen PR", (t) => {
  const { s, project, bad, tip, signal, record, poll, pulls, runs } =
    fixture(t);
  const other = "c".repeat(40);
  record(bad, 10, { test: signal, fixtures: "e".repeat(64) });
  record(other, 11, { test: "d".repeat(64) });
  record(tip, 12, {});
  // A newer failure on #636 has the right annotation only for the older base.
  const old = runs.find((r) => r.id === 1)!;
  runs.push({
    ...old,
    id: 15,
    pull_requests: [
      { ...old.pull_requests[0]!, base: { sha: other, ref: "main" } },
    ],
  });
  pulls.splice(2);
  s.q.db.exec("INSERT INTO controls VALUES('freeze:a','yes')");
  poll();
  assert.deepEqual(s.effects, []);
  assert.deepEqual(results(s.q, project), []);
  assert.equal(
    s.q.db.prepare("SELECT stage FROM deliveries").get()?.stage,
    "held",
  );
  assert.equal(
    s.q.db
      .prepare(
        "SELECT count(*) n FROM controls WHERE name IN ('freeze:a','ci-stop:j')",
      )
      .get()?.n,
    2,
  );
  s.q.db.exec("DELETE FROM controls WHERE name='freeze:a'");
  s.restart();
  poll();
  assert.deepEqual(s.effects, []);
  assert.deepEqual(
    results(s.q, project).map((r) => [r.pr, r.status]),
    [[637, "managed"]],
  );
});

test("a newer success on an intermediate base supersedes both operator and managed failures", (t) => {
  const { s, project, bad, tip, signal, record, poll, pulls, runs, fresh } =
    fixture(t);
  record(bad, 10, { test: signal, fixtures: "e".repeat(64) });
  record(tip, 11, {});
  pulls.splice(2);
  for (const [i, pull] of pulls.entries()) {
    const success = fresh(i, pull.head.sha);
    success.pull_requests[0]!.base.sha = "c".repeat(40);
    runs.push(success);
  }
  poll();
  assert.deepEqual(s.effects, []);
  assert.deepEqual(results(s.q, project), []);
  assert.equal(
    s.q.db.prepare("SELECT stage FROM deliveries").get()?.stage,
    "held",
  );
  assert.ok(
    s.q.db.prepare("SELECT 1 FROM controls WHERE name='ci-stop:j'").get(),
  );
});

function deny636Annotations(api: Endpoint, requests: string[]): Endpoint {
  return (path, method, body) => {
    if (path.startsWith("actions/runs/1/")) requests.push(path);
    if (/^check-runs\/1\d{2}\/annotations/.test(path)) {
      requests.push(path);
      throw Error("Annotations unavailable");
    }
    return api(path, method, body);
  };
}

test("a conflict hold skips evidence when it covers the only candidate", (t) => {
  const { s, project, bad, tip, signal, record, poll, pulls, api } = fixture(t);
  pulls.splice(1);
  pulls[0]!.mergeable = false;
  record(bad, 10, { test: signal });
  record(tip, 11, {});
  poll();
  assert.equal(results(s.q, project)[0]?.status, "Resolve conflict separately");
  const requests: string[] = [];
  poll(deny636Annotations(api, requests));
  assert.deepEqual(requests, []);
});

test("an inspection hold skips evidence while an unfrozen managed PR recovers", (t) => {
  const { s, project, bad, tip, signal, record, poll, pulls, api } = fixture(t);
  pulls.splice(2);
  record(bad, 10, { test: signal });
  record(tip, 11, {});
  s.q.db.exec("INSERT INTO controls VALUES('freeze:a','yes')");
  poll();
  s.advance(31 * 60000);
  record(tip, 11, {});
  poll();
  const held = results(s.q, project);
  assert.deepEqual(
    held.map((r) => [r.pr, r.status]),
    [[636, "Inspect uncertain refresh or missing checks"]],
  );
  s.q.db.exec("DELETE FROM controls WHERE name='freeze:a'");
  s.restart();
  const requests: string[] = [];
  poll(deny636Annotations(api, requests));
  assert.deepEqual(requests, []);
  assert.deepEqual(
    results(s.q, project).filter((r) => r.pr === 636),
    held,
  );
  assert.equal(s.effects.length, 1);
  assert.equal(
    s.q.db.prepare("SELECT stage FROM deliveries").get()?.stage,
    "ci",
  );
});

test("unavailable annotations skip only the affected PR until a later poll", (t) => {
  const { s, project, bad, tip, signal, record, poll, pulls, api } = fixture(t);
  pulls.splice(2);
  record(bad, 10, { test: signal });
  record(tip, 11, {});
  const requests: string[] = [];
  poll(deny636Annotations(api, requests));
  assert.ok(requests.some((path) => path.includes("/annotations")));
  assert.equal(s.effects.length, 0);
  assert.deepEqual(
    results(s.q, project).map((r) => [r.pr, r.status]),
    [[637, "managed"]],
  );
  assert.equal(
    s.q.db.prepare("SELECT stage FROM deliveries").get()?.stage,
    "ci",
  );
  poll();
  assert.deepEqual(
    s.effects.map((e) => e.kind),
    ["pulls/636/update-branch"],
  );
});

test("an uncertain refresh cannot retry through an older or newer identical incident", (t) => {
  const { s, project, bad, tip, signal, record, poll, pulls } = fixture(t);
  pulls.splice(1);
  record(bad, 10, { test: signal });
  record(tip, 11, {});
  record(bad, 12, { test: signal });
  record(tip, 13, {});
  poll();
  const statuses = () =>
    results(s.q, project).map((r) => [r.incident, r.status]);
  assert.deepEqual(statuses(), [[12, "submitted"]]);
  s.advance(31 * 60000);
  record(tip, 13, {});
  poll();
  const held = [[12, "Inspect uncertain refresh or missing checks"]];
  assert.deepEqual(statuses(), held);
  s.restart();
  poll();
  assert.equal(s.effects.length, 1);
  assert.deepEqual(statuses(), held);
  record(bad, 14, { test: signal });
  record(tip, 15, {});
  poll();
  assert.equal(s.effects.length, 1);
  assert.deepEqual(statuses(), held);
});

test("an uncertain refresh still holds when a rerun matches a different incident", (t) => {
  const { s, project, bad, tip, signal, record, poll, pulls, runs } =
    fixture(t);
  pulls.splice(1);
  record("a".repeat(40), 10, { fixtures: signal });
  record(bad, 11, { fixtures: signal, test: signal });
  record(tip, 12, {});
  poll();
  const statuses = () =>
    results(s.q, project).map((r) => [r.incident, r.status]);
  assert.deepEqual(statuses(), [[11, "submitted"]]);
  s.advance(31 * 60000);
  record(tip, 12, {});
  poll();
  const held = [[11, "Inspect uncertain refresh or missing checks"]];
  assert.deepEqual(statuses(), held);

  s.restart();
  const run = runs.find((r) => r.id === 1)!;
  run.run_attempt++;
  run.failedJob = "fixtures";
  poll();
  assert.equal(s.effects.length, 1);
  assert.deepEqual(statuses(), held);
});

test("same job on the same base needs an exact annotation and unambiguous PR association", (t) => {
  const { s, project, bad, tip, signal, record, poll, pulls, runs } =
    fixture(t);
  record(bad, 10, { test: signal });
  record(bad, 11, { test: "d".repeat(64) });
  record(tip, 12, {});
  pulls.splice(2);
  const refs = runs.find((r) => r.id === 1)!.pull_requests;
  refs.push({ ...refs[0]!, base: { ref: "main", sha: "a".repeat(40) } });
  poll();
  assert.deepEqual(s.effects, []);
  assert.deepEqual(
    results(s.q, project).map((r) => [r.pr, r.incident]),
    [[637, 10]],
  );
  refs.pop();
  poll();
  assert.equal(s.effects.length, 1);
  assert.equal(results(s.q, project).find((r) => r.pr === 636)?.incident, 10);
});

function native(f: ReturnType<typeof fixture>) {
  const queued = new Set<number>(),
    removed = new Set<number>();
  const calls: number[] = [];
  const route: Route = { mode: "native", groupChecks: spec(f.project).checks };
  const api: Endpoint = <T>(path: string, method?: string, body?: any): T => {
    if (path === "rules/branches/main")
      return [{ type: "merge_queue" }, ...f.api<unknown[]>(path)] as T;
    if (
      path !== "graphql" ||
      method !== "POST" ||
      !body.query.startsWith("query(")
    )
      return f.api<T>(path, method, body);
    const pr = body.variables.pr;
    calls.push(pr);
    const p = f.pulls.find((p) => p.number === pr)!;
    return {
      data: {
        repository: {
          databaseId: p.base.repo.id,
          nameWithOwner: p.base.repo.full_name,
          owner: { __typename: "Organization" },
          pullRequest: {
            id: "node-" + pr,
            headRefOid: p.head.sha,
            baseRefName: p.base.ref,
            isMergeQueueEnabled: true,
            isInMergeQueue: queued.has(pr),
            mergeQueueEntry: queued.has(pr)
              ? { id: "entry", state: "AWAITING_CHECKS" }
              : null,
            timelineItems: {
              nodes: removed.has(pr)
                ? [
                    {
                      __typename: "RemovedFromMergeQueueEvent",
                      id: "removal",
                      reason: "failed_checks",
                      beforeCommit: { oid: "17a5b7639211c1033578132f23676d949ace9f3a" },
                    },
                  ]
                : [],
            },
          },
        },
      },
    } as T;
  };
  return { queued, removed, calls, route, api };
}

function scheduled(f: ReturnType<typeof fixture>, mode: "native" | "managed") {
  const { s, project, bad, tip, note } = f;
  const target = targetFor(project)!;
  const n = native(f);
  const queue = mode === "native" ? n.route : route(project);
  assert.equal(queue.mode, mode);
  const poll = (api: Endpoint = mode === "native" ? n.api : f.api) =>
    recoverTargets(
      s.q,
      () => true,
      (name) =>
        name === project
          ? {
              protect: true,
              retest: { managed: true, operatorUpdates: true },
              api,
              queue,
              clock: () => s.now,
            }
          : undefined,
    );
  const push = (red: boolean) => {
    const sha = red ? bad : tip;
    const id = red ? 101 : 102;
    const repo = { id: target.repositoryId, full_name: target.repo };
    const run = {
      id,
      repository: repo,
      head_repository: repo,
      head_sha: sha,
      head_branch: target.branch,
      event: "push",
      workflow_id: target.workflow,
      run_attempt: 1,
      status: "completed",
      conclusion: red ? "failure" : "success",
    };
    const jobs = target.jobs.map((name, index) => ({
      id: id * 100 + index,
      name,
      run_id: id,
      run_attempt: 1,
      head_sha: sha,
      status: "completed",
      conclusion: red && name === "test" ? "failure" : "success",
    }));
    const state = pollMain(
      s.q,
      target,
      <T>(path: string): T => {
        if (path === "commits/main") return { sha } as T;
        if (path.includes("/runs?event=push&"))
          return { workflow_runs: [run] } as T;
        if (path === `actions/runs/${id}/attempts/1/jobs?per_page=100`)
          return { jobs, total_count: jobs.length } as T;
        if (
          path ===
          `check-runs/${jobs.find((j) => j.name === "test")!.id}/annotations?per_page=100`
        )
          return [runExit, note] as T;
        throw Error(path);
      },
      s.now,
    );
    assert.equal(state.status, red ? "red" : "green");
  };
  return { poll, push, n };
}

for (const mode of ["native", "managed"]) {
  test(
    mode +
      " recovers stale #636 and a reviewed draft together after offline recovery",
    (t) => {
      const f = fixture(t);
      const {
        s,
        project,
        pulls,
        record,
        signal,
        bad,
        tip,
        poll,
        head,
        updated,
        runs,
        fresh,
      } = f;
      const n = native(f);
      const scan = () => (mode === "native" ? poll(n.api, n.route) : poll());
      pulls[0]!.base.sha = bad;
      pulls[1]!.base.sha = bad;
      pulls[1]!.draft = true;
      s.q.db.exec(`UPDATE deliveries SET attempt=2;
      DELETE FROM controls WHERE name='ci-stop:j';
      INSERT INTO controls VALUES('draft:a','yes'),('human:a','required'),('approved:a','old');`);
      s.q.db
        .prepare(
          "INSERT INTO events VALUES(?,'j','Review passed. Waiting for operator approval of this draft')",
        )
        .run(s.now);
      record(bad, 1, { test: signal });
      scan();
      assert.equal(s.effects.length, 0);
      s.restart();
      s.advance(3600000);
      record(tip, 2, {});
      s.restart();
      scan();
      s.restart();
      scan();
      assert.deepEqual(
        s.effects.map((e) => [e.kind, e.value]),
        [["pulls/636/update-branch", { expected_head_sha: head }]],
      );
      assert.deepEqual(
        results(s.q, project)
          .map((r) => [r.pr, r.status])
          .sort(),
        [
          [636, "submitted"],
          [637, "managed"],
          [638, "verified"],
          [639, "Resolve conflict separately"],
          [642, "Check workflow changes or incomplete file inventory manually"],
        ],
      );
      assert.equal(
        s.q.db.prepare("SELECT stage FROM deliveries").get()?.stage,
        "refresh",
      );
      assert.equal(
        s.q.db.prepare("SELECT attempt FROM deliveries").get()?.attempt,
        2,
      );
      assert.deepEqual(
        s.q.db
          .prepare("SELECT name,value FROM controls ORDER BY name")
          .all()
          .map((r) => [r.name, r.value]),
        [
          ["draft:a", "yes"],
          ["human:a", "required"],
        ],
      );
      assert.equal(s.q.db.prepare("SELECT count(*) n FROM jobs").get()?.n, 2);
      if (mode === "native")
        assert.ok(n.calls.includes(636) && n.calls.includes(637));
      pulls[0]!.head.sha = updated;
      pulls[0]!.base.sha = tip;
      const run = fresh(0, updated);
      run.status = "in_progress";
      runs.unshift(run);
      scan();
      assert.equal(
        results(s.q, project).find((r) => r.pr === 636)?.status,
        "pending",
      );
      run.status = "completed";
      s.restart();
      scan();
      const row = results(s.q, project).find((r) => r.pr === 636)!;
      assert.equal(row.status, "verified");
      assert.equal(JSON.parse(String(row.proof)).candidate, updated);
      assert.equal(JSON.parse(String(row.proof)).run, run.id);
      assert.equal(s.effects.length, 1);
      assert.equal(
        s.q.db.prepare("SELECT count(*) n FROM deliveries").get()?.n,
        1,
      );
    },
  );
}

test("organization recovery counts CLA separately and keeps operator PRs check-only", (t) => {
  const f = fixture(t, true);
  let state = "pending";
  const {
    s,
    project,
    pulls,
    record,
    signal,
    bad,
    tip,
    poll,
    head,
    updated,
    runs,
    fresh,
  } = f;
  const n = native(f);
  pulls.splice(2);
  const api: Endpoint = <T,>(
    path: string,
    method?: string,
    body?: unknown,
  ): T => {
    if (path === "rules/branches/main") {
      const rules = n.api<unknown[]>(path);
      rules.push({
        type: "required_status_checks",
        parameters: { required_status_checks: [{ context: "license/cla" }] },
      });
      return rules as T;
    }
    if (path.endsWith("/statuses?per_page=100"))
      return [
        {
          id: 123,
          context: "license/cla",
          state: "success",
          creator: { id: operator, type: "User" },
        },
      ] as T;
    if (path.endsWith("/status?per_page=100")) {
      const sha = path.split("/")[1];
      assert.ok([head, pulls[1]!.head.sha, updated].includes(sha!));
      return {
        sha,
        total_count: 1,
        statuses: [{ id: 123, context: "license/cla", state }],
      } as T;
    }
    return n.api(path, method, body);
  };
  record(bad, 1, { test: signal });
  record(tip, 2, {});
  poll(api, n.route);
  assert.equal(s.effects.length, 0);
  assert.equal(
    results(s.q, project).filter((r) =>
      String(r.status).startsWith("Await license"),
    ).length,
    2,
  );
  state = "success";
  s.restart();
  poll(api, n.route);
  assert.deepEqual(
    s.effects.map((e) => [e.kind, e.value]),
    [["pulls/636/update-branch", { expected_head_sha: head }]],
  );
  assert.equal(
    results(s.q, project).find((r) => r.pr === 637)?.status,
    "managed",
  );
  pulls[0]!.head.sha = updated;
  runs.unshift(fresh(0, updated));
  state = "pending";
  s.restart();
  poll(api, n.route);
  assert.equal(
    results(s.q, project).find((r) => r.pr === 636)?.status,
    "pending",
  );
  state = "success";
  s.restart();
  poll(api, n.route);
  poll(api, n.route);
  assert.equal(
    results(s.q, project).find((r) => r.pr === 636)?.status,
    "verified",
  );
  assert.equal(s.effects.length, 1);
  assert.equal(
    s.q.db.prepare("SELECT count(*) n FROM deliveries WHERE pr=636").get()?.n,
    0,
  );
  assert.equal(
    s.q.db.prepare("SELECT count(*) n FROM merge_entries").get()?.n,
    0,
  );
});

test("native waiting, prior removal and disappearance require reconciliation without resubmission", (t) => {
  const f = fixture(t);
  const { s, project, pulls, record, signal, bad, tip, poll } = f;
  pulls.splice(2);
  const n = native(f);
  n.queued.add(636);
  n.removed.add(637);
  record(bad, 1, { test: signal });
  record(tip, 2, {});
  poll(n.api, n.route);
  assert.equal(
    results(s.q, project).find((r) => r.pr === 636)?.status,
    "queued",
  );
  s.restart();
  n.queued.clear();
  for (let i = 0; i < 2; i++) poll(n.api, n.route);
  assert.ok(
    results(s.q, project).every((r) => String(r.status).includes("ejection")),
  );
  assert.equal(s.q.db.prepare("SELECT count(*) n FROM notices").get()?.n, 2);
  assert.equal(
    s.q.db.prepare("SELECT stage FROM deliveries").get()?.stage,
    "held",
  );
  assert.deepEqual(s.effects, []);
});

test("a recovered main cannot refresh a rejected head or block another PR", (t) => {
  const f = fixture(t);
  const { s, project, pulls, record, signal, bad, tip, poll } = f;
  pulls.splice(2);
  const n = native(f);
  const prefix = "native-rejected:" + targetFor(project)!.repositoryId + ":";
  const pin = s.q.db.prepare("INSERT INTO controls VALUES(?,?)");
  pin.run(prefix + "636:" + pulls[0]!.head.sha, "rejected-job");
  pin.run(prefix + "637:" + "a".repeat(40), "prior-job");
  record(bad, 1, { test: signal });
  record(tip, 2, {});
  poll(n.api, n.route);
  const status = (pr: number) => results(s.q, project).find((r) => r.pr === pr)?.status;
  assert.match(String(status(636)), /rejection/);
  assert.equal(status(637), "managed");
  assert.deepEqual(s.effects, []);
});

test("native recovery allows a successor only for a removal attributed to the previous head", (t) => {
  const f = fixture(t);
  const { s, project, pulls, record, signal, bad, tip, poll } = f;
  pulls.splice(2);
  const n = native(f);
  const prefix = "native-ejected:" + targetFor(project)!.repositoryId + ":";
  const pin = s.q.db.prepare("INSERT INTO controls VALUES(?,?)");
  for (const pr of [636, 637]) {
    n.removed.add(pr);
    pin.run(prefix + pr + ":" + "a".repeat(40), "removal");
  }
  // A separate receipt for the current head still takes precedence.
  pin.run(prefix + "636:" + pulls[0]!.head.sha, "another-removal");
  record(bad, 1, { test: signal });
  record(tip, 2, {});
  poll(n.api, n.route);
  const status = (pr: number) => results(s.q, project).find((r) => r.pr === pr)?.status;
  assert.match(String(status(636)), /ejection/);
  assert.equal(status(637), "managed");
  assert.deepEqual(s.effects, []);
});

test("native queue arrival during preflight, a local reservation and rule drift all stop writes", (t) => {
  const f = fixture(t);
  const { s, project, pulls, record, signal, bad, tip, poll } = f;
  pulls.splice(2);
  const n = native(f);
  record(bad, 1, { test: signal });
  record(tip, 2, {});

  s.q.db
    .prepare("INSERT INTO merge_entries VALUES(?,'j',?)")
    .run(project, JSON.stringify({ mode: "native", pr: 637, root: "a" }));
  poll((path, method, body) => {
    if (path.startsWith("compare/")) n.queued.add(636);
    return n.api(path, method, body);
  }, n.route);
  assert.deepEqual(
    results(s.q, project).map((r) => [r.pr, r.status]),
    [[636, "queued"]],
  );
  s.q.db.exec("DELETE FROM merge_entries");
  poll(
    (path, method, body) =>
      path === "rules/branches/main" ? f.api(path) : n.api(path, method, body),
    n.route,
  );
  assert.match(
    String(results(s.q, project).find((r) => r.pr === 637)?.status),
    /queue mode/,
  );
  assert.equal(
    s.q.db.prepare("SELECT stage FROM deliveries").get()?.stage,
    "held",
  );
  assert.deepEqual(s.effects, []);
});

test("reuse fresh CI in progress and report a PR-specific failure once without a writer", (t) => {
  const { s, project, pulls, record, signal, bad, tip, poll, runs, fresh } =
    fixture(t);
  pulls.splice(2);
  record(bad, 1, { test: signal });
  record(tip, 2, {});
  for (const [i, p] of pulls.entries()) {
    runs.unshift({ ...fresh(i, p.head.sha), status: "in_progress" });
  }
  poll();
  assert.deepEqual(
    results(s.q, project).map((r) => r.status),
    ["pending", "pending"],
  );
  for (const r of runs.slice(0, 2)) {
    r.status = "completed";
    r.conclusion = "failure";
  }
  s.restart();
  poll();
  poll();
  assert.ok(
    results(s.q, project).every((r) =>
      String(r.status).includes("Inspect fresh PR checks"),
    ),
  );
  assert.equal(s.q.db.prepare("SELECT count(*) n FROM notices").get()?.n, 2);
  assert.equal(s.q.db.prepare("SELECT count(*) n FROM jobs").get()?.n, 2);
  assert.equal(
    s.q.db.prepare("SELECT stage FROM deliveries").get()?.stage,
    "held",
  );
  assert.deepEqual(s.effects, []);
});

test("a different green attempt or provider cannot count as a required check", (t) => {
  const {
    s,
    project,
    pulls,
    record,
    signal,
    bad,
    tip,
    poll,
    runs,
    fresh,
    api,
  } = fixture(t);
  pulls.splice(2);
  record(bad, 1, { test: signal });
  record(tip, 2, {});
  for (const [i, p] of pulls.entries()) runs.unshift(fresh(i, p.head.sha));
  poll(<T>(path: string, method?: string, body?: unknown): T => {
    if (path.includes("check-runs?")) {
      const page = api<{ check_runs: { id: number; app: { id: number } }[] }>(
        path,
      );
      if (path.includes(pulls[0]!.head.sha)) page.check_runs[0]!.id++;
      else page.check_runs[0]!.app.id = 123;
      return page as T;
    }
    return api(path, method, body);
  });
  assert.deepEqual(
    results(s.q, project).map((r) =>
      String(r.status).startsWith("Inspect required checks"),
    ),
    [true, true],
  );
  assert.equal(
    s.q.db.prepare("SELECT stage FROM deliveries").get()?.stage,
    "held",
  );
  assert.deepEqual(s.effects, []);
});

test("retiring an ambiguous PUT needs both parents and the expected tree, even after a timeout", (t) => {
  const {
    s,
    project,
    pulls,
    record,
    signal,
    bad,
    tip,
    poll,
    runs,
    fresh,
    api,
    head,
    updated,
  } = fixture(t);
  pulls.splice(1);
  record(bad, 1, { test: signal });
  record(tip, 2, {});
  poll();
  s.advance(31 * 60000);
  record(tip, 2, {});
  poll();
  s.restart();
  runs.unshift(fresh(0, head));
  poll();
  assert.match(String(results(s.q, project)[0]?.status), /uncertain/);
  pulls[0]!.head.sha = updated;
  runs.unshift(fresh(0, updated));
  poll(<T>(path: string, method?: string, body?: unknown): T =>
    path === "git/commits/" + updated
      ? ({
          sha: updated,
          parents: [{ sha: head }, { sha: tip }],
          tree: { sha: "e".repeat(40) },
        } as T)
      : api(path, method, body),
  );
  assert.match(String(results(s.q, project)[0]?.status), /Head changed/);
  assert.equal(s.effects.length, 1);
});

test("concurrent polls reserve once and bound updates across restarts until closure", (t) => {
  const { s, project, pulls, record, signal, bad, tip, poll, runs, api } =
    fixture(t);
  pulls.splice(4);
  pulls[3]!.mergeable = true;
  runs.shift();
  record(bad, 1, { test: signal });
  record(tip, 2, {});
  let raced = false;
  poll((path, method, body) => {
    if (!raced && path.startsWith("compare/")) {
      raced = true;
      poll();
    }
    return api(path, method, body);
  });
  assert.ok(raced);
  s.restart();
  poll();
  assert.deepEqual(
    s.effects.map((e) => e.kind),
    ["pulls/636/update-branch"],
  );
  assert.equal(results(s.q, project).length, 2);
  pulls[0]!.state = "closed";
  poll(<T>(path: string, method?: string, body?: unknown): T =>
    path.startsWith("pulls?") ? (pulls.slice(1) as T) : api(path, method, body),
  );
  assert.equal(
    results(s.q, project).find((r) => r.pr === 636)?.status,
    "Closed or retargeted",
  );
  assert.deepEqual(
    s.effects.map((e) => e.kind),
    ["pulls/636/update-branch", "pulls/638/update-branch"],
  );
});

test("target, head, health, permission and equivalent-check races stop a prepared update", (t) => {
  const {
    s,
    project,
    pulls,
    record,
    signal,
    bad,
    tip,
    poll,
    runs,
    fresh,
    head,
    api,
  } = fixture(t);
  pulls.splice(1);
  record(bad, 1, { test: signal });
  record(tip, 2, {});
  for (const race of ["tip", "head", "pause", "run", "red"]) {
    let prepared = false;
    const endpoint: Endpoint = <T>(
      path: string,
      method?: string,
      body?: unknown,
    ): T => {
      if (prepared && race === "tip" && path === "commits/main")
        return { sha: bad } as T;
      if (prepared && race === "head" && path === "pulls/636")
        return { ...pulls[0], head: { ...pulls[0]!.head, sha: bad } } as T;
      return api(path, method, body);
    };
    endpoint.prepareWrite = () => {
      prepared = true;
      if (race === "pause")
        s.q.db.prepare("INSERT INTO paused_projects VALUES(?)").run(project);
      if (race === "red") record(tip, 3, { test: signal });
      if (race === "run") runs.unshift(fresh(0, head));
    };
    poll(endpoint);
    assert.ok(prepared, race);
    assert.deepEqual(s.effects, [], race);
    assert.deepEqual(results(s.q, project), [], race);
    s.q.db.exec("DELETE FROM paused_projects");
    if (race === "run") runs.shift();
  }
});

for (const attempt of [0, 2])
  test(
    "a managed replay preserves repair attempt " +
      attempt +
      " and still needs review",
    (t) => {
      const f = fixture(t);
      const { s, project, pulls, tip, runs, fresh, api } = f;
      const { push, poll } = scheduled(f, "managed");
      pulls.splice(2);
      pulls[0]!.user.id = 5;
      if (attempt === 2)
        s.q.db.exec(
          "INSERT INTO controls VALUES('human:a','required'),('draft:a','no'),('approved:a','old')",
        );
      push(true);
      poll();
      assert.equal(
        s.q.db.prepare("SELECT stage FROM deliveries").get()?.stage,
        "held",
      );
      s.restart();
      s.advance(3600000);
      push(false);
      s.q.db.prepare("UPDATE deliveries SET attempt=?").run(attempt);
      const builds = () =>
        s.q.db
          .prepare(
            "SELECT id,status FROM jobs WHERE json_extract(task,'$.kind')='build' ORDER BY id",
          )
          .all()
          .map((r) => [r.id, r.status]);
      const initialBuilds = builds();
      const assertHandoff = () => {
        const delivery = s.q.db
          .prepare("SELECT stage,attempt FROM deliveries WHERE root='a'")
          .get()!;
        assert.equal(delivery.stage, "ci");
        assert.equal(delivery.attempt, attempt);
        assert.deepEqual(builds(), initialBuilds);
        assert.equal(
          s.q.db
            .prepare("SELECT count(*) n FROM events WHERE job='j' AND detail=?")
            .get("Inherited CI failure. Revalidate PR #637 on " + tip)?.n,
          1,
        );
        const receipts = results(s.q, project);
        assert.equal(receipts.length, 1);
        assert.equal(receipts[0]?.status, "managed");
        assert.equal(JSON.parse(String(receipts[0]?.proof)).resumed, true);
      };
      poll();
      assertHandoff();
      s.restart();
      poll();
      assertHandoff();
      const p = pulls[1]!,
        original = p.head.sha,
        tree = "a".repeat(40);
      const next: Task = {
        id: "refresh-j",
        kind: "build",
        project,
        base: tip,
        priority: 0,
        objective: "Replay the same edit",
        paths: [],
      };
      // Stand in for offline replay and the publisher's single branch update.
      s.q.db.exec("UPDATE deliveries SET job='refresh-j',stage='sync'");
      p.head.sha = "e".repeat(40);
      p.draft = true;
      runs.unshift(fresh(1, p.head.sha));
      const remote: Endpoint = <T>(
        path: string,
        method?: string,
        body?: unknown,
      ): T =>
        path === "git/commits/" + p.head.sha
          ? ({
              sha: p.head.sha,
              tree: { sha: tree },
              parents: [{ sha: original }, { sha: tip }],
            } as T)
          : api(path, method, body);
      poll(remote);
      assert.equal(results(s.q, project)[0]?.status, "managed");
      assert.equal(flow(s.q, next)?.attempt, attempt);
      assert.deepEqual(builds(), initialBuilds);
      finishSync(s.q, next, flow(s.q, next)!, p.head.sha, tree);
      assert.equal(flow(s.q, next)?.attempt, attempt);
      s.restart();
      poll(remote);
      poll(remote);
      assert.equal(results(s.q, project)[0]?.status, "verified");
      assert.equal(flow(s.q, next)?.stage, "review");
      if (attempt === 2) {
        assert.equal(requiresHuman(s.q, next, "a"), true);
        assert.equal(
          s.q.db
            .prepare("SELECT value FROM controls WHERE name='human:a'")
            .get()?.value,
          "required",
        );
        assert.equal(
          s.q.db
            .prepare(
              "SELECT 1 FROM controls WHERE name IN ('approved:a','ci-stop:j')",
            )
            .get(),
          undefined,
        );
      }
      assert.equal(flow(s.q, next)?.attempt, attempt);
      assert.deepEqual(builds(), initialBuilds);
      assert.equal(results(s.q, project).length, 1);
      assert.deepEqual(s.effects, []);
    },
  );

test("managed recovery cannot consume a different CI decision, repair request or veto", (t) => {
  const { s, project, pulls, record, signal, bad, tip, poll } = fixture(t);
  pulls.splice(2);
  pulls[0]!.user.id = 5;
  record(bad, 1, { test: signal });
  record(tip, 2, {});
  for (const key of [
    "ejected:a:" + pulls[1]!.head.sha,
    "rejected:a",
    "veto:j",
    "local:a",
    "ambiguous:j",
    "feedback:a",
    "human:a",
    "requested-repair:j",
  ]) {
    s.q.db.prepare("INSERT INTO controls VALUES(?,'yes')").run(key);
    poll();
    assert.equal(
      s.q.db.prepare("SELECT stage FROM deliveries").get()?.stage,
      "held",
      key,
    );
    s.q.db.prepare("DELETE FROM controls WHERE name=?").run(key);
  }
  s.q.db.exec(
    "UPDATE controls SET value=json_set(value,'$.signature','different') WHERE name='ci-stop:j'",
  );
  poll();
  assert.equal(
    s.q.db.prepare("SELECT stage FROM deliveries").get()?.stage,
    "held",
  );
  assert.deepEqual(results(s.q, project), []);
  assert.deepEqual(s.effects, []);
});

test("older open PRs and incidents remain discoverable past busy first pages", (t) => {
  const { s, project, pulls, record, signal, bad, tip, poll, api, head } =
    fixture(t);
  pulls.splice(1);
  record(bad, 1, { test: signal });
  record(tip, 2, {});
  for (let i = 1; i <= 22; i++) {
    record("a".repeat(40), i * 2 + 1, { fixtures: signal });
    record(tip, i * 2 + 2, {});
  }
  let narrowed = 0;
  poll(<T>(path: string, method?: string, body?: unknown): T => {
    if (path.startsWith("pulls?") && !path.includes("&page="))
      return Array.from({ length: 100 }, (_, i) => ({
        ...pulls[0],
        number: i + 1,
        user: { id: 0 },
      })) as T;
    if (path.startsWith("actions/workflows")) {
      if (!path.includes("&head_sha=" + head))
        return { workflow_runs: Array(100).fill({ event: "push" }) } as T;
      narrowed++;
    }
    return api(path, method, body);
  });
  assert.ok(narrowed >= 2);
  assert.equal(results(s.q, project)[0]?.incident, 1);
  assert.equal(s.effects.length, 1);
});

test("a newly red or advanced target never inherits a successful stale result", (t) => {
  const {
    s,
    project,
    pulls,
    record,
    signal,
    bad,
    tip,
    poll,
    runs,
    fresh,
    updated,
    api,
  } = fixture(t);
  pulls.splice(1);
  record(bad, 1, { test: signal });
  record(tip, 2, {});
  poll();
  pulls[0]!.head.sha = updated;
  runs.unshift(fresh(0, updated));
  record(tip, 3, { test: signal });
  poll();
  assert.equal(results(s.q, project)[0]?.status, "submitted");
  s.restart();
  const moved = "d".repeat(40);
  record(moved, 4, {});
  poll();
  // A stale API response cannot release the in-flight claim.
  assert.equal(results(s.q, project)[0]?.status, "submitted");
  pulls[0]!.base.sha = moved;
  poll(<T>(path: string, method?: string, body?: unknown) =>
    path === "commits/main"
      ? ({ sha: moved } as T)
      : api<T>(path, method, body),
  );
  assert.match(String(results(s.q, project)[0]?.status), /Target advanced/);
  assert.equal(s.effects.length, 1);
});

test("legacy unconfirmed writes remain read-only across the proof migration", (t) => {
  const { s, project, pulls, record, signal, bad, tip, poll, head } =
    fixture(t);
  pulls.splice(1);
  s.q.db
    .exec(`CREATE TABLE retests(project TEXT,pr INTEGER,incident INTEGER,head TEXT,tip TEXT,status TEXT,updated INTEGER,
    PRIMARY KEY(project,pr,incident,head,tip))`);
  s.q.db
    .prepare("INSERT INTO retests VALUES(?,636,1,?,?,'submitted',?)")
    .run(project, head, tip, s.now);
  record(bad, 1, { test: signal });
  record(tip, 2, {});
  poll();
  s.restart();
  poll();
  assert.match(String(results(s.q, project)[0]?.status), /uncertain/);
  assert.deepEqual(s.effects, []);
});

test("a missing grant is reported once and cannot manufacture an update on an up-to-date head", (t) => {
  const { s, project, pulls, record, signal, bad, tip, poll, api } = fixture(t);
  pulls.splice(1);
  record(bad, 1, { test: signal });
  record(tip, 2, {});
  for (let i = 0; i < 2; i++) {
    retest(s.q, project, api, { operatorUpdates: false, managed: true }, s.now);
    s.restart();
  }
  assert.equal(s.q.db.prepare("SELECT count(*) n FROM notices").get()?.n, 1);
  poll(<T>(path: string, method?: string, body?: unknown): T =>
    path.startsWith("compare/")
      ? ({ merge_base_commit: { sha: tip } } as T)
      : api(path, method, body),
  );
  assert.match(String(results(s.q, project)[0]?.status), /already contains/);
  assert.deepEqual(s.effects, []);
});

test("independent job failures and already current managed branches cannot release a CI hold", (t) => {
  const { s, project, pulls, record, signal, bad, tip, poll, api } = fixture(t);
  pulls.splice(2);
  record(bad, 1, { test: signal });
  record(tip, 2, {});
  poll(<T>(path: string, method?: string, body?: unknown): T => {
    if (path.includes("runs/1/attempts/1/jobs?")) {
      const page = api<{ jobs: unknown[]; total_count: number }>(path);
      page.jobs.push({ name: "other integration", conclusion: "failure" });
      page.total_count++;
      return page as T;
    }
    if (path.startsWith("compare/"))
      return { merge_base_commit: { sha: tip } } as T;
    return api(path, method, body);
  });
  assert.deepEqual(s.effects, []);
  assert.deepEqual(
    results(s.q, project).map((r) => r.pr),
    [637],
  );
  assert.match(String(results(s.q, project)[0]?.status), /already contains/);
  assert.equal(
    s.q.db.prepare("SELECT stage FROM deliveries").get()?.stage,
    "held",
  );
});

for (const status of ["pending", "submitted"]) {
  test(
    "legacy " + status + " protects only its original head across restarts",
    (t) => {
      const { s, project, pulls, record, signal, bad, tip, poll, head, runs } =
        fixture(t);
      pulls.splice(1);
      s.q.db
        .exec(`CREATE TABLE retests(project TEXT,pr INTEGER,incident INTEGER,head TEXT,tip TEXT,status TEXT,updated INTEGER,
      PRIMARY KEY(project,pr,incident,head,tip))`);
      s.q.db
        .prepare("INSERT INTO retests VALUES(?,636,1,?,?,?,?)")
        .run(project, head, tip, status, s.now);
      record(bad, 1, { test: signal });
      record(tip, 2, {});
      poll();
      assert.equal(s.effects.length, 0);
      s.restart();
      const next = "8".repeat(40);
      pulls[0]!.head.sha = next;
      const source = runs.find((r) => r.id === 1)!;
      runs.push({
        ...source,
        id: 9,
        head_sha: next,
        pull_requests: [{ ...source.pull_requests[0]!, head: { sha: next } }],
      });
      poll();
      s.restart();
      poll();
      assert.deepEqual(
        s.effects.map((e) => [e.kind, e.value]),
        [["pulls/636/update-branch", { expected_head_sha: next }]],
      );
      const receipts = results(s.q, project);
      assert.match(
        String(receipts.find((r) => r.head === head)?.status),
        /uncertain/,
      );
      assert.equal(receipts.find((r) => r.head === next)?.status, "submitted");
    },
  );
}

for (const outage of ["missing associations", "native queue lookup"]) {
  test(outage + " cannot retain both refresh slots after timeout", (t) => {
    const f = fixture(t);
    const {
      s,
      project,
      pulls,
      runs,
      record,
      signal,
      bad,
      tip,
      poll,
      fresh,
      updated,
    } = f;
    const n = native(f);
    pulls.splice(3);
    runs.shift();
    s.q.db.exec("DELETE FROM deliveries");
    record(bad, 1, { test: signal });
    record(tip, 2, {});
    poll(n.api, n.route);
    assert.deepEqual(
      s.effects.map((e) => e.kind),
      ["pulls/636/update-branch", "pulls/637/update-branch"],
    );
    if (outage === "native queue lookup") {
      pulls[0]!.head.sha = updated;
      runs.unshift({ ...fresh(0, updated), status: "in_progress" });
      poll(n.api, n.route);
      assert.equal(
        results(s.q, project).find((r) => r.pr === 636)?.status,
        "pending",
      );
    } else {
      runs.find((r) => r.id === 1)!.pull_requests = [];
    }
    runs.find((r) => r.id === 2)!.pull_requests = [];
    let failedLookups = 0;
    const unavailable: Endpoint = (path, method, body) => {
      if (
        outage === "native queue lookup" &&
        path === "graphql" &&
        (body as { variables: { pr: number } }).variables.pr === 636
      ) {
        failedLookups++;
        throw Error("Queue unavailable");
      }
      return n.api(path, method, body);
    };
    s.restart();
    poll(unavailable, n.route);
    assert.equal(s.effects.length, 2);
    s.advance(31 * 60000);
    record(tip, 2, {});
    s.restart();
    poll(unavailable, n.route);
    assert.deepEqual(
      s.effects.map((e) => e.kind),
      [
        "pulls/636/update-branch",
        "pulls/637/update-branch",
        "pulls/638/update-branch",
      ],
    );
    for (const pr of [636, 637])
      assert.match(
        String(results(s.q, project).find((r) => r.pr === pr)?.status),
        /uncertain/,
      );
    if (outage === "native queue lookup") assert.ok(failedLookups >= 2);
    s.restart();
    poll(unavailable, n.route);
    assert.equal(s.effects.length, 3);
    assert.equal(s.q.db.prepare("SELECT count(*) n FROM notices").get()?.n, 2);
    if (outage === "native queue lookup") {
      runs[0]!.status = "completed";
      poll(n.api, n.route);
      assert.equal(
        results(s.q, project).find((r) => r.pr === 636)?.status,
        "verified",
      );
      assert.equal(s.effects.length, 3);
    }
  });
}

for (const change of ["draft", "queue", "conflict", "ownership"]) {
  test(
    change + " changes cannot retire an unresolved PUT across green tips",
    (t) => {
      const f = fixture(t);
      const { s, project, pulls, record, signal, bad, tip, poll, api, head } =
        f;
      pulls.splice(1);
      const p = pulls[0]!;
      record(bad, 1, { test: signal });
      record(tip, 2, {});
      poll();
      if (change === "draft") p.draft = true;
      if (change === "conflict") p.mergeable = false;
      if (change === "ownership") p.user.id = 5;
      if (change === "queue") {
        const n = native(f);
        poll(n.api, n.route);
      } else poll();
      assert.equal(results(s.q, project)[0]?.status, "submitted");
      p.draft = false;
      p.mergeable = true;
      p.user.id = operator;
      const moved = "d".repeat(40);
      p.base.sha = moved;
      const advanced: Endpoint = <T>(
        path: string,
        method?: string,
        body?: unknown,
      ): T => {
        if (path === "commits/main") return { sha: moved } as T;
        if (path === "git/commits/" + p.merge_commit_sha)
          return {
            sha: p.merge_commit_sha,
            tree: { sha: "c".repeat(40) },
            parents: [{ sha: moved }, { sha: head }],
          } as T;
        return api(path, method, body);
      };
      record(moved, 3, {});
      s.restart();
      poll(advanced);
      s.advance(31 * 60000);
      record(moved, 3, {});
      poll(advanced);
      s.restart();
      poll(advanced);
      assert.deepEqual(
        s.effects.map((e) => [e.kind, e.value]),
        [["pulls/636/update-branch", { expected_head_sha: head }]],
      );
      const receipts = results(s.q, project);
      assert.equal(receipts.length, 1);
      assert.equal(receipts[0]?.tip, tip);
      assert.match(String(receipts[0]?.status), /uncertain/);
    },
  );
}

test("diagnostic identity distinguishes same-site errors and never persists their text", (t) => {
  const { s, project, pulls, bad, tip, note, signal, record, poll } =
    fixture(t);
  const fingerprint = (items: unknown[]) => failureSignal((): any => items, 1);
  const other = { ...note, message: "Unrelated private diagnostic 8271" };
  assert.match(signal, /^[a-f0-9]{64}$/);
  assert.notEqual(fingerprint([other]), signal);
  assert.notEqual(
    fingerprint([{ ...note, title: "Different failure" }]),
    signal,
  );
  assert.equal(fingerprint([note, other]), fingerprint([other, note]));
  assert.notEqual(fingerprint([note, other]), signal);
  assert.equal(fingerprint([{ ...note, message: undefined }]), undefined);
  assert.equal(fingerprint([note, { ...other, message: "  " }]), undefined);
  assert.equal(fingerprint([note, { ...other, path: ".github" }]), undefined);
  for (const title of ["Run", "", null, undefined]) {
    const runner = { ...runExit, title };
    assert.equal(fingerprint([runner]), undefined);
    assert.equal(fingerprint([runner, note]), signal);
    assert.equal(fingerprint([note, runner]), signal);
    assert.equal(
      fingerprint([runner, note, other]),
      fingerprint([note, other]),
    );
    assert.notEqual(fingerprint([runner, other]), signal);
  }
  assert.equal(
    fingerprint([
      note,
      {
        ...runExit,
        message: "Process completed with exit code 1. More failures",
      },
    ]),
    undefined,
  );
  assert.equal(
    fingerprint([note, { ...runExit, title: "Independent failure" }]),
    undefined,
  );
  assert.equal(fingerprint([{ ...note, message: runExit.message }]), undefined);
  assert.equal(fingerprint([note, { ...runExit, path: "other" }]), undefined);
  assert.equal(fingerprint([note, { ...runExit, start_line: 0 }]), undefined);
  assert.equal(
    fingerprint([note, { ...other, path: "../outside.ts" }]),
    undefined,
  );
  assert.equal(
    fingerprint([note, { ...other, annotation_level: "warning" }]),
    signal,
  );
  assert.equal(fingerprint([note, ...Array(99).fill(runExit)]), undefined);
  assert.equal(fingerprint(Array(100).fill(note)), undefined);
  pulls.splice(2);
  record(bad, 1, { test: signal });
  record(tip, 2, {});
  note.message = other.message;
  poll();
  assert.deepEqual(results(s.q, project), []);
  assert.deepEqual(s.effects, []);
  assert.equal(
    s.q.db.prepare("SELECT stage FROM deliveries").get()?.stage,
    "held",
  );
  for (const table of [
    "target_health",
    "incident_history",
    "retests",
    "notices",
    "events",
    "controls",
  ]) {
    const saved = JSON.stringify(
      s.q.db.prepare("SELECT * FROM " + table).all(),
    );
    assert.doesNotMatch(
      saved,
      /Unrelated private diagnostic|Expected one concurrent draft|Draft fixture/,
    );
  }
});

test("a human merge hold cannot override a manual build or independent recovery restriction", (t) => {
  const { s, project, pulls, bad, tip, signal, record, poll } = fixture(t);
  pulls.splice(2);
  pulls[0]!.user.id = 5;
  record(bad, 1, { test: signal });
  record(tip, 2, {});
  s.q.db
    .exec(`INSERT INTO controls VALUES('human:a','required'),('draft:a','no');
    UPDATE jobs SET task=json_set(task,'$.manual',1) WHERE id='j'`);
  poll();
  assert.deepEqual(results(s.q, project), []);
  s.q.db.exec(`UPDATE jobs SET task=json_remove(task,'$.manual') WHERE id='j';
    INSERT INTO controls VALUES('freeze:a','yes')`);
  poll();
  assert.deepEqual(results(s.q, project), []);
  assert.equal(
    s.q.db.prepare("SELECT stage FROM deliveries").get()?.stage,
    "held",
  );
  assert.equal(
    s.q.db
      .prepare(
        "SELECT count(*) n FROM controls WHERE name IN ('human:a','ci-stop:j')",
      )
      .get()?.n,
    2,
  );
  assert.deepEqual(s.effects, []);
});

for (const mode of ["native", "managed"] as const) {
  test(
    mode +
      " scheduled recovery reconciles an updated head, triages once and accepts only a counted superseding rerun",
    (t) => {
      const f = fixture(t);
      const { s, project, pulls, runs, fresh, head, updated, tip } = f;
      const { poll, push, n } = scheduled(f, mode);
      const api = mode === "native" ? n.api : f.api;
      push(true);
      poll();
      assert.equal(s.effects.length, 0);
      s.restart();
      s.advance(3600000);
      push(false);
      s.restart();
      poll();
      poll();
      const row = () => results(s.q, project).find((r) => r.pr === 636)!;
      assert.equal(row().status, "submitted");
      assert.equal(
        results(s.q, project).find((r) => r.pr === 637)?.status,
        "managed",
      );
      assert.equal(
        results(s.q, project).find((r) => r.pr === 638)?.status,
        "verified",
      );
      assert.equal(
        results(s.q, project).find((r) => r.pr === 639)?.status,
        "Resolve conflict separately",
      );
      assert.ok(
        !results(s.q, project).some((r) => r.pr === 640 || r.pr === 641),
      );
      assert.deepEqual(
        s.effects.map((e) => [e.kind, e.value]),
        [["pulls/636/update-branch", { expected_head_sha: head }]],
      );
      pulls[0]!.head.sha = updated;
      const run = { ...fresh(0, updated), conclusion: "failure" };
      runs.unshift(run);
      const notices = () =>
        Number(s.q.db.prepare("SELECT count(*) n FROM notices").get()?.n);
      const before = notices();
      let raced = false;
      poll(<T>(path: string, method?: string, body?: unknown): T => {
        if (path.includes("&head_sha=" + updated)) {
          raced = true;
          return {
            workflow_runs: [{ ...run, run_attempt: 2, conclusion: "success" }],
          } as T;
        }
        return api(path, method, body);
      });
      assert.ok(raced);
      assert.equal(row().status, "submitted");
      assert.equal(notices(), before);
      poll();
      s.restart();
      poll();
      assert.match(String(row().status), /Inspect fresh PR checks/);
      assert.equal(notices(), before + 1);
      const failed = row();
      run.conclusion = "success";
      poll();
      assert.deepEqual(row(), failed);
      run.run_attempt++;
      run.status = "in_progress";
      poll();
      assert.deepEqual(row(), failed);
      run.status = "completed";
      poll(<T>(path: string, method?: string, body?: unknown): T => {
        if (path === `commits/${updated}/check-runs?per_page=100`) {
          const page = api<{ check_runs: { app: { id: number } }[] }>(path);
          page.check_runs[0]!.app.id = 99;
          return page as T;
        }
        return api(path, method, body);
      });
      assert.deepEqual(row(), failed);
      s.restart();
      poll();
      poll();
      assert.equal(row().status, "verified");
      assert.equal(row().head, head);
      assert.equal(row().tip, tip);
      const proof = JSON.parse(String(row().proof));
      assert.equal(proof.candidate, updated);
      assert.equal(proof.run, run.id);
      assert.equal(proof.attempt, 2);
      assert.equal(results(s.q, project).filter((r) => r.pr === 636).length, 1);
      assert.equal(notices(), before + 1);
      assert.equal(s.effects.length, 1);
      assert.equal(s.q.db.prepare("SELECT count(*) n FROM jobs").get()?.n, 2);
      assert.equal(
        s.q.db.prepare("SELECT stage FROM deliveries").get()?.stage,
        "ci",
      );
    },
  );
}

for (const mode of ["native", "managed"] as const)
  test(
    mode +
      " superseding green resumes only the original authorized managed CI hold",
    (t) => {
      const f = fixture(t);
      const { s, project, pulls, record, signal, bad, tip, runs, fresh } = f;
      const n = native(f);
      const api = mode === "native" ? n.api : f.api;
      const queue = mode === "native" ? n.route : route(project);
      const poll = () => f.poll(api, queue);
      pulls.splice(2);
      s.q.db
        .exec(`INSERT INTO controls VALUES('human:a','required'),('draft:a','no'),('approved:a','old');
    UPDATE deliveries SET attempt=2`);
      record(bad, 1, { test: signal });
      record(tip, 2, {});
      for (const [i, p] of pulls.entries())
        runs.unshift({ ...fresh(i, p.head.sha), conclusion: "failure" });
      poll();
      assert.equal(
        results(s.q, project).filter((r) =>
          String(r.status).startsWith("Inspect fresh PR checks"),
        ).length,
        2,
      );
      for (const [i, p] of pulls.entries())
        runs.unshift({ ...fresh(i, p.head.sha), id: 50 + i });
      s.restart();
      retest(
        s.q,
        project,
        api,
        { managed: false, operatorUpdates: true },
        s.now,
        queue,
      );
      assert.equal(
        s.q.db.prepare("SELECT stage FROM deliveries").get()?.stage,
        "held",
      );
      assert.equal(
        s.q.db
          .prepare("SELECT value FROM controls WHERE name='approved:a'")
          .get()?.value,
        "old",
      );
      assert.match(
        String(results(s.q, project).find((r) => r.pr === 637)?.status),
        /Inspect fresh PR checks/,
      );
      poll();
      s.restart();
      poll();
      assert.equal(
        results(s.q, project).filter((r) => r.status === "verified").length,
        2,
      );
      const delivery = s.q.db
        .prepare("SELECT stage,head,attempt FROM deliveries")
        .get()!;
      assert.equal(delivery.stage, "ci");
      assert.equal(delivery.head, pulls[1]!.head.sha);
      assert.equal(delivery.attempt, 2);
      assert.equal(
        s.q.db
          .prepare(
            "SELECT count(*) n FROM controls WHERE name IN ('approved:a','ci-stop:j')",
          )
          .get()?.n,
        0,
      );
      assert.equal(
        s.q.db.prepare("SELECT value FROM controls WHERE name='human:a'").get()
          ?.value,
        "required",
      );
      assert.equal(
        s.q.db.prepare("SELECT value FROM controls WHERE name='draft:a'").get()
          ?.value,
        "no",
      );
      assert.equal(
        s.q.db
          .prepare(
            "SELECT count(*) n FROM events WHERE detail LIKE 'Inherited CI failure.%'",
          )
          .get()?.n,
        1,
      );
      assert.equal(s.q.db.prepare("SELECT count(*) n FROM jobs").get()?.n, 2);
      const managed = results(s.q, project).find((r) => r.pr === 637)!;
      assert.equal(JSON.parse(String(managed.proof)).resumed, true);
      assert.equal(
        s.q.db.prepare("SELECT count(*) n FROM notices").get()?.n,
        2,
      );
      assert.deepEqual(s.effects, []);
    },
  );

for (const change of [
  "hold",
  "same-time hold",
  "replacement stop",
  "head",
  "draft",
  "tree",
  "review",
  "freeze",
  "repair",
  "source",
  "inactive",
  "job pending",
]) {
  test(
    "superseding green preserves post-failure decision or failed gate: " +
      change,
    (t) => {
      const {
        s,
        project,
        pulls,
        record,
        signal,
        bad,
        tip,
        poll,
        runs,
        fresh,
        api,
      } = fixture(t);
      pulls.splice(2);
      pulls[0]!.user.id = 5;
      const p = pulls[1]!;
      s.q.db.exec("INSERT INTO controls VALUES('approved:a','old')");
      record(bad, 1, { test: signal });
      record(tip, 2, {});
      const run = { ...fresh(1, p.head.sha), conclusion: "failure" };
      runs.unshift(run);
      poll();
      const failed = results(s.q, project)[0]!;
      assert.match(String(failed.status), /Inspect fresh PR checks/);
      run.run_attempt++;
      run.conclusion = "success";
      s.restart();
      if (change === "hold")
        s.q.db.exec("UPDATE deliveries SET updated=updated+1");
      if (change === "same-time hold")
        s.q.db
          .prepare(
            "INSERT INTO events VALUES(?,'j','Operator review required. Inspect the independent review')",
          )
          .run(s.now);
      if (change === "replacement stop")
        s.q.db.exec(
          "UPDATE controls SET value=json_set(value,'$.reason','Other decision') WHERE name='ci-stop:j'",
        );
      if (change === "head")
        s.q.db.prepare("UPDATE deliveries SET head=?").run("8".repeat(40));
      if (change === "draft") {
        p.draft = true;
        s.q.db.exec(
          "INSERT INTO controls VALUES('draft:a','yes'),('human:a','required')",
        );
      }
      if (change === "tree")
        s.q.db.exec("UPDATE deliveries SET tree='replacement'");
      if (change === "review")
        s.q.db.exec("UPDATE jobs SET status='held' WHERE id='j-review'");
      if (change === "freeze")
        s.q.db.exec("INSERT INTO controls VALUES('freeze:a','yes')");
      if (change === "repair")
        s.q.db.exec("INSERT INTO controls VALUES('requested-repair:j','yes')");
      if (change === "source") runs.find((r) => r.id === 2)!.run_attempt++;
      const controls = () =>
        s.q.db.prepare("SELECT name,value FROM controls ORDER BY name").all();
      const before = controls();
      let active = true;
      const endpoint: Endpoint = <T>(
        path: string,
        method?: string,
        body?: unknown,
      ): T => {
        if (change === "inactive" && path.startsWith("compare/"))
          active = false;
        if (
          change === "job pending" &&
          path.includes("runs/21/attempts/2/jobs?")
        ) {
          const page = api<{ jobs: { status: string }[] }>(path);
          page.jobs[0]!.status = "in_progress";
          return page as T;
        }
        return api(path, method, body);
      };
      retest(
        s.q,
        project,
        endpoint,
        { managed: true, operatorUpdates: true },
        s.now,
        route(project),
        () => s.now,
        () => active,
      );
      assert.deepEqual(results(s.q, project)[0], failed);
      assert.equal(
        s.q.db.prepare("SELECT stage FROM deliveries").get()?.stage,
        "held",
      );
      assert.deepEqual(controls(), before);
      assert.equal(s.q.db.prepare("SELECT count(*) n FROM jobs").get()?.n, 2);
      assert.equal(s.effects.length, 0);
    },
  );
}

test("routine runner annotations on PRs preserve only matching source evidence", (t) => {
  const { s, project, pulls, bad, tip, signal, record, poll, api, note } =
    fixture(t);
  pulls.splice(2);
  record(bad, 1, { test: signal });
  record(tip, 2, {});
  const scan = (notes: unknown[]) =>
    poll(<T>(path: string, method?: string, body?: unknown): T =>
      path.includes("/annotations?") ? (notes as T) : api(path, method, body),
    );
  for (const notes of [
    [runExit],
    [runExit, { ...note, message: "Different private failure" }],
    [note, runExit, { ...runExit, message: "Independent failure" }],
  ]) {
    scan(notes);
    assert.equal(results(s.q, project).length, 0);
    assert.equal(s.effects.length, 0);
    assert.equal(
      s.q.db.prepare("SELECT stage FROM deliveries").get()?.stage,
      "held",
    );
  }
  scan([note, runExit]);
  assert.equal(s.effects.length, 1);
  assert.equal(
    s.q.db.prepare("SELECT stage FROM deliveries").get()?.stage,
    "ci",
  );
  assert.doesNotMatch(
    JSON.stringify(results(s.q, project)),
    /Different private failure|Expected one concurrent draft|Process completed/,
  );
});

for (const permission of [
  "operator",
  "managed",
  "revoked",
  "changed",
  "expired",
]) {
  test(
    "production policy dispatch keeps retest permissions separate: " +
      permission,
    (t) => {
      const { s, project, record, bad, tip, signal, pulls, api } = fixture(t);
      const target = targetFor(project)!;
      pulls.splice(2);
      record(bad, 1, { test: signal });
      record(tip, 2, {});
      const grant = {
        managed: permission === "managed",
        operatorUpdates: permission !== "managed",
        expires: s.now + 1000,
      };
      const policy = () =>
        JSON.stringify({
          version: 1,
          projects: [
            {
              project,
              repo: target.repo,
              repositoryId: target.repositoryId,
              branch: target.branch,
              workflow: target.workflow,
              retest: grant,
            },
          ],
        });
      let raw: string | undefined = policy();
      const clock = () => s.now;
      const resolve = recoveryCycle(() => raw, clock);
      let prepared = false;
      const remote: Endpoint = (path, method, body) => api(path, method, body);
      remote.prepareWrite = () => {
        prepared = true;
        if (permission === "revoked") raw = undefined;
        if (permission === "changed") {
          grant.managed = true;
          raw = policy();
        }
        if (permission === "expired") s.advance(1000);
      };
      dispatchRecovery(s.q, () => true, {
        resolve,
        clock,
        api: () => remote,
        eligible: () => {
          throw Error("Unexpected repair");
        },
      });
      assert.equal(prepared, permission !== "managed");
      assert.deepEqual(
        s.effects.map((effect) => effect.kind),
        permission === "operator" ? ["pulls/636/update-branch"] : [],
      );
      assert.equal(
        s.q.db.prepare("SELECT stage FROM deliveries").get()?.stage,
        permission === "managed" ? "ci" : "held",
      );
      assert.equal(s.q.db.prepare("SELECT count(*) n FROM jobs").get()?.n, 2);
      if (["revoked", "changed", "expired"].includes(permission))
        assert.deepEqual(results(s.q, project), []);
    },
  );
}
