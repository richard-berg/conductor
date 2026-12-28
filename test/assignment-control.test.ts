import { autonomyReport } from "../src/autonomy-report.ts";
import { decision as decisionView } from "../src/decision.ts";
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { randomUUID } from "node:crypto";
import { scenario } from "./scenario.ts";
import {
  assignmentPreview,
  submitAssignment,
  lookupAssignment,
  type Intent,
} from "../src/assignment-control.ts";
import {
  assignmentBlocked,
  inspectionRequired,
  requireInspection,
  taskBlocked,
} from "../src/assignment-gates.ts";
import { processAssignments } from "../src/assignment-execution.ts";
import { guestUnavailable } from "../src/linux.ts";
import { deferInfrastructure, wakeRetries } from "../src/preflight.ts";
import { setReviewStop } from "../src/review-stop.ts";
import { assignmentClient } from "../src/assignment-cli.ts";
import { compareAssignment } from "../src/command-transition.ts";
import { assignmentApi } from "../src/assignment-api.ts";
import { assignment, admit } from "../src/pilot.ts";
import {
  advance,
  control,
  finishSync,
  flow,
  registerBuildReview,
  repair,
  save,
  requiresHuman,
} from "../src/delivery.ts";
import {
  rememberBuild,
  recordExport,
  interruptedExport,
} from "../src/inflight.ts";
import { compatibleBase, dependencyInputs } from "../src/intake.ts";
import { fixtures } from "../adapters/engine.ts";
import { recoverBoardPreflight } from "../src/board-recovery.ts";
import { pinPilot } from "../src/pilot-scope.ts";
import { refreshed, recordReplayExport } from "../src/reconcile.ts";
import { digest } from "../src/publisher.ts";
import { finishReview, resolvePanel } from "../src/quality.ts";
import { finalPlan, storeInput, history } from "../src/review-history.ts";
import type { Task } from "../src/policy.ts";
import type { Queue } from "../src/state.ts";
import { Readable } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";

const context = () => ({
  paused: false,
  delivery: true,
  release: "test-release",
});
const base = "a".repeat(40),
  tree = "b".repeat(40),
  commit = "c".repeat(40),
  head = "d".repeat(40);
const patch = "scripted candidate";
const read = () => ({ tip: base, snapshot: { commit, tree, patch } });
const issue = {
  number: 7,
  state: "OPEN",
  author: { login: "richard-berg" },
  editor: null,
  lastEditedAt: null,
  title: "Table headings",
  body: "Keep dashboard headings visible.",
  labels: { nodes: [], totalCount: 0 },
  assignees: { totalCount: 0 },
  closedByPullRequestsReferences: { totalCount: 0 },
};
const item = "conductor/issues/7";
const board: Task = {
  id: "board-tactus-71",
  project: "tactus",
  kind: "build",
  priority: 1,
  issue: 71,
  work: "issue",
  objective: "Repair headings",
  boardDigest: "b".repeat(64),
  paths: [],
  base,
};
function choose(
  q: Queue,
  selector: string,
  action: Intent["action"],
  feedback = "",
  stop = false,
) {
  const view = assignmentPreview(q, selector, context()).choices[0]!;
  assert.ok(
    view.options.some((o) => o.action === action),
    JSON.stringify([view.options, view.decision.blockers]),
  );
  return { root: view.root, selection: view.selection, action, feedback, stop };
}
function act(
  q: Queue,
  selector: string,
  action: Intent["action"],
  feedback = "",
  stop = false,
) {
  return submitAssignment(
    q,
    selector,
    choose(q, selector, action, feedback, stop),
    randomUUID(),
    "cli",
    context,
  );
}

function managed(ctx: TestContext, draft = true) {
  const s = scenario(ctx);
  const { q } = s;
  const bound = {
    ...board,
    paths: ["src/header.ts", "test/header.test.ts"],
    create: [],
  };
  q.add(bound);
  q.recordLocal(bound, "tested");
  q.db.exec("UPDATE jobs SET status='ready'");
  q.db
    .prepare(
      "INSERT INTO deliveries(root,project,job,branch,stage,pr,head,tree,digest,updated) VALUES(?,? ,?,'topic','held',22,?,?,?,1)",
    )
    .run(board.id, board.project, board.id, head, tree, digest(patch));
  q.db
    .prepare("INSERT INTO revisions VALUES(?,?,?,?,?,?,?)")
    .run(board.id, board.id, head, base, tree, 22, 1);
  save(q, "draft:" + board.id, draft ? "yes" : "no");
  return s;
}
const pr = "tactus/pull/22";
test("URL selects one sibling, pauses survive restart and stale requests never resume", async (t) => {
  const s = scenario(t);
  const other = { ...board, id: "different" };
  s.q.add(board);
  s.q.add(other);
  const choices = assignmentPreview(s.q, "tactus/issues/71", context()).choices;
  assert.equal(choices.length, 2);
  const selection = choose(s.q, board.id, "pause");
  const key = randomUUID();
  const one = submitAssignment(
    s.q,
    "tactus/issues/71",
    selection,
    key,
    "cli",
    context,
  );
  s.restart();
  assert.equal(
    submitAssignment(
      s.q,
      board.id,
      selection,
      randomUUID(),
      "dashboard",
      context,
    ).id,
    one.id,
  );
  assert.equal(lookupAssignment(s.q, key)?.id, one.id);
  assert.equal(
    s.q.db
      .prepare(
        "SELECT count(*) n FROM outcome_events_v1 WHERE actor='operator' AND kind='request' AND code='recorded'",
      )
      .get()?.n,
    1,
  );
  assert.throws(
    () =>
      submitAssignment(
        s.q,
        board.id,
        { ...selection, action: "resume" },
        key,
        "cli",
        context,
      ),
    /key/,
  );
  assert.ok(taskBlocked(s.q, board));
  assert.ok(!taskBlocked(s.q, other));
  s.reply(other.id, "held");
  assert.equal(await s.workers(2), other.id + " held");
  save(s.q, "veto:" + board.id, "yes");
  act(s.q, board.id, "resume");
  assert.equal(control(s.q, "veto:" + board.id), "yes");
  assert.throws(
    () =>
      submitAssignment(
        s.q,
        board.id,
        { ...selection, action: "cancel" },
        randomUUID(),
        "cli",
        context,
      ),
    /changed/,
  );
  act(s.q, board.id, "cancel");
  assert.ok(taskBlocked(s.q, board));
  assert.deepEqual(
    assignmentPreview(s.q, board.id, context()).choices[0]!.options,
    [],
  );
});

test("queued correction is private, pauses with the request and uses the existing writer", (t) => {
  const s = scenario(t);
  s.q.add(board);
  const id = act(s.q, board.id, "changes", "Fix only the heading", true).id;
  assert.ok(assignmentBlocked(s.q, board.id));
  act(s.q, board.id, "pause");
  s.restart();
  processAssignments(s.q, context, () => assert.fail());
  assert.equal(lookupAssignment(s.q, id)?.state, "paused");
  act(s.q, board.id, "resume");
  processAssignments(s.q, context, () => assert.fail());
  assert.equal(lookupAssignment(s.q, id)?.state, "applied");
  assert.match(control(s.q, "writer-instruction:" + board.id)!, /Fix only/);
  assert.equal(s.q.status().length, 1);
  assert.ok(inspectionRequired(s.q, board.id));
  assert.equal(
    autonomyReport(s.q.db, s.now + 1, [board.project]).projects[0]!.activity!
      .interventions,
    3,
    "correction, pause and resume are separate actions",
  );
});

test("a changed Garage fixture cannot detach a queued board correction after restart", (t) => {
  const s = scenario(t);
  s.q.add(board);
  const request = act(s.q, board.id, "changes", "Fix only the heading");
  processAssignments(s.q, context, () => assert.fail());
  assert.equal(lookupAssignment(s.q, request.id)?.state, "applied");
  const files = [
    "package.json",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    ...Object.values(fixtures),
  ];
  const reason = "Installation inputs changed before checkout";
  assert.throws(
    () =>
      compatibleBase(
        board,
        head,
        (_, sha) =>
          files
            .map(
              (p) =>
                "100644 blob " + (p === fixtures.garage ? sha : base) + "\t" + p,
            )
            .join("\0"),
        (project, _, tree) => dependencyInputs(tree, project),
      ),
    { message: reason },
  );
  s.q.db.prepare("UPDATE jobs SET status='held',reason=?").run(reason);
  s.restart();
  const resume = recoverBoardPreflight(s.q, () => true, {
    tip: () => head,
    current: () => {},
    image: () => "eligible",
    answer: () => assert.fail(),
  });
  assert.equal(resume, undefined);
  assert.deepEqual(
    s.q.status().map((r) => [r.id, r.status, r.reason]),
    [[board.id, "held", reason]],
  );
  assert.match(control(s.q, "writer-instruction:" + board.id)!, /Fix only/);
  assert.equal(s.q.db.prepare("SELECT 1 FROM deliveries").get(), undefined);
});

for (const restriction of ["correction", "inspection", "review-stop"]) {
  test("initial goal keeps its " + restriction + " after restart", (t) => {
    const s = scenario(t);
    const goal: Task = {
      id: "goal-heading",
      project: "tactus",
      kind: "build",
      work: "goal",
      priority: 1,
      objective: "Repair headings",
      publish: true,
      paths: [],
      base,
    };
    s.q.add(goal);
    if (restriction === "correction") {
      const r = act(s.q, goal.id, "changes", "Fix only the heading");
      processAssignments(s.q, context, () => assert.fail());
      assert.equal(lookupAssignment(s.q, r.id)?.state, "applied");
    } else if (restriction === "inspection") {
      requireInspection(s.q, goal.id, "request");
    } else s.q.tx(() => setReviewStop(s.q, goal.id));
    assert.equal(taskBlocked(s.q, goal), false);
    s.q.db.exec("UPDATE jobs SET status='held'");
    assert.equal(
      s.q.tx(() => deferInfrastructure(s.q, goal, guestUnavailable)),
      false,
    );
    s.restart();
    wakeRetries(s.q, s.now + 600000);
    assert.deepEqual(
      s.q.status().map((j) => [j.id, j.status]),
      [[goal.id, "held"]],
    );
    const view = decisionView(s.q, goal.id, context())!;
    assert.equal(view.scheduled, false);
    if (restriction === "correction")
      assert.match(control(s.q, "writer-instruction:" + goal.id)!, /Fix only/);
    else
      for (const operation of ["ready", "merge"])
        assert.ok(
          view.operations
            .find((o) => o.operation === operation)
            ?.reasons.includes(restriction),
        );
  });
}

test("cancel during stalled preflight supersedes one durable request, no redraft or extra charge", (t) => {
  for (const failed of [false, true]) {
    const s = managed(t, false);
    const r = act(s.q, pr, "changes", "Fix the header", true);
    let reads = 0;
    processAssignments(s.q, context, () => {
      assert.equal(s.q.db.isTransaction, false);
      reads++;
      act(s.q, board.id, "cancel");
      if (failed) throw Error("Late observation failure");
      return read();
    });
    assert.equal(reads, 1);
    assert.equal(lookupAssignment(s.q, r.id)?.state, "cancelled");
    assert.equal(control(s.q, "assignment-pending:" + board.id), undefined);
    assert.equal(control(s.q, "assignment-preflight:" + board.id), undefined);
    s.restart();
    assert.equal(lookupAssignment(s.q, r.id)?.state, "cancelled");
    assert.ok(assignmentBlocked(s.q, board.id));
    assert.equal(flow(s.q, board)?.stage, "held");
    assert.equal(flow(s.q, board)?.attempt, 0);
    processAssignments(s.q, context, () => {
      reads++;
      return read();
    });
    assert.equal(reads, 1);
    assert.equal(control(s.q, "requested-repair:" + board.id), undefined);
    assert.equal(control(s.q, "grant:" + board.id), undefined);
    assert.ok(inspectionRequired(s.q, board.id));
  }
});

test("CI retry, draft retry, explicit feedback, stale base and redraft select distinct execution paths", (t) => {
  for (const [draft, op, stale, result] of [
    [false, "retry", false, "ci"],
    [true, "retry", false, "refresh"],
    [false, "retry", true, "redraft-review"],
    [false, "changes", false, "redraft-repair"],
    [true, "changes", false, "repair"],
    [true, "changes", true, "refresh"],
  ] as const) {
    const { q } = managed(t, draft);
    const r = act(
      q,
      pr,
      op,
      op === "changes" ? "Correct this mapping" : "",
      op === "changes",
    );
    processAssignments(q, context, () => ({
      ...read(),
      tip: stale ? commit : base,
    }));
    assert.equal(lookupAssignment(q, r.id)?.state, "applied");
    const d = flow(q, board)!;
    assert.equal(d.stage, result);
    if (op === "changes") {
      assert.match(d.feedback!, /Correct this mapping/);
      assert.ok(inspectionRequired(q, d.root));
      assert.equal(control(q, "requested-repair:" + d.job), head);
    }
  }
});

test("approval is exact, cannot lift human merge and stale approval fails asynchronously", (t) => {
  for (const stale of [false, true]) {
    const s = managed(t);
    save(s.q, "human:" + board.id, "required");
    requireInspection(s.q, board.id, "test");
    s.q.event(
      board.id,
      "Review passed. Waiting for operator approval of this draft",
    );
    const r = act(s.q, pr, "approve");
    s.restart();
    processAssignments(s.q, context, () => ({
      ...read(),
      tip: stale ? commit : base,
    }));
    assert.equal(
      lookupAssignment(s.q, r.id)?.state,
      stale ? "rejected" : "applied",
    );
    assert.equal(flow(s.q, board)?.stage, stale ? "held" : "publish");
    assert.equal(inspectionRequired(s.q, board.id), stale);
    assert.ok(requiresHuman(s.q, board, board.id));
    const pin = control(s.q, "approved:" + board.id);
    if (stale) assert.equal(pin, undefined);
    else {
      assert.match(pin!, /^readiness-v2:[a-f0-9]{64}$/);
      assert.equal(decisionView(s.q, board.id, context())!.approval, true);
    }
    s.q.db.prepare("UPDATE deliveries SET head=?").run(commit);
    assert.ok(inspectionRequired(s.q, board.id));
  }
});

test("uncertain writes allow only remaining work to be stopped, legacy freeze and veto survive", (t) => {
  const { q } = managed(t);
  for (const name of [
    "veto",
    "review-hold",
    "freeze",
    "ambiguous",
    "single",
    "rejected",
  ]) {
    save(q, name + ":" + board.id, "required");
    assert.deepEqual(
      assignmentPreview(q, pr, context()).choices[0]!.options.map(
        (o) => o.action,
      ),
      ["pause", "cancel"],
    );
    q.db
      .prepare("DELETE FROM controls WHERE name=?")
      .run(name + ":" + board.id);
  }
  q.db.exec("UPDATE deliveries SET stage='merging'");
  const r = act(q, pr, "cancel");
  assert.match(r.next, /pending write/);
  assert.equal(flow(q, board)?.stage, "merging");
});

const finding = (n: number) =>
  ({
    id: "heading-" + n,
    kind: "acceptance",
    severity: "major",
    scope: "assignment",
    evidence: "Missing header after poll " + n,
    impact: "Cannot identify columns",
    resolution: "Keep headers on refresh",
  }) as const;
const meter = { owner: "fixture", at: 1, windows: [] };
function currentTask(q: Queue): Task {
  return JSON.parse(
    String(
      q.db.prepare("SELECT task FROM jobs JOIN deliveries ON id=job").get()!
        .task,
    ),
  );
}
function start(q: Queue, b: Task, bytes: string) {
  q.db
    .prepare(
      "UPDATE jobs SET status='running',started=1,lane='premium-1' WHERE id=? AND status='queued'",
    )
    .run(b.id);
  rememberBuild(q, b);
  q.record(b.id, "model");
  recordExport(q, b, bytes, {
    base: b.base,
    patch: bytes,
    tree,
    commit,
    created: true,
  });
}
function specialists(q: Queue, b: Task, n: number) {
  for (const row of q.db
    .prepare("SELECT task FROM jobs WHERE json_extract(task,'$.subject')=?")
    .all(b.id)) {
    const audit: Task = JSON.parse(String(row.task));
    const architecture = audit.specialist === "architecture",
      fix = architecture && n < 3;
    q.recordLocal(audit, "scripted independent specialist");
    storeInput(q, b, audit, {
      verdict: fix ? "changes" : "complete",
      disposition: fix ? "repair" : "operator",
      review: {
        findings: fix ? [finding(n)] : [],
        resolved:
          architecture && n
            ? [
                {
                  id: finding(n - 1).id,
                  evidence: "Previous behavior now tested.",
                },
              ]
            : [],
      },
    });
    q.db
      .prepare("INSERT INTO panel_results VALUES(?,?,?,?,?)")
      .run(
        audit.id,
        b.id,
        audit.specialist!,
        fix ? "repair" : "complete",
        fix ? finding(n).evidence : "Reviewed",
      );
    resolvePanel(q, b.id);
  }
}
function reviewer(q: Queue, b: Task) {
  return JSON.parse(
    String(
      q.db.prepare("SELECT task FROM jobs WHERE id=?").get(b.id + "-review")!
        .task,
    ),
  ) as Task;
}
function exhausted(ctx: TestContext) {
  const s = scenario(ctx),
    { q } = s;
  let b = assignment(issue, base);
  admit(q, b, "operator");
  for (let n = 0; n <= 2; n++) {
    const bytes = n === 2 ? patch : patch + n;
    start(q, b, bytes);
    q.finish(
      b,
      "premium-1",
      "review",
      "verified",
      1,
      meter,
      undefined,
      s.now,
      () => registerBuildReview(q, b, bytes, true),
    );
    specialists(q, b, n);
    if (n < 2) {
      const d = flow(q, b)!;
      repair(q, b, d, d.feedback!, bytes);
      b = currentTask(q);
    }
  }
  assert.equal(flow(q, b)?.stage, "review");
  assert.ok(
    !assignmentPreview(q, item, context()).choices[0]!.options.some(
      (o) => o.action === "extra",
    ),
  );
  const review = reviewer(q, b);
  const answer = {
    verdict: "changes",
    disposition: "budget-only",
    review: { findings: [finding(2)], resolved: [] },
  };
  assert.throws(
    () =>
      finalPlan(q, review, {
        ...answer,
        review: { findings: [finding(1)], resolved: [] },
      }),
    /Budget-only/,
  );
  const plan = finalPlan(q, review, answer);
  q.db
    .prepare("UPDATE jobs SET status='running',lane='premium-1' WHERE id=?")
    .run(review.id);
  q.finish(
    review,
    "premium-1",
    plan.status,
    "reviewed",
    1,
    meter,
    undefined,
    s.now,
    () => assert.ok(finishReview(q, review, answer, plan)),
  );
  return s;
}
const pilotRead = () => ({ ...read(), issue });

test("#21 directed #7, two ordinary repairs, one budget-only adjudication and one restart-safe extra writer", async (t) => {
  const s = exhausted(t);
  const selection = choose(s.q, item, "extra");
  const r = submitAssignment(
    s.q,
    item,
    selection,
    randomUUID(),
    "dashboard",
    context,
  );
  assert.equal(r.spent, 2);
  s.restart();
  processAssignments(s.q, context, pilotRead);
  assert.equal(lookupAssignment(s.q, r.id)?.state, "applied");
  const b = currentTask(s.q);
  assert.equal(flow(s.q, b)?.attempt, 3);
  assert.equal(flow(s.q, b)?.stage, "repairing");
  const bytes = "final correction";
  start(s.q, b, bytes);
  s.restart();
  const q = s.q;
  assert.equal(
    submitAssignment(q, item, selection, randomUUID(), "cli", context).id,
    r.id,
  );
  processAssignments(q, context, () => assert.fail());
  assert.equal(
    autonomyReport(q.db, s.now + 1, [b.project]).projects[0]!.activity!
      .interventions,
    1,
    "one request despite resubmission and downstream repair reservation",
  );
  q.recover(s.now);
  interruptedExport(q, () => bytes);
  assert.equal(flow(q, b)?.stage, "refresh");
  const tip = "e".repeat(40);
  compatibleBase(
    b,
    tip,
    (_, sha) => "same\tsrc/dashboard.html\0" + sha + "\tother.txt\0",
    () => "identical",
  );
  const next = refreshed(b, tip);
  assert.throws(
    () => recordReplayExport(q, next, "different", bytes),
    /changed/,
  );
  let checks = 0;
  await q.reverify(
    next.id,
    async () => {
      checks++;
      recordReplayExport(q, next, bytes, bytes);
    },
    () => registerBuildReview(q, next, bytes, true),
    () => {
      pinPilot(q, b, next);
      q.add(next, b.id);
      q.db.prepare("UPDATE jobs SET status='held' WHERE id=?").run(next.id);
      q.db
        .prepare("INSERT INTO integrations VALUES(?,?,?,'replay')")
        .run(next.id, b.id, digest(bytes));
      q.db
        .prepare(
          "UPDATE deliveries SET job=?,stage='repairing',digest=NULL WHERE root=?",
        )
        .run(next.id, r.root);
      rememberBuild(q, next);
    },
  );
  specialists(q, next, 3);
  const review = reviewer(q, next);
  const approve = {
    verdict: "approve",
    disposition: "low-risk",
    review: { findings: [], resolved: [] },
  };
  const plan = finalPlan(q, review, approve);
  assert.equal(plan.status, "ready");
  assert.equal(history(q, r.root).at(-1)?.pin.base, tip);
  assert.equal(checks, 1);
  assert.equal(flow(q, next)?.attempt, 3);
  assert.equal(flow(q, next)?.pr, null);
  assert.equal(
    q.db.prepare("SELECT count(*) n FROM history WHERE phase='model'").get()?.n,
    4,
  );
  assert.equal(
    q.db
      .prepare(
        "SELECT count(*) n FROM controls WHERE name GLOB 'assignment-receipt:*'",
      )
      .get()?.n,
    1,
  );
  assert.equal(q.db.prepare("SELECT count(*) n FROM discussion").get()?.n, 0);
  assert.equal(q.db.prepare("SELECT count(*) n FROM revisions").get()?.n, 0);
});

test("no grant on changed issue, different bytes, veto or competing assignment after acknowledgement", (t) => {
  for (const mode of ["issue", "patch", "veto", "other"]) {
    const { q } = exhausted(t);
    const r = act(q, item, "extra");
    const b = currentTask(q);
    if (mode === "veto") save(q, "veto:" + r.root, "yes");
    if (mode === "other") q.add({ ...b, id: "competing" }, b.id);
    processAssignments(q, context, () => ({
      tip: base,
      issue: mode === "issue" ? { ...issue, body: "changed" } : issue,
      snapshot: { tree, commit, patch: mode === "patch" ? "changed" : patch },
    }));
    assert.equal(lookupAssignment(q, r.id)?.state, "rejected");
    assert.equal(flow(q, b)?.attempt, 2);
    assert.equal(control(q, "extra-repair:" + r.root), undefined);
  }
});

test("offline CLI and authenticated protocol, URL preview, lost acknowledgement and retry key lookup without a server", async (t) => {
  const { q } = managed(t);
  const args = ["https://github.com/tactus-project/tactus/pull/22"];
  await assert.rejects(
    assignmentClient(
      args,
      async () => "",
      async () => {
        throw Error();
      },
    ),
    /No request sent/,
  );
  const nonce = "f".repeat(48);
  let retry = "";
  const send: typeof fetch = async (url, options) => {
    const path = new URL(String(url)).pathname;
    if (path === "/assignments")
      return new Response('<script nonce="' + nonce + '">');
    const headers = new Headers(options?.headers);
    const body = String(options?.body ?? "");
    headers.set("content-length", String(Buffer.byteLength(body)));
    const req = Object.assign(Readable.from([Buffer.from(body)]), {
      method: options?.method ?? "GET",
      headers: Object.fromEntries(headers),
    });
    let status = 0,
      result = "";
    const res = {
      writeHead(n: number) {
        status = n;
      },
      end(s: string) {
        result = s;
      },
    };
    await assignmentApi(
      q,
      path.replace("tactus-project/", ""),
      req as unknown as IncomingMessage,
      res as unknown as ServerResponse,
      nonce,
      headers.get("origin") === "http://127.0.0.1:43127",
      context,
    );
    if (req.method === "POST" && status === 200) {
      retry = headers.get("x-request")!;
      throw Error("lost");
    }
    return new Response(result, { status });
  };
  const path = "http://127.0.0.1:43127/api/v1/assignments/" + pr;
  assert.equal((await send(path)).status, 403);
  assert.equal(
    (await send(path, { headers: { "x-control": nonce, "x-protocol": "0" } }))
      .status,
    400,
  );
  await assert.rejects(
    assignmentClient(
      args,
      async () => "3",
      send,
      () => {},
    ),
    /Outcome unknown/,
  );
  assert.ok(retry);
  assert.equal(
    await assignmentClient(
      [retry, "--receipt"],
      async () => "",
      send,
      () => {},
    ),
    0,
  );
  assert.ok(assignmentBlocked(q, board.id));
});

test("release change rejects a correction while preserving its fence until a fresh replacement", (t) => {
  const s = managed(t, false);
  const original = act(s.q, pr, "changes", "Old instructions", true);
  const next = () => ({ ...context(), release: "next-release" });
  s.restart();
  const q = s.q;
  processAssignments(q, next, () =>
    assert.fail("stale correction reached preflight"),
  );
  assert.equal(lookupAssignment(q, original.id)?.state, "rejected");
  assert.ok(assignmentBlocked(q, board.id));
  assert.ok(inspectionRequired(q, board.id));
  assert.equal(flow(q, board)?.stage, "held");
  processAssignments(q, context, () => assert.fail("rejected request revived"));
  const view = assignmentPreview(q, pr, next()).choices[0]!;
  assert.deepEqual(
    view.options.map((o) => o.action),
    ["changes", "pause", "cancel"],
  );
  const input: Intent = {
    root: view.root,
    selection: view.selection,
    action: "changes",
    feedback: "Fresh instructions",
    stop: false,
  };
  assert.throws(
    () => submitAssignment(q, pr, input, randomUUID(), "cli", context),
    /changed/,
  );
  const replacement = submitAssignment(q, pr, input, randomUUID(), "cli", next);
  assert.ok(assignmentBlocked(q, board.id));
  assert.equal(lookupAssignment(q, original.id)?.state, "rejected");
  processAssignments(q, next, read);
  assert.equal(lookupAssignment(q, replacement.id)?.state, "applied");
  assert.equal(flow(q, board)?.stage, "redraft-repair");
  assert.match(flow(q, board)!.feedback!, /Fresh instructions/);
  assert.doesNotMatch(flow(q, board)!.feedback!, /Old instructions/);
  assert.ok(inspectionRequired(q, board.id));
  assert.equal(flow(q, board)?.attempt, 0);
});

test("release change during preflight cannot apply the old correction or lift a separate hold", (t) => {
  const { q } = managed(t);
  const r = act(q, pr, "changes", "Correct the heading");
  let release = context().release;
  const current = () => ({ ...context(), release });
  processAssignments(q, current, () => {
    release = "replacement-release";
    return read();
  });
  assert.equal(lookupAssignment(q, r.id)?.state, "rejected");
  assert.equal(flow(q, board)?.stage, "held");
  save(q, "veto:" + board.id, "yes");
  assert.deepEqual(
    assignmentPreview(q, pr, current()).choices[0]!.options.map(
      (o) => o.action,
    ),
    ["pause", "cancel"],
  );
  assert.ok(assignmentBlocked(q, board.id));
});

test("slow failed preflight rotates durably before the next integration deadline", (t) => {
  const s = managed(t);
  const other = { ...board, id: "board-tactus-72", issue: 72 };
  s.q.add(other);
  const first = act(s.q, pr, "changes", "Correct the heading");
  const second = act(s.q, other.id, "changes", "Correct the second heading");
  let now = Date.now(),
    attempts = 0;
  t.mock.method(Date, "now", () => now);
  const slow = () => {
    assert.equal(s.q.db.isTransaction, false);
    attempts++;
    now += 16000;
    throw Error("Remote preflight timed out");
  };
  processAssignments(s.q, context, slow, now + 15000);
  assert.equal(attempts, 1);
  assert.equal(lookupAssignment(s.q, first.id)?.state, "waiting");
  assert.equal(lookupAssignment(s.q, second.id)?.state, "recorded");
  s.restart();
  processAssignments(s.q, context, slow, now + 15000);
  assert.equal(attempts, 2);
  assert.equal(lookupAssignment(s.q, second.id)?.state, "applied");
  assert.match(
    control(s.q, "writer-instruction:" + other.id)!,
    /second heading/,
  );
  assert.equal(lookupAssignment(s.q, first.id)?.state, "waiting");
  assert.ok(assignmentBlocked(s.q, board.id));
  assert.equal(flow(s.q, board)?.attempt, 0);
});

test("cancelled sync records a confirmed head without scheduling its carried repair", (t) => {
  const { q } = managed(t);
  q.db.exec(
    "UPDATE deliveries SET stage='sync'; UPDATE jobs SET status='review'",
  );
  const d = flow(q, board)!;
  save(
    q,
    "repair-sync:" + board.id,
    JSON.stringify({
      head,
      tree,
      digest: d.digest,
      attempt: d.attempt,
      pr: d.pr,
      root: d.root,
      feedback: "Prior repair",
      extra: true,
    }),
  );
  act(q, pr, "cancel");
  const syncedTree = "e".repeat(40);
  finishSync(q, board, d, commit, syncedTree);
  const live = flow(q, board)!;
  assert.equal(live.head, commit);
  assert.equal(live.tree, syncedTree);
  assert.equal(live.stage, "held");
  assert.equal(live.attempt, 0);
  assert.ok(
    q.db
      .prepare("SELECT 1 FROM revisions WHERE root=? AND head=? AND tree=?")
      .get(board.id, commit, syncedTree),
  );
  assert.equal(control(q, "grant:" + board.id), undefined);
  assert.equal(control(q, "requested-repair:" + board.id), undefined);
  assert.ok(taskBlocked(q, board));
});

test("advance reconciles expired cancelled sync instead of retaining the project exclusion forever", (t) => {
  const s = managed(t);
  // A mismatched job status fails local validation before any external read.
  s.q.db.exec("UPDATE deliveries SET stage='sync',updated=1");
  act(s.q, pr, "cancel");
  s.restart();
  const q = s.q;
  advance(q, () => true);
  assert.equal(flow(q, board)?.stage, "held");
  assert.equal(control(q, "ambiguous:" + board.id), "yes");
  assert.ok(assignmentBlocked(q, board.id));
  assert.equal(
    q.db
      .prepare(
        "SELECT 1 FROM deliveries WHERE project=? AND stage IN ('publishing','merging','sync')",
      )
      .get(board.project),
    undefined,
  );
  assert.equal(flow(q, board)?.attempt, 0);
});

test("cancelled builds and reverifications retain late results without creating review work", async (t) => {
  for (const verifying of [false, true]) {
    const s = scenario(t),
      { q } = s;
    const b = {
      ...board,
      paths: ["src/header.ts", "test/header.test.ts"],
      create: [],
    };
    q.add(b);
    let completed = false;
    if (verifying) {
      q.db.prepare("UPDATE jobs SET status='held' WHERE id=?").run(b.id);
      await q.reverify(b.id, async () => {
        act(q, b.id, "cancel");
        completed = true;
      });
    } else {
      q.db
        .prepare(
          "UPDATE jobs SET status='running',started=?,lane='premium-1' WHERE id=?",
        )
        .run(s.now, b.id);
      act(q, b.id, "cancel");
      q.finish(
        b,
        "premium-1",
        "review",
        "verified",
        1,
        meter,
        undefined,
        s.now,
        () => {
          completed = true;
        },
      );
    }
    assert.ok(completed);
    s.restart();
    assert.ok(taskBlocked(s.q, b));
    assert.equal(
      s.q.db.prepare("SELECT status FROM jobs WHERE id=?").get(b.id)?.status,
      "held",
    );
    assert.equal(
      s.q.db.prepare("SELECT 1 FROM jobs WHERE id=?").get(b.id + "-review"),
      undefined,
    );
    assert.equal(
      s.q.db.prepare("SELECT 1 FROM pulses WHERE id=?").get(b.id),
      undefined,
    );
    assert.equal(s.q.status().length, 1);
  }
});

test("#6 shadow compares the adjudicated private #7 offer without consuming its allowance", (t) => {
  const { q } = exhausted(t);
  const before = q.db.prepare("SELECT total_changes() n").get()?.n;
  const view = assignmentPreview(q, item, context()).choices[0]!;
  const report = compareAssignment(view);
  assert.ok(report.categories.includes("private-7"));
  assert.ok(report.categories.includes("budget"));
  assert.deepEqual(report.offered, ["extra", "pause", "cancel"]);
  assert.deepEqual(report.unauthorized, []);
  assert.equal(view.decision.repairs.spent, 2);
  assert.equal(view.decision.target.pr, null);
  assert.equal(control(q, "extra-repair:" + view.root), undefined);
  assert.equal(q.db.prepare("SELECT total_changes() n").get()?.n, before);
  assert.deepEqual(compareAssignment(view, ["veto"]).unauthorized, ["extra"]);
  assert.deepEqual(
    compareAssignment({
      ...view,
      options: [...view.options, { action: "approve", effect: "unsafe" }],
    }).unauthorized,
    ["approve"],
  );
});

test("only an explicit release of the recorded operator hold can remove the exact GitHub freeze", (t) => {
  const s = managed(t);
  const key = "freeze:" + board.id;
  const canRelease = () =>
    assignmentPreview(s.q, pr, context()).choices[0]!.options.some(
      (o) => o.action === "unfreeze",
    );
  save(s.q, key, head);
  assert.equal(canRelease(), false);
  s.q.db
    .prepare("INSERT INTO discussion VALUES(?,?,?,?,?,?,?,?)")
    .run(
      board.id,
      head,
      "issue",
      501,
      23229242,
      "historical",
      "/conductor hold",
      "paused",
    );
  save(s.q, "veto:" + board.id, "yes");
  act(s.q, pr, "pause");
  s.restart();
  act(s.q, pr, "resume");
  assert.equal(control(s.q, key), head);
  const offer = choose(s.q, pr, "unfreeze");
  save(s.q, key, base);
  assert.equal(canRelease(), false);
  assert.throws(
    () => submitAssignment(s.q, pr, offer, randomUUID(), "cli", context),
    /permissions changed/,
  );
  save(s.q, key, head);
  act(s.q, pr, "unfreeze");
  assert.equal(control(s.q, key), undefined);
  assert.equal(control(s.q, "veto:" + board.id), "yes");
  assert.equal(flow(s.q, board)?.stage, "held");
  assert.equal(canRelease(), false);
});
