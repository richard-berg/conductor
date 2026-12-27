import assert from "node:assert/strict";
import test from "node:test";
import { scenario } from "./scenario.ts";
import { observe, health, type Run } from "../src/main-health.ts";

const target = {
  repo: "owner/onions",
  branch: "main",
  workflow: 12,
  jobs: ["test", "lint"],
};
test("two green PRs, broken main, interruption and eventual recovery (#600 + #624)", (t) => {
  const s = scenario(t);
  const repo = s.repo();
  const good = repo.commit("baseline");
  const first = repo.commit("fixture");
  const second = repo.commit("validate", good);
  const tip = repo.commit("combined", first, second);
  const run = (sha: string, id: number, status: string, attempt = 1): Run => ({
    sha,
    id,
    attempt,
    event: "push",
    workflow: 12,
    jobs: { test: status, lint: "success" },
  });
  const replay = (sha: string, ...runs: Run[]) => {
    s.reply("ci", runs);
    observe(s.q, target, sha, s.take<Run[]>("ci"), s.now);
    s.advance(1000);
    return health(s.q, target)!;
  };
  assert.equal(replay(good, run(good, 1, "success")).status, "green");
  const bad = run(tip, 4, "failure");
  const other = { ...run(tip, 5, "success"), event: "schedule" };
  assert.equal(
    replay(
      tip,
      { ...run(first, 2, "success"), event: "pull_request" },
      { ...run(second, 3, "success"), event: "pull_request" },
      bad,
      other,
      bad,
    ).status,
    "red",
  );
  s.restart();
  assert.equal(replay(tip, run(tip, 4, "cancelled", 2), bad).open.length, 1);
  assert.equal(replay(tip, bad).status, "cancelled");
  const next = repo.commit("unrelated", tip);
  const state = replay(next, run(next, 6, "failure"), run(good, 1, "success"));
  assert.equal(state.open.length, 1);
  assert.equal(state.open[0]?.first.sha, tip);
  assert.equal(state.good, good);
  const fix = repo.commit("supply output", next);
  assert.equal(replay(fix).open.length, 1);
  assert.equal(replay(fix, run(fix, 7, "success")).open.length, 0);
  assert.equal(health(s.q, target)?.good, fix);
  for (const table of ["notices", "jobs", "deliveries"])
    assert.equal(s.q.db.prepare("SELECT count(*) n FROM " + table).get()?.n, 0);
});
test("independent failures persist through pending, missed and late observations only on the affected target", (t) => {
  const s = scenario(t);
  const run: Run = {
    sha: "bad",
    id: 21,
    attempt: 1,
    event: "push",
    workflow: 12,
    jobs: { test: "failure", lint: "failure" },
  };
  const red = observe(s.q, target, "bad", [run], s.now);
  assert.equal(red.open.length, 2);
  assert.equal(health(s.q, { ...target, branch: "other" }), undefined);
  s.advance(100);
  assert.equal(
    observe(
      s.q,
      target,
      "next",
      [{ ...run, sha: "next", id: 22, jobs: { test: "pending" } }],
      s.now,
    ).status,
    "pending",
  );
  s.restart();
  assert.equal(observe(s.q, target, "next", [], s.now).status, "missing");
  assert.equal(
    observe(
      s.q,
      target,
      "old",
      [{ ...run, sha: "old", jobs: { test: "success", lint: "success" } }],
      s.now - 1,
    ).open.length,
    2,
  );
  assert.equal(s.q.db.prepare("SELECT count(*) n FROM notices").get()?.n, 0);
});

test("late unrelated success cannot refresh unavailable evidence", (t) => {
  const s = scenario(t);
  const green: Run = {
    sha: "tip",
    id: 30,
    attempt: 1,
    event: "push",
    workflow: 12,
    jobs: { test: "success", lint: "success" },
  };
  observe(s.q, target, "tip", [green], s.now);
  observe(s.q, target, "tip", null, s.now + 1);
  assert.equal(
    observe(s.q, target, "tip", [{ ...green, event: "schedule" }], s.now + 2)
      .status,
    "missing",
  );
  const fail = {
    ...green,
    attempt: 2,
    jobs: { test: "failure", lint: "success" },
  };
  assert.equal(
    observe(s.q, target, "tip", [fail, green], s.now + 3).open.length,
    1,
  );
  assert.equal(
    observe(
      s.q,
      target,
      "tip",
      [{ ...fail, attempt: 3, jobs: { ...fail.jobs, test: "pending" } }, green],
      s.now + 4,
    ).open.length,
    1,
  );
});
