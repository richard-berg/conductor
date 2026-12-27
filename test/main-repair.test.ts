import test from "node:test";
import assert from "node:assert/strict";
import { scenario } from "./scenario.ts";
import { flow, onOutcome, repair } from "../src/delivery.ts";
import { observe, type Run } from "../src/main-health.ts";
import { targetFor } from "../src/watch-main.ts";
import type { Task } from "../src/policy.ts";
import {
  coordinate,
  blocked,
  effort,
  recoveryRoot,
  type Authority,
} from "../src/main-repair.ts";

const project = "honest-onions",
  target = targetFor(project)!;
const good = "a".repeat(40),
  bad = "b".repeat(40),
  next = "c".repeat(40),
  fixed = "d".repeat(40);
const signal = "e".repeat(64);
const permission: Authority = {
  protect: true,
  repair: {
    signal,
    paths: ["apps/api/test/draft-concurrent.test.ts"],
    expires: Date.UTC(2027, 0, 1),
  },
};
function run(sha: string, id: number, result = "failure"): Run {
  return {
    sha,
    id,
    event: "push",
    attempt: 1,
    workflow: target.workflow,
    jobs: {
      ...Object.fromEntries(target.jobs.map((j) => [j, "success"])),
      test: result,
    },
    signals: { test: signal },
  };
}
test("one confirmed main repair across restart, a failed fix and external recovery", (t) => {
  const s = scenario(t);
  assert.equal(blocked(s.q, project, "unrelated", permission), true);
  assert.equal(blocked(s.q, project, "unrelated"), false);
  const record = (r: Run) => {
    s.advance(1);
    return observe(s.q, target, r.sha, [r], s.now);
  };
  const send = (existing: string | undefined = undefined) =>
    coordinate(
      s.q,
      project,
      permission,
      s.now,
      () => existing,
      () => true,
    );
  record(run(good, 1, "success"));
  record(run(bad, 2));
  assert.equal(blocked(s.q, project, "unrelated", permission), true);
  assert.equal(blocked(s.q, project, "unrelated"), true);
  send();
  assert.equal(s.q.db.prepare("SELECT count(*) n FROM jobs").get()?.n, 0);
  record(run(next, 3));
  s.q.db.prepare("INSERT INTO paused_projects VALUES(?)").run(project);
  send();
  s.q.db.prepare("DELETE FROM paused_projects").run();
  send();
  s.restart();
  send();
  const root = recoveryRoot(s.q, project)!;
  assert.ok(root);
  assert.equal(
    s.q.preview(s.now).find((x) => x.task.id === root)?.reason,
    "Confirmed main repair",
  );
  assert.equal(blocked(s.q, project, root, permission, s.now), false);
  assert.equal(blocked(s.q, project, "unrelated", permission), true);
  assert.equal(s.q.db.prepare("SELECT count(*) n FROM notices").get()?.n, 1);
  record(run("f".repeat(40), 4));
  send();
  assert.equal(s.q.db.prepare("SELECT count(*) n FROM jobs").get()?.n, 1);
  assert.equal(blocked(s.q, project, root, permission, s.now), true);
  assert.notEqual(
    s.q.preview(s.now).find((x) => x.task.id === root)?.reason,
    "Confirmed main repair",
  );
  record(run(fixed, 5, "success"));
  send();
  assert.equal(blocked(s.q, project, "unrelated", permission), false);
  assert.equal(recoveryRoot(s.q, project), undefined);
  assert.equal(s.q.db.prepare("SELECT count(*) n FROM deliveries").get()?.n, 0);
});
function confirmFailure(s: ReturnType<typeof scenario>) {
  for (const r of [run(good, 1, "success"), run(bad, 2), run(next, 3)])
    observe(s.q, target, r.sha, [r], s.now);
  return () =>
    coordinate(
      s.q,
      project,
      permission,
      s.now,
      () => undefined,
      () => true,
    );
}
const ordinary: Task = {
  id: "ordinary",
  project,
  base: next,
  kind: "build",
  work: "goal",
  priority: 0,
  paths: ["apps/api/test/search.test.ts"],
  create: [],
  objective: "Cover search pagination",
};
test("an approved repair dispatches ahead of an unrelated queued build after restart", async (t) => {
  const s = scenario(t);
  s.q.add(ordinary);
  const send = confirmFailure(s);
  send();
  const root = recoveryRoot(s.q, project);
  assert.ok(root);
  s.restart();
  send();
  assert.equal(recoveryRoot(s.q, project), root);
  assert.equal(s.q.status().length, 2);
  assert.equal(blocked(s.q, project, ordinary.id, permission, s.now), true);
  assert.equal(blocked(s.q, project, root, permission, s.now), false);
  s.reply(root, "held");
  await s.workers(1);
  assert.equal(s.q.status().find((j) => j.id === root)?.status, "held");
  assert.equal(
    s.q.status().find((j) => j.id === ordinary.id)?.status,
    "queued",
  );
  assert.equal(
    s.q.db.prepare("SELECT count(*) n FROM refresh_budget").get()?.n,
    0,
  );
});
for (const [match, fields] of Object.entries({
  scope: { paths: permission.repair!.paths },
  "case-insensitive scope": {
    paths: permission.repair!.paths.map((p) => p.toUpperCase()),
  },
  "confirming push": {
    objective:
      "Repair https://github.com/" + target.repo + "/actions/runs/3/attempts/1",
  },
})) {
  test(
    "a queued operator fix matching the " + match + " blocks a second writer",
    (t) => {
      const s = scenario(t);
      const send = confirmFailure(s);
      s.q.add({ ...ordinary, ...fields, id: "operator-fix" });
      send();
      assert.equal(
        effort(s.q, project)?.reason,
        "Inspect matching job operator-fix",
      );
      assert.equal(recoveryRoot(s.q, project), undefined);
      assert.equal(s.q.status().length, 1);
    },
  );
}
for (const [reference, suffix] of Object.entries({
  run: "",
  attempt: "/attempts/1",
})) {
  test(`a queued fix referencing the intermediate ${reference} keeps precedence during one-poll catch-up`, (t) => {
    const s = scenario(t);
    observe(s.q, target, good, [run(good, 1, "success")], s.now);
    s.q.add({
      ...ordinary,
      id: "operator-fix",
      objective: `Repair https://github.com/${target.repo}/actions/runs/3${suffix}`,
    });
    s.advance(1);
    // pollMain replays missed failures and observes the tip in one transaction.
    s.q.tx(() => {
      for (const r of [run(bad, 2), run(next, 3), run("f".repeat(40), 4)])
        observe(s.q, target, r.sha, [r], s.now);
    });
    s.restart();
    coordinate(
      s.q,
      project,
      permission,
      s.now,
      () => undefined,
      () => true,
    );
    assert.equal(
      effort(s.q, project)?.reason,
      "Inspect matching job operator-fix",
    );
    assert.equal(recoveryRoot(s.q, project), undefined);
    assert.equal(s.q.status().length, 1);
  });
}
test("longer run and attempt numbers do not link an unrelated queued build", (t) => {
  const s = scenario(t);
  const send = confirmFailure(s);
  const runs = `https://github.com/${target.repo}/actions/runs`;
  s.q.add({
    ...ordinary,
    objective: `Compare ${runs}/30 with ${runs}/3/attempts/10`,
  });
  send();
  assert.ok(recoveryRoot(s.q, project));
});
test("a later failing push preserves operator fix matches until the jobs finish", (t) => {
  const s = scenario(t);
  const send = confirmFailure(s);
  for (const id of ["operator-fix", "second-fix"])
    s.q.add({
      ...ordinary,
      id,
      objective: `Repair https://github.com/${target.repo}/actions/runs/3/attempts/1`,
    });
  send();
  assert.equal(recoveryRoot(s.q, project), undefined);
  s.restart();
  s.advance(1);
  const later = run("f".repeat(40), 4);
  observe(s.q, target, later.sha, [later], s.now);
  send();
  assert.equal(recoveryRoot(s.q, project), undefined);
  s.q.db.exec("UPDATE jobs SET status='closed' WHERE id='operator-fix'");
  send();
  assert.equal(effort(s.q, project)?.reason, "Inspect matching job second-fix");
  assert.equal(s.q.status().length, 2);
  s.q.db.exec("UPDATE jobs SET status='complete' WHERE id='second-fix'");
  send();
  assert.ok(recoveryRoot(s.q, project));
});
test("a queued product repair can expand beyond its inherited paths", (t) => {
  const s = scenario(t);
  const send = confirmFailure(s);
  s.q.add(ordinary);
  onOutcome(s.q, ordinary, "review", "patch", undefined, true);
  s.q.db.exec(
    "UPDATE jobs SET status='complete'; UPDATE deliveries SET stage='repair'",
  );
  repair(s.q, ordinary, flow(s.q, ordinary)!, "Add coverage", "patch");
  send();
  assert.equal(recoveryRoot(s.q, project), undefined);
  assert.equal(
    effort(s.q, project)?.reason,
    "Check competing project writer before commissioning recovery",
  );
  assert.equal(s.q.status().length, 2);
});
test("unknown scope and active project writers still defer an approved repair", (t) => {
  const s = scenario(t);
  const send = confirmFailure(s);
  s.q.add({ ...ordinary, paths: [] });
  send();
  assert.equal(recoveryRoot(s.q, project), undefined);
  for (const status of ["running", "verifying", "review"]) {
    s.q.db
      .prepare("UPDATE jobs SET task=?,status=? WHERE id=?")
      .run(JSON.stringify(ordinary), status, ordinary.id);
    send();
    assert.equal(recoveryRoot(s.q, project), undefined, status);
  }
  assert.equal(s.q.status().length, 1);
});
test("operator fix or missing authorization never commissions a competing writer", (t) => {
  const s = scenario(t);
  confirmFailure(s);
  coordinate(
    s.q,
    project,
    { protect: true },
    s.now,
    () => undefined,
    () => true,
  );
  coordinate(
    s.q,
    project,
    permission,
    s.now,
    () => "operator PR #636",
    () => true,
  );
  s.restart();
  coordinate(
    s.q,
    project,
    permission,
    s.now,
    () => "operator PR #636",
    () => true,
  );
  assert.equal(s.q.db.prepare("SELECT count(*) n FROM jobs").get()?.n, 0);
  assert.equal(s.q.db.prepare("SELECT count(*) n FROM notices").get()?.n, 1);
});
