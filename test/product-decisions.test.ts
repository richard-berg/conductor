import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import type { IncomingMessage } from "node:http";
import { scenario } from "./scenario.ts";
import { recordFinding, type Finding } from "../src/benefit.ts";
import { processFindings, publicCopy } from "../src/tickets.ts";
import { commission } from "../src/commission.ts";
import { decision } from "../src/decision.ts";
import { inventory } from "../src/inventory.ts";
import { productActions, productPreview } from "../src/product-actions.ts";
import { productResponse } from "../src/product-http.ts";
import { productContext, workerQuestion } from "../src/product-questions.ts";
import {
  activeProducts,
  findingMatch,
  priorFinding,
  productHistory,
  productHold,
  requirementText,
  requirementBindings,
  questionApplies,
  decisionScope,
} from "../src/product-policy.ts";
import { decisionCli } from "../src/decision-cli.ts";
import { enqueue, planIssue } from "../src/intake.ts";
import { projects, type Task } from "../src/policy.ts";
import { decisionRecorder } from "../src/decision-recorder.ts";
import { eligible, flow } from "../src/delivery.ts";
import { acceptReserve } from "../src/reserve.ts";

const context = { release: "fixture", paused: false, delivery: true };
const token = "c".repeat(48),
  project = "tactus";
const item: Finding = {
  title: "Preserve both selected entries",
  acceptance: "Select two entries and verify both are preserved on reload.",
  source: "index.ts",
  line: 5,
  benefit: {
    behavior: "restore-selected-entries",
    audience: "intended",
    users: "Authorized mail operators",
    workflow: "Inspect the selected data.",
    observed: "The result loses a selected entry.",
    contract: "The specification requires every selected entry.",
    evidence: "Select two entries and inspect the output.",
    gain: "Retain all selected data.",
    loss: null,
    intent: "regression",
    sensitive: false,
    risk: "Private risk goes here.",
    alternatives: "Use a different selector.",
    recommendation: "Restore the documented behavior.",
    implementation: "Use a map",
  },
};
const scan: Task = {
  id: "reserve-synthetic",
  project,
  kind: "audit",
  planning: true,
  paths: [],
  base: "a".repeat(40),
  priority: 6,
  objective: "Inspect selected data",
};
const changed = (fields: Partial<Finding["benefit"]>): Finding => ({
  ...item,
  title: "Restore the selection on reload",
  benefit: { ...item.benefit, ...fields },
});
const question = {
  key: "storage",
  behavior: "Use the audited adapter",
  audience: "Internal operators",
  assumptions: "Isolated storage only",
  rule: "Select an approved storage provider",
  requirement: "Store entries through an audited adapter.",
};
function board(
  n = 71,
  extra = "",
  title = "Retain the selected entries",
  lastEditedAt: string | null = null,
): Task {
  const plan = planIssue(
    project,
    scan.base,
    { Issue: n, Title: title, Priority: "P2", BlockedBy: "" },
    {
      state: "OPEN",
      author: { login: "richard-berg" },
      editor: lastEditedAt ? { login: "richard-berg" } : null,
      lastEditedAt,
      number: n,
      title,
      body: question.requirement + extra,
      labels: { totalCount: 1, nodes: [{ name: "Ready" }] },
      assignees: { totalCount: 0 },
      closedByPullRequestsReferences: { totalCount: 0 },
    },
    [],
  );
  if (typeof plan === "string") throw Error(plan);
  return plan;
}
function fixture(t: test.TestContext) {
  const s = scenario(t),
    prior = projects[project]!;
  projects[project] = {
    ...prior,
    maintenance: "automatic",
    automaticDelivery: true,
  };
  t.after(() => {
    projects[project] = prior;
  });
  const actions = () =>
    productActions(
      s.q,
      token,
      () => context,
      () => s.now,
    );
  const show = (id: string) => productPreview(s.q, id, context, s.now)!;
  const submit = (
    root: string,
    action: string,
    details: { change?: string; followUp?: number } = {},
  ) => {
    const offer = show(root).offers.find((o) => o.action === action);
    assert.ok(offer, "missing offer " + action);
    return actions().submit(token, root, randomUUID(), "dashboard", {
      selection: offer.selection,
      rationale: "private reasoning",
      ...details,
    });
  };
  const finding = () => {
    assert.equal(recordFinding(s.q, scan, item, "scan"), "awaiting issue");
    return String(s.q.db.prepare("SELECT id FROM proposals").get()!.id);
  };
  const hold = (
    task: Task,
    rule = question.rule,
    fields: Partial<typeof question> = {},
  ) => {
    s.q.add(task);
    s.q.db
      .prepare(
        "UPDATE jobs SET status='held',reason='Worker reported a blocker. See result.md' WHERE id=?",
      )
      .run(task.id);
    workerQuestion(s.q, task, { ...question, rule, ...fields }, context);
  };
  return { s, show, actions, submit, finding, hold };
}
test("reject before a rescan, issue, notification or worker, including a renamed repository", (t) => {
  const { s, show, finding, submit } = fixture(t);
  const id = finding(),
    record = submit(id, "reject");
  s.restart();
  projects[project]!.repository = "tactus-project/tactus";
  const again = changed({ implementation: "Use an indexed list" });
  assert.equal(recordFinding(s.q, scan, again, "scan"), "suppressed");
  assert.equal(recordFinding(s.q, scan, again, "incidental"), undefined);
  assert.equal(findingMatch(s.q, project, again)?.id, record.id);
  assert.equal(findingMatch(s.q, "cantori-attendance", again), undefined);
  assert.equal(
    findingMatch(
      s.q,
      project,
      changed({ behavior: "remove-selected-entries" }),
    ),
    undefined,
  );
  processFindings(
    s.q,
    () => true,
    () => assert.fail("unexpected issue filing"),
  );
  commission(
    s.q,
    () => true,
    () => assert.fail("unexpected commissioning"),
  );
  assert.equal(s.q.db.prepare("SELECT count(*) n FROM notices").get()?.n, 0);
  assert.equal(s.q.status().length, 0);
  assert.match(show(id).history[0]!.rationale, /private reasoning/);
  assert.doesNotMatch(
    JSON.stringify(publicCopy(item)),
    /private reasoning|Private risk|Use a map/,
  );
  const superseding = submit(id, "reconsider");
  assert.equal(superseding.supersedes, record.id);
  assert.equal(productHistory(s.q).length, 2);
  assert.equal(findingMatch(s.q, project, again), undefined);
  assert.equal(recordFinding(s.q, scan, item, "scan"), "awaiting issue");
  assert.equal(s.q.status().length, 0);
});
test("implementation rejection spares other methods and keeps changed assumptions reviewable once", (t) => {
  const { s, submit, finding } = fixture(t);
  submit(finding(), "decline");
  assert.equal(
    recordFinding(s.q, scan, changed({}), "incidental"),
    "suppressed",
  );
  assert.equal(
    recordFinding(
      s.q,
      scan,
      changed({ implementation: "Use an indexed list" }),
      "scan",
    ),
    "awaiting issue",
  );
  for (const [field, variant] of [
    [
      "audience",
      changed({ users: "Anonymous archive readers", audience: "unintended" }),
    ],
    [
      "evidence",
      changed({ evidence: "A second reproducer demonstrates corruption." }),
    ],
    ["requirements", changed({ contract: "A new rule requires persistence." })],
  ] as const) {
    assert.equal(recordFinding(s.q, scan, variant, "scan"), "operator");
    assert.match(
      findingMatch(s.q, project, variant)!.reason,
      new RegExp(field),
    );
    assert.equal(recordFinding(s.q, scan, variant, "scan"), undefined);
  }
  assert.equal(s.q.db.prepare("SELECT count(*) n FROM notices").get()?.n, 3);
});
test("an explored citation still admits material evidence to private review", (t) => {
  const { s, submit } = fixture(t);
  const run = (i: Finding) =>
    acceptReserve(
      s.q,
      scan,
      JSON.stringify([{ ...i, mode: "fix", decision: null, dependsOn: null }]),
      "100644 blob " + scan.base + "\tindex.ts\0",
    );
  run(item);
  submit(
    String(s.q.db.prepare("SELECT id FROM proposals").get()?.id),
    "reject",
  );
  run(changed({ evidence: "A new failure appears after a restart." }));
  assert.equal(
    s.q.db
      .prepare("SELECT count(*) n FROM proposals WHERE state='operator'")
      .get()?.n,
    1,
  );
});
test("stale and malformed decisions cannot affect reservations, one shared receipt survives restart", (t) => {
  const { s, show, actions, finding } = fixture(t),
    id = finding();
  const input = {
    selection: show(id).offers[0]!.selection,
    rationale: "private reason",
  };
  const key = randomUUID();
  assert.throws(() => actions().submit("wrong", id, key, "cli", input));
  assert.throws(() =>
    actions().submit(token, id, key, "cli", { ...input, rationale: "  " }),
  );
  s.q.db.exec("UPDATE proposals SET state='filing'");
  assert.throws(() => actions().submit(token, id, key, "cli", input));
  assert.deepEqual(productHistory(s.q), []);
  s.q.db.exec("UPDATE proposals SET state='awaiting issue'");
  const r = actions().submit(token, id, key, "cli", input);
  s.restart();
  assert.deepEqual(actions().inspect(key), r);
  assert.deepEqual(
    actions().submit(token, id, randomUUID(), "dashboard", input),
    r,
  );
  assert.throws(() =>
    actions().submit(token, id, key, "cli", { ...input, rationale: "other" }),
  );
  assert.equal(productHistory(s.q).length, 1);
});
test("retitled board work is fenced before admission and reconsideration never revives old work", (t) => {
  const { s, submit } = fixture(t),
    first = board(),
    same = board(72, "", "A different title"),
    other = board(73, "\n\nAdditional scope");
  s.q.add(first);
  s.q.add(same);
  const result = submit(first.id, "reject");
  assert.equal(result.affected.length, 2);
  assert.ok(s.q.status().every((r) => r.status === "held"));
  assert.equal(enqueue(s.q, board(74)), false);
  assert.equal(productHold(s.q, other), undefined);
  submit(first.id, "reconsider");
  assert.ok(productHold(s.q, first));
  assert.equal(decision(s.q, first.id, context)!.retired, true);
  assert.equal(productHold(s.q, board(74)), undefined);
});
test("plain closure sets no policy and in-flight work cannot be retargeted", (t) => {
  const { s, show } = fixture(t),
    t1 = board();
  s.q.add(t1);
  s.q.db.exec("UPDATE jobs SET status='running'");
  assert.equal(show(t1.id).offers.length, 0);
  s.q.db
    .prepare(
      "INSERT INTO deliveries(root,job,project,stage,branch,updated) VALUES(?,?,?,'closed','fixture',?)",
    )
    .run(t1.id, t1.id, project, s.now);
  assert.equal(show(t1.id).offers.length, 0);
  assert.deepEqual(productHistory(s.q), []);
  assert.equal(productHold(s.q, board(75)), undefined);
});
test("one exact answer settles affected holds across replacement and a new issue paragraph without erasing another question", (t) => {
  const { s, submit, hold, show } = fixture(t),
    first = board(),
    peer = { ...board(), id: "other-assignment" };
  hold(first);
  hold(peer);
  const result = submit(first.id, "resolve", { change: "Use adapter A only." });
  assert.equal(result.affected.length, 2);
  assert.equal(show(peer.id).questions![0]?.state, "resolved");
  const next = {
    ...board(
      71,
      "\n\nAdd encrypted export support.",
      "Retain entries and support encrypted exports",
      "2026-12-20T12:00:00Z",
    ),
    id: "replace-example",
  };
  s.q.add(next);
  s.q.db
    .prepare(
      "INSERT INTO deliveries(root,job,project,stage,branch,updated) VALUES(?,?,?,'held','fixture',?)",
    )
    .run(first.id, next.id, project, s.now);
  assert.notEqual(next.boardDigest, first.boardDigest);
  assert.equal(
    requirementText(next),
    question.requirement + "\n\nAdd encrypted export support.",
  );
  assert.equal(show(first.id).questions?.[0]?.state, "scope changed");
  assert.equal(productContext(s.q, next), "");
  assert.ok(productHold(s.q, next));
  workerQuestion(s.q, next, question, context);
  assert.equal(show(first.id).questions?.[0]?.state, "scope changed");
  assert.equal(productContext(s.q, next), "");
  workerQuestion(
    s.q,
    next,
    {
      ...question,
      key: "export",
      behavior: "Add encrypted exports",
      requirement: "Add encrypted export support.",
    },
    context,
  );
  s.restart();
  const view = show(first.id);
  assert.deepEqual(
    view.questions?.map((q) => q.state),
    ["resolved", "pending"],
  );
  assert.ok(view.questions![0]?.requirementsChanged);
  assert.equal(view.journal?.length, 3);
  assert.match(productContext(s.q, next), /Use adapter A only/);
  assert.doesNotMatch(productContext(s.q, next), /private reasoning/);
  assert.ok(productHold(s.q, next));
  assert.ok(!eligible(s.q, next, flow(s.q, next)!));
  assert.equal(productHistory(s.q).length, 1);
});
test("dependency approval leaves image installation, veto and independent findings intact", (t) => {
  const { s, submit, hold } = fixture(t),
    first = board();
  hold(first);
  s.q.db.exec(
    "INSERT INTO controls VALUES('veto:board-tactus-71','held'); INSERT INTO panel_results VALUES('security','board-tactus-71','security','repair','private finding')",
  );
  const view = () => decision(s.q, first.id, context)!;
  decisionRecorder(s.q, token, () => context).observe({
    id: "image",
    root: first.id,
    revision: view().revision,
    source: "fixture",
    rationale: "Missing installation",
    reason: "image-missing",
    topic: { ...question, key: "image" },
  });
  submit(first.id, "resolve", { change: "Use the dependency." });
  const v = view();
  assert.equal(v.needsDecision, false);
  assert.equal(v.scheduled, false);
  for (const prefix of ["image-missing:", "veto", "findings"])
    assert.ok(v.blockers.some((b) => b.id.startsWith(prefix)));
  assert.equal(v.approval, false);
  submit(first.id, "reopen");
  assert.equal(view().needsDecision, true);
});
test("deferred benchmark follows its own issue without commissioning work", (t) => {
  const { s, submit, hold } = fixture(t),
    first = board();
  hold(first);
  assert.throws(() =>
    submit(first.id, "defer", { change: "Run benchmark", followUp: 71 }),
  );
  submit(first.id, "defer", { change: "Run benchmark", followUp: 72 });
  assert.equal(s.q.status().length, 1);
  s.restart();
  const next = board(72);
  s.q.add(next);
  assert.equal(
    decision(s.q, next.id, context)!.obligations[0]?.change,
    "Run benchmark",
  );
  assert.match(productContext(s.q, next), /Run benchmark/);
  assert.doesNotMatch(productContext(s.q, next), /private reasoning/);
});
test("CLI and authenticated dashboard protocol use the same revision and never follow external input", async (t) => {
  const { s, actions, finding } = fixture(t),
    id = finding();
  const path = "/api/v1/product/" + id;
  const post = (body: string, auth: string, control: boolean) => {
    const req = Object.assign(Readable.from([Buffer.from(body)]), {
      method: "POST",
      headers: {
        "x-control": auth,
        "x-protocol": "1",
        "x-source": "cli",
        "content-type": "application/json",
        "content-length": String(Buffer.byteLength(body)),
        "x-request": randomUUID(),
      },
    });
    return productResponse(
      req as unknown as IncomingMessage,
      path,
      token,
      control,
      actions(),
    );
  };
  assert.equal((await post("{}", "wrong", true)).status, 403);
  assert.equal((await post("{}", token, false)).status, 403);
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(init.redirect, "error");
    const origin = "http://127.0.0.1:43127";
    if (url === origin) return new Response('nonce="' + token + '"');
    assert.equal(url, origin + path);
    if (!init.method) return Response.json(actions().inspect(id));
    const result = await post(
      String(init.body),
      new Headers(init.headers).get("x-control")!,
      true,
    );
    return Response.json(result.body, { status: result.status });
  });
  assert.equal(
    await decisionCli([id, "--product"], undefined, async (view) => ({
      selection: view.offers[0]!.selection,
      rationale: "fixture",
      change: undefined,
      followUp: undefined,
    })),
    0,
  );
  assert.equal(productHistory(s.q)[0]?.action, "reject");
});

test("a paraphrased rejected finding stays suppressed before incidental filing", (t) => {
  const { s, finding, submit } = fixture(t);
  const rejected = submit(finding(), "reject");
  s.restart();
  const alias = changed({ behavior: "recover-chosen-items" });
  assert.equal(priorFinding(s.q, project, alias)?.id, rejected.id);
  assert.equal(recordFinding(s.q, scan, alias, "incidental"), "suppressed");
  assert.equal(findingMatch(s.q, project, alias)?.state, "suppressed");
  assert.equal(
    findingMatch(
      s.q,
      project,
      changed({
        behavior: "preserve-selection",
        implementation: "Another method",
      }),
    )?.state,
    "suppressed",
  );
  assert.equal(
    findingMatch(
      s.q,
      project,
      changed({
        behavior: "recover-chosen-items",
        users: "External recipients",
      }),
    )?.state,
    "review",
  );
  assert.equal(
    findingMatch(
      s.q,
      project,
      changed({ behavior: "unclassified-selection-operation" }),
    )?.state,
    "review",
  );
  assert.equal(findingMatch(s.q, "cantori-attendance", alias), undefined);
  processFindings(
    s.q,
    () => true,
    () => assert.fail("unexpected issue filing"),
  );
  commission(
    s.q,
    () => true,
    () => assert.fail("unexpected commissioning"),
  );
  assert.equal(s.q.db.prepare("SELECT count(*) n FROM notices").get()?.n, 0);
  assert.equal(s.q.status().length, 0);
  submit(rejected.target, "reconsider");
  assert.equal(findingMatch(s.q, project, alias), undefined);
});

test("editing a separate audience paragraph invalidates the answer and worker context", (t) => {
  const { s, hold, submit, show } = fixture(t);
  const first = board(71, "\n\nOnly internal operators may inspect entries.");
  hold(first);
  submit(first.id, "resolve", { change: "Use adapter A only." });
  assert.match(productContext(s.q, first), /Use adapter A only/);
  const next = {
    ...board(71, "\n\nExternal recipients may inspect entries."),
    id: "changed-audience",
  };
  s.q.add(next);
  s.q.db
    .prepare(
      "INSERT INTO deliveries(root,job,project,stage,branch,updated) VALUES(?,?,?,'held','fixture',?)",
    )
    .run(first.id, next.id, project, s.now);
  s.restart();
  assert.equal(show(first.id).questions?.[0]?.state, "scope changed");
  assert.match(productHold(s.q, next) ?? "", /changed product question/);
  assert.doesNotMatch(
    productContext(s.q, next),
    /Use adapter A only|private reasoning/,
  );
  assert.ok(!eligible(s.q, next, flow(s.q, next)!));
});

test("a changed governing rule opens a distinct hold and suppresses the obsolete answer", (t) => {
  const { s, hold, submit, show } = fixture(t),
    first = board();
  hold(first);
  submit(first.id, "resolve", { change: "Use adapter A only." });
  const revised = {
    ...question,
    rule: "Select a provider approved for the revised retention rule",
  };
  workerQuestion(s.q, first, revised, context);
  s.restart();
  workerQuestion(s.q, first, { ...revised, key: "storage-again" }, context);
  const view = show(first.id);
  assert.deepEqual(
    view.questions?.map((q) => q.state),
    ["resolved", "pending"],
  );
  assert.equal(view.journal?.length, 3);
  assert.equal(view.journal?.at(-1)?.rationale, revised.rule);
  assert.ok(productHold(s.q, first));
  assert.doesNotMatch(
    productContext(s.q, first),
    /Use adapter A only|private reasoning/,
  );
  submit(first.id, "resolve", { change: "Use adapter B only." });
  assert.match(productContext(s.q, first), /Use adapter B only/);
  assert.doesNotMatch(
    productContext(s.q, first),
    /Use adapter A only|private reasoning/,
  );
});

test("shared answers cannot cross governing rules", (t) => {
  const { hold, submit, show } = fixture(t),
    first = board(),
    peer = { ...board(), id: "different-rule" };
  hold(first);
  hold(peer, "Use a provider approved for a different retention rule");
  const answer = submit(first.id, "resolve", { change: "Use adapter A only." });
  assert.deepEqual(answer.affected, [first.id]);
  assert.equal(show(peer.id).questions?.[0]?.state, "pending");
});

test("a shared deferral survives a partial reopen until its last assignment reopens", (t) => {
  const { s, hold, submit, show } = fixture(t),
    first = board(),
    peer = { ...board(), id: "shared-benchmark" };
  hold(first);
  hold(peer);
  const receipt = submit(first.id, "defer", {
    change: "Run benchmark",
    followUp: 72,
  });
  assert.equal(receipt.affected.length, 2);
  const next = board(72);
  s.q.add(next);
  const reopened = submit(first.id, "reopen");
  assert.equal(reopened.supersedes, receipt.id);
  assert.deepEqual(reopened.affected, [first.id]);
  s.restart();
  assert.equal(show(first.id).questions?.[0]?.state, "pending");
  assert.equal(show(peer.id).questions?.[0]?.state, "resolved");
  assert.equal(show(next.id).obligations?.length, 1);
  assert.equal(show(next.id).obligations?.[0]?.change, "Run benchmark");
  assert.match(productContext(s.q, next), /Run benchmark/);
  assert.doesNotMatch(productContext(s.q, first), /Run benchmark/);
  assert.match(productContext(s.q, peer), /Run benchmark/);
  submit(peer.id, "reopen");
  assert.equal(show(next.id).obligations?.length, 0);
  assert.equal(productContext(s.q, next), "");
  assert.ok(!activeProducts(s.q, project).some((r) => r.id === receipt.id));
  assert.deepEqual(
    productHistory(s.q).find((r) => r.id === receipt.id),
    receipt,
  );
});

test("the issue publisher receives only public finding fields after a private decline", (t) => {
  const { s, submit, finding } = fixture(t);
  const receipt = submit(finding(), "decline");
  const alternative = changed({ implementation: "Use an indexed list" });
  assert.equal(recordFinding(s.q, scan, alternative, "scan"), "awaiting issue");
  const writes: ReturnType<typeof publicCopy>[] = [];
  processFindings(
    s.q,
    () => true,
    () => ({
      bot: "fixture",
      list: () => [],
      create: (copy) => {
        writes.push(copy);
        return {
          ...copy,
          number: 72,
          state: "open",
          user: { login: "fixture" },
        };
      },
    }),
  );
  assert.deepEqual(writes, [publicCopy(alternative)]);
  assert.doesNotMatch(
    JSON.stringify(writes),
    /private reasoning|Private risk|Use a map|Use an indexed list/,
  );
  assert.ok(!JSON.stringify(writes).includes(receipt.id));
  assert.equal(
    s.q.db.prepare("SELECT count(*) n FROM proposals WHERE state='filed'").get()
      ?.n,
    1,
  );
});

function replacement(
  f: ReturnType<typeof fixture>,
  number: number,
  paragraphs: string[],
) {
  const first = board(number);
  f.hold(first);
  const receipt = f.submit(first.id, "resolve", {
    change: "Use adapter A only.",
  });
  const next = {
    ...board(
      number,
      "\n\n" + paragraphs.join("\n\n"),
      "Revised requirements",
      "2026-12-21T12:00:00Z",
    ),
    id: "replacement-" + number,
  };
  assert.notEqual(first.boardDigest, next.boardDigest);
  assert.equal(
    requirementText(next),
    [question.requirement, ...paragraphs].join("\n\n"),
  );
  f.s.q.add(next);
  f.s.q.db.prepare("UPDATE jobs SET status='held' WHERE id=?").run(next.id);
  f.s.q.db
    .prepare(
      "INSERT INTO deliveries(root,job,project,stage,branch,updated) VALUES(?,?,?,'held',?,?)",
    )
    .run(first.id, next.id, project, "fixture-" + number, f.s.now);
  return { first, next, receipt };
}

test("arbitrary independent additions require fresh original evidence and a separate binding for every paragraph", (t) => {
  const f = fixture(t);
  const additions = [
    "Support configurable column widths.",
    "Provide keyboard navigation between tabs.",
  ];
  const { first, next, receipt } = replacement(f, 81, additions);
  const observe = (index: number) =>
    workerQuestion(
      f.s.q,
      next,
      {
        ...question,
        key: "additional-" + index,
        behavior: "Independent operation " + index,
        requirement: additions[index]!,
        rule: "Choose the interaction for operation " + index,
      },
      context,
    );
  observe(0);
  observe(1);
  assert.equal(f.show(first.id).questions?.[0]?.state, "scope changed");
  assert.equal(productContext(f.s.q, next), "");
  workerQuestion(f.s.q, next, { ...question, key: "repeated-choice" }, context);
  f.s.restart();
  const view = f.show(first.id);
  assert.deepEqual(
    view.questions?.map((r) => r.state),
    ["resolved", "pending", "pending"],
  );
  assert.equal(view.journal?.length, 4);
  const answer = view.questions![0]!;
  const offer = view.offers.find((o) => o.action === "resolve")!;
  assert.deepEqual(offer.affected[0]?.retained, [answer.id]);
  assert.ok(offer.label.includes(answer.key));
  assert.ok(productHold(f.s.q, next));
  assert.ok(!eligible(f.s.q, next, flow(f.s.q, next)!));
  const worker = productContext(f.s.q, next);
  assert.match(worker, /Use adapter A only/);
  for (const secret of [
    receipt.id,
    receipt.rationale,
    receipt.source,
    question.rule,
  ])
    assert.ok(!worker.includes(secret));
  assert.equal(productContext(f.s.q, { ...scan, parent: next.id }), "");
  const firstChoice = f.submit(first.id, "resolve", {
    change: "Use the current column width setting.",
  });
  assert.deepEqual(firstChoice.pins[0]?.retained, [answer.id]);
  assert.ok(productHold(f.s.q, next));
  f.submit(first.id, "resolve", {
    change: "Keep the current navigation order.",
  });
  f.s.restart();
  assert.equal(productHold(f.s.q, next), undefined);
  assert.deepEqual(
    f.show(first.id).questions?.map((r) => r.state),
    ["resolved", "resolved", "resolved"],
  );
  const result = decision(f.s.q, first.id, context)!;
  assert.equal(result.approval, false);
  assert.equal(result.scheduled, false);
});

test("unaccounted additions never inherit an answer from wording or an unchanged worker report", (t) => {
  const f = fixture(t);
  for (const [i, paragraphs] of [
    ["Add anonymous downloads."],
    ["Add analytics collection."],
    ["Add permanent retention."],
    ["Add automatic deletion."],
    ["Add unit tests."],
    ["Add regression tests.", "Add anonymous downloads."],
    ["Provide another view.", "Provide another view."],
    ["Provide another view.", "Stop."],
  ].entries()) {
    const { first, next } = replacement(f, 90 + i, paragraphs);
    workerQuestion(f.s.q, next, question, context);
    const view = f.show(first.id);
    assert.equal(view.questions?.[0]?.state, "scope changed");
    assert.equal(view.journal?.length, 2);
    assert.ok(view.blockers?.some((b) => b.id === "scope:storage"));
    assert.equal(productContext(f.s.q, next), "");
    assert.ok(productHold(f.s.q, next));
    assert.ok(!eligible(f.s.q, next, flow(f.s.q, next)!));
    assert.equal(decision(f.s.q, first.id, context)?.approval, false);
  }
});

test("independence rejects conflicting, ambiguous, incomplete or differently scoped evidence", (t) => {
  const f = fixture(t);
  const extra = "Provide configurable display settings.";
  const variants = [
    { audience: "Archive readers" },
    { assumptions: "Shared storage" },
    { behavior: question.behavior },
    { behavior: question.behavior.toUpperCase() },
    { requirement: "" },
    { requirement: question.requirement },
    {},
    {},
  ];
  for (const [i, fields] of variants.entries()) {
    const { first, next } = replacement(
      f,
      110 + i,
      i === 7 ? [extra, "Add a second display mode."] : [extra],
    );
    workerQuestion(f.s.q, next, question, context);
    const independent = {
      ...question,
      key: "display",
      behavior: "Configure the display",
      requirement: extra,
      ...fields,
    };
    workerQuestion(f.s.q, next, independent, context);
    if (i === 6)
      workerQuestion(
        f.s.q,
        next,
        {
          ...independent,
          key: "alternate",
          behavior: "Choose another display configuration",
        },
        context,
      );
    const view = f.show(first.id);
    assert.equal(view.questions?.[0]?.state, "scope changed", String(i));
    assert.ok(productHold(f.s.q, next));
    assert.doesNotMatch(
      productContext(f.s.q, next),
      /Use adapter A only|private reasoning/,
    );
    assert.ok(!eligible(f.s.q, next, flow(f.s.q, next)!));
    const answer = view.journal!.find((e) => e.event.outcome === "resolved")!;
    assert.equal(
      questionApplies(
        answer,
        decisionScope(next, first.id).scope,
        requirementBindings(next),
      ),
      false,
    );
  }
});

test("an independent answer recorded before reobservation cannot retroactively clear changed scope", (t) => {
  const f = fixture(t);
  const extra = "Support configurable column widths.";
  const { first, next } = replacement(f, 120, [extra]);
  workerQuestion(
    f.s.q,
    next,
    {
      ...question,
      key: "columns",
      behavior: "Configure column widths",
      requirement: extra,
    },
    context,
  );
  const receipt = f.submit(first.id, "resolve", {
    change: "Use the existing column widths.",
  });
  assert.equal(receipt.pins[0]?.retained, undefined);
  workerQuestion(f.s.q, next, question, context);
  f.s.restart();
  assert.equal(f.show(first.id).questions?.[0]?.state, "scope changed");
  assert.ok(productHold(f.s.q, next));
  assert.doesNotMatch(productContext(f.s.q, next), /Use adapter A only/);
});

test("peer answers ignore local keys and retain semantic, governing and requirements boundaries", (t) => {
  const { s, hold, show, submit } = fixture(t);
  const first = board();
  const equivalent = {
    ...board(71, "", "Retitled storage requirement"),
    id: "equivalent-peer",
  };
  hold(first);
  hold(equivalent, question.rule, { key: "adapter-selection" });
  const excluded = [
    {
      task: { ...board(), id: "different-audience" },
      fields: { audience: "Archive readers" },
    },
    {
      task: { ...board(), id: "different-assumptions" },
      fields: { assumptions: "Shared storage" },
    },
    {
      task: { ...board(), id: "different-behavior" },
      fields: { behavior: "Replace the audited adapter" },
    },
    {
      task: { ...board(), id: "different-governing-rule" },
      fields: { rule: "Apply the external storage policy" },
    },
    { task: { ...board(), id: "unbound-peer" }, fields: { requirement: "" } },
    {
      task: {
        ...board(71, "\n\nAdd anonymous downloads."),
        id: "different-binding",
      },
      fields: {},
    },
    { task: board(72), fields: {} },
  ];
  for (const { task, fields } of excluded)
    hold(task, question.rule, { key: "local-question", ...fields });
  const local = show(first.id).questions![0]!;
  const peer = show(equivalent.id).questions![0]!;
  for (const action of ["resolve", "defer"]) {
    const offer = show(first.id).offers.find((o) => o.action === action)!;
    assert.deepEqual(
      offer.affected.map(({ root, previous }) => [root, previous]),
      [
        [first.id, local.id],
        [equivalent.id, peer.id],
      ],
    );
  }
  const receipt = submit(first.id, "resolve", {
    change: "Use adapter A only.",
  });
  s.restart();
  assert.deepEqual(receipt.affected, [first.id, equivalent.id]);
  assert.equal(show(equivalent.id).questions?.[0]?.key, "adapter-selection");
  assert.equal(show(equivalent.id).questions?.[0]?.state, "resolved");
  const worker = productContext(s.q, equivalent);
  assert.match(worker, /Use adapter A only/);
  assert.ok(!worker.includes(receipt.id));
  assert.doesNotMatch(
    worker,
    /private reasoning|\/product#|Select an approved storage provider/,
  );
  for (const { task } of excluded) {
    assert.equal(show(task.id).questions?.[0]?.state, "pending", task.id);
    assert.equal(productContext(s.q, task), "");
    assert.ok(productHold(s.q, task));
  }
  assert.ok(s.q.status().every((r) => r.status === "held"));
  assert.equal(productHistory(s.q).length, 1);
});

test("a newly matching peer invalidates the displayed selection before either answer is recorded", (t) => {
  const { s, hold, show, actions } = fixture(t);
  const first = board();
  hold(first);
  const selection = show(first.id).offers.find(
    (o) => o.action === "resolve",
  )!.selection;
  const peer = { ...board(), id: "late-peer" };
  hold(peer, question.rule, { key: "provider-choice" });
  assert.throws(
    () =>
      actions().submit(token, first.id, randomUUID(), "cli", {
        selection,
        rationale: "private reasoning",
        change: "Use adapter A only.",
      }),
    /Stale product selection/,
  );
  assert.deepEqual(productHistory(s.q), []);
  for (const task of [first, peer]) {
    assert.equal(show(task.id).questions?.[0]?.state, "pending");
    assert.equal(productContext(s.q, task), "");
  }
});

test("private proposal answers recognize aliases without settling ambiguous or opposite behavior", (t) => {
  const { s, submit } = fixture(t);
  const original = changed({ intent: "uncertain" });
  assert.equal(recordFinding(s.q, scan, original, "scan"), "operator");
  const id = String(s.q.db.prepare("SELECT id FROM proposals").get()!.id);
  const receipt = submit(id, "resolve", {
    change: "Keep the private selection policy.",
  });
  s.restart();
  const alias = changed({
    intent: "uncertain",
    behavior: "recover-chosen-items",
    implementation: "Another method",
  });
  assert.equal(findingMatch(s.q, project, alias)?.id, receipt.id);
  assert.equal(recordFinding(s.q, scan, alias, "incidental"), "settled");
  assert.equal(recordFinding(s.q, scan, alias, "scan"), undefined);
  assert.equal(
    findingMatch(
      s.q,
      project,
      changed({ ...alias.benefit, users: "External recipients" }),
    )?.state,
    "review",
  );
  assert.equal(
    findingMatch(
      s.q,
      project,
      changed({
        ...alias.benefit,
        evidence: "A new reproducer changes the impact.",
      }),
    )?.state,
    "review",
  );
  assert.equal(
    findingMatch(
      s.q,
      project,
      changed({
        ...alias.benefit,
        behavior: "unclassified-selection-operation",
      }),
    )?.state,
    "review",
  );
  for (const behavior of [
    "remove-selected-entries",
    "delete-chosen-items",
    "discard-selection",
  ]) {
    const opposite = changed({ ...alias.benefit, behavior });
    assert.equal(findingMatch(s.q, project, opposite), undefined);
    assert.equal(priorFinding(s.q, project, opposite), undefined);
  }
  assert.equal(findingMatch(s.q, "cantori-attendance", alias), undefined);
  assert.equal(
    s.q.db.prepare("SELECT count(*) n FROM notices WHERE seen=0").get()?.n,
    0,
  );
  assert.equal(s.q.status().length, 0);
  const copy = JSON.stringify(publicCopy(alias));
  assert.doesNotMatch(
    copy,
    /private reasoning|private selection policy|Another method/,
  );
  assert.ok(!copy.includes(receipt.id));
  submit(id, "reconsider");
  assert.equal(findingMatch(s.q, project, alias), undefined);
  assert.equal(productHistory(s.q).length, 2);
});

test("successive additions require fresh observations and explicit retention at each revision", (t) => {
  const f = fixture(t);
  const columns = {
    ...question,
    key: "columns",
    behavior: "Configure column widths",
    requirement: "Support configurable column widths.",
    rule: "Choose the initial column widths",
  };
  const navigation = {
    ...question,
    key: "navigation",
    behavior: "Navigate between tabs",
    requirement: "Provide keyboard navigation between tabs.",
    rule: "Choose the navigation order",
  };
  for (const [i, confirmBoth] of [true, false].entries()) {
    const number = 130 + i;
    const { first, next } = replacement(f, number, [columns.requirement]);
    workerQuestion(f.s.q, next, question, context);
    workerQuestion(f.s.q, next, columns, context);
    const original = f.show(first.id).questions![0]!;
    const second = f.submit(first.id, "resolve", {
      change: "Use the saved widths.",
    });
    assert.deepEqual(second.pins[0]?.retained, [original.id]);
    assert.equal(productHold(f.s.q, next), undefined);
    const intermediate = f.show(first.id).questions![1]!;
    const last = {
      ...board(
        number,
        "\n\n" + columns.requirement + "\n\n" + navigation.requirement,
      ),
      id: "third-revision-" + number,
    };
    f.s.q.add(last);
    f.s.q.db.prepare("UPDATE jobs SET status='held' WHERE id=?").run(last.id);
    f.s.q.db
      .prepare("UPDATE deliveries SET job=? WHERE root=?")
      .run(last.id, first.id);
    workerQuestion(f.s.q, last, navigation, context);
    if (confirmBoth) workerQuestion(f.s.q, last, question, context);
    assert.equal(f.show(first.id).questions![0]?.state, "scope changed");
    assert.doesNotMatch(productContext(f.s.q, last), /Use adapter A only/);
    workerQuestion(f.s.q, last, columns, context);
    f.s.restart();
    const view = f.show(first.id);
    assert.deepEqual(
      view.questions?.map((q) => q.state),
      [confirmBoth ? "resolved" : "scope changed", "resolved", "pending"],
    );
    assert.equal(view.journal?.length, 5);
    assert.ok(productHold(f.s.q, last));
    assert.ok(!eligible(f.s.q, last, flow(f.s.q, last)!));
    const expected = confirmBoth
      ? [original.id, intermediate.id]
      : [intermediate.id];
    for (const action of ["resolve", "defer"]) {
      const offer = view.offers.find((o) => o.action === action)!;
      assert.deepEqual(offer.affected[0]?.retained, expected);
    }
    const receipt = f.submit(first.id, "resolve", {
      change: "Keep the existing tab order.",
    });
    assert.deepEqual(receipt.pins[0]?.retained, expected);
    if (!confirmBoth) workerQuestion(f.s.q, last, question, context);
    f.s.restart();
    const worker = productContext(f.s.q, last);
    assert.match(worker, /Use the saved widths/);
    assert.doesNotMatch(
      worker,
      /private reasoning|Choose the initial column widths/,
    );
    if (confirmBoth) {
      assert.equal(productHold(f.s.q, last), undefined);
      assert.match(worker, /Use adapter A only/);
      assert.ok(
        f.show(first.id).questions?.every((q) => q.state === "resolved"),
      );
    } else {
      assert.ok(productHold(f.s.q, last));
      assert.equal(f.show(first.id).questions![0]?.state, "scope changed");
      assert.doesNotMatch(worker, /Use adapter A only/);
    }
    const result = decision(f.s.q, first.id, context)!;
    assert.equal(result.scheduled, false);
    assert.equal(result.approval, false);
  }
});

test("a repeated question after a material edit opens once on the revised scope", (t) => {
  const f = fixture(t);
  for (const [i, answered] of [false, true].entries()) {
    const number = 140 + i;
    const first = board(
      number,
      "\n\nOnly internal operators may inspect entries.",
    );
    f.hold(first);
    if (answered)
      f.submit(first.id, "resolve", { change: "Use adapter A only." });
    const next = {
      ...board(number, "\n\nExternal recipients may inspect entries."),
      id: "material-edit-" + number,
    };
    f.s.q.add(next);
    f.s.q.db.prepare("UPDATE jobs SET status='held' WHERE id=?").run(next.id);
    f.s.q.db
      .prepare(
        "INSERT INTO deliveries(root,job,project,stage,branch,updated) VALUES(?,?,?,'held',?,?)",
      )
      .run(first.id, next.id, project, "fixture-" + number, f.s.now);
    assert.equal(f.show(first.id).questions![0]?.state, "scope changed");
    workerQuestion(f.s.q, next, question, context);
    f.s.restart();
    workerQuestion(f.s.q, next, { ...question, key: "repeat" }, context);
    const view = f.show(first.id);
    assert.deepEqual(
      view.questions?.map((q) => q.state),
      ["scope changed", "pending"],
    );
    assert.equal(view.journal?.length, answered ? 3 : 2);
    const fresh = view.journal!.at(-1)!;
    assert.equal(fresh.event.actor, "supervisor");
    assert.equal(fresh.event.outcome, "opened");
    assert.equal(fresh.event.attempt, next.id);
    assert.equal(fresh.event.scope, decisionScope(next, first.id).scope);
    assert.equal(fresh.binding, requirementBindings(next)[0]?.binding);
    assert.notEqual(fresh.topic.key, question.key);
    assert.equal(fresh.rationale, question.rule);
    assert.ok(
      view.offers.some(
        (o) =>
          o.action === "resolve" && o.affected[0]?.previous === fresh.event.id,
      ),
    );
    assert.equal(decision(f.s.q, first.id, context)?.needsDecision, true);
    assert.equal(productContext(f.s.q, next), "");
    assert.ok(productHold(f.s.q, next));
    assert.ok(!eligible(f.s.q, next, flow(f.s.q, next)!));
    f.s.q.db
      .prepare(
        "UPDATE jobs SET reason='Worker reported a blocker. See result.md' WHERE id=?",
      )
      .run(next.id);
    const receipt = f.submit(first.id, "resolve", {
      change: "Use adapter B only.",
    });
    assert.equal(receipt.pins[0]?.previous, fresh.event.id);
    f.s.restart();
    const settled = decision(f.s.q, first.id, context)!;
    assert.equal(settled.questionStatus, "resolved");
    assert.equal(settled.needsDecision, false);
    assert.equal(settled.scheduled, false);
    assert.equal(settled.approval, false);
    assert.deepEqual(
      settled.questions.map((q) => q.key),
      [fresh.topic.key],
    );
    assert.deepEqual(settled.history.slice(0, -1), view.journal);
    assert.ok(!settled.blockers.some((b) => b.id.startsWith("scope:")));
    assert.equal(productHold(f.s.q, next), undefined);
    assert.match(productContext(f.s.q, next), /Use adapter B only/);
    assert.doesNotMatch(
      productContext(f.s.q, next),
      /Use adapter A only|private reasoning/,
    );
    const item = inventory(f.s.q.db, "", project, f.s.now, {
      root: first.id,
      artifact: "unknown",
      savedTree: undefined,
      replayDigest: undefined,
    }).find((r) => r.root === first.id);
    assert.deepEqual(item?.resolvedQuestions?.sequences, [
      settled.history.at(-1)!.event.sequence,
    ]);
    f.submit(first.id, "reopen");
    assert.ok(productHold(f.s.q, next));
    assert.equal(productContext(f.s.q, next), "");
    f.submit(first.id, "resolve", { change: "Use adapter C only." });
    assert.equal(productHold(f.s.q, next), undefined);
    assert.match(productContext(f.s.q, next), /Use adapter C only/);
    assert.doesNotMatch(productContext(f.s.q, next), /Use adapter [AB] only/);
  }
});

function reviseHeld(f: ReturnType<typeof fixture>, root: string, next: Task) {
  f.s.q.add(next);
  f.s.q.db
    .prepare(
      "UPDATE jobs SET status='held',reason='Worker reported a blocker. See result.md' WHERE id=?",
    )
    .run(next.id);
  f.s.q.db
    .prepare(
      "INSERT INTO deliveries(root,job,project,stage,branch,updated) VALUES(?,?,?,'held',?,?) ON CONFLICT(root) DO UPDATE SET job=excluded.job,updated=excluded.updated",
    )
    .run(root, next.id, project, "fixture-" + root, f.s.now);
}

test("equivalent fresh peers share a pinned answer in either direction despite stale local openings", (t) => {
  const f = fixture(t);
  for (const [i, fromPeer] of [false, true].entries()) {
    const number = 150 + i;
    const first = board(number, "\n\nInspect the internal archive only.");
    f.hold(first);
    if (fromPeer)
      f.submit(first.id, "resolve", { change: "Use adapter A only." });
    const next = {
      ...board(number, "\n\nInspect the external archive only."),
      id: "revised-peer-" + number,
    };
    reviseHeld(f, first.id, next);
    workerQuestion(f.s.q, next, question, context);
    const peer = {
      ...board(
        number,
        "\n\nInspect the external archive only.",
        "Retitled issue",
      ),
      id: "fresh-peer-" + number,
    };
    f.hold(peer, question.rule, { key: "provider" });
    const stale = f.show(first.id);
    assert.deepEqual(
      stale.questions?.map((q) => q.state),
      ["scope changed", "pending"],
    );
    const fresh = stale.questions![1]!;
    const peerQuestion = f.show(peer.id).questions![0]!;
    const root = fromPeer ? peer.id : first.id;
    for (const action of ["resolve", "defer"]) {
      const offer = f.show(root).offers.find((o) => o.action === action)!;
      assert.deepEqual(
        offer.affected.map((p) => [p.root, p.previous]),
        [
          [first.id, fresh.id],
          [peer.id, peerQuestion.id],
        ],
      );
    }
    const receipt = fromPeer
      ? f.submit(root, "defer", {
          change: "Use adapter B pending review.",
          followUp: 170,
        })
      : f.submit(root, "resolve", { change: "Use adapter B only." });
    f.s.restart();
    assert.deepEqual(receipt.affected, [first.id, peer.id]);
    assert.deepEqual(f.show(first.id).journal?.slice(0, -1), stale.journal);
    for (const [id, task] of [
      [first.id, next],
      [peer.id, peer],
    ] as const) {
      assert.deepEqual(
        f.show(id).questions?.map((q) => q.state),
        ["resolved"],
      );
      assert.equal(productHold(f.s.q, task), undefined);
      const worker = productContext(f.s.q, task);
      assert.match(worker, /Use adapter B/);
      assert.doesNotMatch(worker, /Use adapter A|private reasoning|\/product#/);
      assert.ok(!worker.includes(receipt.id));
    }
    if (fromPeer) {
      const followUp = board(170);
      f.s.q.add(followUp);
      assert.equal(f.show(followUp.id).obligations?.[0]?.id, receipt.id);
      f.submit(first.id, "reopen");
      assert.ok(productHold(f.s.q, next));
      assert.equal(productHold(f.s.q, peer), undefined);
      assert.equal(f.show(followUp.id).obligations?.[0]?.id, receipt.id);
    }
  }
});

test("changed rules, changed semantic fields and unpinned transitions cannot retire stale questions", (t) => {
  const f = fixture(t);
  for (const [i, fields] of [
    { rule: "Apply the external retention rule" },
    { audience: "External recipients" },
    { assumptions: "Shared storage" },
    { behavior: "Use the external adapter" },
    {},
  ].entries()) {
    const number = 160 + i;
    const first = board(number, "\n\nInspect the internal archive only.");
    f.hold(first);
    const original = f.submit(first.id, "resolve", {
      change: "Use adapter A only.",
    });
    const next = {
      ...board(number, "\n\nInspect the external archive only."),
      id: "unproven-" + number,
    };
    reviseHeld(f, first.id, next);
    workerQuestion(f.s.q, next, { ...question, ...fields }, context);
    const view = f.show(first.id);
    const fresh = view.questions!.find((q) => q.state === "pending")!;
    assert.ok(fresh);
    if (i === 0) {
      const peer = { ...next, id: "different-history-peer" };
      f.hold(peer, fields.rule!);
      for (const root of [first.id, peer.id]) {
        const offer = f.show(root).offers.find((o) => o.action === "resolve")!;
        assert.deepEqual(
          offer.affected.map((p) => p.root),
          [root],
        );
      }
    }
    if (i === 4) {
      decisionRecorder(f.s.q, token, () => context).answer(token, {
        id: "unlinked-answer",
        root: first.id,
        previous: fresh.id,
        revision: view.revision,
        outcome: "resolved",
        rationale: "An unrelated receipt cannot establish supersession",
        source: "fixture",
        resolution: { receipt: original.id, change: "Use adapter A only." },
      });
    } else {
      f.submit(first.id, "resolve", { change: "Use adapter B only." });
    }
    f.s.restart();
    assert.ok(productHold(f.s.q, next), String(i));
    assert.ok(
      f.show(first.id).blockers?.some((b) => b.id === "scope:storage"),
      String(i),
    );
    assert.equal(
      decision(f.s.q, first.id, context)?.questionStatus,
      "scope changed",
    );
  }
});

test("an unanswered intermediate addition is represented once in later proofs and retired only by its pinned answer", (t) => {
  const f = fixture(t);
  const columns = {
    ...question,
    key: "columns",
    behavior: "Configure column widths",
    requirement: "Support configurable column widths.",
    rule: "Choose the column width",
  };
  const navigation = {
    ...question,
    key: "navigation",
    behavior: "Navigate between tabs",
    requirement: "Provide keyboard navigation between tabs.",
    rule: "Choose the tab order",
  };
  const contrast = {
    ...question,
    key: "contrast",
    behavior: "Configure contrast",
    requirement: "Provide adjustable display contrast.",
    rule: "Choose the contrast setting",
  };
  for (const [i, columnsFirst] of [true, false].entries()) {
    const number = 180 + i;
    const { first, next } = replacement(f, number, [columns.requirement]);
    workerQuestion(f.s.q, next, question, context);
    workerQuestion(f.s.q, next, columns, context);
    const initial = f.show(first.id);
    const original = initial.questions![0]!;
    const unanswered = initial.questions![1]!;
    assert.equal(original.state, "resolved");
    assert.equal(unanswered.state, "pending");
    const third = {
      ...board(
        number,
        "\n\n" + columns.requirement + "\n\n" + navigation.requirement,
      ),
      id: "pending-third-" + number,
    };
    reviseHeld(f, first.id, third);
    workerQuestion(f.s.q, third, question, context);
    workerQuestion(f.s.q, third, columnsFirst ? columns : navigation, context);
    assert.equal(f.show(first.id).questions![0]?.state, "scope changed");
    workerQuestion(f.s.q, third, columnsFirst ? navigation : columns, context);
    f.s.restart();
    workerQuestion(
      f.s.q,
      third,
      { ...columns, key: "repeat-columns" },
      context,
    );
    const view = f.show(first.id);
    assert.deepEqual(
      view.questions?.map((q) => q.state),
      ["resolved", "scope changed", "pending", "pending"],
    );
    assert.equal(view.journal?.length, 5);
    assert.ok(productHold(f.s.q, third));
    assert.ok(view.blockers?.some((b) => b.id === "scope:" + unanswered.key));
    const fresh = view.journal!.find(
      (e) =>
        e.event.attempt === third.id &&
        e.topic.requirement === columns.requirement,
    )!;
    for (const offer of view.offers.filter(
      (o) => o.action === "resolve" || o.action === "defer",
    ))
      assert.deepEqual(offer.affected[0]?.retained, [original.id]);
    const one = f.submit(first.id, "resolve", {
      change: "Use the first setting.",
    });
    assert.deepEqual(one.pins[0]?.retained, [original.id]);
    assert.equal(one.pins[0]?.previous === fresh.event.id, columnsFirst);
    assert.equal(
      f.show(first.id).questions?.some((q) => q.id === unanswered.id),
      !columnsFirst,
    );
    assert.ok(productHold(f.s.q, third));
    const two = f.submit(first.id, "resolve", {
      change: "Use the second setting.",
    });
    assert.deepEqual(two.pins[0]?.retained, [original.id]);
    f.s.restart();
    const settled = f.show(first.id);
    assert.deepEqual(
      settled.questions?.map((q) => q.state),
      ["resolved", "resolved", "resolved"],
    );
    assert.equal(settled.journal?.length, 7);
    assert.ok(settled.journal?.some((e) => e.event.id === unanswered.id));
    assert.equal(productHold(f.s.q, third), undefined);
    const fourth = {
      ...board(
        number,
        "\n\n" +
          [
            columns.requirement,
            navigation.requirement,
            contrast.requirement,
          ].join("\n\n"),
      ),
      id: "pending-fourth-" + number,
    };
    reviseHeld(f, first.id, fourth);
    workerQuestion(f.s.q, fourth, contrast, context);
    workerQuestion(f.s.q, fourth, question, context);
    workerQuestion(f.s.q, fourth, navigation, context);
    assert.equal(f.show(first.id).questions![0]?.state, "scope changed");
    assert.ok(productHold(f.s.q, fourth));
    workerQuestion(f.s.q, fourth, columns, context);
    const before = f.show(first.id);
    assert.deepEqual(
      before.questions?.map((q) => q.state),
      ["resolved", "resolved", "resolved", "pending"],
    );
    const last = f.submit(first.id, "resolve", {
      change: "Keep the existing contrast.",
    });
    assert.deepEqual(
      last.pins[0]?.retained,
      settled.questions!.map((q) => q.id),
    );
    f.s.restart();
    assert.equal(productHold(f.s.q, fourth), undefined);
    assert.match(productContext(f.s.q, fourth), /Use adapter A only/);
    assert.doesNotMatch(
      productContext(f.s.q, fourth),
      /private reasoning|Choose the column width/,
    );
    assert.equal(decision(f.s.q, first.id, context)?.approval, false);
    assert.equal(decision(f.s.q, first.id, context)?.scheduled, false);
  }
});

test("opposite directions conflict only for the same normalized object in append proofs", (t) => {
  const f = fixture(t);
  for (const [i, [before, after, independent]] of (
    [
      ["preserve-selection", "remove-obsolete-cache", true],
      ["delete-obsolete-cache", "retain-selection", true],
      ["preserve-selection", "remove-selection", false],
      ["restore-selected-entries", "delete-chosen-items", false],
      ["discard-selection", "recover-picked-rows", false],
      ["preserve-selection", "retain-selected-entries", false],
    ] as const
  ).entries()) {
    const number = 190 + i;
    const first = board(number);
    const original = { ...question, behavior: before };
    f.hold(first, question.rule, original);
    f.submit(first.id, "resolve", { change: "Keep the original choice." });
    const paragraph = "Handle the additional cache requirement.";
    const next = {
      ...board(number, "\n\n" + paragraph),
      id: "direction-" + number,
    };
    reviseHeld(f, first.id, next);
    workerQuestion(f.s.q, next, original, context);
    workerQuestion(
      f.s.q,
      next,
      {
        ...question,
        key: "additional",
        behavior: after,
        requirement: paragraph,
        rule: "Choose the additional operation",
      },
      context,
    );
    const view = f.show(first.id);
    assert.equal(
      view.questions![0]?.state,
      independent ? "resolved" : "scope changed",
    );
    assert.ok(productHold(f.s.q, next));
    const receipt = f.submit(first.id, "resolve", {
      change: "Apply the additional choice.",
    });
    assert.deepEqual(
      receipt.pins[0]?.retained,
      independent ? [view.questions![0]!.id] : undefined,
    );
    f.s.restart();
    assert.equal(productHold(f.s.q, next) === undefined, independent);
    assert.equal(
      productContext(f.s.q, next).includes("Keep the original choice."),
      independent,
    );
  }
});

test("Cantori worker, decision view and dispatch use one policy-bound answer across restart", (t) => {
  const { s, hold, submit, show } = fixture(t);
  const build: Task = {
    ...board(),
    id: "board-cantori-attendance-71",
    project: "cantori-attendance",
    paths: ["diagnostic.py"],
    create: [],
  };
  hold(build);
  assert.ok(productHold(s.q, build));
  submit(build.id, "resolve", { change: "Use the audited adapter internally." });
  s.restart();
  const view = decision(s.q, build.id, context, s.now)!;
  assert.equal(view.target.scope, decisionScope(build, build.id).scope);
  assert.equal(show(build.id).questions?.[0]?.state, "resolved");
  assert.equal(productHold(s.q, build), undefined);
  assert.match(productContext(s.q, build), /Use the audited adapter internally/);
  assert.equal(view.scheduled, false);
  const changed = { ...build, boardDigest: "f".repeat(64) };
  assert.ok(productHold(s.q, changed));
  assert.equal(productHold(s.q, board()), undefined);
});
