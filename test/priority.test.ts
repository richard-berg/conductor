import test from "node:test";
import assert from "node:assert/strict";
import { scenario } from "./scenario.ts";
import { Queue } from "../src/state.ts";
import { projects, lanes, type Task } from "../src/policy.ts";
import { enqueue, recordIntake } from "../src/intake.ts";
import { boardPriority } from "../src/projects.ts";
import { jobLimit } from "../src/risk.ts";
import { intakeOrder, priority } from "../src/ranking.ts";
import { snapshot } from "../src/dashboard.ts";
import { objectiveReport } from "../src/objective-report.ts";
import { recordOutcome } from "../src/outcomes.ts";
import { backlog, nextReserve, queueTarget } from "../src/reserve.ts";
import { dispatch } from "../src/dispatch.ts";
import { inboxReader } from "../src/inbox.ts";
import { spec } from "../src/registry.ts";
import { dependencyGraph, observation } from "../src/issues.ts";
import { join } from "node:path";
import { registerHooks } from "node:module";
import { observe } from "../src/main-health.ts";
import { targetFor } from "../src/watch-main.ts";
import {
  coordinate,
  recoveryRoot,
  type Authority,
} from "../src/main-repair.ts";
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

// Fixed one-worker simulation. Supply explicit candidate confirmations and
// use the journal to measure completion, including the pre-existing review.
function compare(
  impact: boolean,
  clock: { now: number },
  restartPath?: string,
) {
  const start = Date.UTC(2026, 11, 26);
  clock.now = start;
  let q = new Queue(restartPath ?? ":memory:", impact);
  try {
    q.add(job(7, { id: "change-7", paths: ["doc.md"], create: [] }));
    q.db.exec("UPDATE jobs SET status='review' WHERE id='change-7'");
    populate(q, start);
    const delivered = new Set<number>(),
      arrived = new Map([1, 5, 6, 7, 8].map((n) => [n, 0]));
    const waits = new Map<number, number>();
    const horizon = 6;
    let idle = 0;
    for (let tick = 0; tick < horizon;) {
      const now = start + tick * 60000;
      clock.now = now;
      if (restartPath && tick === 2) {
        q.db.close();
        q = new Queue(restartPath, impact);
      }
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
      clock.now = start + tick * 60000 - 1;
      q.finish(
        task,
        lane,
        task.kind === "review" ? "ready" : "complete",
        "fixture",
        1,
        before,
        before,
        clock.now,
      );
      const root = task.parent ?? task.id;
      const candidate = String(n).repeat(64);
      recordOutcome(q.db, root, {
        kind: "evidence",
        code: "candidate",
        candidate,
      });
      recordOutcome(q.db, root, {
        kind: "objective",
        code: "verified",
        candidate,
        link: "fixture-" + root,
      });
      delivered.add(n);
      clock.now++;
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
    const replay = objectiveReport(
      q.db,
      { from: start, until: start + horizon * 60000 },
      project,
    ).projects[0]!.outcomes!;
    assert.equal(
      replay.invalidStreams + replay.unknownStreams + replay.totals.unknown,
      0,
    );
    assert.equal(replay.totals.completedObjectives, delivered.size);
    assert.equal(
      replay.totals.causeMs.queue,
      durations.reduce((a, b) => a + b, 0) * 60000,
    );
    return {
      completed: replay.totals.completedObjectives,
      waitMinutes: replay.totals.causeMs.queue! / 60000,
      admitted: arrived.size,
      idleMinutes: idle,
      waitingEntireWindow: durations.filter((n) => n === horizon).length,
    };
  } finally {
    q.db.close();
  }
}
test("fixed verified objectives compare completions, wait, idle capacity and starvation", (t) => {
  const s = scenario(t);
  const clock = { now: 0 };
  t.mock.method(Date, "now", () => clock.now);
  const before = compare(false, clock),
    after = compare(true, clock);
  t.diagnostic(JSON.stringify({ before, after }));
  assert.deepEqual(
    before,
    compare(false, clock, join(s.root, "diamond-before.sqlite")),
  );
  assert.deepEqual(
    after,
    compare(true, clock, join(s.root, "diamond-after.sqlite")),
  );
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

test("a dependency-blocked review and its parent yield intake without releasing active work", (t) => {
  const { q, now } = scenario(t);
  t.mock.method(Date, "now", () => now);
  const build = job(1, { paths: ["doc.md"], create: [] });
  const next = job(2, { base: "c".repeat(40) });
  assert.ok(enqueue(q, build));
  q.recordLocal(build, "Verified fixture");
  const rows = [board(1, [2]), board(2)];
  const current = observation(rows, [], now);
  assert.equal(enqueue(q, next, current), false);
  q.setImpactScheduling(true);
  for (const scan of [
    observation([board(2)], [], now),
    observation([board(1), board(2)], [], now),
    { ...current, fullBoard: false },
    { ...current, error: "unable to confirm board" },
    { ...current, at: now - 3600000 },
  ])
    assert.equal(enqueue(q, next, scan), false);
  const status = q.db.prepare(
    "UPDATE jobs SET status=? WHERE id='work-1-review'",
  );
  for (const phase of ["running", "verifying", "waiting"]) {
    status.run(phase);
    assert.equal(enqueue(q, next, current), false);
  }
  status.run("queued");
  assert.ok(enqueue(q, next, current));
  recordIntake(q, project, [], now, rows);
  const reading = profile(now);
  q.connect(reading.lane, reading.m, now);
  assert.equal(
    q.preview(now).find((r) => r.task.kind === "review")?.proposed,
    null,
  );
  assert.equal(q.route([reading], now, "work-1-review"), undefined);
  assert.equal(q.route([reading], now)?.task.id, next.id);
  assert.equal(q.status().find((r) => r.id === build.id)?.status, "review");
  assert.equal(
    q.status().find((r) => r.id === "work-1-review")?.status,
    "queued",
  );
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

test("expired unlock promotions lose both the routine rank and the persisted SQL tie breaker", (t) => {
  const s = scenario(t);
  const first = board(6);
  const promoted = { ...board(1), Unlocks: 1 };
  const rows = [first, promoted, board(2, [1])];
  assert.ok(boardPriority(promoted) < boardPriority(first));
  recordIntake(s.q, project, [], s.now, rows);
  for (const row of [first, promoted])
    assert.ok(enqueue(s.q, job(row.Issue, { priority: boardPriority(row) })));
  s.q.db.prepare("UPDATE history SET at=? WHERE phase='queued'").run(s.now);
  const initial = profile(s.now);
  s.q.connect(initial.lane, initial.m, s.now);
  assert.equal(s.q.preview(s.now).find((r) => r.proposed === 1)?.task.issue, 1);
  s.advance(3600000);
  s.restart();
  const reading = profile(s.now);
  s.q.connect(reading.lane, reading.m, s.now);
  const shadow = s.q.preview(s.now);
  assert.equal(shadow[0]?.task.issue, 1);
  assert.equal(shadow.find((r) => r.proposed === 1)?.task.issue, 6);
  s.q.setImpactScheduling(true);
  assert.equal(s.q.preview(s.now)[0]?.task.issue, 6);
  assert.equal(s.q.route([reading], s.now)?.task.issue, 6);
  assert.equal(
    s.q.db.prepare("SELECT priority FROM jobs WHERE id='work-1'").get()
      ?.priority,
    boardPriority(promoted),
  );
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

test("late dispatch ranks only this cycle's reviews and retains baseline order when off", async () => {
  for (const enabled of [false, true]) {
    const q = new Queue(":memory:");
    try {
      let now = Date.UTC(2026, 11, 26);
      const { lane, m } = profile(now);
      q.connect(lane, m, now);
      q.setImpactScheduling(enabled);
      for (const n of [1, 2]) q.add(job(n, { paths: ["doc.md"], create: [] }));
      const both = Promise.withResolvers<void>();
      const started: string[] = [];
      await dispatch(q, {
        limit: 4,
        stopped: () => false,
        deadline: now + 500,
        reviewDeadline: now + 2000,
        clock: () => now,
        read: async () => profile(now).m,
        imageReady: () => true,
        execute: async (task, lane, before) => {
          started.push(task.id);
          if (task.kind === "build") {
            if (task.issue === 2) {
              now += 1000;
              recordIntake(q, project, [], now, [
                board(1),
                board(2, [], "P0"),
                board(3, [], "P0"),
              ]);
              q.add(job(3, { priority: 0 }));
              both.resolve();
            }
            await both.promise;
          }
          q.finish(
            task,
            lane,
            task.kind === "build" ? "review" : "ready",
            "Fixture",
            1,
            before,
            before,
            now,
          );
          return task.id;
        },
      });
      assert.deepEqual(started, [
        "work-1",
        "work-2",
        ...(enabled
          ? ["work-2-review", "work-1-review"]
          : ["work-1-review", "work-2-review"]),
      ]);
      assert.equal(q.status().find((r) => r.id === "work-3")?.status, "queued");
    } finally {
      q.db.close();
    }
  }
});

test("a paused or superseded scope review cannot reserve the next worker", (t) => {
  const { q, now } = scenario(t);
  q.setImpactScheduling(true);
  const { lane, m } = profile(now);
  q.connect(lane, m, now);
  q.add(job(1));
  q.db.exec(`UPDATE jobs SET status='held';
    INSERT INTO deliveries(root,job,project,stage,branch,digest,updated)
    VALUES('original','work-1','tactus','scope','branch','patch',1);
    INSERT INTO controls VALUES('scope-audit','{"job":"work-1","digest":"patch","file":"doc.md"}')`);
  q.add({
    kind: "audit",
    id: "scope-audit",
    planning: true,
    priority: 0,
    project,
    objective: "Check extension",
    paths: [],
    base: job(1).base,
  });
  q.add(job(6));
  assert.equal(q.preview(now)[0]?.task.id, "scope-audit");
  q.db.exec("INSERT INTO controls VALUES('freeze:original','yes')");
  assert.equal(q.preview(now)[0]?.task.id, "work-6");
  assert.equal(q.route([{ lane, m }], now, "scope-audit"), undefined);
  q.db.exec(
    "DELETE FROM controls WHERE name='freeze:original'; UPDATE deliveries SET digest='new'",
  );
  assert.equal(q.claim(lane, m, now)?.id, "work-6");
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

test("a downgraded P0 loses its old priority at the next claim without changing its assignment", (t) => {
  const { q, now } = scenario(t);
  q.setImpactScheduling(true);
  const { lane, m } = profile(now);
  q.connect(lane, m, now);
  q.add(job(1, { priority: 1 }));
  q.add(job(2, { priority: 2 }));
  recordIntake(q, project, [], now, [board(1, [], "P0"), board(2, [], "P1")]);
  assert.equal(q.preview(now)[0]?.task.issue, 1);
  const rows = [board(1, [], "P3"), board(2, [], "P1")];
  recordIntake(q, project, [], now, rows);
  assert.equal(intakeOrder(q, project, rows, now)[0]?.Issue, 2);
  assert.equal(q.claim(lane, m, now)?.issue, 2);
  assert.equal(
    q.db.prepare("SELECT priority FROM jobs WHERE id='work-1'").get()?.priority,
    1,
  );
});

test("an opt-in board cannot exceed capacity even after a queued prerequisite clears", (t) => {
  const { q, now } = scenario(t);
  t.mock.method(Date, "now", () => now);
  q.setImpactScheduling(true);
  const { lane, m } = profile(now);
  q.connect(lane, m, now);
  const rows = Array.from({ length: jobLimit }, (_, i) => board(i + 1));
  for (const r of rows) assert.ok(enqueue(q, job(r.Issue)));
  const independent = job(jobLimit + 1);
  assert.equal(enqueue(q, independent), false);
  const current = [
    board(1, [99], "P0"),
    ...rows.slice(1),
    board(independent.issue!),
  ];
  recordIntake(q, project, [], now, current);
  assert.ok(enqueue(q, independent));
  for (let i = 0; i < jobLimit; i++) assert.ok(q.claim(lane, m, now));
  recordIntake(q, project, [], now, [...rows, board(independent.issue!)]);
  assert.equal(q.preview(now)[0]?.proposed, null);
  assert.equal(q.claim(lane, m, now), undefined);
});

test("a bound maintenance finding stays behind approved work even when aged and marked P0", (t) => {
  const { q, now } = scenario(t);
  const prior = projects[project]!;
  projects[project] = { ...prior, maintenance: "automatic" };
  t.after(() => {
    projects[project] = prior;
  });
  q.setImpactScheduling(true);
  const { lane, m } = profile(now);
  q.connect(lane, m, now);
  const finding = "finding-" + "f".repeat(30);
  q.db
    .prepare("INSERT INTO proposals VALUES(?,?,?,?,'assigned',?)")
    .run(finding, project, job(1).base, JSON.stringify({ issue: 1 }), now);
  q.add(job(1, { work: "maintenance", finding, priority: 0 }));
  q.add(job(5));
  q.db
    .prepare("UPDATE history SET at=? WHERE job='work-1'")
    .run(now - 2 * 86400000);
  recordIntake(q, project, [], now, [
    board(1, [], "P0"),
    board(2, [1]),
    board(3, [1]),
    board(4, [1]),
    board(5),
  ]);
  const rows = q.preview(now);
  assert.match(rows[1]!.reason, /Spare capacity/);
  assert.equal(q.claim(lane, m, now)?.issue, 5);
  projects[project] = { ...prior, maintenance: "off" };
  assert.match(q.preview(now)[0]!.wait!, /not authorized/);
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

test("a name alone cannot authorize recovery or initialize health storage", (t) => {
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
  assert.equal(q.hasTable("target_health"), false);
  assert.equal(q.route([profile(now)], now)?.task.issue, 5);
});

// Substitute only the checked-in (empty) rollout in two test-local module
// instances. The real scheduler, incident matching and grant checks run.
async function incidentQueue(permission: Authority) {
  const queue = new URL("../src/state.ts?trial", import.meta.url).href;
  const ranking = new URL("../src/ranking.ts?trial", import.meta.url).href;
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL === queue && specifier === "./ranking.ts")
        return { url: ranking, shortCircuit: true };
      const real = next(specifier, context);
      if (
        (context.parentURL !== ranking && context.parentURL !== queue) ||
        specifier !== "./main-repair.ts"
      )
        return real;
      const source = `import * as m from "${real.url}";
        export const recoveryRoot = m.recoveryRoot;
        export const managedRepair = m.managedRepair;
        export const blocked = (q,p,r,policy,now) =>
          m.blocked(q,p,r,policy ?? ${JSON.stringify(permission)},now);`;
      return {
        url: "data:text/javascript," + encodeURIComponent(source),
        shortCircuit: true,
      };
    },
  });
  try {
    const mod: typeof import("../src/state.ts") = await import(queue);
    return mod.Queue;
  } finally {
    hooks.deregister();
  }
}
for (const impact of [true, false])
  test(
    "only a current authorized incident wins over an explicit urgent request across restart, impact=" +
      impact,
    (t) => incidentClaims(t, impact),
  );

async function incidentClaims(t: test.TestContext, impact: boolean) {
  const s = scenario(t);
  const p = "honest-onions",
    target = targetFor(p)!;
  const signal = "e".repeat(64);
  const permission = {
    protect: true,
    repair: {
      paths: ["apps/api/test/draft-concurrent.test.ts"],
      signal,
      expires: s.now + 1000,
    },
  };
  for (const id of [1, 2, 3]) {
    const sha = String(id).repeat(40);
    observe(
      s.q,
      target,
      sha,
      [
        {
          sha,
          id,
          attempt: 1,
          event: "push",
          workflow: target.workflow,
          jobs: {
            ...Object.fromEntries(target.jobs.map((j) => [j, "success"])),
            test: id === 1 ? "success" : "failure",
          },
          signals: { test: signal },
        },
      ],
      s.now,
    );
  }
  coordinate(
    s.q,
    p,
    permission,
    s.now,
    () => undefined,
    () => true,
  );
  const root = recoveryRoot(s.q, p)!;
  assert.ok(root);
  const { lane, m } = profile(s.now);
  s.q.connect(lane, m, s.now);
  s.q.setImpactScheduling(impact);
  s.q.add({
    kind: "audit",
    id: "explicit-request",
    project,
    base: "a".repeat(40),
    objective: "Investigate approved work",
    priority: 0,
    paths: [],
  });
  // Production still has no grant.
  assert.equal(s.q.preview(s.now)[0]?.task.id, "explicit-request");
  assert.equal(s.q.route([profile(s.now)], s.now, root), undefined);
  assert.equal(s.q.db.prepare("SELECT 1 FROM usage_turns").get(), undefined);
  const Trial = await incidentQueue(permission);
  const path = join(s.root, "queue.sqlite");
  let q = new Trial(path);
  try {
    const before = q.preview(s.now);
    assert.equal(before[0]?.task.id, root);
    assert.match(before[0]!.reason, /Confirmed main repair/);
    assert.match(before[1]!.reason, /Urgent operator/);
    // A previous supervisor repinned this job without a new incident grant.
    q.db
      .prepare("UPDATE jobs SET task=json_set(task,'$.base',?) WHERE id=?")
      .run("4".repeat(40), root);
    q.db.close();
    q = new Trial(path);
    const moved = q.preview(s.now).find((r) => r.task.id === root)!;
    assert.match(moved.wait!, /incident authority/);
    assert.equal(moved.proposed, null);
    assert.equal(q.route([profile(s.now)], s.now, root), undefined);
    assert.equal(q.db.prepare("SELECT 1 FROM usage_turns").get(), undefined);
    q.db
      .prepare("UPDATE jobs SET task=? WHERE id=?")
      .run(JSON.stringify(before[0]!.task), root);
    assert.deepEqual(q.preview(s.now), before);
    assert.equal(q.preview(s.now + 1000)[0]?.task.id, "explicit-request");
    assert.equal(q.route([profile(s.now)], s.now)?.task.id, root);
  } finally {
    q.db.close();
  }
}

test("dependency evidence survives omission, failed scans, expiry and restart until observed clear", (t) => {
  const s = scenario(t);
  s.q.setImpactScheduling(true);
  s.q.add(job(1));
  recordIntake(s.q, project, [], s.now, [board(1, [2])]);
  recordIntake(s.q, project, [], s.now, [board(2)]);
  recordIntake(
    s.q,
    project,
    [{ decision: "unable to confirm open PRs" }],
    s.now,
    [board(1)],
  );
  recordIntake(s.q, project, [{ decision: "unable to confirm board" }], s.now);
  s.advance(3600000);
  s.restart();
  const { lane, m } = profile(s.now);
  s.q.connect(lane, m, s.now);
  assert.equal(s.q.preview(s.now)[0]?.proposed, null);
  assert.equal(s.q.claim(lane, m, s.now), undefined);
  recordIntake(s.q, project, [], s.now, [board(1)]);
  assert.equal(s.q.claim(lane, m, s.now)?.issue, 1);
});

test("inbox shows the owners of blockers before admission and preserves separate assignments", async (t) => {
  const { q, now } = scenario(t);
  const context = { paused: false, delivery: true, release: "fixture" };
  q.setImpactScheduling(true);
  const read = inboxReader(q);
  const unknown = board(12, [1]);
  unknown.Dependencies[0]!.repository = "";
  recordIntake(
    q,
    project,
    [
      { issue: 6, decision: "Prerequisite • validation image" },
      { issue: 14, decision: "reserved for operator or blocked" },
    ],
    now,
    [
      { ...board(1), Outside: "Backlog" },
      board(2, [1]),
      board(3, [1]),
      board(4, [2, 3]),
      board(6),
      board(7, [6]),
      board(8, [9]),
      board(9, [8]),
      { ...board(10), BlockedBy: "incomplete" },
      board(11, [99]),
      unknown,
      { ...board(13), Outside: "Backlog" },
      board(14),
      board(15, [14]),
    ],
  );
  const before = await read(context, now);
  const row = (issue: number) => before.find((r) => r.issue === issue)!;
  assert.equal(row(1).next.owner, "operator");
  assert.equal(row(1).impact, 3);
  assert.equal(row(1).immediate, 2);
  assert.match(row(1).evidence.join(" "), /overlap/);
  assert.equal(row(6).next.owner, "engineering");
  assert.equal(row(6).category, "Engineering blocked");
  assert.match(row(8).stage, /cycle/);
  assert.match(row(10).stage, /incomplete/);
  assert.match(row(12).stage, /missing identity/);
  assert.equal(row(13), undefined);
  assert.equal(row(14).category, "Needs my decision");
  assert.equal(row(99).immediate, 0);
  assert.equal(q.status().length, 0);
  assert.equal(q.db.prepare("SELECT count(*) n FROM notices").get()?.n, 0);
  const stale = (await read(context, now + 3600000)).find(
    (r) => r.issue === 1,
  )!;
  assert.equal(stale.staleImpact, true);
  assert.equal(stale.immediate, 0);
  q.add(job(2));
  q.add(job(2, { id: "second-job" }));
  const linked = (await read(context, now)).filter((r) => r.issue === 2);
  assert.equal(linked.length, 2);
  for (const r of linked) {
    assert.equal(r.category, "Investigate");
    assert.equal(r.impact, 1);
    assert.ok(r.evidence.includes("Waiting for dependencies"));
  }
  recordIntake(q, project, [], now, [board(2)]);
  assert.equal(
    (await read(context, now)).some((r) => r.issue === 1),
    false,
  );
});

test("a queued leaf assignment reports a fresh dependency wait only in the trial", async (t) => {
  const { q, now } = scenario(t);
  const context = { paused: false, delivery: true, release: "fixture" };
  const read = inboxReader(q);
  q.add(job(2));
  recordIntake(q, project, [], now, [board(1), board(2, [1])]);
  const assignment = async () =>
    (await read(context, now)).find((r) => r.id === "work-2")!;
  assert.equal((await assignment()).category, "Agents working");
  q.setImpactScheduling(true);
  const blocked = await assignment();
  assert.equal(blocked.category, "Investigate");
  assert.equal(blocked.next.owner, "supervisor");
  assert.ok(blocked.evidence.includes("Waiting for dependencies"));
  assert.equal(
    (await read(context, now)).filter((r) => r.issue === 2).length,
    1,
  );
  recordIntake(q, project, [], now, [board(1), board(2)]);
  assert.equal((await assignment()).category, "Agents working");
});

// Only #5, #6 and #7 receive candidate-matched completion evidence.
// The investigation and unfinished build earn no completion credit.
async function mixedWindow(
  enabled: boolean,
  clock: { now: number },
  restartPath?: string,
) {
  let q = new Queue(restartPath ?? ":memory:");
  const start = Date.UTC(2026, 11, 26);
  clock.now = start;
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
    clock.now = start - 3;
    q.add(review);
    clock.now++;
    q.record(review.id, "running");
    clock.now++;
    q.recordLocal(review, "Verified fixture");
    clock.now = start;
    q.db.exec(
      "INSERT INTO deliveries(root,project,job,stage,branch,pr,updated) VALUES('work-7','tactus','work-7','review','topic',7,1)",
    );
    for (const n of [5, 8, 6, 1]) {
      clock.now = n === 6 ? start - 86400000 : start;
      q.add(job(n, { priority: n === 1 ? 4 : n === 6 ? 3 : 1 }));
    }
    const report = () =>
      objectiveReport(q.db, { from: start, until: start + 300000 }, project)
        .projects[0]!;
    q.db.prepare("INSERT INTO paused_projects VALUES(?)").run(project);
    let reviewWait = 5;
    const order: number[] = [];
    let idle = 0;
    for (let minute = 0; minute < 5;) {
      if (minute === 1) q.db.exec("DELETE FROM paused_projects");
      clock.now = start + minute * 60000;
      if (restartPath && minute === 2) {
        const prior = report().outcomes;
        q.db.close();
        q = new Queue(restartPath);
        assert.equal(q.impactScheduling, enabled);
        assert.deepEqual(report().outcomes, prior);
      }
      const prior = minute;
      await dispatch(q, {
        stopped: () => false,
        clock: () => clock.now,
        deadline: start + 300000,
        limit: 1,
        read: async () => profile(clock.now).m,
        imageReady: () => true,
        execute: async (task, lane, before) => {
          const n = task.issue!;
          order.push(n);
          if (n === 7) reviewWait = minute;
          minute += n === 8 ? 3 : 1;
          if (minute > 5) return "Still running at cutoff";
          // Complete just inside the report's exclusive upper bound.
          clock.now = start + minute * 60000 - 1;
          q.finish(
            task,
            lane,
            task.kind === "review" ? "ready" : "complete",
            "Fixture",
            1,
            before,
            before,
            clock.now,
          );
          if ([5, 6, 7].includes(n)) {
            const root = task.parent ?? task.id;
            const head = String(n).repeat(40),
              tree = "c".repeat(40),
              candidate = String(n).repeat(64);
            const prior = report().outcomes!.totals.completedObjectives;
            q.db
              .prepare("INSERT INTO revisions VALUES(?,?,?,?,?,?,?)")
              .run(root, root, head, task.base, tree, n, clock.now - 1);
            if (n === 7)
              q.db
                .prepare(
                  "UPDATE deliveries SET stage='merged',updated=?,head=?,tree=?,digest=? WHERE root=?",
                )
                .run(clock.now, head, tree, candidate, root);
            else
              q.db
                .prepare(
                  "INSERT INTO deliveries(root,project,job,stage,branch,pr,updated,head,tree,digest) VALUES(?,?,?,'merged',?,?,?,?,?,?)",
                )
                .run(
                  root,
                  project,
                  root,
                  root,
                  n,
                  clock.now,
                  head,
                  tree,
                  candidate,
                );
            assert.equal(report().outcomes!.totals.completedObjectives, prior);
            const confirmation = {
              kind: "objective",
              code: "verified",
              candidate,
              link: "fixture-" + root,
            } as const;
            recordOutcome(q.db, root, confirmation);
            assert.equal(
              report().outcomes!.totals.completedObjectives,
              prior + 1,
            );
            if (n === 7) recordOutcome(q.db, root, confirmation);
          }
          return "Fixture outcome";
        },
      });
      if (prior === minute) {
        idle++;
        minute++;
      }
    }
    const { totals, issues, outcomes } = report();
    assert.ok(outcomes);
    assert.equal(
      outcomes.invalidStreams +
        outcomes.unknownStreams +
        outcomes.totals.unknown,
      0,
    );
    assert.equal(outcomes.totals.duplicateCompletions, 1);
    assert.equal(
      outcomes.totals.causeMs.queue,
      totals.queueMs + reviewWait * 60000,
    );
    const fullWindow = outcomes.records.filter(
      (r) => r.causeMs.queue === 300000,
    ).length;
    assert.equal(
      fullWindow,
      issues.filter((i) => i.elapsed.queueMs === 300000).length +
        Number(reviewWait === 5),
    );
    assert.equal(totals.unknownQueue, 0);
    assert.equal(totals.unclassifiedMerges, 0);
    // A stage with no matching revision must not get completion credit.
    q.db.exec("DELETE FROM revisions WHERE pr=7");
    assert.equal(
      report().totals.firstRecordedMerges,
      totals.firstRecordedMerges - 1,
    );
    assert.equal(report().totals.unclassifiedMerges, 1);
    assert.equal(
      report().outcomes!.totals.completedObjectives,
      outcomes.totals.completedObjectives,
    );
    return {
      order,
      completed: outcomes.totals.completedObjectives,
      firstRecordedMerges: totals.firstRecordedMerges,
      waitMinutes: outcomes.totals.causeMs.queue! / 60000,
      idleMinutes: idle,
      waitingEntireWindow: fullWindow,
    };
  } finally {
    q.db.close();
  }
}
test("compare verified objectives and open waits with a nearly complete PR, a pause and an aged assignment across restart", async (t) => {
  const s = scenario(t);
  const clock = { now: 0 };
  t.mock.method(Date, "now", () => clock.now);
  const before = await mixedWindow(false, clock),
    after = await mixedWindow(true, clock);
  assert.deepEqual(
    before,
    await mixedWindow(false, clock, join(s.root, "mixed-before.sqlite")),
  );
  assert.deepEqual(
    after,
    await mixedWindow(true, clock, join(s.root, "mixed-after.sqlite")),
  );
  t.diagnostic(JSON.stringify({ before, after }));
  assert.deepEqual(before, {
    order: [7, 5, 8],
    completed: 2,
    firstRecordedMerges: 2,
    waitMinutes: 16,
    idleMinutes: 1,
    waitingEntireWindow: 2,
  });
  assert.deepEqual(after, {
    order: [5, 6, 1, 7],
    completed: 3,
    firstRecordedMerges: 3,
    waitMinutes: 15,
    idleMinutes: 1,
    waitingEntireWindow: 1,
  });
});

test("impact counts a shared objective once across issues, paths and restart without combining assignments", async (t) => {
  const s = scenario(t);
  t.mock.method(Date, "now", () => s.now);
  const rows = [
    board(6, [], "P1"),
    board(1, [], "P3"),
    board(2, [1]),
    board(3, [1]),
    board(4, [2, 3]),
  ];
  s.q.setImpactScheduling(true);
  recordIntake(s.q, project, [], s.now, rows);
  const reading = profile(s.now);
  s.q.connect(reading.lane, reading.m, s.now);
  s.q.add(job(1));
  s.q.add(job(6));
  const order = () =>
    intakeOrder(s.q, project, rows, s.now).map((r) => r.Issue);
  const reason = () =>
    s.q.preview(s.now).find((r) => r.task.id === "work-1")!.reason;
  assert.deepEqual(order(), [1, 6]);
  assert.match(reason(), /3 downstream.*2 immediate/);
  for (const n of [2, 3]) s.q.add(job(n, { proposal: "shared-goal" }));
  s.q.add(job(2, { id: "other-step", proposal: "shared-goal" }));
  assert.deepEqual(order(), [6, 1]);
  assert.match(reason(), /2 downstream.*1 immediate/);
  s.restart();
  assert.deepEqual(order(), [6, 1]);
  assert.match(reason(), /2 downstream.*1 immediate/);
  const context = { paused: false, delivery: true, release: "fixture" };
  const view = await inboxReader(s.q)(context, s.now);
  const source = view.find((r) => r.id === "work-1")!;
  assert.equal(source.impact, 2);
  assert.equal(source.immediate, 1);
  assert.equal(view.filter((r) => r.issue === 2).length, 2);
  assert.doesNotMatch(source.evidence.join(" "), /shared-goal/);
  assert.equal(s.q.route([reading], s.now)?.task.issue, 6);
  // A second objective on #2 makes that issue ambiguous. Keep its own node.
  s.q.add(job(2, { id: "unrelated-assignment" }));
  assert.match(reason(), /3 downstream.*2 immediate/);
  assert.deepEqual(order(), [1, 6]);
});

test("a source cannot earn an unlock for another issue in its own objective", (t) => {
  const { q, now } = scenario(t);
  q.setImpactScheduling(true);
  recordIntake(q, project, [], now, [board(1), board(2, [1]), board(3, [2])]);
  for (const n of [1, 2]) q.add(job(n, { proposal: "shared-goal" }));
  assert.match(
    q.preview(now).find((r) => r.task.issue === 1)!.reason,
    /1 downstream.*0 immediate/,
  );
});

// Substitute the external intake probe and the private data directory only.
// The real planner, registry, queue, admission checks and transaction run.
async function isolatedReserve(root: string) {
  const url = new URL("../src/reserve.ts?reserve-fixture", import.meta.url)
    .href;
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL !== url) return next(specifier, context);
      const source =
        specifier === "./intake.ts"
          ? `export const intakeFlag = new URL(${JSON.stringify(import.meta.url)});
           export const trustedTip = () => ${JSON.stringify(job(1).base)};
           export const prepare = (_q, task) => task.project === 'tactus' ? 'eligible' : 'blocked';
           export const treeAt = () => { throw Error('Unexpected tree read'); };`
          : specifier === "./host.ts"
            ? `export const data = ${JSON.stringify(root)};`
            : undefined;
      if (!source) return next(specifier, context);
      return {
        url: "data:text/javascript," + encodeURIComponent(source),
        shortCircuit: true,
      };
    },
  });
  try {
    const mod: typeof import("../src/reserve.ts") = await import(url);
    return mod.replenish;
  } finally {
    hooks.deregister();
  }
}

test("blocked board builds yield both reserve thresholds and authorized planning across restart", async (t) => {
  const s = scenario(t);
  t.mock.method(Date, "now", () => s.now);
  const cfg = projects[project]!;
  projects[project] = { ...cfg, maintenance: "report" };
  t.after(() => {
    projects[project] = cfg;
  });
  for (const name of Object.keys(projects))
    if (name !== project)
      s.q.db
        .prepare("INSERT OR IGNORE INTO paused_projects VALUES(?)")
        .run(name);
  const replenish = await isolatedReserve(s.root);
  const plans = () =>
    s.q.db
      .prepare("SELECT id FROM jobs WHERE json_extract(task,'$.planning')=1")
      .all();
  const blockedRows = [board(1, [99], "P0"), board(2, [1]), board(3, [2])];
  recordIntake(s.q, project, [], s.now, blockedRows);
  for (const n of [1, 2, 3]) s.q.add(job(n));
  assert.equal(queueTarget(s.q), 4);
  assert.equal(backlog(s.q), 3);
  assert.equal(nextReserve(s.q, project, s.now), undefined);
  replenish(s.q, s.now);
  assert.equal(plans().length, 0);
  s.q.setImpactScheduling(true);
  assert.equal(backlog(s.q, project, s.now), 0);
  assert.equal(backlog(s.q, undefined, s.now), 0);
  assert.equal(nextReserve(s.q, project, s.now), 0);
  recordIntake(s.q, project, [], s.now, [board(1), ...blockedRows.slice(1)]);
  assert.equal(backlog(s.q), 1);
  assert.equal(nextReserve(s.q, project), undefined);
  replenish(s.q, s.now);
  assert.equal(plans().length, 0);
  recordIntake(s.q, project, [], s.now, blockedRows);
  recordIntake(s.q, project, [{ decision: "unable to confirm board" }], s.now);
  s.advance(3600000);
  s.restart();
  assert.equal(backlog(s.q), 0);
  assert.equal(nextReserve(s.q, project), 0);
  projects[project] = { ...cfg, maintenance: "off" };
  replenish(s.q, s.now);
  assert.equal(plans().length, 0);
  projects[project] = { ...cfg, maintenance: "report" };
  s.q.db.prepare("INSERT INTO paused_projects VALUES(?)").run(project);
  replenish(s.q, s.now);
  assert.equal(plans().length, 0);
  s.q.db.prepare("DELETE FROM paused_projects WHERE project=?").run(project);
  replenish(s.q, s.now);
  replenish(s.q, s.now);
  assert.deepEqual(
    plans().map((r) => r.id),
    ["reserve-tactus-" + s.now.toString(36)],
  );
  assert.equal(nextReserve(s.q, project), undefined);
  const reading = profile(s.now);
  s.q.connect(reading.lane, reading.m, s.now);
  assert.equal(s.q.route([reading], s.now)?.task.id, plans()[0]!.id);
  assert.equal(s.q.status().filter((r) => r.status === "queued").length, 3);
});

test("reserve preserves active work and releases only dependency-blocked idle reviews", (t) => {
  const { q, now } = scenario(t);
  t.mock.method(Date, "now", () => now);
  const cfg = projects[project]!;
  projects[project] = { ...cfg, maintenance: "report" };
  t.after(() => {
    projects[project] = cfg;
  });
  q.setImpactScheduling(true);
  const build = job(1, { paths: ["doc.md"], create: [] });
  q.add(build);
  const status = q.db.prepare("UPDATE jobs SET status=? WHERE id=?");
  recordIntake(q, project, [], now, [board(1, [2]), board(2)]);
  for (const phase of ["running", "verifying"]) {
    status.run(phase, build.id);
    assert.equal(nextReserve(q, project), undefined);
  }
  status.run("queued", build.id);
  q.recordLocal(build, "Verified fixture");
  assert.equal(nextReserve(q, project), 0);
  for (const phase of ["running", "verifying", "waiting"]) {
    status.run(phase, build.id + "-review");
    assert.equal(nextReserve(q, project), undefined);
  }
  status.run("queued", build.id + "-review");
  recordIntake(q, project, [], now, [board(1), board(2)]);
  assert.equal(nextReserve(q, project), undefined);
  recordIntake(q, project, [], now, [board(2)]);
  assert.equal(nextReserve(q, project), undefined);
});
