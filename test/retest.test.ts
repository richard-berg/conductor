import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { scenario } from "./scenario.ts";
import { retest, results } from "../src/retest.ts";
import { targetFor, failureSignal } from "../src/watch-main.ts";
import { observe } from "../src/main-health.ts";
import { operator } from "../src/identity.ts";
import { spec } from "../src/registry.ts";
import type { Endpoint } from "../src/publisher.ts";

function fixture(t: TestContext) {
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
  const poll = (endpoint: Endpoint = api) =>
    retest(
      s.q,
      project,
      endpoint,
      { operatorUpdates: true, managed: true },
      s.now,
    );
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
  return {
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
