import test from "node:test";
import assert from "node:assert/strict";
import { scenario } from "./scenario.ts";
import { projects, type Task } from "../src/policy.ts";
import { recordFinding, type Finding } from "../src/benefit.ts";
import {
  processFindings,
  type Ticket,
  type Desk,
  collectIncidental,
} from "../src/tickets.ts";
const project = "tactus";
const assignment: Task = {
  id: "goal-example",
  project,
  kind: "build",
  work: "goal",
  paths: [],
  priority: 1,
  base: "a".repeat(40),
  objective: "Implement filtering",
};
const item: Finding = {
  title: "Preserve both selected entries",
  acceptance: "Select two entries and verify both are preserved on reload.",
  source: "index.ts",
  line: 5,
  benefit: {
    ...{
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
    risk: "Sensitive private value",
  },
};
function setup(t: Parameters<typeof scenario>[0]) {
  const s = scenario(t),
    prior = projects[project]!;
  projects[project] = {
    ...prior,
    maintenance: "off",
    automaticDelivery: false,
  };
  t.after(() => {
    projects[project] = prior;
  });
  const tickets: Ticket[] = [];
  const desk: Desk = {
    list: () => tickets,
    create: (copy) => {
      s.effect("create", copy);
      const issue = {
        ...copy,
        user: { login: "publisher[bot]" },
        state: "open",
        number: 33,
      };
      tickets.push(issue);
      return issue;
    },
    bot: "publisher[bot]",
  };
  const run = () =>
    processFindings(
      s.q,
      () => true,
      () => desk,
    );
  const collect = () =>
    collectIncidental(
      s.q,
      assignment,
      [item],
      "100644 blob " + assignment.base + "\tindex.ts\0",
    );
  return { s, tickets, desk, run, collect };
}
test("incidental reports file once in every maintenance mode independently of code delivery", (t) => {
  const { s, tickets, run, collect } = setup(t);
  for (const level of ["off", "report", "automatic"] as const) {
    projects[project]!.maintenance = level;
    collect();
    run();
    s.restart();
    run();
    assert.equal(s.effects.length, 1);
    assert.equal(s.q.status().length, 0);
  }
  assert.doesNotMatch(tickets[0]!.body!, /private value|goal-example/);
  assert.match(tickets[0]!.body!, /Verify/);
  assert.deepEqual(Object.keys(s.effects[0]!.value as object).sort(), [
    "body",
    "title",
  ]);
});
test("a lost write response never repeats creation, including delayed visibility", (t) => {
  const { s, tickets, desk, run, collect } = setup(t);
  const create = desk.create;
  desk.create = (copy) => {
    create(copy);
    throw Error("response lost");
  };
  collect();
  run();
  const ticket = tickets.pop()!;
  s.restart();
  run();
  assert.equal(s.effects.length, 1);
  tickets.push(ticket);
  run();
  run();
  assert.equal(s.effects.length, 1);
  assert.equal(
    s.q.db.prepare("SELECT state FROM proposals").get()?.state,
    "filed",
  );
});
test("match existing issues without new authority", (t) => {
  const { s, tickets, run, collect } = setup(t);
  tickets.push({
    number: 14,
    title: item.title,
    body: "Operator backlog",
    user: { login: "richard-berg" },
    state: "open",
  });
  collect();
  run();
  assert.equal(s.effects.length, 0);
  assert.equal(s.q.status().length, 0);
  assert.equal(
    s.q.db.prepare("SELECT state FROM proposals").get()?.state,
    "linked",
  );
});
test("pause, downgrade, sensitive evidence and rejected workflow stop filing", (t) => {
  const { s, run } = setup(t);
  projects[project]!.maintenance = "report";
  recordFinding(s.q, assignment, item, "scan");
  s.q.db.prepare("INSERT INTO paused_projects VALUES(?)").run(project);
  run();
  s.q.db.exec("DELETE FROM paused_projects");
  projects[project]!.maintenance = "off";
  run();
  for (const [behavior, extra] of [
    ["sensitive", { sensitive: true }],
    ["intended", { intent: "required" as const }],
  ] as const)
    recordFinding(
      s.q,
      assignment,
      { ...item, benefit: { ...item.benefit, behavior, ...extra } },
      "incidental",
    );
  run();
  assert.equal(s.effects.length, 0);
});

for (const existing of ["pull", "active", "closed"])
  test("avoid duplicate work on " + existing, (t) => {
    const { s, tickets, collect, run } = setup(t);
    if (existing === "active")
      s.q.add({ ...assignment, objective: item.title });
    else
      tickets.push({
        number: 11,
        title: item.title,
        body: null,
        state: existing === "closed" ? "closed" : "open",
        user: null,
        ...(existing === "pull" ? { pull_request: {} } : {}),
      });
    collect();
    run();
    s.restart();
    run();
    assert.equal(s.effects.length, 0);
    assert.equal(
      s.q.db.prepare("SELECT state FROM proposals").get()?.state,
      existing === "pull"
        ? "existing PR"
        : existing === "active"
          ? "existing work"
          : "closed",
    );
  });
test("reject nonexistent citations and unsafe copy and honor global stop", (t) => {
  const { s, collect, run } = setup(t);
  collectIncidental(s.q, assignment, [item], "");
  assert.equal(s.q.db.prepare("SELECT 1 FROM proposals").get(), undefined);
  recordFinding(
    s.q,
    assignment,
    {
      ...item,
      benefit: {
        ...item.benefit,
        behavior: "email-leak",
        evidence: "Try a@example.test in the form.",
      },
    },
    "incidental",
  );
  run();
  collect();
  processFindings(
    s.q,
    () => false,
    () => assert.fail("Unexpected GitHub activity"),
  );
  assert.equal(s.effects.length, 0);
});
