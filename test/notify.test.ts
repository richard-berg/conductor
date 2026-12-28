import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Server } from "node:http";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { scenario } from "./scenario.ts";
import { inbox } from "../src/inbox.ts";
import { notify, notificationPolicy } from "../src/notify.ts";
import {
  acknowledgement,
  acknowledgeLive,
  inboxPage,
  markRead,
} from "../src/inbox-cli.ts";
import { decisionRecorder } from "../src/decision-recorder.ts";
import { decision } from "../src/decision.ts";
import { dashboard, snapshot } from "../src/dashboard.ts";
import { spec } from "../src/registry.ts";
import type { Task } from "../src/policy.ts";

const context = { paused: false, delivery: true, release: "fixture" };
const policy = {
  windows: "urgent" as const,
  showProject: true,
  link: true,
  reminderHours: 0,
  summaryHour: null,
};
const build: Task = {
  id: "original",
  kind: "build",
  project: "tactus",
  work: "issue",
  issue: 71,
  base: "a".repeat(40),
  boardDigest: "c".repeat(64),
  paths: [],
  priority: 1,
  objective: "Private customer report",
};
const token = "e".repeat(48);
const sensitive = "Private customer name, key, /conductor approve";
const hour = 3600000;

test("one durable decision across 500+ symptoms, failed transport, restart, revision and replacement", async (t) => {
  const s = scenario(t);
  const { q } = s;
  q.add(build);
  for (const id of ["challenge", "interrupted"]) {
    q.db
      .prepare(
        "INSERT INTO jobs(id,project,task,priority,status,reason) VALUES(?,?,?,1,'held',?)",
      )
      .run(
        id,
        build.project,
        JSON.stringify({
          ...build,
          id,
          kind: "audit",
          specialist: id,
          subject: build.id,
        }),
        id === "challenge"
          ? "Independent test failed. Inspect challenge.log"
          : "Interrupted review",
      );
  }
  q.db.exec("UPDATE jobs SET status='held'");
  const tree = "d".repeat(40);
  q.db
    .prepare(
      "INSERT INTO deliveries(root,job,project,stage,branch,pr,head,tree,digest,updated) VALUES(?,?,?,'held','fixture',55,?,?,?,?)",
    )
    .run(
      build.id,
      build.id,
      build.project,
      "b".repeat(40),
      tree,
      "f".repeat(64),
      s.now,
    );
  const revision = (head: string, pr: number) => {
    s.q.db
      .prepare("UPDATE deliveries SET head=?,pr=?,updated=?")
      .run(head, pr, s.now);
    s.q.db
      .prepare("INSERT INTO revisions VALUES(?,?,?,?,?,?,?)")
      .run(build.id, build.id, head, build.base, tree, pr, s.now);
  };
  revision("b".repeat(40), 55);
  const log = () =>
    decisionRecorder(
      s.q,
      token,
      () => context,
      () => s.now,
    );
  const request = (id: string) => ({
    id,
    root: build.id,
    source: sensitive,
    rationale: sensitive,
    revision: decision(s.q, build.id, context, s.now)!.revision,
  });
  log().observe({
    ...request("first"),
    reason: "product-question",
    topic: {
      key: "scope",
      behavior: sensitive,
      audience: "private",
      assumptions: "fixture",
    },
  });
  const add = q.db.prepare(
    "INSERT INTO notices(job,detail,time) VALUES(?,?,?)",
  );
  add.run(build.id, "Unique old evidence", s.now);
  s.advance(40 * 24 * hour);
  for (let i = 0; i < 550; i++)
    add.run(i % 2 ? "challenge" : "interrupted", sensitive, s.now);
  const sent: unknown[] = [];
  const poll = () =>
    notify(s.q, context, {
      policy,
      now: s.now,
      send: (m) => {
        assert.equal(s.q.db.isTransaction, false);
        sent.push(m);
        if (sent.length === 1) throw Error(sensitive);
        return true;
      },
    });
  await poll();
  assert.deepEqual(sent, [
    { project: "tactus", kind: "question", notice: 552, link: true },
  ]);
  const active = () =>
    s.q.db
      .prepare(
        "SELECT id FROM pending_notices WHERE id IN (SELECT notice FROM inbox_alerts)",
      )
      .all()
      .map((r) => r.id);
  assert.deepEqual(active(), [552]);
  s.restart();
  await poll();
  s.advance(15 * 60000);
  await Promise.all([poll(), poll()]);
  await poll();
  assert.equal(sent.length, 2);
  assert.equal(
    s.q.db
      .prepare("SELECT count(*) n FROM notices WHERE notified=1 AND seen=0")
      .get()!.n,
    1,
  );
  const read = () => inbox(s.q, context, s.now);
  const rows = await read();
  assert.equal(rows.length, 1);
  // The opaque fixture text is not a recorded job outcome. Keep one
  // independent notice per source, the old evidence and the decision.
  assert.equal(rows[0]!.unread, 4);
  assert.equal(inboxPage(rows, [], s.now).total, 4);
  assert.equal(inboxPage(rows, ["all"], s.now).total, 552);
  assert.equal(
    inboxPage(rows, ["all", "--search", sensitive], s.now).total,
    550,
  );
  const page = (...args: string[]) => inboxPage(rows, args, s.now);
  assert.equal(
    page(
      "current",
      "--category",
      "decision",
      "--project",
      "tactus",
      "--issue",
      "71",
      "--pr",
      "55",
      "--age",
      "30",
    ).total,
    1,
  );
  assert.equal(
    page(
      "current",
      "--search",
      "https://github.com/" + spec(build.project).repository + "/pull/55",
    ).total,
    1,
  );
  assert.equal(page("all", "--pr", "56").total, 0);
  for (const mode of ["all", "current", "history", "unread"]) {
    assert.equal(page(mode, "--search", "category").total, 0);
    assert.equal(page(mode, "--search", "unread").total, 0);
  }
  assert.equal(page("all", "--search", "NEEDS MY DECISION").total, 552);
  assert.equal(page("current", "--search", "Unique OLD").total, 1);
  assert.equal(page("history", "--search", "Unique OLD").total, 1);
  assert.equal(page("--age", "30").total, 1);
  assert.equal(
    page("all", "--limit", "50", "--page", "12").items.at(-1)?.link,
    "http://127.0.0.1:43127/inbox#notice=1",
  );
  assert.throws(() => page("--page", "0"));
  assert.throws(() => page("--category", "other"));
  const acknowledged = markRead(
    s.q,
    acknowledgement(["ack", "552"]),
    () => context.release,
  );
  assert.equal(acknowledged?.marked, 1);
  assert.equal((await read())[0]!.unread, 3);
  assert.equal(
    inboxPage(await read(), ["--search", "Unique old evidence"], s.now).total,
    1,
  );
  assert.equal(
    s.q.db.prepare("SELECT count(*) n FROM notices WHERE seen=1").get()!.n,
    1,
  );
  assert.equal((await read())[0]!.category, "Needs my decision");
  await poll();
  assert.equal(sent.length, 2);
  s.q.db
    .prepare("INSERT INTO pull_status VALUES(?,?,'draft',?)")
    .run(build.id, s.now, s.now);
  await poll();
  assert.equal(sent.length, 2);
  revision("e".repeat(40), 56);
  await poll();
  assert.equal(sent.length, 3);
  assert.deepEqual(active(), [553]);
  assert.equal(
    inboxPage(await read(), ["all", "--pr", "55"], s.now).total,
    553,
  );
  log().answer(token, {
    ...request("resolved"),
    outcome: "resolved",
    previous: "first",
  });
  await poll();
  assert.deepEqual(active(), []);
  assert.equal((await read())[0]!.category, "Engineering blocked");
  log().answer(token, {
    ...request("replacement"),
    outcome: "reopened",
    previous: "resolved",
  });
  await poll();
  assert.equal(sent.length, 4);
  assert.deepEqual(active(), [554]);
  const legacy =
    "Green PR requires operator approval and merge https://github.com/tactus-project/tactus/pull/56";
  s.q.notice(build.id, legacy);
  s.q.notice("challenge", "Independent test failed. Inspect challenge.log");
  s.q.notice("interrupted", "Interrupted job held");
  const checkUnderlying = async () => {
    const records = await read();
    for (const detail of [
      legacy,
      "Independent test failed. Inspect challenge.log",
      "Interrupted job held",
    ]) {
      assert.equal(inboxPage(records, ["--search", detail], s.now).total, 0);
      assert.equal(
        inboxPage(records, ["all", "--search", detail], s.now).total,
        1,
      );
      assert.ok(
        inboxPage(records, ["history", "--search", detail], s.now).total >= 1,
      );
    }
    assert.equal(
      inboxPage(records, ["--search", "Unique old evidence"], s.now).total,
      1,
    );
  };
  await checkUnderlying();
  s.q.db.exec("INSERT INTO controls VALUES('rejected:original','yes')");
  await poll();
  assert.equal((await read())[0]!.category, "History");
  assert.deepEqual(active(), []);
  await checkUnderlying();
  s.q.db.exec(
    "DELETE FROM controls WHERE name='rejected:original'; UPDATE deliveries SET stage='superseded'",
  );
  await checkUnderlying();
  await poll();
  assert.equal((await read()).length, 1);
  assert.equal(
    inboxPage(await read(), ["all", "--category", "history"], s.now).total,
    557,
  );
  assert.equal(sent.length, 4);
  assert.doesNotMatch(JSON.stringify(sent), /customer|approve|original/);
  assert.deepEqual(s.effects, []);
});

test("a migrated draft keeps a single handoff and retired links remain searchable", async (t) => {
  const s = scenario(t);
  const { q } = s;
  q.add(build);
  q.db.exec("UPDATE jobs SET status='ready'");
  const head = "b".repeat(40),
    tree = "e".repeat(40);
  q.db
    .prepare(
      "INSERT INTO deliveries(root,job,project,stage,branch,pr,head,tree,digest,updated) VALUES(?,?,?,'held','fixture',55,?,?,?,?)",
    )
    .run(build.id, build.id, build.project, head, tree, "f".repeat(64), s.now);
  q.db
    .prepare("INSERT INTO revisions VALUES(?,?,?,?,?,?,?)")
    .run(build.id, build.id, head, build.base, tree, 55, s.now);
  q.db.exec(
    "INSERT INTO controls VALUES('human:original','required'),('legacy-owner:original','recorded')",
  );
  q.db
    .prepare(
      "INSERT INTO discussion VALUES(?,?,'review',17,1,'hash',?,'history')",
    )
    .run(build.id, head, sensitive);
  q.notice(
    build.id,
    "Green PR requires operator approval and merge https://github.com/tactus-project/tactus/pull/55",
  );
  const messages: unknown[] = [];
  const poll = () =>
    notify(s.q, context, {
      policy,
      now: s.now,
      send: (m) => {
        messages.push(m);
        return true;
      },
    });
  await poll();
  const handoff = "Green PR requires operator approval and merge";
  const countHandoffs = async (mode: string) =>
    inboxPage(
      await inbox(s.q, context, s.now),
      [mode, "--search", handoff],
      s.now,
    ).total;
  assert.equal(await countHandoffs("unread"), 0);
  assert.equal(await countHandoffs("all"), 1);
  q.notice(build.id, "Duplicate symptom");
  await poll();
  assert.deepEqual(messages, [
    { project: "tactus", kind: "review", notice: 2, link: true },
  ]);
  q.db.exec("UPDATE discussion SET outcome='feedback'");
  await poll();
  assert.equal(messages.length, 2);
  q.db.exec("UPDATE discussion SET hash='new-version'");
  await poll();
  await poll();
  assert.equal(messages.length, 3);
  const [row] = await inbox(q, context, s.now);
  assert.equal(row?.history.find((h) => h.finding)?.finding?.id, 17);
  assert.doesNotMatch(JSON.stringify(row), /Private customer name/);
  q.db.exec("UPDATE deliveries SET stage='closed'");
  await poll();
  s.restart();
  await poll();
  const rows = await inbox(s.q, context, s.now);
  assert.equal(inboxPage(rows, ["current"], s.now).total, 0);
  assert.equal(await countHandoffs("unread"), 0);
  assert.equal(await countHandoffs("history"), 1);
  assert.equal(
    inboxPage(rows, ["--search", "Duplicate symptom"], s.now).total,
    1,
  );
  assert.equal(
    inboxPage(rows, ["all", "--search", "tactus-project/tactus"], s.now).total,
    1,
  );
  assert.equal(messages.length, 3);
  assert.equal(s.q.db.prepare("SELECT count(*) n FROM discussion").get()!.n, 1);
});

test("private policy supports silence, missed alerts, reminder cadence, and one local daily summary", async (t) => {
  const s = scenario(t);
  const dir = join(s.root, "manifests");
  mkdirSync(dir);
  const configure = (value: unknown) =>
    writeFileSync(join(dir, "notifications.json"), JSON.stringify(value));
  assert.equal(notificationPolicy(s.root).summaryHour, 9);
  configure({ link: "yes", windows: "urgent" });
  assert.equal(notificationPolicy(s.root).windows, "silent");
  configure({ windows: "silent", summaryHour: 0, reminderHours: 1 });
  const calls: unknown[] = [];
  const poll = () =>
    notify(s.q, context, {
      policy: notificationPolicy(s.root),
      now: s.now,
      send: (m) => {
        calls.push(m);
        return true;
      },
    });
  s.q.db
    .prepare("INSERT INTO proposals VALUES(?,?,?,?,?,?)")
    .run(
      "local",
      "tactus",
      build.base,
      JSON.stringify({ item: { title: sensitive } }),
      "operator",
      s.now,
    );
  await poll();
  await poll();
  assert.deepEqual(calls, []);
  const count = () =>
    s.q.db
      .prepare("SELECT count(*) n FROM inbox_alerts WHERE item='@daily'")
      .get()?.n;
  assert.equal(count(), 1);
  s.restart();
  configure({ showProject: false, summaryHour: 0, reminderHours: 1 });
  await poll();
  assert.deepEqual(calls, [
    { project: "private", kind: "proposal", notice: 2, link: false },
  ]);
  s.advance(hour - 1);
  await poll();
  assert.equal(calls.length, 1);
  s.advance(1);
  await poll();
  await poll();
  assert.equal(calls.length, 2);
  assert.equal(count(), 1);
  s.q.db.exec("UPDATE proposals SET state='rejected'");
  s.advance(24 * hour);
  await poll();
  assert.equal(calls.length, 2);
  assert.equal(count(), 2);
  const rows = await inbox(s.q, context, s.now);
  assert.equal(rows.filter((r) => r.category !== "History").length, 0);
  assert.equal(rows.find((r) => r.id === "@daily")?.unread, 1);
  assert.match(JSON.stringify(rows), /Needs my decision 1/);
  assert.match(JSON.stringify(rows), /Needs my decision 0/);
});

test("authenticated CLI and dashboard acknowledgement share one bounded read-only effect", async (t) => {
  const { q } = scenario(t);
  q.add(build);
  q.db.exec("INSERT INTO controls VALUES('freeze:original','yes')");
  for (const id of ["one", "two", "three", "four"]) q.notice(id, "unread");
  for (const args of [
    ["ack", "0"],
    ["ack", "-1"],
    ["ack-through", "1e3"],
    ["ack", "1", "2"],
    ["ack", "9007199254740992"],
  ])
    assert.throws(() => acknowledgement(args));
  const work = () =>
    ["jobs", "controls", "events", "discussion", "deliveries"].map((table) =>
      q.db.prepare("SELECT * FROM " + table).all(),
    );
  const before = work();
  // Drive the real request handler with an in-process transport, no listener.
  t.mock.method(Server.prototype, "listen", function (this: Server) {
    return this;
  });
  let selected: string | undefined = context.release;
  const server = dashboard(q, 43127, () => selected);
  const send: typeof fetch = async (url, init = {}) => {
    const path = new URL(String(url));
    const headers = { host: path.host, ...init.headers };
    let status = 200;
    return new Promise<Response>((resolve) => {
      server.emit(
        "request",
        { url: path.pathname, method: init.method ?? "GET", headers },
        {
          setHeader() {},
          writeHead(code: number) {
            status = code;
          },
          end(value: string) {
            resolve(new Response(value, { status }));
          },
        },
      );
    });
  };
  const origin = "http://127.0.0.1:43127";
  const page = await (await send(origin + "/inbox")).text();
  const headers = {
    origin,
    "x-protocol": "1",
    "x-control": /nonce="(\w+)"/.exec(page)![1]!,
  };
  const post = (overrides: Record<string, string>) =>
    send(origin + "/api/v1/inbox/ack/3", {
      method: "POST",
      headers: { ...headers, ...overrides },
    });
  for (const invalid of [
    { "x-control": "bad" },
    { origin: "https://example.invalid" },
    { "x-protocol": "0" },
    { "content-length": "1" },
  ] as Record<string, string>[])
    assert.equal((await post(invalid)).status, 403);
  selected = undefined;
  assert.equal((await post({})).status, 403);
  selected = context.release;
  const seen = () =>
    q.db
      .prepare("SELECT id FROM notices WHERE seen=1 ORDER BY id")
      .all()
      .map((r) => r.id);
  assert.deepEqual(seen(), []);
  const submit = (mode: string, n: string) =>
    acknowledgeLive(acknowledgement([mode, n]), send);
  assert.equal(await submit("ack-through", "99"), undefined);
  assert.equal((await submit("ack", "3")).marked, 1);
  assert.deepEqual(seen(), [3]);
  assert.equal((await submit("ack", "3")).marked, 0);
  assert.equal((await submit("ack-through", "3")).marked, 2);
  assert.deepEqual(seen(), [1, 2, 3]);
  assert.deepEqual(work(), before);
  const res = await send(origin + "/api/v1/inbox", { headers });
  assert.equal(res.status, 200);
  assert.match(await res.text(), /Notice 4/);
});

test("a heartbeat during the scan cannot suppress a handoff and a resolved second alert stays quiet", async (t) => {
  const { q, now } = scenario(t);
  const insert = q.db.prepare("INSERT INTO proposals VALUES(?,?,?,?,?,?)");
  for (const id of ["first", "second"])
    insert.run(id, "tactus", build.base, "{}", "operator", now);
  const sent: number[] = [];
  const poll = notify(q, context, {
    policy,
    now,
    send: (m) => {
      sent.push(m.notice);
      q.db.exec("UPDATE proposals SET state='rejected'");
      return true;
    },
  });
  q.db.exec("INSERT INTO pulses VALUES('@supervisor',1,'online',1)");
  await poll;
  assert.equal(sent.length, 1);
  await notify(q, context, {
    policy,
    now,
    send: () => {
      sent.push(-1);
      return true;
    },
  });
  assert.equal(sent.length, 1);
  assert.equal(
    q.db.prepare("SELECT count(*) n FROM pending_notices").get()?.n,
    0,
  );
});

test("PR state survives normal observation intervals and overdue checks", (t) => {
  const { q, now } = scenario(t);
  q.add(build);
  q.db
    .prepare(
      "INSERT INTO deliveries(root,job,project,stage,branch,pr,head,updated) VALUES(?,?,?,'held','fixture',55,?,?)",
    )
    .run(build.id, build.id, build.project, "b".repeat(40), now);
  q.db
    .prepare("INSERT INTO pull_status VALUES(?,?,'conflict',?)")
    .run(build.id, now, now);
  for (const minutes of [3, 5, 6, 12]) {
    const row = snapshot(q, now + minutes * 60000, 1440, context)
      .deliveryQueue[0]!;
    assert.equal(row.lastChecked, new Date(now).toISOString());
    assert.equal(row.github, "conflict");
    assert.equal(row.overdue, minutes > 5);
  }
});

test("recorded review symptoms stay in history without hiding independent warnings", async (t) => {
  const s = scenario(t);
  const { q } = s;
  q.add(build);
  q.db.exec("UPDATE jobs SET status='held'");
  q.db
    .prepare(
      "INSERT INTO deliveries(root,job,project,stage,branch,pr,head,updated) VALUES(?,?,?,'held','fixture',55,?,?)",
    )
    .run(build.id, build.id, build.project, "b".repeat(40), s.now);
  q.db
    .prepare(
      "INSERT INTO jobs(id,project,task,priority,status,reason) VALUES(?,?,?,1,'held',?)",
    )
    .run(
      "reviewer",
      build.project,
      JSON.stringify({
        ...build,
        id: "reviewer",
        kind: "review",
        parent: build.id,
      }),
      "Interrupted. Inspect checkout before requeue.",
    );
  const add = q.db.prepare(
    "INSERT INTO notices(job,detail,time) VALUES(?,?,?)",
  );
  for (let i = 0; i < 550; i++)
    add.run("reviewer", "Interrupted job held", s.now + i);
  const warning = "Remote write uncertain. Inspect before retry.";
  add.run("reviewer", warning, s.now);
  add.run(build.id, warning, s.now);
  const handoff =
    "Draft reviewed. Operator controls readiness and merge. https://github.com/tactus-project/tactus/pull/55";
  add.run(build.id, handoff, s.now);
  add.run(build.id, handoff + " Inspect separately.", s.now);
  const pending = () =>
    s.q.db
      .prepare("SELECT id FROM pending_notices ORDER BY id")
      .all()
      .map((r) => r.id);
  assert.equal(pending().length, 554);
  q.db.exec("INSERT INTO controls VALUES('rejected:original','yes')");
  assert.deepEqual(pending(), [551, 552, 554]);
  s.restart();
  assert.deepEqual(pending(), [551, 552, 554]);
  s.q.db.exec(
    "DELETE FROM controls WHERE name='rejected:original'; UPDATE deliveries SET stage='superseded'",
  );
  assert.deepEqual(pending(), [551, 552, 554]);
  const rows = await inbox(s.q, context, s.now);
  assert.equal(
    inboxPage(rows, ["all", "--search", "Interrupted job held"], s.now).total,
    550,
  );
  assert.equal(
    inboxPage(rows, ["--search", "Interrupted job held"], s.now).total,
    0,
  );
  assert.equal(inboxPage(rows, ["--search", warning], s.now).total, 2);
  assert.equal(
    s.q.db.prepare("SELECT count(*) n FROM notices WHERE seen=1").get()!.n,
    0,
  );
  assert.deepEqual(s.effects, []);
});

test("default desktop delivery stays inbox-only on Linux and retries Windows failures without leaking evidence", async (t) => {
  const s = scenario(t);
  s.q.db
    .prepare("INSERT INTO proposals VALUES(?,?,?,?,?,?)")
    .run(
      "private-item",
      build.project,
      build.base,
      JSON.stringify({ item: { title: sensitive } }),
      "operator",
      s.now,
    );
  const calls: {
    executable: string;
    args: readonly string[];
    timeout: number;
    hidden: boolean;
    stdio: unknown;
  }[] = [];
  const stub = t.mock.method(
    childProcess,
    "spawnSync",
    (...args: unknown[]) => {
      const options = args[2] as {
        timeout: number;
        windowsHide: boolean;
        stdio: unknown;
      };
      calls.push({
        executable: String(args[0]),
        args: args[1] as readonly string[],
        timeout: options.timeout,
        hidden: options.windowsHide,
        stdio: options.stdio,
      });
      if (calls.length === 1) return { status: 1, signal: null };
      if (calls.length === 2)
        return {
          status: null,
          signal: "SIGTERM",
          error: Object.assign(Error(sensitive), { code: "ETIMEDOUT" }),
        };
      return { status: 0, signal: null };
    },
  );
  t.after(() => {
    stub.mock.restore();
    syncBuiltinESMExports();
  });
  syncBuiltinESMExports();
  const poll = (windows: "silent" | "urgent" = "urgent", active = true) =>
    notify(s.q, context, {
      now: s.now,
      policy: { ...policy, windows, showProject: false },
      active: () => active,
    });
  const state = () =>
    s.q.db
      .prepare(
        "SELECT n.seen,n.notified,a.retry FROM notices n JOIN inbox_alerts a ON a.notice=n.id WHERE a.current=1",
      )
      .get()!;
  await poll("urgent", false);
  assert.equal(s.q.db.prepare("SELECT count(*) n FROM notices").get()!.n, 0);
  await poll("silent");
  assert.equal(calls.length, 0);
  assert.equal(state().retry, 0);
  await poll();
  if (process.platform === "linux") {
    s.restart();
    s.advance(900000);
    await poll();
    assert.equal(calls.length, 0);
    assert.equal(state().retry, 0);
    assert.equal(state().seen, 0);
    assert.equal(state().notified, 0);
    assert.equal(
      s.q.db.prepare("SELECT count(*) n FROM pending_notices").get()!.n,
      1,
    );
    assert.deepEqual(
      s.q.db.prepare("SELECT detail FROM events WHERE job='inbox'").all(),
      [],
    );
    return;
  }
  assert.equal(calls.length, 1);
  assert.equal(state().notified, 0);
  assert.equal(state().retry, s.now + 900000);
  s.restart();
  s.advance(899999);
  await poll();
  assert.equal(calls.length, 1);
  s.advance(1);
  await poll();
  assert.equal(calls.length, 2);
  assert.equal(state().notified, 0);
  assert.equal(state().retry, s.now + 900000);
  await poll();
  assert.equal(calls.length, 2);
  s.advance(900000);
  await poll();
  await poll();
  assert.equal(calls.length, 3);
  assert.equal(state().notified, 1);
  assert.equal(state().seen, 0);
  for (const call of calls) {
    assert.match(
      call.executable,
      /[\\/]WindowsPowerShell[\\/]v1\.0[\\/]powershell\.exe$/i,
    );
    assert.deepEqual(call.args.slice(0, 5), [
      "-NoProfile",
      "-NonInteractive",
      "-WindowStyle",
      "Hidden",
      "-File",
    ]);
    assert.match(call.args[5]!, /[\\/]src[\\/]notify\.ps1$/);
    assert.deepEqual(call.args.slice(6), ["private", "proposal", "1", "yes"]);
    assert.equal(call.timeout, 12000);
    assert.equal(call.hidden, true);
    assert.equal(call.stdio, "ignore");
  }
  assert.doesNotMatch(JSON.stringify(calls), /customer|approve|private-item/);
  assert.doesNotMatch(
    JSON.stringify(
      s.q.db.prepare("SELECT detail FROM events WHERE job='inbox'").all(),
    ),
    /customer|approve|ETIMEDOUT/,
  );
  assert.equal(
    s.q.db.prepare("SELECT count(*) n FROM inbox_alerts").get()!.n,
    1,
  );
  assert.deepEqual(s.effects, []);
});
