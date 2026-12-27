import test from "node:test";
import assert from "node:assert/strict";
import { scenario } from "./scenario.ts";
import { Queue } from "../src/state.ts";
import { projects, lanes, type Task } from "../src/policy.ts";
import { enqueue, recordIntake } from "../src/intake.ts";
import { boardPriority } from "../src/projects.ts";
import { intakeOrder, priority } from "../src/ranking.ts";
import { snapshot } from "../src/dashboard.ts";
import { summary } from "../src/report.ts";
import { spec } from "../src/registry.ts";
import { dependencyGraph, observation } from "../src/issues.ts";
import { join } from "node:path";
const project = "tactus",
  repo = spec(project).repository;
function board(n: number, blockers: number[] = [], Priority = "P2") {
  return {
    Issue: n,
    Priority,
    Title: "Work " + n,
    Outside: "",
    Unlocks: 0,
    BlockedBy: blockers.length ? "blocked" : "",
    Dependencies: blockers.map((issue) => ({
      issue,
      repository: repo,
      title: "",
      closed: false,
    })),
  };
}
function job(n: number, changes: Partial<Task> = {}): Task {
  return {
    project,
    issue: n,
    id: "work-" + n,
    objective: "Perform the requested work",
    base: "a".repeat(40),
    work: "issue",
    boardDigest: "b".repeat(64),
    priority: 3,
    kind: "build",
    paths: [],
    ...changes,
  };
}
function profile(now: number) {
  const lane = lanes[0]!;
  return {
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
  };
}
function populate(q: Queue, now: number) {
  const { lane, m } = profile(now);
  q.connect(lane, m, now);
  recordIntake(q, project, [], now, [
    board(1),
    board(2, [1]),
    board(3, [1]),
    board(4, [2, 3]),
    board(5, [], "P0"),
    board(6),
    board(7),
    board(8),
  ]);
  q.add(job(6));
  q.add(job(1, { priority: 4 }));
  q.add(
    job(7, {
      kind: "review",
      id: "change-7-review",
      create: [],
      parent: "change-7",
      priority: 0,
      paths: ["doc.md"],
    }),
  );
  q.add(job(5, { priority: 1 }));
  q.add(job(8, { priority: 1 }));
  q.db.prepare("UPDATE history SET at=? WHERE phase='queued'").run(now);
}
test("diamond and P0 outrank finishing work in shadow, without changing claims", (t) => {
  const s = scenario(t);
  populate(s.q, s.now);
  const view = s.q.preview(s.now);
  assert.deepEqual(
    view
      .filter((x) => !x.wait)
      .sort((a, b) => a.proposed! - b.proposed!)
      .map((x) => x.task.issue),
    [5, 1, 7, 8, 6],
  );
  assert.match(
    view.find((x) => x.task.issue === 1)!.reason,
    /3 downstream.*2 immediate/,
  );
  assert.match(view.find((x) => x.task.issue === 5)!.reason, /P0/);
  assert.equal(view[0]!.task.issue, 7);
  assert.equal(s.q.route([profile(s.now)], s.now)?.task.issue, 7);
});
test("canary uses the same reasons, skips blocked work and ages independent requests across restart", (t) => {
  const s = scenario(t),
    db = join(s.root, "canary.sqlite");
  let q = new Queue(db, true);
  try {
    populate(q, s.now);
    q.db.exec("INSERT INTO controls VALUES ('blocked:work-1','image')");
    assert.equal(q.preview(s.now)[0]?.task.issue, 5);
    q.db
      .prepare("UPDATE history SET at=? WHERE job='work-6'")
      .run(s.now - 86400000);
    const before = q.preview(s.now);
    assert.deepEqual(
      before.map((x) => x.task.issue),
      [5, 6, 7, 8, 1],
    );
    assert.match(before[1]!.reason, /aged/i);
    assert.equal(before.at(-1)!.proposed, null);
    q.db.close();
    q = new Queue(db, true);
    assert.deepEqual(q.preview(s.now), before);
    const ready = new Set(["work-5", "work-6", "work-8"]);
    assert.equal(
      q.route([profile(s.now)], s.now, undefined, ready)?.task.issue,
      5,
    );
  } finally {
    q.db.close();
  }
});
test("missing metadata, cycles and outside dependencies never claim immediate readiness", () => {
  const item = (
    issue: number,
    parents: number[],
    outside = "",
    decision = "",
  ) => ({
    issue,
    title: "",
    decision,
    outside,
    dependencies: board(issue, parents).Dependencies,
  });
  const g = dependencyGraph(
    new Map([
      [
        project,
        {
          at: 1,
          items: [
            item(1, [2]),
            item(2, [1]),
            item(3, [1, 2]),
            item(4, [1], "Backlog"),
            item(5, [1], "", "incomplete dependencies"),
            item(6, [1, 1]),
            item(7, [11]),
          ],
        },
      ],
    ]),
  );
  assert.equal(g.descendants.get(repo + "#1")?.size, 5);
  assert.deepEqual([...(g.immediate.get(repo + "#1") ?? [])], [repo + "#6"]);
  assert.equal(g.immediate.has(repo + "#11"), false);
});

test("maintenance can take the spare compatible lane but cannot age into product work", () => {
  const q = new Queue(":memory:", true),
    cfg = projects[project]!;
  const now = Date.UTC(2026, 11, 26);
  const { lane, m } = profile(now);
  try {
    projects[project] = { ...cfg, maintenance: "report" };
    q.connect(lane, m, now);
    q.add({
      kind: "audit",
      id: "pinned-audit",
      project,
      objective: "Inspect the requested change",
      priority: 2,
      paths: [],
      base: "a".repeat(40),
      lane: lanes[1]!,
    });
    q.add({
      kind: "audit",
      id: "reserve-spare",
      planning: true,
      project,
      objective: "Evaluate a maintenance finding",
      priority: 0,
      paths: [],
      base: "a".repeat(40),
    });
    q.db
      .prepare("UPDATE history SET at=? WHERE job='reserve-spare'")
      .run(now - 3 * 86400000);
    q.add(job(6));
    assert.equal(q.preview(now)[0]?.task.issue, 6);
    q.db.exec("INSERT INTO controls VALUES ('blocked:work-6','image')");
    assert.match(q.preview(now)[0]!.reason, /Spare capacity/);
    const claim = () =>
      q.route([{ lane, m }], now, undefined, new Set<string>());
    projects[project] = { ...cfg, maintenance: "off" };
    assert.equal(claim(), undefined);
    projects[project] = { ...cfg, maintenance: "report" };
    assert.equal(claim()?.task.id, "reserve-spare");
  } finally {
    q.db.close();
    projects[project] = cfg;
  }
});
test("repair counters do not manufacture urgency, and stale board rank expires", (t) => {
  const s = scenario(t);
  populate(s.q, s.now);
  const q = s.q;
  q.add(job(9, { priority: 0 }));
  q.db.prepare("UPDATE history SET at=? WHERE job='work-9'").run(s.now);
  q.db.exec(
    "INSERT INTO deliveries(root,job,project,stage,branch,updated,attempt) VALUES('root-9','work-9','tactus','repairing','branch',1,1)",
  );
  const reason = (n: number) =>
    q.preview(s.now).find((x) => x.task.issue === n)!.reason;
  assert.match(reason(9), /first repair/);
  q.db.exec("UPDATE deliveries SET attempt=2");
  assert.doesNotMatch(reason(9), /first repair|Urgent/);
  s.advance(3600000);
  assert.doesNotMatch(reason(5), /P0/);
  assert.doesNotMatch(reason(1), /3 downstream/);
});
test("a paused high-impact project yields to an independent eligible job", () => {
  const q = new Queue(":memory:", true);
  try {
    const now = Date.UTC(2026, 11, 26);
    populate(q, now);
    q.db.prepare("INSERT INTO paused_projects VALUES(?)").run(project);
    q.add(job(11, { project: "honest-onions" }));
    const first = q.preview(now)[0]!;
    assert.equal(first.task.issue, 11);
    assert.equal(first.proposed, 1);
    assert.equal(q.route([profile(now)], now)?.task.issue, 11);
    assert.ok(
      String(
        q.db
          .prepare(
            "SELECT detail FROM events WHERE job='work-11' ORDER BY rowid DESC LIMIT 1",
          )
          .get()?.detail,
      ).includes(first.reason),
    );
  } finally {
    q.db.close();
  }
});

// Fixed one-worker simulation. The fixture supplies verification outcomes.
// Never infer a delivered objective just from the end of a model turn.
function compare(impact: boolean) {
  const q = new Queue(":memory:", impact),
    start = Date.UTC(2026, 11, 26);
  try {
    populate(q, start);
    const delivered = new Set<number>(),
      arrived = new Map([1, 5, 6, 7, 8].map((n) => [n, 0]));
    const waits = new Map<number, number>();
    const horizon = 6;
    let idle = 0;
    for (let tick = 0; tick < horizon;) {
      const now = start + tick * 60000;
      const claim = q.route([profile(now)], now);
      if (!claim) {
        idle++;
        tick++;
        continue;
      }
      const { task, lane, before } = claim,
        n = task.issue!;
      waits.set(n, tick - arrived.get(n)!);
      tick += n === 8 ? 4 : 1;
      if (tick > horizon) break;
      q.finish(
        task,
        lane,
        "complete",
        "fixture",
        1,
        before,
        before,
        start + tick * 60000,
      );
      delivered.add(n);
      if (n === 1 || n === 2 || n === 3) {
        const rows = [
          board(1),
          board(2, [1]),
          board(3, [1]),
          board(4, [2, 3]),
          board(5, [], "P0"),
          board(6),
          board(7),
          board(8),
        ];
        for (const row of rows) {
          for (const dep of row.Dependencies)
            dep.closed = delivered.has(dep.issue);
          if (row.Dependencies.every((d) => d.closed)) row.BlockedBy = "";
          if (!row.BlockedBy && !arrived.has(row.Issue)) {
            arrived.set(row.Issue, tick);
            q.add(job(row.Issue, { priority: 1 }));
            q.db
              .prepare("UPDATE history SET at=? WHERE job=? AND phase='queued'")
              .run(start + tick * 60000, "work-" + row.Issue);
          }
        }
        recordIntake(
          q,
          project,
          [],
          start + tick * 60000,
          rows.filter((row) => !delivered.has(row.Issue)),
        );
      }
    }
    const durations = [...arrived].map(
      ([n, at]) => waits.get(n) ?? horizon - at,
    );
    return {
      completed: delivered.size,
      waitMinutes: durations.reduce((a, b) => a + b, 0),
      admitted: arrived.size,
      idleMinutes: idle,
      waitingEntireWindow: durations.filter((n) => n === horizon).length,
    };
  } finally {
    q.db.close();
  }
}
test("fixed verified objectives compare completions, wait, idle capacity and starvation", (t) => {
  const before = compare(false),
    after = compare(true);
  t.diagnostic(JSON.stringify({ before, after }));
  assert.deepEqual(before, compare(false));
  assert.deepEqual(after, compare(true));
  assert.deepEqual(before, {
    completed: 3,
    waitMinutes: 15,
    admitted: 5,
    idleMinutes: 0,
    waitingEntireWindow: 2,
  });
  assert.deepEqual(after, {
    completed: 5,
    waitMinutes: 18,
    admitted: 8,
    idleMinutes: 0,
    waitingEntireWindow: 1,
  });
  assert.ok(after.waitingEntireWindow < before.waitingEntireWindow);
});

test("a newly blocked P0 loses its proposed slot without blocking independent work", () => {
  const now = Date.UTC(2026, 11, 26);
  for (const trial of [true, false]) {
    const q = new Queue(":memory:", trial);
    try {
      const { lane, m } = profile(now);
      q.connect(lane, m, now);
      recordIntake(q, project, [], now, [
        board(1, [99], "P0"),
        board(2, [1]),
        board(3, [1]),
        board(4, [1]),
        board(5),
      ]);
      q.add(job(1, { priority: 1 }));
      q.add(job(5));
      const view = q.preview(now);
      assert.equal(view.find((x) => x.task.issue === 1)?.proposed, null);
      assert.equal(view.find((x) => x.task.issue === 5)?.proposed, 1);
      if (trial) assert.equal(q.route([{ lane, m }], now)?.task.issue, 5);
    } finally {
      q.db.close();
    }
  }
});

test("a queued issue yields intake to its Ready prerequisite on a newer base", (t) => {
  const { q, now } = scenario(t);
  t.mock.method(Date, "now", () => now);
  q.setImpactScheduling(true);
  const dependent = job(1, { priority: 1 });
  const prerequisite = job(2, { base: "c".repeat(40) });
  recordIntake(q, project, [], now, [board(1)]);
  assert.ok(enqueue(q, dependent));

  // Intake enqueues before saving this pass's observations.
  const rows = [board(1, [2], "P0"), board(2)];
  const current = observation(rows, [], now);
  assert.ok(enqueue(q, prerequisite, current));
  assert.equal(
    enqueue(q, { ...prerequisite, id: "duplicate" }, current),
    false,
  );
  recordIntake(q, project, [], now, rows);
  const reading = profile(now);
  q.connect(reading.lane, reading.m, now);
  assert.equal(q.route([reading], now)?.task.id, prerequisite.id);

  // Even if the dependency clears early, execution still checks overlap.
  recordIntake(q, project, [], now, [board(1), board(2)]);
  assert.match(q.preview(now)[0]!.wait!, /overlapping work/);
  assert.equal(q.route([reading], now), undefined);
});

test("both queued dependents yield to the Ready prerequisite at the end of a chain", (t) => {
  const { q, now } = scenario(t);
  t.mock.method(Date, "now", () => now);
  q.setImpactScheduling(true);
  const rows = [board(1, [2]), board(2, [3]), board(3)];
  assert.ok(enqueue(q, job(1)));
  assert.ok(enqueue(q, job(2)));
  const next = job(3, { base: "c".repeat(40) });
  assert.ok(enqueue(q, next, observation(rows, [], now)));
  recordIntake(q, project, [], now, rows);
  const reading = profile(now);
  q.connect(reading.lane, reading.m, now);
  assert.equal(q.route([reading], now)?.task.id, next.id);
});

test("obsolete and blocked queued assignments yield to unrelated Ready work without becoming dispatchable", (t) => {
  const now = Date.UTC(2026, 11, 26);
  t.mock.method(Date, "now", () => now);
  const foreign = board(1, [99]);
  foreign.Dependencies[0]!.repository = spec("honest-onions").repository;
  for (const { name, rows, historical } of [
    { name: "omitted after closure", rows: [] },
    { name: "outside Ready", rows: [{ ...board(1), Outside: "Backlog" }] },
    { name: "unrelated blocker", rows: [board(1, [99])] },
    { name: "foreign blocker", rows: [foreign] },
    { name: "incomplete", rows: [{ ...board(1), BlockedBy: "incomplete" }] },
    ...["OPEN", "CLOSED"].map((state) => ({
      name: "historical " + state,
      rows: [],
      historical: [{ number: 1, title: "Old assignment", state }],
    })),
  ]) {
    const q = new Queue(":memory:", true);
    try {
      const old = job(1, { priority: 1 });
      const next = job(2, { base: "c".repeat(40) });
      recordIntake(q, project, [], now, [board(1)]);
      assert.ok(enqueue(q, old));
      const observed = [...rows, board(2)];
      if (!historical)
        assert.ok(enqueue(q, next, observation(observed, [], now)), name);
      recordIntake(q, project, [], now, observed, historical);
      if (historical) assert.ok(enqueue(q, next), name);
      assert.equal(
        enqueue(q, { ...old, id: "duplicate", base: next.base }),
        false,
        name,
      );
      const reading = profile(now);
      q.connect(reading.lane, reading.m, now);
      assert.equal(
        q.preview(now).find((r) => r.task.id === old.id)?.proposed,
        null,
        name,
      );
      assert.equal(q.route([reading], now)?.task.id, next.id, name);
    } finally {
      q.db.close();
    }
  }
});

test("only fresh full observations can release queued issue reservations", (t) => {
  const s = scenario(t);
  const { q, now } = s;
  t.mock.method(Date, "now", () => s.now);
  const prerequisite = job(2, { base: "c".repeat(40) });
  assert.ok(enqueue(q, job(1)));
  const rows = [board(1, [2]), board(2)];
  recordIntake(q, project, [], now, rows);
  assert.equal(enqueue(q, prerequisite), false);
  q.setImpactScheduling(true);
  const current = observation(rows, [], now);
  const cleared = board(1, [2]);
  cleared.Dependencies[0]!.closed = true;
  cleared.BlockedBy = "";
  for (const scan of [
    { ...current, fullBoard: false },
    { ...current, error: "unable to confirm board" },
    { ...current, at: now + 1 },
    observation([cleared, board(2)], [], now),
  ])
    assert.equal(enqueue(q, prerequisite, scan), false);
  s.advance(3600000);
  assert.equal(enqueue(q, prerequisite, current), false);
  assert.equal(enqueue(q, prerequisite), false);
  recordIntake(q, project, [], s.now, rows);
  q.db.exec(
    "UPDATE controls SET value=json_set(value,'$.next',0) WHERE name='intake:tactus'",
  );
  assert.equal(enqueue(q, prerequisite), false);
  assert.ok(enqueue(q, prerequisite, observation(rows, [], s.now)));
});

test("active work and queued reviewers keep reservations even when absent from the board", (t) => {
  const { q, now } = scenario(t);
  t.mock.method(Date, "now", () => now);
  q.setImpactScheduling(true);
  const prerequisite = job(2, { base: "c".repeat(40) });
  assert.ok(enqueue(q, job(1)));
  recordIntake(q, project, [], now, [board(2)]);
  const status = q.db.prepare("UPDATE jobs SET status=? WHERE id='work-1'");
  for (const phase of ["running", "verifying", "review", "waiting"]) {
    status.run(phase);
    assert.equal(enqueue(q, prerequisite), false);
  }
  status.run("queued");
  q.add(job(3));
  q.db.exec("UPDATE jobs SET status='running' WHERE id='work-3'");
  assert.equal(enqueue(q, prerequisite), false);
  q.db.exec("UPDATE jobs SET status='complete' WHERE id='work-3'");
  q.add(
    job(3, {
      id: "work-3-review",
      kind: "review",
      parent: "work-3",
      paths: ["doc.md"],
      create: [],
    }),
  );
  assert.equal(enqueue(q, prerequisite), false);
  q.db.exec("UPDATE jobs SET status='complete' WHERE id='work-3-review'");
  assert.ok(enqueue(q, prerequisite));
});

test("a stale departure from Ready cannot strand a reverified review or clear dependencies", async (t) => {
  const s = scenario(t);
  const { q } = s;
  q.setImpactScheduling(true);
  const build = job(1, { paths: ["doc.md"], create: [] });
  assert.ok(enqueue(q, build));
  recordIntake(q, project, [], s.now, [
    { ...board(1), Outside: "Backlog" },
    { ...board(2, [1]), Outside: "Backlog" },
    { ...board(3), BlockedBy: "incomplete" },
  ]);
  const { lane, m } = profile(s.now);
  q.connect(lane, m, s.now);
  assert.equal(q.preview(s.now)[0]?.proposed, null);
  assert.equal(q.route([{ lane, m }], s.now), undefined);

  q.db.prepare("UPDATE jobs SET status='held' WHERE id=?").run(build.id);
  s.advance(3600000);
  // Simulate successful live checks after Ready is restored, without intake.
  await q.reverify(build.id, async () => {});
  q.add(job(2));
  q.add(job(3));
  const reading = profile(s.now);
  q.connect(reading.lane, reading.m, s.now);
  const view = q.preview(s.now);
  assert.equal(view[0]?.task.id, build.id + "-review");
  assert.deepEqual(
    view.map((row) => row.proposed),
    [1, null, null],
  );
  assert.equal(q.route([reading], s.now)?.task.id, build.id + "-review");
});

test("expired impact loses its tie and never clears a known dependency", (t) => {
  const s = scenario(t);
  const { q } = s;
  recordIntake(q, project, [], s.now, [
    board(6),
    board(1),
    board(2, [1]),
    board(3, [1]),
    board(4, [2, 3]),
    board(5, [99], "P0"),
  ]);
  q.add(job(6));
  q.add(job(1));
  q.add(job(5, { priority: 1 }));
  q.db.prepare("UPDATE history SET at=?").run(s.now);
  s.advance(3600000);
  const { lane, m } = profile(s.now);
  q.connect(lane, m, s.now);
  assert.equal(q.preview(s.now).find((r) => r.proposed === 1)?.task.issue, 6);
  q.setImpactScheduling(true);
  assert.equal(
    q.preview(s.now).find((r) => r.task.issue === 5)?.proposed,
    null,
  );
  assert.equal(q.claim(lane, m, s.now)?.issue, 6);
});

test("a generated repeat repair yields to product work and exact and review-only claims stay scoped", (t) => {
  const { q, now } = scenario(t);
  q.setImpactScheduling(true);
  const { lane, m } = profile(now);
  q.connect(lane, m, now);
  q.add(job(9, { priority: 0 }));
  q.db.exec(
    "INSERT INTO deliveries(root,job,project,stage,branch,updated,attempt) VALUES('root-9','work-9','tactus','repairing','branch',1,2)",
  );
  q.add(job(6));
  q.db.prepare("UPDATE history SET at=?").run(now);
  assert.equal(q.preview(now)[0]?.task.issue, 6);
  for (const n of [1, 5]) {
    const task = job(n, { paths: ["doc.md"], create: [] });
    q.add(task);
    q.recordLocal(task, "Verified fixture");
  }
  recordIntake(q, project, [], now, [
    board(1),
    board(5, [], "P0"),
    board(6),
    board(9),
  ]);
  const readings = [{ lane, m }];
  assert.equal(q.route(readings, now, "work-5"), undefined);
  assert.equal(q.route(readings, now, new Set(["work-6"])), undefined);
  assert.equal(
    q.route(readings, now, new Set(["work-1-review", "work-5-review"]))?.task
      .id,
    "work-5-review",
  );
});

test("the rollout survives restart and dispatch claims the dashboard's eligible first choice", async (t) => {
  const s = scenario(t);
  populate(s.q, s.now);
  const view = () =>
    snapshot(s.q, s.now, 60, {
      paused: false,
      delivery: true,
      release: "trial",
    }).upNext;
  const admin = new Queue(join(s.root, "queue.sqlite"));
  try {
    assert.equal(view()[0]?.job, "change-7-review");
    admin.setImpactScheduling(true);
    assert.equal(view()[0]?.job, "work-5");
    s.q.db.exec("INSERT INTO controls VALUES ('blocked:work-5','image')");
    const before = view();
    assert.equal(before[0]?.job, "work-1");
    assert.equal(before[0]?.scheduling, "Rank 1 · 3 downstream · 2 immediate");
    s.restart();
    assert.deepEqual(view(), before);
    s.reply("work-1", "complete");
    await s.workers(1, (task) => task.issue !== 5);
    assert.equal(
      s.q.db
        .prepare(
          "SELECT detail FROM events WHERE job='work-1' AND detail LIKE 'claimed %'",
        )
        .get()?.detail,
      "claimed premium-1 · 3 downstream · 2 immediate",
    );
    admin.setImpactScheduling(false);
    assert.equal(view()[0]?.job, "change-7-review");
  } finally {
    admin.db.close();
  }
});

test("intake ranks the current graph before the cap and preserves only uninterrupted Ready waits", (t) => {
  const s = scenario(t);
  const boardRows = [
    board(6, [], "P1"),
    board(8),
    board(1, [], "P3"),
    board(2, [1]),
    board(3, [1]),
    board(4, [2, 3]),
    board(5, [], "P0"),
    board(9, [99], "P0"),
    { ...board(10, [], "P0"), Outside: "Backlog" },
  ];
  const ids = () =>
    intakeOrder(s.q, project, boardRows, s.now).map((r) => r.Issue);
  assert.deepEqual(ids(), [6, 8, 1, 5]);
  s.q.setImpactScheduling(true);
  assert.deepEqual(ids(), [5, 1, 6, 8]);
  recordIntake(s.q, project, [], s.now, [board(8)]);
  s.advance(86400000);
  recordIntake(
    s.q,
    project,
    [{ issue: 8, decision: "already tracked or project busy" }],
    s.now,
    boardRows,
  );
  s.restart();
  assert.deepEqual(ids(), [5, 8, 1, 6]);
  recordIntake(s.q, project, [], s.now, [board(8, [99])]);
  assert.deepEqual(ids(), [5, 1, 6, 8]);
  assert.equal(s.q.status().length, 0);
});

test("routine intake and dispatch break equal board priority ties by downstream count", (t) => {
  const { q, now } = scenario(t);
  q.setImpactScheduling(true);
  const { lane, m } = profile(now);
  q.connect(lane, m, now);
  // One immediate unlock each, but only #3 also has a transitive dependent.
  const rows = [
    board(6, [], "P1"),
    { ...board(1, [], "P3"), Unlocks: 1 },
    { ...board(3, [], "P3"), Unlocks: 1 },
    board(2, [1]),
    board(4, [3]),
    board(5, [4]),
  ];
  const order = intakeOrder(q, project, rows, now).map((row) => row.Issue);
  assert.deepEqual(order, [6, 3, 1]);
  recordIntake(q, project, [], now, rows);
  for (const row of rows.filter((r) => !r.BlockedBy))
    q.add(job(row.Issue, { priority: boardPriority(row) }));
  q.db.prepare("UPDATE history SET at=? WHERE phase='queued'").run(now);
  assert.deepEqual(
    q.preview(now).map((r) => r.task.issue),
    order,
  );
  const ready = new Set(["work-1", "work-3"]);
  assert.equal(q.route([{ lane, m }], now, undefined, ready)?.task.issue, 3);
});

test("new P0 arrivals cannot keep passing an aged eligible issue at intake or dispatch", (t) => {
  const s = scenario(t);
  const { q } = s;
  q.setImpactScheduling(true);
  const waiting = board(1, [], "P3");
  const first = board(2, [], "P0");
  const later = board(3, [], "P0");
  recordIntake(q, project, [], s.now, [waiting]);
  s.advance(86400000);
  recordIntake(q, project, [], s.now, [first, waiting]);
  s.advance(60000);
  const rows = [later, waiting, first];
  const order = intakeOrder(q, project, rows, s.now).map((r) => r.Issue);
  assert.deepEqual(order, [2, 1, 3]);

  recordIntake(q, project, [], s.now, rows);
  const { lane, m } = profile(s.now);
  q.connect(lane, m, s.now);
  const queued = q.db.prepare(
    "UPDATE history SET at=? WHERE job=? AND phase='queued'",
  );
  for (const [row, wait] of [
    [later, 0],
    [first, 60000],
    [waiting, 86460000],
  ] as const) {
    const task = job(row.Issue, { priority: boardPriority(row) });
    q.add(task);
    queued.run(s.now - wait, task.id);
  }
  assert.deepEqual(
    q.preview(s.now).map((r) => r.task.issue),
    order,
  );
  const claim = q.route([{ lane, m }], s.now)!;
  assert.equal(claim.task.issue, 2);
  q.finish(claim.task, lane, "complete", "fixture", 1, m, m, s.now);
  assert.equal(q.route([{ lane, m }], s.now)?.task.issue, 1);
});

test("equal impact prefers more immediate unlocks across repositories and flags cycles for investigation", (t) => {
  const { q, now } = scenario(t);
  q.setImpactScheduling(true);
  const { lane, m } = profile(now);
  q.connect(lane, m, now);
  const rows = [
    board(1),
    board(2, [1]),
    board(3, [2]),
    board(4, [3]),
    board(5),
    board(6, [5]),
    board(7, [5]),
    board(8, [9]),
    board(9, [8]),
  ];
  recordIntake(q, project, [], now, rows);
  recordIntake(q, "honest-onions", [], now, [board(6, [5])]);
  q.add(job(1));
  q.add(job(5));
  q.db.prepare("UPDATE history SET at=?").run(now);
  assert.deepEqual(
    intakeOrder(q, project, rows, now).map((r) => r.Issue),
    [5, 1],
  );
  const view = snapshot(q, now, 60, {
    paused: false,
    delivery: true,
    release: "trial",
  });
  const cycle = view.issues.find(
    (r) => r.project === project && r.issue === 8,
  )!;
  assert.equal(cycle.manual, true);
  assert.match(cycle.reason, /cycle/);
  assert.match(view.upNext[0]!.scheduling!, /3 downstream.*3 immediate/);
  assert.equal(q.route([{ lane, m }], now)?.task.issue, 5);
});

test("a confirmed incident precedes urgency but a name alone cannot authorize recovery", (t) => {
  const signals = {
    incident: false,
    urgent: true,
    maintenance: false,
    age: 0,
    downstream: 0,
    immediate: 0,
    finishing: false,
  };
  assert.ok(
    priority({ ...signals, urgent: false, incident: true }).tier <
      priority(signals).tier,
  );
  const { q, now } = scenario(t);
  q.setImpactScheduling(true);
  populate(q, now);
  q.add({
    kind: "build",
    id: "main-fix-unconfirmed",
    project,
    base: "a".repeat(40),
    work: "goal",
    priority: -1,
    paths: [],
    objective: "Check incident",
  });
  const item = q
    .preview(now)
    .find((r) => r.task.id === "main-fix-unconfirmed")!;
  assert.equal(item.proposed, null);
  assert.match(item.wait!, /authority/);
  assert.equal(q.route([profile(now)], now)?.task.issue, 5);
});

// Five minutes with a one-minute project pause. Only the fixture's explicit
// merged outcomes count in the portfolio report. A completed investigation
// (#1) and unfinished long build (#8) have no delivery evidence.
function mixedWindow(enabled: boolean) {
  const q = new Queue(":memory:");
  const start = Date.UTC(2026, 11, 26);
  try {
    q.setImpactScheduling(enabled);
    const { lane, m } = profile(start);
    q.connect(lane, m, start);
    recordIntake(q, project, [], start, [
      board(1),
      board(2, [1]),
      board(3, [1]),
      board(4, [2, 3]),
      board(5, [], "P0"),
      board(6),
      board(7),
      board(8),
    ]);
    const review = job(7, { paths: ["doc.md"], create: [] });
    q.add(review);
    q.recordLocal(review, "Verified fixture");
    q.db.exec(
      "INSERT INTO deliveries(root,project,job,stage,branch,pr,updated) VALUES('work-7','tactus','work-7','review','topic',7,1)",
    );
    for (const n of [5, 8, 6, 1])
      q.add(job(n, { priority: n === 1 ? 4 : n === 6 ? 3 : 1 }));
    q.db
      .prepare(
        "UPDATE history SET at=?-CASE WHEN job='work-6' THEN 86400000 ELSE 0 END",
      )
      .run(start);
    q.db.prepare("INSERT INTO paused_projects VALUES(?)").run(project);
    const waits = new Map([1, 5, 6, 7, 8].map((n) => [n, 5]));
    const order: number[] = [];
    let idle = 0;
    for (let minute = 0; minute < 5;) {
      if (minute === 1) q.db.exec("DELETE FROM paused_projects");
      const now = start + minute * 60000;
      const claim = q.route([profile(now)], now);
      if (!claim) {
        idle++;
        minute++;
        continue;
      }
      const { task, lane, before } = claim;
      const n = task.issue!;
      order.push(n);
      waits.set(n, minute);
      minute += n === 8 ? 3 : 1;
      if (minute > 5) break;
      const end = start + minute * 60000;
      q.finish(
        task,
        lane,
        task.kind === "review" ? "ready" : "complete",
        "Fixture",
        1,
        before,
        before,
        end,
      );
      if (n === 7)
        q.db
          .prepare(
            "UPDATE deliveries SET stage='merged',updated=? WHERE root='work-7'",
          )
          .run(end);
      if (n === 5 || n === 6)
        q.db
          .prepare(
            "INSERT INTO deliveries(root,project,job,stage,branch,pr,updated) VALUES(?,?,?,'merged',?,?,?)",
          )
          .run(task.id, project, task.id, task.id, n, end);
    }
    return {
      order,
      completed: summary(q, start + 300000, start).boardIssues,
      waitMinutes: [...waits.values()].reduce((a, b) => a + b, 0),
      idleMinutes: idle,
      waitingEntireWindow: [...waits.values()].filter((n) => n === 5).length,
    };
  } finally {
    q.db.close();
  }
}
test("compare merged objectives and open waits with a nearly complete PR, a pause and an aged assignment", (t) => {
  const before = mixedWindow(false),
    after = mixedWindow(true);
  t.diagnostic(JSON.stringify({ before, after }));
  assert.deepEqual(before, {
    order: [7, 5, 8],
    completed: 2,
    waitMinutes: 16,
    idleMinutes: 1,
    waitingEntireWindow: 2,
  });
  assert.deepEqual(after, {
    order: [5, 6, 1, 7],
    completed: 3,
    waitMinutes: 15,
    idleMinutes: 1,
    waitingEntireWindow: 1,
  });
});
