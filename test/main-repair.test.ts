import test from "node:test";
import assert from "node:assert/strict";
import { scenario } from "./scenario.ts";
import { observe, type Run } from "../src/main-health.ts";
import { targetFor } from "../src/watch-main.ts";
import {
  coordinate,
  blocked,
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
test("operator fix or missing authorization never commissions a competing writer", (t) => {
  const s = scenario(t);
  for (const r of [run(good, 1, "success"), run(bad, 2), run(next, 3)])
    observe(s.q, target, r.sha, [r], s.now);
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
