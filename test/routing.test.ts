import test from "node:test";
import assert from "node:assert/strict";
import {
  placement,
  budgetStatus,
  initialRatio,
  usageRatio,
  type Lane,
  type Meter,
  type Task,
} from "../src/policy.ts";
import { snapshot } from "../src/dashboard.ts";
import { dispatch } from "../src/dispatch.ts";
import { Queue } from "../src/state.ts";
import { available, routeReport } from "../src/router.ts";

const now = Date.parse("2026-12-24T17:00:00Z");
const task: Task = {
  id: "probe",
  kind: "audit",
  project: "honest-onions",
  base: "a".repeat(40),
  priority: 1,
  objective: "Inspect the test contracts",
  paths: [],
};
function meter(
  lane: Lane,
  weekly = 5,
  short = 0,
  weekLeft = 157,
  shortLeft = 5,
): Meter {
  const w = (
    windowDurationMins: number,
    usedPercent: number,
    hours: number,
  ) => ({
    windowDurationMins,
    usedPercent,
    resetsAt: now / 1000 + hours * 3600,
  });
  return {
    owner: lane,
    at: now,
    windows: [
      w(10080, weekly, weekLeft),
      ...(lane.startsWith("standard") ? [w(300, short, shortLeft)] : []),
    ],
  };
}
const standard = (weekly = 5, short = 0, weekLeft = 157, shortLeft = 5) =>
  meter("standard-1", weekly, short, weekLeft, shortLeft);
const score = (m: Meter) => placement(m, now).score;
test("weekly and five-hour pacing affect preference but never block", () => {
  const early = meter("premium-1", 50, 0, 167);
  assert.equal(budgetStatus(early, "premium-1", now), "ready");
  assert(score(early) < score(meter("premium-2", 50, 0, 60)));
  assert.equal(budgetStatus(standard(90, 99), "standard-1", now), "ready");
  assert(score(standard(10, 60, 157, 5)) < score(standard(10, 60, 157, 1)));
});
test("short headroom changes preference and only empty windows block", () => {
  const premium = score(meter("premium-1", 0));
  const s = (left: number) => score(standard(10, 100 - left));
  assert(s(75) > s(74));
  assert(s(50) > premium);
  assert(s(49) < premium);
  assert(s(30) > s(29));
  // In the moderate band, conserve scarce weekly allowance until it
  // cannot be spent through subsequent short windows.
  assert(score(standard(72, 45, 24, 1)) < premium);
  assert(score(standard(72, 45, 2, 1)) > premium);
  for (const [weekly, short] of [
    [100, 0],
    [0, 100],
  ] as const) {
    const m = standard(weekly, short, 1, 0.01);
    assert.match(budgetStatus(m, "standard-1", now), /exhausted/);
    m.windows.reverse();
    assert.match(budgetStatus(m, "standard-1", now), /exhausted/);
  }
  assert.equal(
    budgetStatus(standard(99, 99, 1, 0.01), "standard-1", now),
    "ready",
  );
});
test("the forecast handles partial windows and weekly resets before the short reset", () => {
  const f = placement(standard(15, 10, 12, 4.5), now).forecast!;
  assert.equal(f.perWindow, 20);
  assert.equal(f.futureWindows, 1.5);
  assert.equal(f.capacityLater, 30);
  assert.equal(f.atRisk, 55);
  assert.equal(f.recoverable, 18);
  const late = placement(standard(15, 10, 2, 4.5), now).forecast!;
  assert.equal(late.futureWindows, 0);
  assert.equal(late.atRisk, 85);
  assert.equal(placement(standard(), now).forecast!.atRisk, 0);
  assert(score(standard(10, 10, 155, 0.25)) > score(standard(10, 10, 155, 5)));
  assert(score(standard(10, 10, 10, 5)) > score(standard(10, 10, 155, 5)));
  assert.equal(placement(meter("premium-2"), now).forecast, null);
});
test("seven-day learning uses paired observations from the same lane, including rounded zeros", () => {
  const q = new Queue(":memory:");
  const save = q.db.prepare(
    "INSERT INTO jobs(id,project,task,priority,status,lane,ended,weekly,short) VALUES(?,'tactus','{}',1,'complete',?,?,?,?)",
  );
  save.run("recent", "standard-1", now - 1000, 2, 16);
  save.run("zero", "standard-1", now - 1000, 0, 3);
  save.run("other", "standard-2", now - 1000, 4, 50);
  save.run("expired", "standard-1", now - 7 * 86400000 - 1, 4, 55);
  save.run("reset", "standard-1", now - 1000, 6, null);
  save.run("incomplete", "standard-1", now - 1000, null, 20);
  assert.equal(
    q.placement("standard-1", standard(), now).ratio,
    (25 + 19) / (5 + 2),
  );
  assert.equal(usageRatio(0, 0), initialRatio);
  assert.equal(usageRatio(0, 30), initialRatio);
  assert.equal(usageRatio(8, 0), initialRatio);
  q.db.close();
});
test("a floor above 100 cannot block a pinned job or change dashboard readiness", async () => {
  const q = new Queue(":memory:");
  const read = async (lane: Lane) => meter(lane);
  const lanes: Lane[] = ["premium-1", "standard-1"];
  for (const l of lanes) q.connect(l, await read(l), now);
  const choices = await available(q, lanes, read, () => now);
  assert.equal(choices[0]!.lane, "standard-1");
  q.db
    .prepare("INSERT INTO usage_floors VALUES(?,?,?,?,?)")
    .run("standard-1", 300, now / 1000 + 18000, now + 5000, 115);
  q.add({
    ...task,
    id: "pinned",
    project: "tactus",
    priority: 0,
    lane: "standard-1",
  });
  q.add(task);
  assert.equal(
    snapshot(q, now).accounts.find((a) => a.lane === "standard-1")?.status,
    "ready",
  );
  assert.equal(q.preview(now)[0]?.wait, null);
  assert.equal(q.route(choices, now)?.lane, "standard-1");
  assert.equal(q.route(choices, now)?.lane, "premium-1");
  q.db.close();
});
test("the claim honors job cost, lane health and urgency independent of probe order", async () => {
  const q = new Queue(":memory:");
  const read = async (lane: Lane) =>
    meter(lane, 10, 10, 157, lane === "standard-2" ? 1 : 5);
  const lanes: Lane[] = ["premium-1", "standard-1", "standard-2"];
  for (const l of lanes) q.connect(l, await read(l), now);
  const choices = await available(q, lanes, read, () => now);
  assert.equal(choices[0]!.lane, "standard-2");
  const rows = await routeReport(q, read, () => now);
  assert.equal(rows.find((r) => r.lane === "standard-1")!.weeklyPer5h, "20.0");
  q.add(task);
  assert.equal(q.route([...choices].reverse(), now)?.lane, "standard-2");
  q.db.close();
});
test("a large estimated short cost skips Standard without delaying the queued job", () => {
  const q = new Queue(":memory:");
  const lanes: Lane[] = ["standard-1", "premium-1"];
  const readings = lanes.map((lane) => ({ lane, m: meter(lane, 5, 15) }));
  for (const { lane, m } of readings) q.connect(lane, m, now);
  q.db
    .prepare(
      "INSERT INTO jobs(id,project,task,priority,status,lane,ended,weekly,short) VALUES(?,?,?,1,'complete','standard-1',?,1,90)",
    )
    .run("costly", task.project, JSON.stringify(task), now - 1000);
  q.add(task);
  assert.equal(q.route(readings, now)?.lane, "premium-1");
  q.finish(
    task,
    "premium-1",
    "complete",
    "ok",
    1,
    readings[1]!.m,
    undefined,
    now,
  );
  q.disable("premium-1");
  q.add({ ...task, id: "fallback" });
  assert.equal(q.route(readings, now)?.lane, "standard-1");
  q.db.close();
});

test("a recent estimate changes placement inside the claim transaction", async () => {
  const q = new Queue(":memory:");
  const lanes: Lane[] = ["standard-1", "premium-1"];
  for (const lane of lanes) q.connect(lane, meter(lane), now);
  const choices = await available(
    q,
    lanes,
    async (l) => meter(l),
    () => now,
  );
  assert.equal(choices[0]?.lane, "standard-1");
  q.db
    .prepare("INSERT INTO usage_floors VALUES(?,?,?,?,?)")
    .run("standard-1", 300, now / 1000 + 18000, now + 5000, 102);
  q.add(task);
  assert.equal(q.route(choices, now)?.lane, "premium-1");
  q.db.close();
});

test("when no estimate fits, choose the highest coverage and keep the last profile usable", async () => {
  const q = new Queue(":memory:");
  const lanes: Lane[] = ["premium-1", "standard-1"];
  const read = async (l: Lane) =>
    l === "premium-1" ? meter(l, 98) : standard(99, 99);
  for (const l of lanes) q.connect(l, await read(l), now);
  const choices = await available(q, lanes, read, () => now);
  q.add(task);
  q.add({ ...task, id: "last", project: "tactus" });
  assert.equal(q.route(choices, now)?.lane, "premium-1");
  assert.equal(q.route(choices, now)?.lane, "standard-1");
  q.db.close();
});

test("an exhausted post-turn reading keeps the result, blocks new claims and clears on refresh", async () => {
  const q = new Queue(":memory:");
  const lane = "premium-1",
    before = meter(lane),
    after = { ...meter(lane, 94), limited: true as const, at: now + 1 };
  q.connect(lane, before, now);
  q.add(task);
  q.add({ ...task, id: "next" });
  assert(q.claim(lane, before, now));
  q.refresh(lane, after);
  q.finish(task, lane, "complete", "ok", 1, before, after, now + 1);
  assert.equal(q.status().find((j) => j.id === task.id)?.status, "complete");
  const rows = await routeReport(
    q,
    async () => after,
    () => now + 1,
  );
  assert.equal(rows[0]?.status, "exhausted");
  assert(rows[0]?.verified);
  assert.equal(snapshot(q, now + 1).accounts[0]?.status, "exhausted");
  assert(q.preview(now + 1)[0]?.wait);
  assert.equal(q.claim(lane, before, now + 1), undefined);
  assert.equal(q.claim(lane, after, now + 1), undefined);
  assert.equal(q.claim(lane, { ...before, at: now + 2 }, now + 2)?.id, "next");
  q.db.close();
});

test("a confirmed interruption returns the same job to the queue for a peer", async () => {
  const q = new Queue(":memory:");
  const lanes: Lane[] = ["premium-1", "premium-2"];
  for (const lane of lanes) q.connect(lane, meter(lane), now);
  q.add(task);
  const launches: Lane[] = [];
  await dispatch(q, {
    stopped: () => false,
    imageReady: () => true,
    clock: () => now,
    deadline: now + 60000,
    limit: 3,
    read: async (l) => meter(l, launches.includes(l) ? 100 : 5),
    execute: async (t, l, m) => {
      launches.push(l);
      assert.deepEqual(t, task);
      if (l === "premium-1") {
        assert(q.retryExhausted(t, l, meter(l, 100), now, () => "archive"));
        return null;
      }
      q.finish(t, l, "complete", "ok", 1, m, m, now);
      return t.id;
    },
  });
  assert.deepEqual(launches, lanes);
  assert.equal(q.status()[0]?.status, "complete");
  assert.equal(
    q.db.prepare("SELECT count(*) n FROM usage_turns WHERE released=1").get()
      ?.n,
    2,
  );
  q.db.close();
});

test("a pinned review waits for its profile to reset without holding its parent", () => {
  const q = new Queue(":memory:");
  const lane = "premium-1",
    other = "premium-2";
  const build: Task = {
    ...task,
    kind: "build",
    project: "monday-to-azure",
    paths: ["main.py"],
    lane,
  };
  for (const l of [lane, other] as const) q.connect(l, meter(l), now);
  q.add(build);
  assert(q.claim(lane, meter(lane), now));
  q.finish(
    build,
    lane,
    "review",
    "verified",
    10,
    meter(lane),
    meter(lane),
    now,
  );
  const review = q.claim(lane, meter(lane), now)!;
  assert.equal(review.kind, "review");
  assert(
    q.retryExhausted(review, lane, meter(lane, 100), now, () => "archive"),
  );
  assert.equal(q.status().find((j) => j.id === build.id)?.status, "review");
  assert.equal(q.claim(other, meter(other), now), undefined);
  assert.equal(q.claim(lane, meter(lane, 100), now), undefined);
  const reset = now + 157 * 3600000;
  const fresh = { ...meter(lane, 0), at: reset };
  fresh.windows[0]!.resetsAt = reset / 1000 + 604800;
  assert.equal(q.claim(lane, fresh, reset)?.id, review.id);
  q.finish(review, lane, "ready", "approved", 1, fresh, fresh, reset);
  assert.equal(q.status().find((j) => j.id === build.id)?.status, "ready");
  q.db.close();
});

test("retry requires confirmed exhaustion, the original owner and a successful archive", () => {
  const q = new Queue(":memory:"),
    lane = "premium-1",
    m = meter(lane);
  q.connect(lane, m, now);
  q.add(task);
  assert(q.claim(lane, m, now));
  const empty = meter(lane, 100);
  const archive = (): string => assert.fail("unexpected archive");
  assert(!q.retryExhausted(task, lane, m, now, archive));
  assert(!q.retryExhausted(task, lane, empty, now + 120001, archive));
  assert.throws(
    () =>
      q.retryExhausted(
        task,
        lane,
        { ...empty, owner: "different" },
        now,
        archive,
      ),
    /different identity/,
  );
  assert.throws(
    () =>
      q.retryExhausted(task, lane, empty, now, () => {
        throw Error("archive failed");
      }),
    /archive failed/,
  );
  assert.equal(q.status()[0]?.status, "running");
  q.release(task, lane, now);
  assert.throws(
    () => q.retryExhausted(task, lane, empty, now, archive),
    /ownership/,
  );
  q.db.close();
});
