import test from "node:test";
import assert from "node:assert/strict";
import { Queue } from "../src/state.ts";
import {
  acceptReserve,
  queueTarget,
  nextReserve,
  backlog,
} from "../src/reserve.ts";
import { recordIntake } from "../src/intake.ts";
import { snapshot } from "../src/dashboard.ts";
import { summary } from "../src/report.ts";
import { nextPublished } from "../src/delivery.ts";
import { boardRows, regressionEvidence } from "../src/projects.ts";
import { projects, type Task } from "../src/policy.ts";

const project = "honest-onions",
  base = "a".repeat(40),
  area = {
    source: "packages/engines/src/core/allergens.ts",
    test: "packages/engines/test/allergens.test.ts",
  };
const acceptance =
  "Test propagation of a declared allergen across nested recipe components through the public API.";
const original: Task = {
  id: "maintenance-a",
  kind: "build",
  work: "maintenance",
  project,
  base,
  paths: [area.source, area.test],
  create: [area.test],
  priority: 6,
  objective: acceptance,
};
const planner: Task = {
  id: "reserve-test",
  base,
  project,
  kind: "audit",
  paths: [],
  objective: "plan",
  priority: 6,
  planning: true,
};
const tree = "100644 blob " + base + "\t" + area.source + "\0";
const board: Task = {
  ...original,
  id: "board-honest-onions-42",
  work: "issue",
  issue: 42,
  boardDigest: "b".repeat(64),
  priority: 4,
};
// These fixtures exercise opt-in discovery and pre-migration history.
const registration = projects[project]!;
test.beforeEach(() => {
  projects[project] = { ...registration, maintenance: "report" };
});
test.afterEach(() => {
  projects[project] = registration;
});
const choice = {
  benefit: {
    behavior: "test-coverage",
    users: "Users of the product",
    workflow: "Inspect the selected data.",
    audience: "intended",
    observed: "The result loses a selected entry.",
    contract: "The specification requires every selected entry.",
    evidence: "Select two entries and inspect the output.",
    gain: "Retain all selected data.",
    loss: null,
    intent: "regression",
    sensitive: false,
    risk: "Incorrect results are possible.",
    alternatives: "Use a different selector.",
    recommendation: "Restore the documented behavior.",
  },
  title: "Nested allergen check",
  source: area.source,
  mode: "test",
  acceptance,
  dependsOn: null,
  decision: null,
  line: 1,
};
test("a refreshed PR gets its CI turn before other queued heads on the previous base", () => {
  const q = new Queue(":memory:");
  for (const n of [4, 2, 7])
    q.db
      .prepare(
        "INSERT INTO deliveries(root,project,job,stage,branch,updated,pr) VALUES(?,?,?,'ci',?,1,?)",
      )
      .run("root" + n, project, "job" + n, "branch" + n, n);
  assert.equal(nextPublished(q, project), "job2");
  q.db.exec(
    "INSERT INTO integrations VALUES('job4','previous','bytes','replay')",
  );
  assert.equal(nextPublished(q, project), "job4");
  q.db.exec("UPDATE deliveries SET stage='merged' WHERE pr=4");
  assert.equal(nextPublished(q, project), "job2");
  q.db.close();
});
test("planner checks source evidence, rejects grants and deduplicates titles and blobs", () => {
  const q = new Queue(":memory:");
  try {
    const pending = () =>
      Number(
        q.db
          .prepare(
            "SELECT count(*) n FROM proposals WHERE state='awaiting issue'",
          )
          .get()!.n,
      );
    const submit = (change: object = {}, input = tree) => {
      const before = pending();
      acceptReserve(
        q,
        planner,
        JSON.stringify([{ ...choice, ...change }]),
        input,
      );
      return pending() - before;
    };
    for (const bad of [
      { mode: "initiative" },
      { source: "not-present" },
      { decision: "operator" },
      { dependsOn: 82 },
      { paths: [".github/a"] },
      { publish: true },
      { line: 0 },
    ])
      assert.equal(submit(bad), 0);
    assert.equal(submit(), 1);
    assert.equal(submit({ title: "Same implementation again" }), 0);
    const updated = tree.replace(base, "b".repeat(40));
    assert.equal(submit({}, updated), 0);
    assert.equal(
      submit(
        {
          title: "New allergen behavior test",
          benefit: { ...choice.benefit, behavior: "new-behavior" },
        },
        updated,
      ),
      1,
    );
    assert.equal(q.status().length, 0);
    assert.deepEqual(
      JSON.parse(
        String(q.db.prepare("SELECT plan FROM proposals LIMIT 1").get()!.plan),
      ).item,
      choice,
    );
    assert.throws(() =>
      acceptReserve(q, planner, JSON.stringify(Array(5).fill(choice)), tree),
    );
  } finally {
    q.db.close();
  }
});
test("the last board priority outranks maintenance scans but image waits let scans run before passive audits", () => {
  const now = Date.parse("2026-12-24T00:00:00-05:00");
  const m = {
    owner: "p",
    at: now,
    windows: [
      {
        windowDurationMins: 10080,
        resetsAt: now / 1000 + 500000,
        usedPercent: 3,
      },
    ],
  };
  for (const eligible of [true, false]) {
    const q = new Queue(":memory:");
    q.connect("premium-1", m, now);
    q.add(planner);
    q.add({ ...planner, id: "strategy-plan", priority: 12 });
    q.add({ ...board, priority: 5 });
    const ready = new Set<string>();
    if (eligible) ready.add(board.id);
    assert.equal(
      q.route([{ lane: "premium-1", m }], now, undefined, ready)?.task.id,
      eligible ? board.id : planner.id,
    );
    q.db.close();
  }
});
test("a board request outranks priority-zero maintenance and suspends reserve planning until blocked", () => {
  const q = new Queue(":memory:");
  q.add({ ...original, priority: 0 });
  q.add(board);
  const first = () => q.preview(Date.now())[0]?.task.id;
  assert.equal(first(), board.id);
  q.db.prepare("UPDATE jobs SET status='held' WHERE id=?").run(original.id);
  assert.equal(nextReserve(q, project), undefined);
  assert.equal(acceptReserve(q, planner, JSON.stringify([choice]), tree), 0);
  assert.equal(q.db.prepare("SELECT 1 FROM proposals").get(), undefined);
  q.db
    .prepare("INSERT INTO controls VALUES(?,?)")
    .run("blocked:" + board.id, base);
  assert.equal(nextReserve(q, project), 0);
  assert.equal(acceptReserve(q, planner, JSON.stringify([choice]), tree), 0);
  assert.equal(
    q.db.prepare("SELECT state FROM proposals").get()?.state,
    "awaiting issue",
  );
  q.db.close();
});
test("throughput separates distinct merged board issues from maintenance and excludes pending and old deliveries", () => {
  const q = new Queue(":memory:");
  const now = Date.now();
  function deliver(t: Task, stage = "merged", updated = now) {
    q.add(t);
    q.db
      .prepare(
        "INSERT INTO deliveries(root,project,job,stage,branch,updated,pr) VALUES(?,?,?,?,?,?,1)",
      )
      .run(t.id, t.project, t.id, stage, t.id, updated);
  }
  deliver(original);
  deliver(board);
  deliver({ ...board, id: "other-change" });
  deliver({ ...board, id: "pending", issue: 43 }, "ci");
  deliver({ ...original, id: "stale" }, "merged", now - 86400001);
  const report = summary(q, now);
  assert.equal(report.boardIssues, 1);
  assert.equal(report.maintenance, 1);
  const p = report.portfolio.find((r) => r.project === project)!;
  assert.equal(p.merged, 3);
  assert.equal(p.boardIssues, 1);
  assert.equal(p.maintenance, 1);
  q.db.close();
});
test("portfolio reporting counts merged roots and keeps missing evidence separate from zero defects", () => {
  const q = new Queue(":memory:");
  q.add(original);
  q.db
    .prepare(
      "INSERT INTO deliveries(root,project,job,stage,branch,updated) VALUES(?,?,?,'merged','topic',?)",
    )
    .run(original.id, project, original.id, Date.now());
  const get = () => summary(q).portfolio.find((p) => p.project === project)!;
  assert.equal(get().product, 1);
  assert.equal(get().reportedDefects, null);
  q.db
    .prepare("INSERT INTO controls VALUES(?,?)")
    .run("outcome:" + original.id, JSON.stringify({ minutes: 5, defects: 0 }));
  assert.equal(get().reportedDefects, 0);
  assert.equal(get().samples, 1);
  assert.equal(get().humanMinutes, 5);
  q.db.close();
});
test("observation excludes admission and dispatch, and the reserve follows project capacity", () => {
  const q = new Queue(":memory:");
  const spec = projects[project]!;
  // Leave one active project so the shared cap cannot hide the exclusion.
  const others = Object.values(projects).filter(
    (p) => p !== spec && p.mode === "active",
  );
  q.add(original);
  try {
    for (const p of others) p.mode = "observe";
    assert.equal(queueTarget(q), 4);
    spec.mode = "observe";
    assert.equal(q.paused(project), true);
    assert.equal(queueTarget(q), 0);
    assert.throws(() => q.add({ ...original, id: "new" }), /observation/);
    assert.equal(
      snapshot(q).projects.find((p) => p.name === project)?.mode,
      "observe",
    );
  } finally {
    for (const p of [spec, ...others]) p.mode = "active";
    q.db.close();
  }
});
test("intake reports current decisions once, backs off and resets on a changed result", () => {
  const q = new Queue(":memory:");
  const put = (decision: string) =>
    recordIntake(q, project, [{ issue: 22, decision }]);
  for (let i = 0; i < 6; i++) put("no route");
  assert.equal(snapshot(q).intake[0]?.pollMinutes, 15);
  assert.equal(q.db.prepare("SELECT count(*) n FROM events").get()?.n, 1);
  put("queued");
  assert.equal(snapshot(q).intake[0]?.pollMinutes, 3);
  assert.equal(snapshot(q).intake.length, 1);
  assert.equal(q.db.prepare("SELECT count(*) n FROM events").get()?.n, 2);
  q.db.close();
});
test("board priority favors the last open dependency, ignoring other repositories", () => {
  const repository = { nameWithOwner: "honest-onions/honest-onions" };
  function row(number: number, priority: string, blocking = false) {
    return {
      executor: { name: "Agent" },
      status: { name: blocking ? "Backlog" : "Ready" },
      priority: { name: priority },
      content: {
        number,
        title: "work",
        state: "OPEN",
        repository,
        blockedBy: {
          totalCount: blocking ? 1 : 0,
          nodes: blocking ? [{ number: 2, state: "OPEN", repository }] : [],
        },
      },
    };
  }
  const rows = boardRows(project, [
    row(1, "P1"),
    row(2, "P2"),
    row(3, ""),
    row(4, "P0", true),
  ]);
  assert.deepEqual(
    rows.map((r) => r.Issue),
    [2, 1, 3],
  );
  const other = row(4, "P0", true);
  other.content.blockedBy.nodes[0]!.repository = {
    nameWithOwner: "another/repo",
  };
  assert.equal(boardRows(project, [row(2, "P2"), other])[0]?.Unlocks, 0);
});
test("an exception must trace a named failing test to the changed production file", () => {
  const log =
    " FAIL  " +
    area.test +
    " > example\nTypeError: bad value\n ❯ compute " +
    area.source +
    ":11:2\n ❯ " +
    area.test +
    ":2:3\n Tests 1 failed";
  const check = (s: string) =>
    regressionEvidence(project, s, [area.source, area.test]);
  assert.equal(check(log), true);
  for (const invalid of [
    log.replace(area.source, "other.ts"),
    log.replace(area.test, "other.test.ts"),
    log.replace("1 failed", "2 failed"),
    "Unhandled Error\n" + log,
    log.replace("TypeError", "SyntaxError"),
  ])
    assert.equal(check(invalid), false);
});

test("productive projects refill before going idle, empty passes retain backoff", () => {
  const q = new Queue(":memory:");
  const start = 100000;
  q.add(planner);
  assert.equal(nextReserve(q, project), undefined);
  q.db.prepare("UPDATE jobs SET status='complete',started=?").run(start);
  assert.equal(nextReserve(q, project), start + 4 * 3600000);
  q.db
    .prepare("INSERT INTO proposals VALUES(?,?,?,?,?,?)")
    .run(planner.id, project, base, "[]", "no independent slices", start);
  assert.equal(nextReserve(q, project), start + 4 * 3600000);
  q.db.exec("UPDATE proposals SET state='queued'");
  q.add(original);
  q.db.exec("UPDATE jobs SET status='running' WHERE id='maintenance-a'");
  q.add({ ...original, id: "one" });
  assert.equal(nextReserve(q, project), start + 3600000);
  q.add({ ...original, id: "two" });
  assert.equal(nextReserve(q, project), undefined);
  q.db.exec("INSERT INTO controls VALUES('blocked:two','image')");
  assert.equal(nextReserve(q, project), start + 3600000);
  q.db.prepare("INSERT INTO paused_projects VALUES(?)").run(project);
  assert.equal(nextReserve(q, project), undefined);
  q.db.close();
});
test("refilling leaves room for other projects", () => {
  const q = new Queue(":memory:");
  for (let i = 0; i < 4; i++) q.add({ ...original, id: "build-" + i });
  assert.equal(acceptReserve(q, planner, JSON.stringify([choice]), tree), 0);
  assert.equal(q.db.prepare("SELECT 1 FROM proposals").get(), undefined);
  assert.equal(backlog(q, project), 4);
  assert.equal(backlog(q, "tactus"), 0);
  q.db.close();
});

test("a maintenance candidate shows its acceptance and actual citation without inventing an issue", () => {
  const q = new Queue(":memory:");
  q.add({
    ...original,
    objective: "Untrusted proposal follows.\n" + JSON.stringify(choice),
  });
  const view = snapshot(q);
  const ref = view.references[view.upNext[0]!.job]!;
  assert.equal(ref.issue, null);
  assert.equal(ref.pr, null);
  assert.equal(ref.details?.summary, acceptance);
  assert.equal(ref.details?.source, choice.source);
  assert.equal(ref.details?.line, 1);
  assert.equal(ref.title, choice.title);
  q.db.close();
});
