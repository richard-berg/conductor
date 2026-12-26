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
const profiles = lanes
  .slice(0, 4)
  .map((lane) => ({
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
    "all four slots admit independent " +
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
      assert.equal(q.preview(now)[0]?.wait, "Worker limit");
      assert.equal(q.route(profiles, now), undefined);
      q.db.close();
    },
  );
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
