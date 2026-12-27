import test from "node:test";
import assert from "node:assert/strict";
import { scenario } from "./scenario.ts";
import { Queue } from "../src/state.ts";
import { projects, lanes, type Task } from "../src/policy.ts";
import { recordIntake } from "../src/intake.ts";
import { spec } from "../src/registry.ts";
import { dependencyGraph } from "../src/issues.ts";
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
    assert.match(q.preview(now)[0]!.reason, /Spare capacity/);
    assert.equal(q.route([{ lane, m }], now)?.task.id, "reserve-spare");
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
