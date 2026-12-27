import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { setImmediate } from "node:timers/promises";
import { scenario } from "./scenario.ts";
import { decision } from "../src/decision.ts";
import { decisionHistory } from "../src/decision-history.ts";
import { decisionRecorder } from "../src/decision-recorder.ts";
import { denialResponse, type DenialPreview } from "../src/denial-api.ts";
import { denialCli } from "../src/denial-cli.ts";
import {
  denialState,
  denied,
  ExternalDenial,
  guardedWrites,
  issueObservation,
  type Effect,
} from "../src/denials.ts";
import { nextPublished, readinessPin } from "../src/delivery.ts";
import { integrate } from "../src/integration.ts";
import { inbox } from "../src/inbox.ts";
import { notify } from "../src/notify.ts";
import {
  processFindings,
  publicCopy,
  type Desk,
  type Ticket,
} from "../src/tickets.ts";
import { recordFinding, type Finding } from "../src/benefit.ts";
import type { Task } from "../src/policy.ts";

const token = "c".repeat(48),
  origin = "http://127.0.0.1:43127";
const auth = { origin, "x-control": token };
const project = "tactus",
  root = "work",
  head = "b".repeat(40),
  tree = "c".repeat(40),
  patch = "d".repeat(64);
const build: Task = {
  id: root,
  project,
  kind: "build",
  work: "issue",
  issue: 71,
  boardDigest: "f".repeat(64),
  base: "a".repeat(40),
  priority: 1,
  paths: [],
  objective: "Verify synthetic data",
};
function setup(t: TestContext) {
  const s = scenario(t);
  t.mock.method(Date, "now", () => s.now);
  const context = { paused: false, delivery: true, release: "synthetic" };
  function add(id: string, pr: number) {
    s.q.add({ ...build, id, issue: pr });
    s.q.db.prepare("UPDATE jobs SET status='ready' WHERE id=?").run(id);
    s.q.db
      .prepare(
        "INSERT INTO deliveries(root,project,job,stage,branch,pr,head,tree,updated,digest,attempt) VALUES(?,?,?,'ci',?,?,?,?,?,?,2)",
      )
      .run(id, project, id, id, pr, head, tree, s.now, patch);
    s.q.db
      .prepare("INSERT INTO revisions VALUES(?,?,?,?,?,?,?)")
      .run(id, id, head, build.base, tree, pr, s.now);
  }
  add(root, 71);
  let selected = true;
  function call(
    selector: string,
    headers: Record<string, string> = auth,
    method = "GET",
  ) {
    return denialResponse(s.q, selector, method, headers, token, origin, () =>
      selected ? context : undefined,
    );
  }
  function read(id = root) {
    const r = call(id);
    assert.equal(r.status, 200);
    return r.body as DenialPreview;
  }
  function request(operation: Effect, id = root) {
    const v = read(id);
    const offer = v.offers.find(
      (o) =>
        o.operation === operation &&
        (o.supersedes ||
          o.reason === (operation === "publishIssue" ? "duplicate" : "policy")),
    );
    assert.ok(offer, v.summary);
    return {
      ...auth,
      ...(offer.supersedes ? { "x-clearance": "checked-and-reconciled" } : {}),
      "x-request": crypto.randomUUID(),
      "x-source": "dashboard",
      "x-protocol": "1",
      "x-selection": offer.id,
      "x-issued": String(v.issued),
    };
  }
  const post = (headers: Record<string, string>, id = root) =>
    call(id, headers, "POST");
  const view = () => decision(s.q, root, context, s.now)!;
  const send: typeof fetch = async (url, options) => {
    const path = String(url);
    assert.equal(options?.redirect, "error");
    if (path === origin) return new Response('<script nonce="' + token + '">');
    assert.ok(path.startsWith(origin + "/api/v1/denials/"));
    const response = call(
      path.slice((origin + "/api/v1/denials/").length),
      { origin, ...(options?.headers as Record<string, string>) },
      options?.method,
    );
    return Response.json(response.body, { status: response.status });
  };
  return {
    s,
    call,
    request,
    post,
    view,
    read,
    add,
    context,
    send,
    disconnect: () => (selected = false),
  };
}

test("only authenticated current local offers can record a denial", (t) => {
  const { s, call, request, post, view, context, disconnect } = setup(t);
  const report = request("merge");
  assert.equal(call(root, {}).status, 403);
  assert.equal(call("tactus/pull/71").status, 200);
  for (const changed of [
    { "x-control": "" },
    { origin: "" },
    { origin: "https://github.com" },
    { "x-source": "model" },
    { "x-protocol": "2" },
    { "x-request": "bad" },
    { "x-selection": "secret tool payload" },
    { "content-length": "1" },
    { "transfer-encoding": "chunked" },
  ])
    assert.ok([400, 403].includes(post({ ...report, ...changed }).status));
  context.release = "new";
  assert.equal(post(report).status, 409);
  const stale = request("merge");
  s.advance(300001);
  assert.equal(post(stale).status, 409);
  const latest = request("merge");
  disconnect();
  assert.equal(post(latest).status, 503);
  assert.deepEqual(view().denials.history, []);
  assert.equal(s.q.db.prepare("SELECT 1 FROM notices").get(), undefined);
});

test("duplicate incidents and restart fence both integration modes without blocking another PR or changing independent holds", async (t) => {
  const { s, add, view, request, post, call, context } = setup(t);
  add("sibling", 72);
  assert.equal(nextPublished(s.q, project), root);
  const r = request("merge");
  const result = post(r);
  assert.equal(result.status, 200);
  const key = crypto.randomUUID();
  const twin = { ...r, "x-request": key, "x-source": "cli" };
  assert.deepEqual(post(twin), result);
  assert.deepEqual(post(twin), result);
  assert.deepEqual(call("receipt/" + key), result);
  s.restart();
  assert.deepEqual(post(r), result);
  assert.deepEqual(call("receipt/" + r["x-request"]), result);
  assert.equal(post({ ...r, "x-selection": patch }).status, 409);
  assert.equal(nextPublished(s.q, project), "sibling");
  const alert: number[] = [];
  for (let i = 0; i < 2; i++)
    await notify(s.q, context, {
      now: s.now,
      policy: {
        windows: "urgent",
        showProject: true,
        link: true,
        reminderHours: 0,
        summaryHour: null,
      },
      send: (message) => {
        assert.equal(message.kind, "restriction");
        alert.push(message.notice);
        return true;
      },
    });
  assert.equal(alert.length, 1);
  assert.ok(alert[0]! > 0);
  const v = view();
  assert.equal(v.denials.history.length, 1);
  assert.equal(v.denials.history[0]?.head, head);
  assert.equal(v.repairs.spent, 2);
  assert.deepEqual(
    v.blockers
      .filter((b) => b.owner === "external approver")
      .map((b) => b.affects),
    [["merge"]],
  );
  assert.equal(v.next.owner, "external approver");
  assert.match(
    (await inbox(s.q, context, s.now)).find((r) => r.id === root)!.next.action,
    /policy owner/,
  );
  for (const mode of ["native", "managed"] as const)
    assert.throws(
      () =>
        integrate(
          s.q,
          {
            root,
            project,
            pr: 71,
            head,
            tree,
            branch: "work",
            base: build.base,
          },
          () => assert.fail("unexpected transport"),
          root,
          patch,
          () => true,
          s.now,
          { mode, groupChecks: [] },
        ),
      ExternalDenial,
    );
  const clear = request("merge");
  s.q.db.exec(
    "INSERT INTO controls VALUES('veto:work','yes'),('freeze:work','yes'),('rejected:work','yes'),('review-hold:work','veto'),('ambiguous:work','yes')",
  );
  assert.equal(post(clear).status, 409);
  assert.ok(!requestAvailable(call(root).body as DenialPreview, "merge"));
  assert.ok(view().blockers.some((b) => b.id === "reconcile"));
  s.q.db.exec("DELETE FROM controls WHERE name='ambiguous:work'");
  assert.equal(post(request("merge")).status, 200);
  assert.equal(denied(s.q, project, root, "merge"), false);
  for (const hold of ["veto", "freeze", "rejected", "review-hold"])
    assert.ok(view().restrictions.includes(hold));
  assert.equal(view().repairs.spent, 2);
  assert.equal(view().denials.history[1]?.supersedes, r["x-selection"]);
  assert.equal(
    s.q.db.prepare("SELECT count(*) n FROM pending_notices").get()?.n,
    0,
  );
  assert.deepEqual(post(r), result);
  assert.equal(view().denials.open.length, 0);
});
function requestAvailable(v: DenialPreview, op: Effect) {
  return v.offers.some((o) => o.operation === op);
}

test("a clearance cannot follow a moved head, an unrelated clearance or an approval", (t) => {
  const { s, view, request, post, read } = setup(t);
  const report = request("merge");
  assert.equal(post(report).status, 200);
  const stale = request("merge");
  assert.equal(post({ ...stale, "x-clearance": "unknown" }).status, 409);
  const next = "e".repeat(40);
  s.q.db.prepare("UPDATE deliveries SET head=?").run(next);
  assert.equal(post(stale).status, 409);
  assert.ok(!requestAvailable(read(), "merge"));
  s.q.db
    .prepare("INSERT INTO revisions VALUES(?,?,?,?,?,?,?)")
    .run(root, root, next, build.base, tree, 71, s.now);
  s.q.db
    .prepare("INSERT INTO controls VALUES('approved:work',?)")
    .run([next, build.base, patch].join(":"));
  assert.equal(view().approval, false);
  const pin = readinessPin(s.q, build, {
    project,
    root,
    job: root,
    attempt: 2,
    pr: 71,
    head: next,
    tree,
    digest: patch,
  });
  assert.ok(pin);
  s.q.db
    .prepare("UPDATE controls SET value=? WHERE name='approved:work'")
    .run(pin);
  assert.ok(view().approval);
  assert.equal(denied(s.q, project, root, "merge"), true);
  assert.equal(post(request("ready")).status, 200);
  assert.equal(post(request("merge")).status, 200);
  assert.equal(denied(s.q, project, root, "ready"), true);
  assert.equal(view().denials.history.at(-1)?.head, next);
  s.q.db.exec("UPDATE deliveries SET stage='closed'");
  assert.equal(read().offers.length, 0);
  assert.equal(view().retired, true);
  assert.equal(view().denials.history.length, 3);
});

test("a new denial between draft writes stops the second write and leaves reads available", (t) => {
  const { s, post, request } = setup(t);
  const guarded = guardedWrites(
    s.q,
    { project, root },
    "publishDraft",
    <T>(path: string) => {
      s.effect(path, null);
      return {} as T;
    },
  );
  guarded("branch", "POST");
  post(request("publishDraft"));
  assert.throws(() => guarded("commit", "POST"), ExternalDenial);
  guarded("inspect", "GET");
  assert.deepEqual(
    s.effects.map((e) => e.kind),
    ["branch", "inspect"],
  );
});

const finding: Finding = {
  title: "Preserve selected entries after reload",
  acceptance: "Select two entries and verify both are preserved on reload.",
  source: "index.ts",
  line: 5,
  benefit: {
    behavior: "reload-state",
    users: "Users of the product",
    workflow: "Inspect selected entries",
    audience: "intended",
    observed: "Reload loses a selected entry.",
    contract: "All selected entries must be preserved.",
    evidence: "Select two entries and reload.",
    gain: "Retain all selected entries.",
    loss: null,
    intent: "regression",
    sensitive: false,
    risk: "private command payload",
    alternatives: "Use a different selector.",
    recommendation: "Restore the documented behavior.",
  },
};
function findings(t: TestContext) {
  const f = setup(t),
    { s } = f;
  function add(item: Finding) {
    assert.equal(
      recordFinding(s.q, build, item, "incidental"),
      "awaiting issue",
    );
    return String(
      s.q.db.prepare("SELECT id FROM proposals ORDER BY rowid DESC").get()!.id,
    );
  }
  const id = add(finding);
  const remote: Ticket[] = [];
  const desk: Desk = {
    bot: "example[bot]",
    list: () => remote,
    create: (copy) => {
      s.effect("issue", copy);
      return {
        ...copy,
        number: 88,
        user: { login: "example[bot]" },
        state: "open",
      };
    },
  };
  const run = () =>
    processFindings(
      s.q,
      () => true,
      () => desk,
    );
  return { ...f, add, id, remote, desk, run };
}

test("lost issue response and later suspected duplicate preserve separate read evidence across restart", async (t) => {
  const { s, run, id, request, post, read, remote, desk, context } =
    findings(t);
  const create = desk.create;
  let hidden: Ticket;
  desk.create = (copy) => {
    hidden = create(copy);
    throw Error("lost secret response");
  };
  run();
  assert.equal(read(id).stage, "filing");
  assert.equal(post(request("publishIssue", id), id).status, 200);
  s.restart();
  run();
  assert.equal(issueObservation(s.q, id)?.state, "none");
  assert.match(read(id).summary, /keep filing on hold/);
  assert.deepEqual(read(id).offers, []);
  remote.push({ ...hidden!, number: 99, user: null });
  run();
  assert.equal(read(id).stage, "filing");
  assert.deepEqual(issueObservation(s.q, id)?.numbers, [99]);
  assert.match(
    (await inbox(s.q, context, s.now)).find((r) => r.id === id)!.next.action,
    /possible #99/,
  );
  const list = desk.list;
  desk.list = () => {
    throw Error("private command payload");
  };
  run();
  assert.equal(issueObservation(s.q, id)?.state, "unavailable");
  desk.list = list;
  remote.splice(0, 1, hidden!);
  run();
  assert.equal(read(id).stage, "filed");
  assert.equal(issueObservation(s.q, id)?.state, "confirmed");
  assert.equal(s.effects.length, 1);
  assert.doesNotMatch(JSON.stringify(s.effects), /private|denial|duplicate/i);
  assert.doesNotMatch(JSON.stringify(read(id)), /private command|secret/);
});
test("one denied filing lets the other through and needs both fresh observation and external clearance", (t) => {
  const { s, id, run, request, post, read, add } = findings(t);
  add({
    ...finding,
    title: "Preserve selected columns on refresh",
    benefit: { ...finding.benefit, behavior: "reload-columns" },
  });
  assert.equal(post(request("publishIssue", id), id).status, 200);
  assert.equal(read(id).offers.length, 0);
  run();
  assert.equal(s.effects.length, 1);
  s.restart();
  run();
  assert.equal(s.effects.length, 1);
  assert.equal(post(request("publishIssue", id), id).status, 200);
  assert.equal(s.effects.length, 1);
  run();
  assert.equal(s.effects.length, 2);
  assert.doesNotMatch(
    JSON.stringify(s.effects),
    /denial|private|reviewer|duplicate/i,
  );
});

test("CLI and dashboard submit the supervisor selection without a local writer or network", async (t) => {
  const { send, view, request } = setup(t);
  t.mock.method(console, "log", () => {});
  let prompts = 0;
  assert.equal(
    await denialCli(
      root,
      undefined,
      [],
      async (prompt) => {
        if (++prompts === 1) {
          assert.match(prompt, /Report external reviewer denial/);
          return "1";
        }
        assert.match(prompt, /Record this now/);
        return "yes";
      },
      send,
    ),
    0,
  );
  assert.equal(view().denials.history[0]?.source, "cli");
  class Element {
    value = "";
    textContent = "";
    onclick?: () => Promise<void>;
    onchange?: () => void;
    replaceChildren() {}
  }
  const elements = new Map<string, Element>();
  function get(id: string) {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id)!;
  }
  const script = readFileSync(
    new URL("../src/denials.html", import.meta.url),
    "utf8",
  )
    .split('<script nonce="NONCE_VALUE">')[1]!
    .split("</script>")[0]!;
  runInNewContext(script, {
    window: {},
    document: { getElementById: get, currentScript: { nonce: token } },
    location: { hash: "#work" },
    Option: Element,
    AbortSignal,
    crypto,
    fetch: (path: string, o: RequestInit) => send(origin + path, o),
  });
  await setImmediate();
  assert.match(get("summary").textContent, /No local override/);
  assert.match(get("history").textContent, /reported/);
  get("offers").value = request("publishDraft")["x-selection"];
  get("offers").onchange!();
  assert.match(get("effect").textContent, /verified external clearance/);
  await get("submit").onclick!();
  assert.match(get("result").textContent, /clearance checked/);
  assert.equal(view().denials.history[1]?.source, "dashboard");
  assert.equal(view().denials.open.length, 0);
});

test("a failed notification insert rolls back the gate and the request together", (t) => {
  const { s, call, post, request, view } = setup(t);
  const r = request("merge");
  s.q.db.exec(
    "CREATE TEMP TRIGGER interrupt BEFORE INSERT ON notices BEGIN SELECT RAISE(ABORT,'test interruption'); END",
  );
  assert.throws(() => post(r), /test interruption/);
  s.restart();
  assert.equal(view().denials.open.length, 0);
  assert.equal(call("receipt/" + r["x-request"]).status, 404);
  assert.equal(post(r).status, 200);
  assert.equal(view().denials.open.length, 1);
});

test("a lost CLI reply is recoverable by client key and a disconnected CLI cannot write", async (t) => {
  const { send, view, call } = setup(t);
  const messages: string[] = [];
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "error", (message: string) => messages.push(message));
  const broken: typeof fetch = async () => {
    throw Error("unavailable");
  };
  const choose = async (p: string) => (p.includes("Record this") ? "yes" : "1");
  assert.equal(await denialCli(root, undefined, [], choose, broken), 1);
  assert.match(messages[0]!, /No request sent/);
  assert.equal(view().denials.open.length, 0);
  assert.equal(
    await denialCli(root, undefined, [], choose, async (url, o) => {
      const response = await send(url, o);
      if (o?.method === "POST") throw Error("disconnected");
      return response;
    }),
    1,
  );
  const key = /decision ([0-9a-f-]{36}) --denial/.exec(messages[1]!)![1]!;
  assert.equal(call("receipt/" + key).status, 200);
  assert.equal(
    await denialCli(
      key,
      undefined,
      [],
      async () => assert.fail("Unexpected prompt"),
      send,
    ),
    0,
  );
  assert.equal(view().denials.open.length, 1);
});

test("trusted merge clearance replays against history even when the incident leaves the current projection", (t) => {
  const { s, context, view, request, post } = setup(t);
  const recorder = decisionRecorder(s.q, token, () => context);
  const incident = recorder.observe({
    id: "trusted-merge",
    root,
    revision: view().revision,
    source: "synthetic supervisor observation",
    rationale: "External refusal observed",
    reason: "merge-denied",
    topic: {
      key: "merge-refusal",
      behavior: "Merge the reviewed revision",
      audience: "Operator",
      assumptions: "External clearance required",
    },
  });
  assert.equal(denied(s.q, project, root, "merge"), true);
  const journal = decisionHistory(s.q, project, root);
  // The recorder currently permits supersession only for product questions.
  // Exercise the projection boundary without admitting an invalid transition.
  const historical = { ...journal, current: [] };
  assert.deepEqual(denialState(s.q, project, root, historical).open, []);
  assert.equal(post(request("merge")).status, 200);
  assert.equal(post(request("ready")).status, 200);
  s.restart();
  const state = denialState(s.q, project, root, historical);
  assert.equal(state.history[0]?.supersedes, incident.id);
  assert.deepEqual(
    state.open.map((e) => e.operation),
    ["ready"],
  );
  assert.equal(denied(s.q, project, root, "merge"), false);
  assert.equal(denied(s.q, project, root, "ready"), true);
  assert.throws(
    () => denialState(s.q, project, root, { history: [], current: [] }),
    /Inconsistent external clearance/,
  );
});

for (const state of ["open", "closed"] as const)
  test(
    "a denied awaiting finding adopts one exact " +
      state +
      " issue without writing",
    (t) => {
      const { s, id, run, request, post, read, remote, desk } = findings(t);
      assert.equal(post(request("publishIssue", id), id).status, 200);
      const exact = {
        ...publicCopy(finding),
        number: 92,
        user: { login: desk.bot },
        state,
      };
      remote.push(exact, { ...exact, number: 93, user: null });
      run();
      assert.equal(read(id).stage, "awaiting issue");
      assert.equal(issueObservation(s.q, id)?.state, "possible");
      assert.deepEqual(read(id).offers, []);
      remote.pop();
      s.restart();
      run();
      run();
      assert.equal(read(id).stage, state === "open" ? "filed" : "closed");
      assert.equal(issueObservation(s.q, id)?.state, "confirmed");
      assert.deepEqual(issueObservation(s.q, id)?.numbers, [92]);
      assert.equal(
        s.q.db
          .prepare(
            "SELECT json_extract(plan,'$.issue') issue FROM proposals WHERE id=?",
          )
          .get(id)?.issue,
        92,
      );
      assert.deepEqual(read(id).offers, []);
      assert.equal(s.effects.length, 0);
    },
  );
