import assert from "node:assert/strict";
import test from "node:test";
import { control } from "../src/delivery.ts";
import type { Task } from "../src/policy.ts";
import {
  discoverReplacements,
  pendingReplacement,
  previewReplacement,
  requestReplacement,
} from "../src/replacement.ts";
import { scenario } from "./scenario.ts";

function fixture(ctx: test.TestContext) {
  const s = scenario(ctx);
  ctx.mock.timers.enable({ apis: ["Date"], now: s.now });
  const live = {
    plan: (prior: Task) => ({
      ...prior,
      base: "c".repeat(40),
      boardDigest: "d".repeat(64),
    }),
    image: () => "eligible",
    partial: () => ({ state: "empty" as const }),
    current: () => {},
  };
  function hold(project: string, issue: number) {
    const id = `board-${project}-${issue}`;
    s.q.add({
      id,
      project,
      issue,
      kind: "build",
      work: "issue",
      paths: [],
      base: "a".repeat(40),
      boardDigest: "b".repeat(64),
      priority: 1,
      objective: "Implement approved scope",
    });
    s.q.db
      .prepare(
        "UPDATE jobs SET status='held',reason='Worker reported a blocker. See result.md' WHERE id=?",
      )
      .run(id);
    return id;
  }
  function authorize(project: string, issue: number, duration = 900000) {
    const id = hold(project, issue);
    const { receipt } = previewReplacement(s.q, id, live);
    requestReplacement(s.q, id, receipt, Date.now() + duration, false, live);
    return id;
  }
  const pending = (id: string) =>
    JSON.parse(control(s.q, "replace-wait:" + id) ?? "null");
  const queued = () =>
    s.q.db
      .prepare(
        "SELECT project FROM jobs WHERE status='queued' ORDER BY project",
      )
      .all()
      .map((r) => r.project);
  return { s, live, hold, authorize, pending, queued };
}

test("discovery queues independent authorized recoveries and defers work with a competing PR or pause", (ctx) => {
  const { s, live, hold, authorize, pending, queued } = fixture(ctx);
  const first = authorize("tactus", 10);
  const competing = authorize("tactus", 11);
  const other = authorize("honest-onions", 12);
  const paused = authorize("cantori-attendance", 13);
  const passive = hold("monday-to-azure", 14);
  const discover = () =>
    discoverReplacements(s.q, () => true, {
      ...live,
      current(task) {
        if (task.id === competing) throw Error("Competing PR");
      },
    });
  s.q.db.exec("INSERT INTO paused_projects VALUES('cantori-attendance')");
  discover();
  assert.deepEqual(queued(), ["honest-onions", "tactus"]);
  assert.equal(pending(first), null);
  assert.equal(pending(other), null);
  assert.equal(pending(competing).due, s.now + 300000);
  assert.equal(pending(paused).due, s.now + 300000);
  assert.equal(control(s.q, "superseded:" + passive), undefined);
  s.restart();
  s.q.db.exec("DELETE FROM paused_projects");
  discover();
  assert.deepEqual(queued(), ["honest-onions", "tactus"]);
  ctx.mock.timers.tick(300000);
  discover();
  assert.deepEqual(queued(), ["cantori-attendance", "honest-onions", "tactus"]);
  assert.equal(pending(competing).due, s.now + 600000);
});

test("a large backlog gets one bounded pass in due order with a turn for another project", (ctx) => {
  const { s, live, authorize, pending } = fixture(ctx);
  const backlog = Array.from({ length: 21 }, (_, i) =>
    authorize("tactus", 100 + i),
  );
  ctx.mock.timers.tick(1);
  const other = authorize("honest-onions", 1);
  const probes: string[] = [];
  const wait = {
    ...live,
    current: (task: Task) => {
      probes.push(task.id);
      ctx.mock.timers.tick(10);
      throw Error("Competing draft");
    },
  };
  discoverReplacements(s.q, () => true, wait);
  assert.deepEqual(probes, [backlog[0], other, ...backlog.slice(1, 19)]);
  assert.equal(pending(other).due, s.now + 11 + 300000);
  s.restart();
  probes.length = 0;
  discoverReplacements(s.q, () => true, wait);
  assert.deepEqual(probes, backlog.slice(19));
});

test("legacy requests without project metadata get a turn per project in the first pass", (ctx) => {
  const { s, live, authorize, pending, queued } = fixture(ctx);
  function legacy(project: string, issue: number) {
    const id = authorize(project, issue);
    const { receipt, until, rebuild, due } = pending(id);
    s.q.db
      .prepare("UPDATE controls SET value=? WHERE name=?")
      .run(
        JSON.stringify({ id, receipt, until, rebuild, due }),
        "replace-wait:" + id,
      );
    return id;
  }
  for (let i = 0; i < 20; i++) legacy("tactus", 100 + i);
  ctx.mock.timers.tick(1);
  const other = legacy("honest-onions", 1);
  discoverReplacements(s.q, () => true, {
    ...live,
    current(task) {
      if (task.project === "tactus") throw Error("Competing PR");
    },
  });
  assert.deepEqual(queued(), ["honest-onions"]);
  assert.equal(pending(other), null);
});

test("a pass rechecks expiry, exact control bytes and the discovery deadline between requests", (ctx) => {
  const { s, live, authorize, pending, queued } = fixture(ctx);
  const first = authorize("tactus", 10);
  const expires = authorize("tactus", 11, 10);
  const changed = authorize("tactus", 12);
  const stopping = authorize("tactus", 13);
  const later = authorize("tactus", 14, 30);
  const probes: string[] = [];
  discoverReplacements(s.q, () => Date.now() < s.now + 30, {
    ...live,
    current(task) {
      probes.push(task.id);
      if (task.id === first) {
        ctx.mock.timers.tick(10);
        s.q.db
          .prepare(
            "UPDATE controls SET value=json_set(value,'$.due',?) WHERE name=?",
          )
          .run(s.now + 1000, "replace-wait:" + changed);
        throw Error("Board changed");
      }
      ctx.mock.timers.tick(20);
    },
  });
  assert.deepEqual(probes, [first, stopping]);
  assert.equal(pending(expires), null);
  assert.equal(pending(changed).due, s.now + 1000);
  assert.equal(pending(stopping).due, s.now);
  assert.equal(pending(later).due, s.now);
  assert.deepEqual(queued(), []);
});

test("targeted migration only consumes its exact job and receipt", (ctx) => {
  const { s, live, authorize, pending, queued } = fixture(ctx);
  const earlier = authorize("tactus", 10);
  ctx.mock.timers.tick(1);
  const target = authorize("honest-onions", 11);
  const resume = (receipt: string) =>
    pendingReplacement(s.q, () => true, live, Date.now(), target, receipt);
  assert.equal(resume(pending(earlier).receipt), undefined);
  assert.deepEqual(queued(), []);
  assert.ok(resume(pending(target).receipt));
  assert.deepEqual(queued(), ["honest-onions"]);
  assert.equal(pending(earlier).due, s.now);
});

test("invalid controls cannot redirect authority or crowd valid requests out of the batch", (ctx) => {
  const { s, live, authorize, pending, queued } = fixture(ctx);
  const misplaced = authorize("tactus", 10);
  const request = pending(misplaced);
  s.q.db
    .prepare("UPDATE controls SET name='replace-wait:other' WHERE name=?")
    .run("replace-wait:" + misplaced);
  const insert = s.q.db.prepare("INSERT INTO controls VALUES(?,?)");
  insert.run("replace-wait:broken", "{");
  for (let i = 0; i < 20; i++) {
    const id = "invalid-" + i;
    insert.run(
      "replace-wait:" + id,
      JSON.stringify({ ...request, id, until: null }),
    );
  }
  ctx.mock.timers.tick(1);
  authorize("tactus", 11);
  discoverReplacements(s.q, () => true, live);
  assert.deepEqual(queued(), ["tactus"]);
  assert.equal(control(s.q, "superseded:" + misplaced), undefined);
  assert.deepEqual(pending("other"), request);
});
