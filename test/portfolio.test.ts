import test from "node:test";
import assert from "node:assert/strict";
import { Queue } from "../src/state.ts";
import {
  acceptReserve,
  contract,
  free,
  menuFor,
  portfolio,
  queueTarget,
} from "../src/reserve.ts";
import { recordIntake } from "../src/intake.ts";
import { snapshot } from "../src/dashboard.ts";
import { summary } from "../src/report.ts";
import { nextPublished } from "../src/delivery.ts";
import { boardRows, regressionEvidence } from "../src/projects.ts";
import { projects, type Task } from "../src/policy.ts";

const project = "honest-onions",
  base = "a".repeat(40),
  area = portfolio(project)[0]!;
const acceptance =
  "Test propagation of a declared allergen across nested recipe components through the public API.";
const original = contract(project, base, area, "fix", acceptance);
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
const choice = {
  key: area.key,
  mode: "test",
  acceptance,
  dependsOn: null,
  decision: null,
  line: 1,
  counterexample: "A nested ingredient containing fish",
  expected: "Parent includes fish",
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
test("only a completed merge can renew an area with new tests and a host-bound source revision", () => {
  const q = new Queue(":memory:");
  q.add(original);
  const options = () => free(q, project).filter((a) => a.key === area.key);
  assert.equal(options().length, 0);
  q.db.prepare("UPDATE jobs SET status='held'").run();
  assert.equal(options().length, 0);
  q.db
    .prepare(
      "INSERT INTO deliveries(root,project,job,stage,branch,updated) VALUES(?,?,?,'held','branch',?)",
    )
    .run(original.id, project, original.id, Date.now());
  assert.equal(options().length, 0);
  q.db.exec("UPDATE deliveries SET stage='merged'");
  assert.equal(options().length, 0);
  q.db.exec("UPDATE deliveries SET updated=1");
  assert.equal(options()[0]?.round, 2);
  const menu = menuFor(q, project, tree, options());
  assert.equal(menu.length, 1);
  assert.equal(
    menuFor(
      q,
      project,
      tree + tree.replace(area.source, options()[0]!.test),
      options(),
    ).length,
    0,
  );
  q.db
    .prepare("INSERT INTO controls VALUES(?,?)")
    .run("menu:" + planner.id, JSON.stringify(menu));
  const send = (delta: object) =>
    acceptReserve(q, planner, JSON.stringify([{ ...choice, ...delta }]));
  assert.equal(send({ line: 0 }), 0);
  assert.equal(send({ counterexample: "" }), 0);
  assert.equal(send({ dependsOn: "#1" }), 0);
  assert.equal(send({ paths: ["secret"], publish: false }), 1);
  assert.equal(send({}), 0);
  const next = JSON.parse(
    String(
      q.db.prepare("SELECT task FROM jobs WHERE id=?").get(original.id + "-r2")!
        .task,
    ),
  );
  assert.deepEqual(next.paths, [area.test.replace(".test.ts", "-r2.test.ts")]);
  assert.equal(next.publish, true);
  q.db.exec("UPDATE jobs SET status='ready'");
  q.db
    .prepare(
      "INSERT INTO deliveries(root,project,job,stage,branch,updated) VALUES(?,?,?,'merged','branch-2',1)",
    )
    .run(next.id, project, next.id);
  assert.equal(options()[0]?.round, 3);
  assert.equal(menuFor(q, project, tree, options()).length, 0);
  const changed = menuFor(
    q,
    project,
    tree.replace(base, "b".repeat(40)),
    options(),
  );
  assert.equal(changed.length, 1);
  assert.equal(send({}), 0);
  q.db
    .prepare("UPDATE controls SET value=? WHERE name=?")
    .run(JSON.stringify(changed), "menu:" + planner.id);
  assert.equal(send({}), 0);
  assert.equal(send({ expected: "A different documented result" }), 1);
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
  const spec = projects[project];
  q.add(original);
  try {
    spec.mode = "observe";
    assert.equal(q.paused(project), true);
    assert.equal(queueTarget(q), 12);
    assert.throws(() => q.add({ ...original, id: "new" }), /observation/);
    assert.equal(
      snapshot(q).projects.find((p) => p.name === project)?.mode,
      "observe",
    );
  } finally {
    spec.mode = "active";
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
  const repository = { nameWithOwner: "richard-berg/" + project };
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
