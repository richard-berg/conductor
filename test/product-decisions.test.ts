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
import { productActions, productPreview } from "../src/product-actions.ts";
import { productResponse } from "../src/product-http.ts";
import { productContext, workerQuestion } from "../src/product-questions.ts";
import {
  activeProducts,
  findingMatch,
  priorFinding,
  productHistory,
  productHold,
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
): Task {
  const plan = planIssue(
    project,
    scan.base,
    { Issue: n, Title: title, Priority: "P2", BlockedBy: "" },
    {
      state: "OPEN",
      author: { login: "richard-berg" },
      editor: null,
      lastEditedAt: null,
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
  const hold = (task: Task, rule = question.rule) => {
    s.q.add(task);
    s.q.db
      .prepare(
        "UPDATE jobs SET status='held',reason='Worker reported a blocker. See result.md' WHERE id=?",
      )
      .run(task.id);
    workerQuestion(s.q, task, { ...question, rule }, context);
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
    ...board(71, "\n\nAdd encrypted export support."),
    id: "replace-example",
  };
  s.q.add(next);
  s.q.db
    .prepare(
      "INSERT INTO deliveries(root,job,project,stage,branch,updated) VALUES(?,?,?,'held','fixture',?)",
    )
    .run(first.id, next.id, project, s.now);
  workerQuestion(s.q, next, question, context);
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
