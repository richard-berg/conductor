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
test("Standard front-loads the observed morning windows without lifting Premium pacing", () => {
  assert.equal(budgetStatus(standard(10, 10), "standard-1", now), "ready");
  assert.equal(budgetStatus(standard(15, 0, 151), "standard-1", now), "ready");
  assert.equal(
    budgetStatus(meter("premium-1", 15, 0, 151), "premium-1", now),
    "weekly pacing",
  );
  assert.equal(
    budgetStatus(standard(30, 0), "standard-1", now),
    "weekly pacing",
  );
  assert.equal(budgetStatus(standard(0, 36), "standard-1", now), "5h pacing");
  assert.equal(budgetStatus(standard(0, 35), "standard-1", now), "ready");
});
test("75%, 50%, and 30% short headroom change preference without changing the reserve", () => {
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
    [83, 0],
    [0, 71],
  ] as const) {
    const m = standard(weekly, short, 1, 0.01);
    assert.match(budgetStatus(m, "standard-1", now), /reserve/);
    m.windows.reverse();
    assert.match(budgetStatus(m, "standard-1", now), /reserve/);
  }
  assert.equal(
    budgetStatus(standard(82, 70, 1, 0.01), "standard-1", now),
    "ready",
  );
});
test("the forecast handles partial windows and weekly resets before the short reset", () => {
  const f = placement(standard(15, 10, 12, 4.5), now).forecast!;
  assert.equal(f.perWindow, 17);
  assert.equal(f.futureWindows, 1.5);
  assert.equal(f.capacityLater, 25.5);
  assert.equal(f.atRisk, 44.5);
  assert.equal(f.recoverable, 15);
  const late = placement(standard(15, 10, 2, 4.5), now).forecast!;
  assert.equal(late.futureWindows, 0);
  assert.equal(late.atRisk, 70);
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
  assert.equal(
    budgetStatus(standard(), "standard-1", now, 3, 15, NaN),
    "invalid estimate",
  );
  q.db.close();
});
test("atomic routing recalculates order under a new floor, even for a pinned account", async () => {
  const q = new Queue(":memory:");
  const read = async (lane: Lane) => meter(lane);
  const lanes: Lane[] = ["premium-1", "standard-1"];
  for (const l of lanes) q.connect(l, await read(l), now);
  const choices = await available(q, lanes, read, () => now);
  assert.equal(choices[0]!.lane, "standard-1");
  q.db
    .prepare("INSERT INTO usage_floors VALUES(?,?,?,?,?)")
    .run("standard-1", 300, now / 1000 + 18000, now + 5000, 76);
  q.add({
    ...task,
    id: "pinned",
    project: "tactus",
    priority: 0,
    lane: "standard-1",
  });
  q.add(task);
  assert.equal(q.route(choices, now)?.lane, "premium-1");
  assert.equal(q.route(choices, now), undefined);
  assert.equal(q.route([...choices].reverse(), now + 5001)?.lane, "standard-1");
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
  assert.equal(rows.find((r) => r.lane === "standard-1")!.weeklyPer5h, "17.0");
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
      "INSERT INTO jobs(id,project,task,priority,status,lane,ended,weekly,short) VALUES(?,?,?,1,'complete','standard-1',?,1,78)",
    )
    .run("costly", task.project, JSON.stringify(task), now - 1000);
  q.add(task);
  assert.equal(q.route(readings, now)?.lane, "premium-1");
  q.db.close();
});
