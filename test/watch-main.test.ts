import assert from "node:assert/strict";
import test from "node:test";
import { scenario } from "./scenario.ts";
import {
  mainReport,
  pollMain,
  targetFor,
  type Summary,
} from "../src/watch-main.ts";
import { authority, blocked, coordinate, effort } from "../src/main-repair.ts";
import { health, targetKey, type Health } from "../src/main-health.ts";

const project = "honest-onions";
const target = targetFor(project)!;
const source = { id: target.repositoryId, full_name: target.repo };
const runsPath =
  "actions/workflows/" +
  target.workflow +
  "/runs?event=push&branch=main&per_page=100";
function push(id: number, conclusion: string, attempt = 1): Summary {
  return {
    id,
    run_attempt: attempt,
    head_sha: id.toString(16).padStart(40, "0"),
    head_branch: "main",
    repository: source,
    head_repository: source,
    workflow_id: target.workflow,
    event: "push",
    status: conclusion === "pending" ? "in_progress" : "completed",
    conclusion,
  };
}

function watcher(s: ReturnType<typeof scenario>) {
  const calls: string[] = [];
  const failures = new Map<number, string[]>();
  const prior = new Map<string, Summary>();
  const overrides = new Map<string, () => unknown>();
  function poll(tip: Summary, runs: Summary[], refresh = runs) {
    s.advance(180000);
    let reads = 0;
    calls.length = 0;
    return pollMain(
      s.q,
      target,
      (path: string): any => {
        calls.push(path);
        const override = overrides.get(path);
        if (override) return override();
        if (path === "commits/main") return { sha: tip.head_sha };
        if (path.startsWith(runsPath)) {
          if (path.endsWith("&page=2"))
            return { workflow_runs: runs.slice(100, 200) };
          return { workflow_runs: (reads++ ? refresh : runs).slice(0, 100) };
        }
        if (path.includes("annotations"))
          return [
            {
              annotation_level: "failure",
              path: "fixture.ts",
              start_line: 68,
              message: "PRIVATE",
            },
          ];
        const [, , id, , attempt] = path.split("/");
        const key = id + "/" + attempt;
        if (!path.includes("/jobs?")) return prior.get(key);
        const r =
          prior.get(key) ??
          runs.find(
            (x) => x.id === Number(id) && x.run_attempt === Number(attempt),
          )!;
        const jobs = target.jobs.map((name, i) => ({
          id: i + 1,
          name,
          head_sha: r.head_sha,
          run_id: r.id,
          run_attempt: r.run_attempt,
          conclusion: (failures.get(r.id) ?? ["test"]).includes(name)
            ? r.conclusion
            : "success",
        }));
        return { jobs, total_count: jobs.length };
      },
      s.now,
    );
  }
  return { poll, calls, failures, prior, overrides };
}

function legacyGreen(
  s: ReturnType<typeof scenario>,
  change?: (state: Health) => void,
) {
  const good = push(11, "success");
  const state: Health = {
    at: s.now,
    next: s.now + 120000,
    status: "green",
    open: [],
    good: good.head_sha,
    tip: good.head_sha,
    cursor: 11,
    observed: { 10: 0, 11: 1 },
    run: {
      sha: good.head_sha,
      id: 11,
      attempt: 1,
      workflow: target.workflow,
      event: "push",
      jobs: Object.fromEntries(target.jobs.map((name) => [name, "success"])),
    },
  };
  change?.(state);
  health(s.q, target);
  s.q.db
    .prepare("INSERT INTO target_health VALUES(?,?)")
    .run(targetKey(target), JSON.stringify(state));
  s.restart();
  return state;
}

for (const status of ["green", "unavailable", "missing"] as const)
  test(`upgrade preserves verified push ordering after a legacy ${status} observation`, (t) => {
    const s = scenario(t);
    const old = legacyGreen(s, (state) => {
      state.status = status;
    });
    assert.equal(health(s.q, target)?.status, status);
    const { poll } = watcher(s);
    const cancelled = push(12, "cancelled");
    const late = poll(cancelled, [cancelled, push(10, "failure")]);
    assert.equal(late.status, "cancelled");
    assert.equal(late.open.length, 0);
    assert.equal(blocked(s.q, project, "other"), false);
    assert.equal(s.q.db.prepare("SELECT count(*) n FROM notices").get()?.n, 0);
    s.restart();
    assert.deepEqual(health(s.q, target)?.goodEvidence, {
      sha: old.good,
      id: 11,
      attempt: 1,
      at: old.at,
      link: `https://github.com/${target.repo}/actions/runs/11/attempts/1`,
    });
    const failed = poll(cancelled, [cancelled, push(11, "failure", 2)]);
    assert.equal(failed.open[0]?.first.attempt, 2);
  });

for (const mismatch of ["SHA", "jobs", "attempt", "event"])
  test(
    "inconsistent legacy " + mismatch + " cannot suppress a failure",
    (t) => {
      const s = scenario(t);
      legacyGreen(s, (state) => {
        if (mismatch === "SHA") state.good = push(9, "success").head_sha;
        if (mismatch === "jobs") delete state.run!.jobs.test;
        if (mismatch === "attempt") state.run!.attempt = 2;
        if (mismatch === "event") state.run!.event = "schedule";
      });
      const cancelled = push(12, "cancelled");
      const late = watcher(s).poll(cancelled, [cancelled, push(10, "failure")]);
      assert.equal(late.goodEvidence, undefined);
      assert.equal(late.open[0]?.first.id, 10);
    },
  );

test("saved green evidence supersedes a late failure but not a later failed rerun", (t) => {
  const s = scenario(t);
  const { poll } = watcher(s);
  const good = push(11, "success"),
    cancelled = push(12, "cancelled");
  assert.equal(poll(good, [good]).status, "green");
  s.restart();
  const late = poll(cancelled, [cancelled, push(10, "failure")]);
  assert.equal(late.status, "cancelled");
  assert.equal(late.open.length, 0);
  assert.equal(blocked(s.q, project, "other"), false);
  assert.equal(s.q.db.prepare("SELECT count(*) n FROM notices").get()?.n, 0);
  const failed = poll(cancelled, [cancelled, push(11, "failure", 2)]);
  assert.equal(failed.open[0]?.first.attempt, 2);
  assert.equal(blocked(s.q, project, "other"), true);
});

function testJob(r: Summary) {
  return {
    name: "test",
    id: 42,
    head_sha: r.head_sha,
    run_id: r.id,
    run_attempt: r.run_attempt,
    conclusion: r.conclusion,
  };
}

test("a failed partial rerun in history allows a complete green successor to recover", (t) => {
  const s = scenario(t);
  const { poll, overrides } = watcher(s);
  const first = push(2, "failure"),
    rerun = push(2, "failure", 2),
    fix = push(3, "success");
  assert.equal(poll(first, [first]).open.length, 1);
  const path = "actions/runs/2/attempts/2/jobs?per_page=100";
  const jobs = [testJob(rerun)];
  overrides.set(path, () => ({ jobs, total_count: 2 }));
  const truncated = poll(fix, [fix, rerun]);
  assert.equal(truncated.observed?.[2], 1);
  assert.equal(truncated.open.length, 1);
  s.restart();
  overrides.set(path, () => ({ jobs, total_count: 1 }));
  const recovered = poll(fix, [fix, rerun]);
  assert.equal(recovered.status, "green");
  assert.equal(recovered.observed?.[2], 2);
  assert.equal(recovered.open.length, 0);
  const closed = s.q.db.prepare("SELECT incident FROM incident_history").get();
  assert.equal(JSON.parse(String(closed?.incident)).last.attempt, 2);
});

test("one successful job in a still-failed rerun preserves both incidents until a verified successor", (t) => {
  const s = scenario(t);
  const { poll, failures, overrides } = watcher(s);
  const first = push(2, "failure"),
    rerun = push(2, "failure", 2),
    fix = push(3, "success");
  failures.set(2, ["test", "lint"]);
  const incidents = poll(first, [first]).open;
  assert.equal(incidents.length, 2);
  const path = "actions/runs/2/attempts/2/jobs?per_page=100";
  const jobs = [{ ...testJob(rerun), conclusion: "success" }];
  overrides.set(path, () => ({ jobs, total_count: 2 }));
  const truncated = poll(fix, [fix, rerun]);
  assert.equal(truncated.observed?.[2], 1);
  assert.deepEqual(truncated.open, incidents);
  s.restart();
  overrides.set(path, () => ({ jobs, total_count: 1 }));
  const recovered = poll(fix, [fix, rerun]);
  assert.equal(recovered.status, "green");
  assert.equal(recovered.observed?.[2], 2);
  assert.equal(recovered.open.length, 0);
  assert.equal(blocked(s.q, project, "other"), false);
  assert.equal(s.q.db.prepare("SELECT count(*) n FROM notices").get()?.n, 2);
  assert.deepEqual(
    s.q.db
      .prepare("SELECT incident FROM incident_history ORDER BY rowid")
      .all()
      .map((row) => JSON.parse(String(row.incident))),
    incidents,
  );
});

test("a partial rerun can confirm failure but cannot prove recovery", (t) => {
  const s = scenario(t);
  const { poll, overrides } = watcher(s);
  const first = push(2, "success"),
    failed = push(2, "failure", 2),
    partial = push(2, "success", 3);
  poll(first, [first]);
  for (const r of [failed, partial])
    overrides.set(
      `actions/runs/2/attempts/${r.run_attempt}/jobs?per_page=100`,
      () => ({ jobs: [testJob(r)], total_count: 1 }),
    );
  const red = poll(failed, [failed]);
  assert.equal(red.status, "red");
  assert.equal(red.open[0]?.first.attempt, 2);
  s.restart();
  assert.equal(poll(partial, [partial]).open.length, 1);
  assert.equal(blocked(s.q, project, "other"), true);
});

for (const kind of ["previous attempt", "listed run", "current tip"])
  test("incomplete jobs retry after restart for a failed " + kind, (t) => {
    const s = scenario(t);
    const { poll, prior, overrides, calls } = watcher(s);
    const failed = push(2, "failure"),
      rerun = push(2, "cancelled", 2),
      cancelled = push(3, "cancelled");
    prior.set("2/1", failed);
    const path = "actions/runs/2/attempts/1/jobs?per_page=100";
    overrides.set(path, () => ({ jobs: [], total_count: target.jobs.length }));
    const runs = kind === "previous attempt" ? [rerun] : [cancelled, failed];
    const partial =
      kind === "current tip" ? poll(failed, [failed]) : poll(runs[0]!, runs);
    assert.ok(calls.includes(path));
    assert.equal(partial.observed?.[2] ?? 0, 0);
    assert.equal(partial.open.length, 0);
    s.restart();
    overrides.clear();
    const retry = poll(runs[0]!, runs);
    assert.ok(calls.includes(path));
    assert.equal(retry.open[0]?.first.id, 2);
    assert.equal(retry.open[0]?.first.attempt, 1);
    assert.equal(retry.observed?.[2], kind === "previous attempt" ? 2 : 1);
    assert.equal(blocked(s.q, project, "other"), true);
  });

test("page two timing out preserves the checkpoint and holds a newly failing tip", (t) => {
  const s = scenario(t);
  const { poll, calls, overrides } = watcher(s);
  const old = push(1, "success");
  poll(old, [old]);
  const runs = Array.from({ length: 110 }, (_, i) =>
    push(110 - i, "cancelled"),
  );
  assert.equal(poll(runs[0]!, runs).scanPage, 2);
  const pageTwo = runsPath + "&page=2";
  overrides.set(pageTwo, () => {
    throw Error("timeout");
  });
  const red = push(111, "failure");
  const interrupted = poll(red, [red, ...runs]);
  const jobs = calls.indexOf("actions/runs/111/attempts/1/jobs?per_page=100");
  assert.ok(jobs >= 0 && jobs < calls.indexOf(pageTwo));
  assert.equal(interrupted.open[0]?.first.id, 111);
  assert.equal(interrupted.scanPage, 2);
  assert.equal(interrupted.cursor, 1);
  s.restart();
  assert.equal(blocked(s.q, project, "other"), true);
  const fix = push(112, "success");
  const recovery = [fix, red, ...runs];
  const pending = poll(fix, recovery);
  assert.equal(pending.open.length, 1);
  assert.equal(pending.goodEvidence?.id, 1);
  assert.equal(pending.scanPage, 2);
  overrides.clear();
  const caught = poll(fix, recovery);
  assert.equal(caught.scanPage, undefined);
  assert.equal(caught.cursor, 112);
  assert.equal(caught.status, "green");
  assert.equal(caught.open.length, 0);
  assert.equal(s.q.db.prepare("SELECT count(*) n FROM notices").get()?.n, 1);
});

test("a pending rerun seen during recovery survives a failed final tip read", (t) => {
  const s = scenario(t);
  const { poll, overrides } = watcher(s);
  const red = push(2, "failure"),
    green = push(3, "success"),
    pending = push(3, "pending", 2);
  poll(red, [red]);
  let reads = 0;
  overrides.set("commits/main", () => {
    if (reads++) throw Error("timeout");
    return { sha: green.head_sha };
  });
  const interrupted = poll(green, [green], [pending]);
  assert.equal(interrupted.status, "unavailable");
  assert.equal(interrupted.observed?.[3], 1);
  overrides.clear();
  s.restart();
  assert.equal(poll(green, [green]).open.length, 1);
  assert.equal(blocked(s.q, project, "other"), true);
  const rerun = push(3, "success", 2);
  assert.equal(poll(rerun, [rerun]).status, "green");
  assert.equal(blocked(s.q, project, "other"), false);
});

test("a late failure adds its base and link to the recovered incident for retest", (t) => {
  const s = scenario(t);
  const { poll } = watcher(s);
  const fix = push(5, "success"),
    late = push(3, "failure");
  const runs = [
    fix,
    push(4, "failure"),
    push(3, "pending"),
    push(2, "failure"),
  ];
  assert.equal(poll(fix, runs).status, "green");
  s.restart();
  assert.equal(poll(fix, [fix, late]).open.length, 0);
  assert.equal(blocked(s.q, project, "other"), false);
  const history = s.q.db
    .prepare("SELECT incident, recovery FROM incident_history")
    .all();
  assert.equal(history.length, 1);
  const incident = JSON.parse(String(history[0]?.incident));
  assert.ok(incident.bases.includes(late.head_sha));
  assert.deepEqual(incident.intermediateLinks, [
    `https://github.com/${target.repo}/actions/runs/3/attempts/1`,
  ]);
  assert.equal(incident.first.id, 2);
  assert.equal(incident.last.id, 4);
  assert.equal(JSON.parse(String(history[0]?.recovery)).id, 5);
  assert.equal(s.q.db.prepare("SELECT count(*) n FROM notices").get()?.n, 1);
});

function requestRepair(s: ReturnType<typeof scenario>, state: Health) {
  const signal = state.run?.signals?.test;
  assert.ok(signal);
  coordinate(
    s.q,
    project,
    {
      protect: true,
      repair: { signal, paths: ["fixture.ts"], expires: s.now + 1000 },
    },
    s.now,
    () => undefined,
    () => true,
  );
  return effort(s.q, project);
}

test("repair waits for catch-up to find a queued fix for the skipped failure", (t) => {
  const s = scenario(t);
  const { poll } = watcher(s);
  const good = push(1, "success");
  poll(good, [good]);
  const runs = Array.from({ length: 6 }, (_, i) => push(7 - i, "failure"));
  const tip = runs[0]!;
  s.q.add({
    id: "operator-fix",
    project,
    base: tip.head_sha,
    kind: "build",
    work: "goal",
    priority: 0,
    paths: ["other.ts"],
    create: [],
    objective: `Repair https://github.com/${target.repo}/actions/runs/6`,
  });
  const partial = poll(tip, runs);
  assert.equal(partial.scanPage, 1);
  assert.equal(blocked(s.q, project, "other"), true);
  assert.equal(requestRepair(s, partial)?.root, undefined);
  s.restart();
  const caught = poll(tip, runs);
  assert.equal(caught.scanPage, undefined);
  assert.equal(
    requestRepair(s, caught)?.reason,
    "Inspect matching job operator-fix",
  );
  assert.equal(s.q.status().length, 1);
});

test("annotations recovered on only the second push cannot authorize repair", (t) => {
  const s = scenario(t);
  const { poll, overrides } = watcher(s);
  const good = push(1, "success"),
    first = push(2, "failure"),
    second = push(3, "failure");
  poll(good, [good]);
  const job = target.jobs.indexOf("test") + 1;
  overrides.set(`check-runs/${job}/annotations?per_page=100`, () => {
    throw Error("timeout");
  });
  poll(first, [first]);
  poll(second, [second]);
  overrides.clear();
  s.restart();
  const reread = poll(second, [second]);
  assert.equal(reread.open[0]?.key, JSON.stringify(["test", null]));
  assert.equal(requestRepair(s, reread)?.root, undefined);
  assert.equal(s.q.status().length, 0);
  assert.equal(blocked(s.q, project, "other"), true);
});

test("failure and verified recovery discovered together produce one recovery notice", (t) => {
  const s = scenario(t);
  const { poll } = watcher(s);
  const green = push(3, "success");
  const runs = [green, push(2, "failure")];
  assert.equal(poll(green, runs).status, "green");
  s.restart();
  assert.equal(poll(green, runs).open.length, 0);
  const notices = s.q.db.prepare("SELECT detail FROM notices").all();
  assert.equal(notices.length, 1);
  assert.match(String(notices[0]?.detail), /recovered/i);
  assert.match(String(notices[0]?.detail), /runs\/2\/attempts\/1/);
  assert.match(String(notices[0]?.detail), /runs\/3\/attempts\/1/);
  assert.equal(
    s.q.db.prepare("SELECT count(*) n FROM incident_history").get()?.n,
    1,
  );
});

test("late failure below the cursor commits with its notice or retries intact", (t) => {
  const s = scenario(t);
  t.mock.method(Date, "now", () => s.now);
  const { poll } = watcher(s);
  const cancelled = push(5, "cancelled"),
    late = push(4, "failure");
  assert.equal(poll(cancelled, [cancelled]).open.length, 0);
  const initial = health(s.q, target);
  s.q.db.exec(
    "CREATE TEMP TRIGGER interrupt_alert BEFORE INSERT ON notices BEGIN SELECT RAISE(ABORT, 'interrupted alert'); END",
  );
  assert.throws(() => poll(cancelled, [cancelled, late]), /interrupted alert/);
  s.restart();
  assert.deepEqual(health(s.q, target), initial);
  assert.equal(
    mainReport(s.q).find((row) => row.project === project)?.status,
    "stale",
  );
  const retry = poll(cancelled, [late, cancelled]);
  assert.equal(retry.open[0]?.first.id, 4);
  assert.equal(retry.status, "cancelled");
  assert.equal(s.q.db.prepare("SELECT count(*) n FROM notices").get()?.n, 1);
});

test("production push monitoring holds exactly one target, groups repeated failures and clears only on verified recovery", (t) => {
  const s = scenario(t);
  t.mock.method(Date, "now", () => s.now);
  const { poll, failures } = watcher(s);
  const good = push(1, "success"),
    red = push(4, "failure"),
    cancelled = push(5, "cancelled");
  const counts = () => [
    health(s.q, target)?.open.length,
    s.q.db.prepare("SELECT count(*) n FROM notices").get()?.n,
    mainReport(s.q).filter((row) => row.hold).length,
    s.q.db.prepare("SELECT count(*) n FROM jobs").get()?.n,
  ];
  assert.ok(!target.jobs.includes("docker"));
  assert.deepEqual(authority(project), { protect: true });
  assert.equal(poll(good, [good]).good, good.head_sha);
  const prs = [600, 624].map((id) => ({
    ...push(id, "success"),
    event: "pull_request",
  }));
  const deploy = {
    ...red,
    id: 99,
    event: "schedule",
    workflow_id: 99,
    conclusion: "success",
  };
  const first = poll(red, [deploy, ...prs, red, red]);
  assert.equal(first.open[0]?.first.sha, red.head_sha);
  assert.equal(first.goodEvidence?.sha, good.head_sha);
  assert.deepEqual(counts(), [1, 1, 1, 0]);
  assert.equal(blocked(s.q, project, "other"), true);
  assert.equal(blocked(s.q, "tactus", "other"), false);
  assert.equal(health(s.q, { ...target, branch: "release" }), undefined);
  assert.equal(poll(cancelled, [cancelled, red]).status, "cancelled");
  s.restart();
  s.advance(180000);
  const outage = pollMain(
    s.q,
    target,
    () => {
      throw Error("PRIVATE");
    },
    s.now,
  );
  assert.equal(outage.status, "unavailable");
  assert.ok(outage.reason && outage.next > s.now);
  assert.deepEqual(counts(), [1, 1, 1, 0]);
  s.q.db
    .prepare(
      "INSERT INTO deliveries(root,project,job,stage,branch,pr,updated) VALUES('r',?,'j','ci','topic',636,?)",
    )
    .run(project, s.now);
  const next = push(6, "failure");
  const repeated = poll(next, [next, red, next, good]);
  assert.equal(repeated.open[0]?.last.sha, next.head_sha);
  assert.deepEqual(repeated.open[0]?.affectedPRs, [636]);
  assert.equal(repeated.open[0]?.first.at, first.at);
  assert.deepEqual(counts(), [1, 1, 1, 0]);
  const second = push(7, "failure");
  failures.set(7, ["test", "lint"]);
  poll(second, [second, next]);
  assert.deepEqual(counts(), [2, 2, 1, 0]);
  const fix = push(8, "success");
  assert.equal(poll(fix, [good, deploy]).status, "missing");
  assert.equal(
    poll(fix, [{ ...fix, head_repository: { ...source, id: 1 } }]).status,
    "missing",
  );
  assert.equal(poll(fix, [push(8, "pending")]).status, "pending");
  assert.equal(poll(fix, [push(8, "skipped")]).status, "missing");
  const rerun = push(8, "success", 2);
  assert.match(poll(fix, [rerun], [push(8, "pending", 3)]).reason!, /changed/);
  assert.deepEqual(counts(), [2, 2, 1, 0]);
  s.q.db.prepare("INSERT INTO paused_projects VALUES(?)").run(project);
  s.q.db.exec("INSERT INTO controls VALUES('freeze:r','yes')");
  s.restart();
  assert.equal(poll(fix, [rerun, second]).status, "stale");
  const green = poll(fix, [push(8, "success", 3), second]);
  assert.equal(green.status, "green");
  assert.equal(green.goodEvidence?.attempt, 3);
  assert.equal(blocked(s.q, project, "other"), false);
  assert.equal(s.q.paused(project), true);
  assert.ok(
    s.q.db.prepare("SELECT 1 FROM controls WHERE name='freeze:r'").get(),
  );
  assert.deepEqual(counts(), [0, 2, 0, 0]);
  assert.equal(
    s.q.db.prepare("SELECT count(*) n FROM incident_history").get()?.n,
    2,
  );
  assert.doesNotMatch(
    JSON.stringify(s.q.db.prepare("SELECT detail FROM notices").all()),
    /PRIVATE|600|624/,
  );
});

test("cancelled rerun recovers missed failure, rejects a stale attempt and never duplicates the alert", (t) => {
  const s = scenario(t);
  const { poll, prior } = watcher(s);
  const old = push(2, "failure"),
    rerun = push(2, "cancelled", 2);
  prior.set("2/1", old);
  const state = poll(rerun, [rerun]);
  assert.equal(state.status, "cancelled");
  assert.equal(state.open[0]?.first.attempt, 1);
  s.restart();
  assert.equal(poll(rerun, [push(2, "success")]).open.length, 1);
  assert.equal(poll(rerun, [rerun]).open.length, 1);
  assert.equal(poll(rerun, [push(2, "success", 3)]).open.length, 0);
  assert.equal(s.q.db.prepare("SELECT count(*) n FROM notices").get()?.n, 1);
});

test("catch-up retains intermediate and late run links without replacing the latest failure", (t) => {
  const s = scenario(t);
  const { poll } = watcher(s);
  const tip = push(5, "failure");
  poll(tip, [tip, push(3, "failure"), push(2, "failure")]);
  s.restart();
  const late = push(4, "failure");
  const incident = poll(tip, [tip, late, late]).open[0]!;
  assert.equal(incident.first.id, 2);
  assert.equal(incident.last.id, 5);
  assert.deepEqual(
    incident.intermediateLinks,
    [3, 4].map(
      (id) => `https://github.com/${target.repo}/actions/runs/${id}/attempts/1`,
    ),
  );
  assert.ok(incident.bases?.includes(late.head_sha));
  assert.equal(s.q.db.prepare("SELECT count(*) n FROM notices").get()?.n, 1);
});

test("a missed page and a bounded failure backlog survive restart", (t) => {
  const s = scenario(t);
  const { poll, calls } = watcher(s);
  const old = push(1, "success"),
    tip = push(110, "cancelled");
  poll(old, [old]);
  const runs = Array.from({ length: 110 }, (_, i) =>
    push(110 - i, i >= 100 && i < 106 ? "failure" : "cancelled"),
  );
  assert.equal(poll(tip, runs).scanPage, 2);
  s.restart();
  assert.equal(poll(tip, runs).scanPage, 2);
  assert.equal(calls.filter((p) => p.includes("/jobs?")).length, 4);
  s.restart();
  const caught = poll(tip, runs);
  assert.equal(caught.scanPage, undefined);
  assert.equal(caught.open.length, 1);
  assert.equal(caught.open[0]?.bases?.length, 6);
  assert.equal(s.q.db.prepare("SELECT count(*) n FROM notices").get()?.n, 1);
});

test("trusted push history catches up after an outage without clearing red on a cancelled successor", (t) => {
  const s = scenario(t);
  const target = targetFor("honest-onions")!;
  const repo = { id: 1414638260, full_name: target.repo };
  const run = (id: number, conclusion: string) => ({
    repository: repo,
    head_repository: repo,
    head_branch: "main",
    head_sha: String(id).repeat(40),
    event: "push",
    workflow_id: 433243141,
    id,
    run_attempt: 1,
    conclusion,
    status: "completed",
  });
  let tip = run(1, "success");
  const poll = (...runs: ReturnType<typeof run>[]) => {
    s.advance(180000);
    return pollMain(
      s.q,
      target,
      (path: string): any => {
        if (path.startsWith("commits/")) return { sha: tip.head_sha };
        if (path.startsWith("actions/workflows/"))
          return { workflow_runs: runs };
        if (path.includes("annotations"))
          return [
            {
              annotation_level: "failure",
              path: "apps/api/test/draft-concurrent.test.ts",
              start_line: 68,
            },
          ];
        const r = runs.find((x) => path.includes("/" + x.id + "/attempts/"))!;
        const jobs = target.jobs.map((name, i) => ({
          name,
          run_id: r.id,
          id: i + 1,
          run_attempt: 1,
          head_sha: r.head_sha,
          conclusion: i === 0 ? r.conclusion : "success",
        }));
        return { jobs, total_count: jobs.length };
      },
      s.now,
    );
  };
  assert.equal(poll(tip).status, "green");
  const old = tip;
  tip = run(3, "cancelled");
  assert.equal(poll(tip, run(2, "failure"), old).open.length, 1);
  s.restart();
  assert.equal(
    pollMain(
      s.q,
      target,
      () => {
        throw Error("secret");
      },
      s.now + 1,
    ).status,
    "unavailable",
  );
  assert.equal(
    poll(
      { ...tip, event: "schedule" },
      { ...tip, repository: { ...repo, id: 0 } },
    ).open.length,
    1,
  );
  tip = run(4, "success");
  assert.equal(poll(tip).open.length, 0);
  assert.equal(
    s.q.db.prepare("SELECT count(*) n FROM incident_history").get()?.n,
    1,
  );
  const delayed = { ...run(5, "failure"), status: "in_progress" };
  tip = run(6, "cancelled");
  assert.equal(poll(tip, delayed).open.length, 0);
  s.restart();
  assert.equal(poll(tip, run(5, "failure")).open.length, 1);
  assert.equal(poll(tip, run(5, "failure")).open.length, 1);
});
