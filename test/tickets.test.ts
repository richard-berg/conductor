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

import {
  commission,
  type FindingSnapshot,
  verifyFinding,
} from "../src/commission.ts";
import { eligible, flow, target } from "../src/delivery.ts";
import { proactive } from "../src/capacity.ts";
import { planIssue } from "../src/intake.ts";
import { publicCopy } from "../src/tickets.ts";
function snapshot(): FindingSnapshot {
  return {
    bot: "publisher[bot]",
    base: assignment.base,
    ready: false,
    approved: false,
    prs: [],
    issue: {
      ...publicCopy(item),
      number: 33,
      state: "OPEN",
      author: { login: "publisher[bot]" },
      lastEditedAt: null,
      editor: null,
      labels: { totalCount: 0, nodes: [] },
      assignees: { totalCount: 0 },
      blockedBy: { totalCount: 0, nodes: [] },
      closedByPullRequestsReferences: { totalCount: 0 },
    },
  };
}
for (const mode of ["off", "report", "automatic"] as const)
  for (const delivery of [true, false])
    test(
      "confirmation precedes allocation " + mode + " delivery " + delivery,
      (t) => {
        const { s, collect, run } = setup(t);
        Object.assign(projects[project]!, {
          maintenance: mode,
          automaticDelivery: delivery,
        });
        const state = snapshot();
        const admit = () =>
          commission(
            s.q,
            () => true,
            () => state,
            () => "eligible",
          );
        collect();
        admit();
        assert.equal(s.q.status().length, 0);
        run();
        s.restart();
        admit();
        admit();
        if (mode !== "automatic") {
          assert.equal(s.q.status().length, 0);
          state.ready = true;
          state.issue.labels = { totalCount: 1, nodes: [{ name: "Ready" }] };
          admit();
          assert.equal(s.q.status().length, 0);
          state.approved = true;
          admit();
          admit();
        }
        assert.equal(s.q.status().length, 1);
        const job = JSON.parse(
          String(s.q.db.prepare("SELECT task FROM jobs").get()!.task),
        );
        assert.equal(job.issue, 33);
        assert.equal(!!proactive(job), mode === "automatic");
        verifyFinding(job, state);
        s.q.db
          .prepare(
            "INSERT INTO deliveries(root,project,job,stage,branch,updated) VALUES(?,?,?,'review','branch',1)",
          )
          .run(job.id, project, job.id);
        const f = flow(s.q, job)!;
        assert.equal(eligible(s.q, job, f), delivery);
        assert.equal(target(s.q, job, f).issue, 33);
        state.issue.body += " edit";
        assert.throws(() => verifyFinding(job, state));
        projects[project]!.maintenance = "off";
        s.restart();
        s.q.recover(s.now);
        assert.equal(
          s.q.status()[0]?.status,
          mode === "automatic" ? "held" : "queued",
        );
      },
    );
test("App authorship and a Ready label cannot authorize normal intake on either kind of board", (t) => {
  setup(t);
  const { issue } = snapshot();
  issue.labels = { totalCount: 1, nodes: [{ name: "Ready" }] };
  for (const board of [0, 123]) {
    projects[project]!.board = board;
    assert.equal(
      typeof planIssue(
        project,
        assignment.base,
        { Issue: 33, Title: item.title, Priority: "P2", BlockedBy: "" },
        issue,
        [],
      ),
      "string",
    );
  }
});
test("a blocked issue, conflicting PR or missing image cannot start a worker", (t) => {
  const { s, collect, run } = setup(t);
  projects[project]!.maintenance = "automatic";
  collect();
  run();
  const state = snapshot();
  const admit = () =>
    commission(
      s.q,
      () => true,
      () => state,
      () => "eligible",
    );
  state.issue.blockedBy = { totalCount: 1, nodes: [{ state: "OPEN" }] };
  admit();
  state.issue.blockedBy = { totalCount: 0, nodes: [] };
  state.prs.push({
    number: 44,
    title: "Address #33",
    body: "",
    headRefName: "fix",
  });
  admit();
  state.prs = [];
  commission(
    s.q,
    () => true,
    () => state,
    () => "waiting",
  );
  assert.equal(s.q.status().length, 0);
});

import { ownerReady } from "../src/commission.ts";
import { operator } from "../src/identity.ts";
test("only the current independent Ready transition counts", () => {
  const event = {
    event: "labeled",
    actor: { id: operator },
    label: { name: "Ready" },
  };
  assert.ok(ownerReady([event]));
  assert.ok(!ownerReady([event, { ...event, event: "unlabeled" }]));
  assert.ok(!ownerReady([{ ...event, performed_via_github_app: {} }]));
  assert.ok(!ownerReady([{ ...event, actor: { id: 123 } }]));
});
for (const status of ["queued", "downgrade", "veto", "interrupted"])
  test("approval after restart respects " + status, (t) => {
    const { s, collect, run } = setup(t);
    projects[project]!.maintenance = "automatic";
    collect();
    run();
    const state = snapshot();
    const admit = () =>
      commission(
        s.q,
        () => true,
        () => state,
        () => "eligible",
      );
    admit();
    const id = String(s.q.db.prepare("SELECT id FROM jobs").get()!.id);
    if (status === "interrupted") s.q.record(id, "running");
    if (status === "veto")
      s.q.db.exec("UPDATE jobs SET status='held',reason='explicit hold'");
    s.restart();
    if (status !== "queued") {
      projects[project]!.maintenance = "off";
      s.q.recover(s.now);
    }
    state.ready = state.approved = true;
    state.issue.labels = { totalCount: 1, nodes: [{ name: "Ready" }] };
    admit();
    admit();
    const rows = s.q.db
      .prepare("SELECT id,task,priority,status FROM jobs")
      .all();
    assert.equal(rows.length, 1);
    const row = rows[0]!,
      task = JSON.parse(String(row.task));
    const promote = status === "queued" || status === "downgrade";
    assert.equal(row.id, id);
    assert.equal(row.status, promote ? "queued" : "held");
    assert.equal(row.priority, promote ? 4 : 7);
    assert.equal(!!proactive(task), !promote);
    if (promote) {
      verifyFinding(task, state);
      state.approved = false;
      assert.throws(() => verifyFinding(task, state));
    }
  });

for (const audience of ["intended", "unintended"] as const)
  test(
    "Cantori recipient diagnostic for " +
      audience +
      " audience gates both tickets and workers",
    (t) => {
      const { s, run, tickets } = setup(t);
      const name = "cantori-attendance";
      const prior = projects[name]!;
      projects[name] = { ...prior, maintenance: "automatic" };
      t.after(() => {
        projects[name] = prior;
      });
      const finding = {
        ...item,
        title: "Restrict recipient details to authorized operators",
        benefit: {
          ...item.benefit,
          audience,
          behavior: "redirected-recipient-visibility",
          observed: "The mail view displays intended recipient details.",
          contract: "Only authorized operators can see original recipients.",
          evidence:
            audience === "intended"
              ? "Open redirected mail as an authorized operator."
              : "Open the public archive as an anonymous reader.",
          gain: "Keep recipient details within the operator group.",
        },
      };
      const allowed = audience === "unintended";
      assert.equal(
        recordFinding(
          s.q,
          { ...assignment, project: name },
          finding,
          "incidental",
        ),
        allowed ? "awaiting issue" : "discarded",
      );
      assert.match(
        String(s.q.db.prepare("SELECT plan FROM proposals").get()!.plan),
        allowed ? /Access outside/ : /Prior operator decision/,
      );
      run();
      s.restart();
      const state = snapshot();
      Object.assign(state.issue, publicCopy(finding));
      commission(
        s.q,
        () => true,
        () => state,
        () => "eligible",
      );
      assert.equal(tickets.length, Number(allowed));
      assert.equal(s.q.status().length, Number(allowed));
    },
  );

import { conductorReport } from "../src/pilot-scope.ts";
import { acceptReserve, nextReserve } from "../src/reserve.ts";
import { discoveryAllowed } from "../src/scope.ts";
import { snapshot as dashboard } from "../src/dashboard.ts";
import { lanes } from "../src/policy.ts";

test("directed Conductor can run an authorized source-only report and file once without commissioning code", (t) => {
  const { s, tickets, run } = setup(t);
  const name = "conductor";
  const prior = projects[name]!;
  projects[name] = { ...prior, automaticDelivery: true, maintenance: "report" };
  t.after(() => {
    projects[name] = prior;
  });
  const row = dashboard(s.q, s.now).projects.find((p) => p.name === name)!;
  assert.equal(row.maintenance, "report");
  assert.equal(row.automaticDelivery, true);
  assert.equal(row.autonomy, "directed");
  assert.equal(nextReserve(s.q, name), 0);
  for (const kind of ["issue", "maintenance", "initiative"] as const)
    assert.equal(discoveryAllowed(name, kind), false);
  const scan = conductorReport(assignment.base, s.now.toString(36));
  assert.equal(scan.kind, "audit");
  assert.ok(proactive(scan));
  assert.throws(() =>
    s.q.add({ ...scan, objective: "Start an unrelated proposal" }),
  );
  assert.throws(() => s.q.add({ ...scan, proposal: "plan" }));
  assert.throws(() => s.q.add({ ...scan, publish: true }));
  assert.throws(() => s.q.add({ ...scan, id: "strategy-conductor-1" }));
  s.q.add(scan);
  const lane = lanes[0]!,
    m = {
      owner: lane,
      at: s.now,
      windows: [
        {
          usedPercent: 1,
          windowDurationMins: 10080,
          resetsAt: s.now / 1000 + 3600,
        },
      ],
    };
  s.q.connect(lane, m, s.now);
  s.restart();
  assert.equal(s.q.preview(s.now)[0]?.wait, null);
  projects[name]!.maintenance = "off";
  assert.equal(s.q.route([{ lane, m }], s.now), undefined);
  projects[name]!.maintenance = "report";
  assert.equal(s.q.route([{ lane, m }], s.now)?.task.id, scan.id);
  const tree = "100644 blob " + scan.base + "\tindex.ts\0";
  const response = JSON.stringify([
    { ...item, mode: "fix", decision: null, dependsOn: null },
  ]);
  assert.equal(acceptReserve(s.q, scan, response, tree), 0);
  run();
  assert.equal(tickets.length, 0, "incomplete scans cannot file");
  s.q.finish(scan, lane, "complete", "fixture", 0, m, m, s.now);
  s.restart();
  projects[name]!.maintenance = "off";
  run();
  assert.equal(tickets.length, 0);
  projects[name]!.maintenance = "report";
  run();
  s.restart();
  run();
  assert.equal(tickets.length, 1);
  assert.equal(s.q.status().filter((j) => j.status === "queued").length, 0);
  let observations = 0;
  commission(
    s.q,
    () => true,
    () => {
      observations++;
      throw Error("Unexpected intake");
    },
    () => "eligible",
  );
  assert.equal(observations, 0);
  assert.equal(
    s.q.db
      .prepare(
        "SELECT count(*) n FROM jobs WHERE json_extract(task,'$.kind')='build'",
      )
      .get()?.n,
    0,
  );
});
