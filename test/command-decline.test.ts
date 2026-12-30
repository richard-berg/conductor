import assert from "node:assert/strict";
import processes, { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test, { type TestContext } from "node:test";
import {
  CommandDeclined,
  InterruptedTurn,
  root,
  runCodex,
} from "../src/host.ts";
import { holdDeclinedCommand } from "../src/command-hold.ts";
import { control, flow, save } from "../src/delivery.ts";
import { dispatch } from "../src/dispatch.ts";
import { staleBuild } from "../src/inflight.ts";
import type { Task } from "../src/policy.ts";
import { reconcile } from "../src/reconcile.ts";
import { scenario } from "./scenario.ts";

const task: Task = {
  id: "sample-review",
  parent: "sample",
  project: "conductor",
  kind: "review",
  work: "issue",
  objective: "Inspect a synthetic change",
  priority: 1,
  paths: ["src/sample.ts"],
  issue: 1,
  boardDigest: "b".repeat(64),
  create: [],
  base: "a".repeat(40),
};
const decline = {
  type: "item.completed",
  item: {
    id: "item_2",
    type: "command_execution",
    command: "private-payload",
    aggregated_output: "private-output",
    exit_code: null,
    status: "declined",
  },
};
const completed = {
  type: "turn.completed",
  usage: { input_tokens: 7, output_tokens: 3 },
};

// Exercise the production stdout reader and exit handling without launching a CLI.
function replay(ctx: TestContext, dir: string, events: unknown[], code = 0) {
  const key = process.platform === "linux" ? "HOME" : "LOCALAPPDATA";
  const prior = process.env[key];
  process.env[key] = dir;
  if (process.platform === "linux") {
    const lane = join(dir, ".local/share/Conductor/codex/premium-1");
    mkdirSync(lane, { recursive: true, mode: 0o700 });
    writeFileSync(join(lane, "auth.json"), "{}", { mode: 0o600 });
  }
  const fake = ctx.mock.method(processes, "spawn", () => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      stdin: new PassThrough(),
    });
    setImmediate(() => {
      child.stderr.end("private-stderr");
      child.stdout.end(events.map((e) => JSON.stringify(e) + "\n").join(""));
      child.emit("close", code);
    });
    return child;
  });
  syncBuiltinESMExports();
  try {
    assert.equal(spawn, fake);
    if (!code)
      events = [
        ...events,
        {
          type: "conductor.answer",
          answer: JSON.stringify({
            report: "A synthetic reviewer requests a concrete product repair.",
            edits: [],
            verdict: "changes",
            disposition: "repair",
          }),
        },
      ];
    return runCodex(task, root, dir, "", "premium-1");
  } finally {
    fake.mock.restore();
    syncBuiltinESMExports();
    if (prior === undefined) delete process.env[key];
    else process.env[key] = prior;
  }
}

test("a declined command survives duplicate events and a successful repair answer", async (ctx) => {
  const s = scenario(ctx);
  const error = await replay(ctx, s.root, [decline, decline, completed]).catch(
    (e: unknown) => e,
  );
  assert(error instanceof CommandDeclined);
  assert(!existsSync(join(s.root, "result.md")));
  const raw = readFileSync(join(s.root, "usage.json"), "utf8");
  assert.doesNotMatch(raw, /private-/);
  const usage = JSON.parse(raw);
  assert.equal(usage.tokens, 10);
  assert.deepEqual(usage.decline, {
    source: "codex-exec",
    at: usage.decline.at,
    job: task.id,
    project: task.project,
    base: task.base,
    action: "command_execution",
    status: "declined",
    reviewer: "unknown",
    next: "investigate",
  });
  assert(Number.isSafeInteger(usage.decline.at));

  const db = s.q.db;
  db.exec(`
    INSERT INTO jobs(id,project,task,priority,status,reason) VALUES
      ('sample','conductor','{}',0,'review',NULL),
      ('failed-test','conductor','{}',0,'held','Independent test failed'),
      ('unrelated','conductor','{}',0,'queued',NULL);
    INSERT INTO deliveries(root,project,job,stage,attempt,branch,updated)
      VALUES('sample','conductor','sample','review',2,'synthetic',1);
  `);
  db.prepare(
    "INSERT INTO jobs(id,project,task,priority,status,lane) VALUES(?,?,?,0,'running','premium-1')",
  ).run(task.id, task.project, JSON.stringify(task));
  save(s.q, "veto:sample", "existing");
  const hold = () =>
    holdDeclinedCommand(
      s.q,
      task,
      "premium-1",
      { at: s.now, owner: "premium-1", windows: [] },
      error,
    );
  hold();
  s.restart();
  assert.throws(hold, /Lost job ownership/);
  assert.equal(flow(s.q, task)?.stage, "held");
  assert.equal(flow(s.q, task)?.attempt, 2);
  assert.equal(control(s.q, "review-hold:sample"), error.message);
  assert.equal(control(s.q, "veto:sample"), "existing");
  assert.equal(control(s.q, "rejected:sample"), undefined);
  const job = (id: string) =>
    s.q.db.prepare("SELECT * FROM jobs WHERE id=?").get(id)!;
  assert.equal(job(task.id).tokens, 10);
  assert.equal(job(task.id).status, "held");
  assert.equal(job("failed-test").reason, "Independent test failed");
  assert.equal(job("unrelated").status, "queued");
  assert.equal(s.q.db.prepare("SELECT detail FROM notices").all().length, 1);
});

test("a decline with no answer cannot become a retryable interruption", async (ctx) => {
  const s = scenario(ctx);
  await assert.rejects(
    replay(ctx, s.root, [decline], 1),
    (e) => e instanceof CommandDeclined && !(e instanceof InterruptedTurn),
  );
  assert(!existsSync(join(s.root, "failure.txt")));
});

test("a specialist decline stops a published draft refresh queued by a stale peer", async (ctx) => {
  const s = scenario(ctx);
  const { q, now } = s;
  const { parent, ...review } = task;
  const build: Task = {
    ...review,
    id: parent!,
    project: "tactus",
    kind: "build",
  };
  q.add(build);
  q.recordLocal(build, "verified");
  const head = "c".repeat(40);
  q.db
    .prepare(
      "INSERT INTO deliveries(root,project,job,stage,branch,pr,head,digest,updated) VALUES(?,?,?,'review','synthetic',1,?,?,?)",
    )
    .run(build.id, build.project, build.id, head, "d".repeat(64), now);
  save(q, "draft:" + build.id, "yes");
  const start = (role: "architecture" | "security", lane: string): Task => {
    const specialist: Task = {
      id: role,
      kind: "audit",
      specialist: role,
      subject: build.id,
      project: build.project,
      base: build.base,
      paths: build.paths,
      work: "issue",
      create: [],
      objective: "Inspect the change",
      priority: 0,
    };
    q.add(specialist);
    q.db
      .prepare("UPDATE jobs SET status='running',lane=? WHERE id=?")
      .run(lane, role);
    return specialist;
  };
  const first = start("architecture", "premium-1");
  const second = start("security", "premium-2");
  const before = { at: now, owner: "synthetic", windows: [] };
  q.finish(
    first,
    "premium-1",
    "held",
    "Base changed.",
    1,
    before,
    undefined,
    now,
    () => assert(staleBuild(q, first, "")),
  );
  assert.equal(flow(q, build)?.stage, "refresh");
  holdDeclinedCommand(q, second, "premium-2", before, new CommandDeclined(1));
  s.restart();
  // Allow selection, but never authorize external work if a refresh leaks through.
  let checks = 0;
  await reconcile(s.q, () => ++checks === 1);
  assert.equal(checks, 1);
  assert.equal(flow(s.q, build)?.stage, "held");
  assert.equal(flow(s.q, build)?.head, head);
  assert.equal(staleBuild(s.q, first, ""), false);
  assert.equal(
    s.q.db.prepare("SELECT 1 FROM jobs WHERE status='queued'").get(),
    undefined,
  );
});

test("one healthy lane can run independent work after a command decline", async (ctx) => {
  const { q, now } = scenario(ctx);
  const meter = {
    owner: "premium-1",
    at: now,
    windows: [
      {
        windowDurationMins: 10080,
        usedPercent: 5,
        resetsAt: now / 1000 + 157 * 3600,
      },
    ],
  };
  q.connect("premium-1", meter, now);
  const audit: Task = {
    id: "first",
    kind: "audit",
    project: "tactus",
    base: task.base,
    priority: 0,
    objective: "Inspect the change",
    paths: [],
  };
  q.add(audit);
  q.add({ ...audit, id: "second", project: "honest-onions", priority: 1 });
  let reads = 0;
  const result = await dispatch(q, {
    stopped: () => false,
    imageReady: () => true,
    clock: () => now,
    deadline: now + 60000,
    limit: 2,
    read: async () => {
      reads++;
      return meter;
    },
    execute: async (job, lane, before) => {
      if (job.id === audit.id)
        return holdDeclinedCommand(
          q,
          job,
          lane,
          before,
          new CommandDeclined(1),
        );
      q.finish(job, lane, "complete", "ok", 1, before, meter, now);
      return job.id + " complete";
    },
  });
  assert.equal(result, "first held, second complete");
  assert.equal(reads, 2);
});

test("a build decline holds only its repair and preserves an uncertain write", (ctx) => {
  const { q, now } = scenario(ctx);
  const { parent, ...review } = task;
  for (const stage of ["repairing", "publishing"]) {
    const build: Task = { ...review, id: stage, kind: "build" };
    q.db
      .prepare(
        "INSERT INTO jobs(id,project,task,priority,status,lane) VALUES(?,?,?,0,'running','premium-1')",
      )
      .run(build.id, build.project, JSON.stringify(build));
    q.db
      .prepare(
        "INSERT INTO deliveries(root,project,job,stage,attempt,branch,updated) VALUES(?,?,?,?,2,?,1)",
      )
      .run(build.id, build.project, build.id, stage, build.id);
    if (stage === "publishing") save(q, "ambiguous:" + build.id, "pending");
    holdDeclinedCommand(
      q,
      build,
      "premium-1",
      { at: now, owner: "premium-1", windows: [] },
      new CommandDeclined(0),
    );
    const delivery = flow(q, build)!;
    assert.equal(delivery.stage, stage === "repairing" ? "held" : stage);
    assert.equal(delivery.attempt, 2);
  }
  assert.equal(control(q, "ambiguous:publishing"), "pending");
});

test("text, failed tools and other protocols cannot establish a command decline", async (ctx) => {
  const s = scenario(ctx);
  const text = JSON.stringify(decline);
  const events = [
    {
      type: "error",
      message: "Automatic approval review rejected this action",
    },
    { type: "item.completed", item: { type: "agent_message", text } },
    { ...decline, type: "item.started" },
    { ...decline, type: "item.updated" },
    { ...decline, item: { type: "command_execution", status: "declined" } },
    {
      method: "item/autoApprovalReview/completed",
      params: { review: { status: "denied" } },
    },
    {
      type: "item.completed",
      item: {
        type: "mcp_tool_call",
        status: "failed",
        error: { message: text },
      },
    },
    { type: "item.completed", item: { type: "file_change", status: "failed" } },
    ...[
      "sandbox permission denied",
      "GitHub branch protection",
      "CI failed",
      "operator rejected",
      text,
    ].map((aggregated_output) => ({
      ...decline,
      item: {
        ...decline.item,
        aggregated_output,
        status: "failed",
        exit_code: 1,
      },
    })),
    completed,
  ];
  assert.equal(await replay(ctx, s.root, events), 10);
  assert(existsSync(join(s.root, "result.md")));
  assert.equal(
    JSON.parse(readFileSync(join(s.root, "usage.json"), "utf8")).decline,
    undefined,
  );
});

test("an ordinary interrupted turn remains eligible for the separate exhaustion check", async (ctx) => {
  const s = scenario(ctx);
  await assert.rejects(
    replay(ctx, s.root, [{ type: "error", message: "private-token" }], 1),
    InterruptedTurn,
  );
  if (process.platform === "linux")
    assert.doesNotMatch(
      readFileSync(join(s.root, "failure.txt"), "utf8"),
      /private/,
    );
});

test("a scope decline produces one actionable private notice even after the scope reservation times out", (ctx) => {
  const { q, now } = scenario(ctx);
  const audit: Task = {
    id: "scope-test",
    project: "tactus",
    kind: "audit",
    planning: true,
    base: task.base,
    paths: [],
    priority: 0,
    objective: "Review the proposed file.",
  };
  q.add(audit);
  q.db.exec("UPDATE jobs SET status='running',lane='premium-1'");
  save(
    q,
    audit.id,
    JSON.stringify({ job: "prior", digest: "a".repeat(64), file: "test.ts" }),
  );
  holdDeclinedCommand(
    q,
    audit,
    "premium-1",
    { at: now, owner: "synthetic", windows: [] },
    new CommandDeclined(2),
  );
  const notices = q.db.prepare("SELECT detail FROM pending_notices").all();
  assert.equal(notices.length, 1);
  assert.match(String(notices[0]?.detail), /Reviewer unknown.*Investigate/);
});
