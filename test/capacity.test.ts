import test from "node:test";
import assert from "node:assert/strict";
import { Queue } from "../src/state.ts";
import { lanes, projects, type Task } from "../src/policy.ts";
import { validateConfig } from "../src/registry.ts";
const now = Date.parse("2026-12-26T15:00Z");
const names = [
  "tactus",
  "honest-onions",
  "cantori-attendance",
  "monday-to-azure",
  "beancount-household",
];
const profiles = lanes.slice(0, 4).map((lane) => ({
  lane,
  m: {
    owner: lane,
    at: now,
    windows: [
      {
        usedPercent: 2,
        windowDurationMins: 10080,
        resetsAt: now / 1000 + 20000,
      },
    ],
  },
}));
const defaults = { ...projects };
function setup() {
  const q = new Queue(":memory:");
  for (const project of names)
    projects[project] = { ...defaults[project]!, maintenance: "report" };
  for (const { lane, m } of profiles) q.connect(lane, m, now);
  return q;
}
test.afterEach(() => {
  Object.assign(projects, defaults);
});
function job(i: number, kind: Task["kind"]): Task {
  const project = names[i]!,
    id = "request-" + i;
  const base = {
    project,
    base: "a".repeat(40),
    objective: "Implement approved work",
    priority: 9,
  };
  if (kind === "audit") return { ...base, id, kind, paths: [] };
  return {
    ...base,
    id: kind === "review" ? id + "-review" : id,
    kind,
    work: "issue",
    issue: i + 1,
    boardDigest: "b".repeat(64),
    paths: ["doc.md"],
    create: [],
    ...(kind === "review" ? { parent: id } : {}),
  };
}
const scan = (i: number): Task => ({
  ...job(i, "audit"),
  id: "reserve-" + i,
  priority: 0,
  planning: true,
});
for (const kind of ["build", "review", "audit"] as const)
  test(
    "four profiles admit independent " +
      kind +
      " requests before compatible scans",
    () => {
      const q = setup();
      for (let i = 0; i < 4; i++) {
        const t = job(i, kind);
        q.add(t);
        if (i === 3) q.add(scan(4));
        assert.equal(q.preview(now).find((x) => !x.wait)?.task.id, t.id);
        assert.equal(q.route(profiles, now)?.task.id, t.id);
      }
      assert.equal(q.preview(now)[0]?.wait, null);
      assert.equal(q.route(profiles, now)?.task.id, scan(4).id);
      q.db.close();
    },
  );
test("twenty independent same-project jobs share one account, with separate reservations", () => {
  const q = setup();
  const { lane, m } = profiles[0]!;
  for (let i = 0; i < 21; i++)
    q.add({
      ...job(0, "build"),
      id: "board-candidate-" + i,
      issue: i + 1,
    });
  const before = q.preview(now);
  assert.equal(before[0]?.wait, null);
  for (let i = 0; i < 20; i++) {
    const t = q.claim(lane, m, now);
    assert.equal(t?.id, "board-candidate-" + i);
  }
  assert.equal(q.claim(lane, m, now), undefined);
  assert.equal(
    q.db.prepare("SELECT count(*) n FROM usage_turns WHERE released=0").get()!
      .n,
    20,
  );
  const t = { ...job(0, "build"), id: "board-candidate-0" };
  q.release(t, lane, now);
  assert.equal(q.claim(lane, m, now), undefined);
  q.finish(
    t,
    lane,
    "held",
    "complete",
    1,
    m,
    { ...m, windows: [{ ...m.windows[0]!, usedPercent: 6 }] },
    now,
  );
  assert.equal(
    q.db.prepare("SELECT weekly FROM jobs WHERE id=?").get(t.id)!.weekly,
    null,
  );
  assert.equal(q.claim(lane, m, now)?.id, "board-candidate-20");
  assert.equal(q.claim(lane, { ...m, limited: true }, now), undefined);
  q.db.close();
});
test("long active turns keep their own lag floor after a second claim", () => {
  const q = setup();
  const { lane, m } = profiles[0]!;
  q.add(job(0, "build"));
  q.add(job(1, "build"));
  const a = q.claim(lane, m, now)!;
  const later = now + 660000;
  const meter = { ...m, at: later };
  assert.equal(q.budget(lane, meter, later).windows[0]!.usedPercent, 5);
  assert.ok(q.claim(lane, meter, later));
  q.release(a, lane, later);
  assert.equal(
    q.budget(lane, meter, later + 599999).windows[0]!.usedPercent,
    8,
  );
  assert.equal(
    q.budget(lane, meter, later + 600000).windows[0]!.usedPercent,
    5,
  );
  q.db.close();
});
test("an overlapping turn retried alone records its own usage", () => {
  const q = setup();
  const { lane, m } = profiles[0]!;
  q.add(job(0, "build"));
  q.add(job(1, "build"));
  const a = q.claim(lane, m, now)!;
  const b = q.claim(lane, m, now)!;
  assert.ok(
    q.retryExhausted(a, lane, { ...m, limited: true }, now, () => "archive"),
  );
  q.finish(b, lane, "held", "done", 1, m, m, now);
  const solo = profiles[1]!;
  assert.equal(q.claim(solo.lane, solo.m, now)?.id, a.id);
  q.finish(
    a,
    solo.lane,
    "held",
    "done",
    1,
    solo.m,
    { ...solo.m, windows: [{ ...solo.m.windows[0]!, usedPercent: 6 }] },
    now,
  );
  assert.equal(
    q.db.prepare("SELECT weekly FROM jobs WHERE id=?").get(a.id)!.weekly,
    4,
  );
  q.db.close();
});
test("a profile failure invalidates an outstanding successful probe", async () => {
  const q = setup();
  const { m } = profiles[0]!;
  for (const p of profiles.slice(1)) q.disable(p.lane);
  q.add(job(0, "build"));
  q.add(job(1, "build"));
  const gate = Promise.withResolvers<void>();
  let reads = 0,
    starts = 0;
  const { dispatch } = await import("../src/dispatch.ts");
  await assert.rejects(
    dispatch(q, {
      clock: () => now,
      deadline: now + 60000,
      limit: 2,
      stopped: () => false,
      imageReady: () => true,
      read: async () => {
        if (++reads === 2) {
          gate.resolve();
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
        return m;
      },
      execute: async () => {
        starts++;
        await gate.promise;
        throw Error("profile failed");
      },
    }),
    /Worker failed/,
  );
  assert.equal(reads, 2);
  assert.equal(starts, 1);
  q.db.close();
});
test("quota coverage comes before balancing profile load", () => {
  const q = setup();
  const { lane, m } = profiles[0]!;
  q.add(job(0, "build"));
  q.add(job(1, "build"));
  assert.ok(q.claim(lane, m, now));
  const other = profiles[1]!;
  const low = {
    lane: other.lane,
    m: { ...other.m, windows: [{ ...other.m.windows[0]!, usedPercent: 99 }] },
  };
  assert.equal(q.route([low, { lane, m }], now)?.lane, lane);
  q.db.close();
});
test("one account can dispatch twelve independent jobs before any completes", async () => {
  const q = setup();
  const { lane, m } = profiles[0]!;
  for (let i = 0; i < 12; i++)
    q.add({ ...job(0, "build"), id: "parallel-" + i, issue: i + 1 });
  for (const p of profiles.slice(1)) q.disable(p.lane);
  let peak = 0;
  const { dispatch } = await import("../src/dispatch.ts");
  await dispatch(q, {
    clock: () => now,
    deadline: now + 60000,
    limit: 20,
    stopped: () => false,
    imageReady: () => true,
    read: async (l) => profiles.find((p) => p.lane === l)!.m,
    execute: async (t, l) => {
      assert.equal(l, lane);
      await new Promise<void>((resolve) => setImmediate(resolve));
      peak = Math.max(
        peak,
        q.status().filter((r) => r.status === "running").length,
      );
      q.finish(t, l, "held", "done", 1, m, m, now);
      return t.id + " held";
    },
  });
  assert.equal(peak, 12);
  assert.equal(q.status().filter((r) => r.status === "held").length, 12);
  q.db.close();
});
test("overlap leaves a slot for independent maintenance and a blocked build cannot take it", () => {
  const q = setup();
  q.add(job(0, "audit"));
  q.route(profiles, now);
  q.add({ ...job(0, "build"), id: "overlap" });
  q.add(scan(1));
  assert.match(
    q.preview(now).find((x) => x.task.id === "overlap")!.wait!,
    /overlapping/,
  );
  assert.equal(q.route(profiles, now)?.task.id, scan(1).id);
  q.db.close();
});
test("weight apportions spare worker slots and quota, never a hard stop", () => {
  const q = setup();
  for (const weight of [0, -1, 1, 1.1, "0.5", null])
    assert.throws(() =>
      validateConfig(names[0]!, {
        ...projects[names[0]!],
        maintenanceWeight: weight,
      }),
    );
  projects[names[1]!] = validateConfig(names[1]!, {
    ...projects[names[1]!]!,
    maintenanceWeight: 0.4,
  });
  q.add(scan(0));
  q.add(scan(1));
  assert.equal(q.route(profiles, now)?.task.id, scan(1).id);
  q.add({ ...scan(1), id: "reserve-new" });
  assert.equal(q.route(profiles, now)?.task.id, scan(0).id);
  q.db.exec(
    "UPDATE jobs SET status='complete',weekly=CASE WHEN project='tactus' THEN 1 ELSE 25 END,ended=" +
      now +
      " WHERE status='running'",
  );
  q.add({ ...scan(0), id: "reserve-last" });
  assert.equal(q.preview(now)[0]!.task.id, "reserve-last");
  assert.equal(q.route(profiles, now)?.task.id, "reserve-last");
  assert.equal(q.route(profiles, now)?.task.id, "reserve-new");
  q.db.close();
});
