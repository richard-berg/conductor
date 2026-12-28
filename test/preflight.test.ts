import test from "node:test";
import assert from "node:assert/strict";
import { dependencyInputs, archivePayload } from "../src/intake.ts";
import {
  deferInfrastructure,
  resumeUnstarted,
  wakeRetries,
} from "../src/preflight.ts";
import {
  inspectionRequired,
  requireInspection,
} from "../src/assignment-gates.ts";
import { checkIntent, rememberBuild } from "../src/inflight.ts";
import {
  buildContext,
  flow,
  modelEffort,
  onOutcome,
  repair,
} from "../src/delivery.ts";
import {
  assignmentPreview,
  submitAssignment,
} from "../src/assignment-control.ts";
import { denied } from "../src/denials.ts";
import { guestUnavailable } from "../src/linux.ts";
import type { Task } from "../src/policy.ts";
import { scenario } from "./scenario.ts";
import { Queue } from "../src/state.ts";
test("only workspace and pinned fixture ancestors affect archive inputs", () => {
  const tree = [
    "package.json",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    "packages/import/package.json",
    "packages/test-db/src/global-setup.ts",
    "packages/object-store/src/fixtures/garage.ts",
  ]
    .map((x) => "100644 blob " + "a".repeat(40) + "\t" + x)
    .join("\0");
  const key = (dir: string) =>
    dependencyInputs(
      tree +
        (dir
          ? "\0" +
            "100644 blob " +
            "b".repeat(40) +
            "\t" +
            dir +
            "/.gitattributes"
          : ""),
      "tactus",
    );
  assert.equal(
    key("packages/import/src/connectors/choirgenius/fixtures/shapes"),
    key(""),
  );
  assert.equal(key("packages/object-store/src/other"), key(""));
  for (const p of [
    "packages",
    "packages/import",
    "packages/test-db/src",
    "packages/object-store/src",
    "packages/object-store/src/fixtures",
  ])
    assert.notEqual(key(p), key(""));
});
test("only Git PAX comment metadata can be removed", () => {
  const base = "a".repeat(40),
    bytes = Buffer.alloc(2048);
  bytes.write("pax_global_header");
  bytes[156] = 103;
  bytes.write("52 comment=" + base + "\n", 512);
  bytes.write("actual bytes", 1024);
  assert.equal(
    archivePayload(bytes, base).subarray(0, 12).toString(),
    "actual bytes",
  );
  assert.throws(() => archivePayload(bytes, "b".repeat(40)));
  bytes[620] = 1;
  assert.throws(() => archivePayload(bytes, base));
});
test("preflight recovery rejects substantive failures", () => {
  const q = new Queue(":memory:");
  q.db
    .prepare(
      "INSERT INTO jobs(id,project,task,priority,status,reason) VALUES(?,?,?,0,'held','Specialist requested correction')",
    )
    .run("subject", "tactus", "{}");
  assert.throws(() => resumeUnstarted(q, "subject"), /unstarted/);
  q.db.close();
});

const planned: Task = {
  id: "goal-retire-helper-0",
  proposal: "retire-helper",
  project: "beancount-household",
  kind: "build",
  work: "goal",
  priority: 1,
  objective: "Retire the obsolete helper",
  base: "a".repeat(40),
  paths: ["src/old.py"],
  create: [],
  remove: ["src/old.py"],
};

test("a retry keeps the planned deletion and the delivery's inspection stop", async (t) => {
  const s = scenario(t);
  const repair = { ...planned, id: "repair-helper" };
  s.q.add(planned);
  s.q.add(repair);
  s.q.db.prepare("UPDATE jobs SET status='held',reason=?").run(guestUnavailable);
  s.q.db
    .prepare(
      "INSERT INTO deliveries(root,project,job,stage,attempt,branch,updated) VALUES(?,?,?,'repairing',1,'branch',?)",
    )
    .run(planned.id, planned.project, repair.id, s.now);
  requireInspection(s.q, planned.id, "request");
  rememberBuild(s.q, repair);
  assert.ok(s.q.tx(() => deferInfrastructure(s.q, repair, guestUnavailable)));
  s.restart();
  wakeRetries(s.q, s.now + 600000);
  const row = s.q.db
    .prepare(
      "SELECT j.task,d.root,d.attempt FROM jobs j JOIN deliveries d ON d.job=j.id WHERE j.status='queued'",
    )
    .get()!;
  const retry: Task = JSON.parse(String(row.task));
  assert.notEqual(retry.id, repair.id);
  assert.deepEqual(retry, { ...repair, id: retry.id });
  assert.equal(row.attempt, 1);
  assert.equal(row.root, planned.id);
  assert.ok(inspectionRequired(s.q, planned.id));
  s.restart();
  s.reply(retry.id, "held");
  await s.workers(1);
  assert.equal(s.effects.length, 1);
  assert.equal(s.q.status().find((j) => j.id === retry.id)?.status, "held");
  assert.ok(inspectionRequired(s.q, planned.id));
  s.q.db
    .prepare("INSERT INTO controls VALUES(?,?)")
    .run("writer-instruction:" + retry.id, "Keep the public interface");
  assert.equal(
    s.q.tx(() => deferInfrastructure(s.q, retry, guestUnavailable)),
    false,
  );
  assert.equal(
    s.q.db.prepare("SELECT job FROM deliveries").get()?.job,
    retry.id,
  );
});

test("a selected goal cannot shed its managed deletion restriction by retrying", (t) => {
  const q = new Queue(":memory:");
  t.after(() => q.db.close());
  q.add(planned);
  q.db.exec("UPDATE jobs SET status='held'");
  q.db
    .prepare("INSERT INTO controls VALUES(?,?)")
    .run("main-assignment:" + planned.project + ":" + planned.id, "incident");
  assert.throws(() => rememberBuild(q, planned), /authority changed/);
  assert.equal(
    q.tx(() => deferInfrastructure(q, planned, guestUnavailable)),
    false,
  );
  assert.equal(q.status().length, 1);
});

test("restart checks both predecessors before waking a saved infrastructure retry", (t) => {
  const s = scenario(t);
  s.q.add(planned);
  let job = planned;
  for (let attempt = 0; attempt < 2; attempt++) {
    s.q.db
      .prepare("UPDATE jobs SET status='held',reason=? WHERE id=?")
      .run(guestUnavailable, job.id);
    assert.ok(s.q.tx(() => deferInfrastructure(s.q, job, guestUnavailable)));
    s.advance(300000);
    if (attempt === 0) {
      wakeRetries(s.q, s.now);
      const row = s.q.db
        .prepare("SELECT task FROM jobs WHERE status='queued'")
        .get();
      job = JSON.parse(String(row?.task));
    }
  }
  // Reproduce the persisted state of a retry reserved by an older release.
  requireInspection(s.q, planned.id, "original-stop");
  s.restart();
  wakeRetries(s.q, s.now);
  wakeRetries(s.q, s.now);
  assert.deepEqual(
    s.q.status().map((r) => r.status),
    ["held", "held", "held"],
  );
  assert.equal(s.q.db.prepare("SELECT count(*) n FROM notices").get()?.n, 1);
});

const engine: Task = {
  id: "engine-goal",
  project: "tactus",
  kind: "build",
  work: "goal",
  objective: "Repair headings",
  priority: 1,
  base: "a".repeat(40),
  paths: [],
};

const stale = "needs reviewed validation image";
const live = {
  trustedTip: () => "b".repeat(40),
  repin: (_q: Queue, task: Task, base: string) => ({ ...task, base }),
};

test("an exhausted precheckout hold retains the correction through resume and dispatch", async (t) => {
  const s = scenario(t);
  const build: Task = {
    ...engine,
    id: "board-tactus-71",
    work: "issue",
    issue: 71,
    boardDigest: "d".repeat(64),
    paths: ["packages/core/src/index.ts"],
    create: [],
  };
  const owner = () =>
    JSON.parse(
      String(
        s.q.db
          .prepare("SELECT task FROM jobs JOIN deliveries ON job=id")
          .get()!.task,
      ),
    ) as Task;
  const correct = (task: Task, patch: string) => {
    onOutcome(s.q, task, "review", patch, undefined, true);
    s.q.db.exec("UPDATE deliveries SET stage='repair'");
    repair(s.q, task, flow(s.q, task)!, "Fix the heading", patch);
    return owner();
  };
  s.q.add(build);
  s.q.db.exec("UPDATE jobs SET status='held'");
  let job = correct(build, "original");
  assert.match(job.id, /-fix-.*-1$/);
  for (let count = 0; count <= 2; count++) {
    assert.equal(modelEffort(s.q, job), "xhigh");
    s.q.db
      .prepare("UPDATE jobs SET status='held',reason=?,tokens=0 WHERE id=?")
      .run(stale, job.id);
    rememberBuild(s.q, job);
    const deferred = s.q.tx(() => deferInfrastructure(s.q, job, stale));
    assert.equal(deferred, count < 2);
    if (!deferred) onOutcome(s.q, job, "held", "", undefined, true);
    s.advance(300000);
    s.restart();
    wakeRetries(s.q, s.now);
    job = owner();
  }
  assert.equal(flow(s.q, job)?.stage, "held");
  assert.equal(s.q.status().length, 4);
  resumeUnstarted(s.q, job.id, live);
  assert.throws(() => resumeUnstarted(s.q, job.id, live), /unstarted/);
  s.restart();
  job = owner();
  assert.equal(flow(s.q, job)?.attempt, 1);
  assert.equal(modelEffort(s.q, job), "xhigh");
  assert.match(buildContext(s.q, job), /^Repair attempt 1 /);
  // A repeated image hold after manual recovery cannot reset the two
  // automatic retries or consume a second correction.
  s.q.db
    .prepare("UPDATE jobs SET status='held',reason=? WHERE id=?")
    .run(stale, job.id);
  rememberBuild(s.q, job);
  assert.equal(s.q.tx(() => deferInfrastructure(s.q, job, stale)), false);
  onOutcome(s.q, job, "held", "", undefined, true);
  resumeUnstarted(s.q, job.id, live);
  assert.equal(flow(s.q, job)?.attempt, 1);
  assert.equal(s.q.status().length, 4);
  s.reply(job.id, "held");
  await s.workers(1);
  assert.equal(s.effects.length, 1);
  assert.deepEqual(s.effects[0]?.value, {
    id: job.id,
    lane: "premium-1",
    base: live.trustedTip(),
  });
  const second = correct(job, "first correction");
  assert.match(second.id, /-fix-.*-2$/);
  assert.equal(modelEffort(s.q, second), "max");
  assert.equal(correct(second, "second correction").id, second.id);
  assert.equal(flow(s.q, second)?.stage, "held");
  assert.equal(s.q.status().length, 5);
});

function unstarted(t: test.TestContext) {
  const s = scenario(t);
  s.q.add(engine);
  s.q.db.prepare("UPDATE jobs SET status='held',reason=?,tokens=0").run(stale);
  return s;
}

for (const action of ["pause", "cancel"] as const) {
  test(action + " on a retry cannot revive its predecessor", async (t) => {
    const s = unstarted(t);
    assert.ok(s.q.tx(() => deferInfrastructure(s.q, engine, stale)));
    s.advance(300000);
    wakeRetries(s.q, s.now);
    const successor = String(s.q.status()[0]!.id);
    const key = "assignment-" + action + ":" + successor;
    const context = { paused: false, delivery: true, release: "test" };
    const { root, selection } = assignmentPreview(s.q, successor, context)
      .choices[0]!;
    const request = submitAssignment(
      s.q,
      successor,
      { root, selection, action, feedback: "", stop: false },
      crypto.randomUUID(),
      "cli",
      () => context,
    );
    assert.equal(request.state, "applied");
    assert.throws(() => resumeUnstarted(s.q, engine.id, live), /superseded/);
    assert.equal(s.q.status()[1]?.reason, stale);
    // Older supervisors could already have requeued this exact predecessor.
    s.q.db
      .prepare("UPDATE jobs SET status='queued',reason=NULL WHERE id=?")
      .run(engine.id);
    s.restart();
    s.q.setImpactScheduling(action === "pause");
    s.q.db.exec("PRAGMA query_only=ON");
    const prior = s.q.preview(s.now).find((row) => row.task.id === engine.id)!;
    assert.match(prior.wait!, /superseded/);
    assert.equal(prior.proposed, null);
    s.q.db.exec("PRAGMA query_only=OFF");
    assert.equal(s.q.status()[1]?.status, "queued");
    await s.workers(1);
    assert.deepEqual(s.effects, []);
    assert.equal(s.q.db.prepare("SELECT 1 FROM usage_turns").get(), undefined);
    assert.equal(s.q.status()[1]?.status, "held");
    assert.equal(s.q.status()[0]?.id, successor);
    assert.equal(s.q.status()[0]?.status, "queued");
    assert.equal(
      s.q.db.prepare("SELECT value FROM controls WHERE name=?").get(key)?.value,
      request.id,
    );
  });
}

test("recovery rechecks for a bounded repair reserved during repin", (t) => {
  const { q } = unstarted(t);
  assert.throws(
    () =>
      resumeUnstarted(q, engine.id, {
        ...live,
        repin(q, task, base) {
          q.add({ ...task, id: "repair" });
          q.event("repair", "Bounded repair of " + task.id);
          return { ...task, base };
        },
      }),
    /superseded/,
  );
  assert.equal(q.status()[1]?.reason, stale);
  assert.equal(q.status()[1]?.status, "held");
});

test("unrelated later work and inexact events leave a valid recovery claimable", async (t) => {
  const s = unstarted(t);
  s.q.add({ ...engine, id: "other" });
  s.q.event("other", "Bounded repair of " + engine.id + " (note)");
  s.q.db.exec("UPDATE jobs SET status='held' WHERE id='other'");
  resumeUnstarted(s.q, engine.id, live);
  s.restart();
  s.reply(engine.id, "held");
  await s.workers(1);
  assert.equal(s.effects.length, 1);
  assert.deepEqual(s.effects[0]?.value, {
    id: engine.id,
    lane: "premium-1",
    base: live.trustedTip(),
  });
});

function draftDenial(q: Queue, task: Task, clear = false) {
  const id = (clear ? "c" : "d").repeat(64);
  const event = {
    id,
    project: task.project,
    root: task.id,
    attempt: task.id,
    base: task.base,
    operation: "publishDraft",
    reason: "policy",
    outcome: clear ? "clearance checked" : "reported",
    supersedes: clear ? "d".repeat(64) : null,
    at: Date.now(),
  };
  q.db
    .prepare("INSERT INTO controls VALUES(?,?)")
    .run("denial-event:" + task.id + ":" + id, JSON.stringify(event));
}

test("a detached retry cannot leave an open denial behind at reservation", (t) => {
  const { q } = scenario(t);
  q.add(engine);
  q.db.prepare("UPDATE jobs SET status='held',reason=?").run(guestUnavailable);
  draftDenial(q, engine);
  const reserve = () =>
    q.tx(() => deferInfrastructure(q, engine, guestUnavailable));
  assert.equal(reserve(), false);
  assert.equal(q.status().length, 1);
  assert.ok(denied(q, engine.project, engine.id, "publishDraft"));
  draftDenial(q, engine, true);
  assert.ok(reserve());
});

for (const phase of ["wake", "claim"]) {
  test("an inherited detached retry checks external denials at " + phase, async (t) => {
    const s = scenario(t);
    s.q.add(engine);
    s.q.db
      .prepare("UPDATE jobs SET status='held',reason=?")
      .run(guestUnavailable);
    assert.ok(s.q.tx(() => deferInfrastructure(s.q, engine, guestUnavailable)));
    s.advance(300000);
    if (phase === "claim") wakeRetries(s.q, s.now);
    // Recreate a reservation made by a supervisor that ignored the denial.
    draftDenial(s.q, engine);
    s.restart();
    if (phase === "wake") wakeRetries(s.q, s.now);
    else {
      s.q.db.exec("PRAGMA query_only=ON");
      assert.match(
        s.q.preview(s.now)[0]!.wait!,
        /original assignment controls/,
      );
      s.q.db.exec("PRAGMA query_only=OFF");
      await s.workers(1);
    }
    assert.equal(s.q.status()[0]?.status, "held");
    assert.ok(denied(s.q, engine.project, engine.id, "publishDraft"));
    assert.deepEqual(s.effects, []);
    assert.equal(s.q.db.prepare("SELECT 1 FROM usage_turns").get(), undefined);
  });
}

for (const impact of [false, true]) {
  for (const status of ["waiting", "queued"]) {
    const mode = impact ? "impact" : "baseline";
    const label = `${mode} holds a detached ${status} legacy maintenance retry`;
    test(label + " after restart", async (t) => {
      const s = scenario(t);
      const original: Task = {
        id: "contract-honest-onions-core-expand",
        project: "honest-onions",
        kind: "build",
        priority: 1,
        base: "a".repeat(40),
        objective: "Check core expansion",
        regression: true,
        paths: [
          "packages/engines/src/core/expand.ts",
          "packages/engines/test/contract-core-expand.test.ts",
        ],
      };
      s.q.setImpactScheduling(impact);
      s.q.add(original);
      s.q.db
        .prepare("UPDATE jobs SET status='held',reason=?")
        .run(guestUnavailable);
      assert.ok(s.q.maintenanceHold(original));
      assert.equal(
        s.q.tx(() => deferInfrastructure(s.q, original, guestUnavailable)),
        false,
      );

      // Simulate a supervisor predating the maintenance hold. Exercise both
      // retry generations with no delivery or work type to reveal the origin.
      const legacy = t.mock.method(s.q, "maintenanceHold", () => undefined);
      const count = impact ? 2 : 1;
      let job = original;
      for (let n = 1; n <= count; n++) {
        assert.ok(s.q.tx(() => deferInfrastructure(s.q, job, guestUnavailable)));
        const row = s.q.db
          .prepare("SELECT task FROM jobs WHERE status='waiting'")
          .get()!;
        job = JSON.parse(String(row.task));
        s.advance(300000);
        if (n < count)
          s.q.db
            .prepare("UPDATE jobs SET status='held',reason=? WHERE id=?")
            .run(guestUnavailable, job.id);
      }
      if (status === "queued") wakeRetries(s.q, s.now);
      legacy.mock.restore();
      assert.equal(s.q.status()[0]?.status, status);
      s.restart();
      assert.equal(s.q.impactScheduling, impact);
      assert.match(job.id, /^retry-[a-f0-9]{28}$/);
      assert.ok(s.q.maintenanceHold(original));
      assert.equal(s.q.maintenanceHold(job), undefined);
      if (status === "waiting") wakeRetries(s.q, s.now);
      else {
        s.q.db.exec("PRAGMA query_only=ON");
        const row = s.q.preview(s.now)[0]!;
        assert.match(row.wait!, /original assignment controls/);
        assert.equal(row.proposed, null);
        s.q.db.exec("PRAGMA query_only=OFF");
        await s.workers(1);
      }
      const saved = s.q.status().find((row) => row.id === job.id)!;
      assert.equal(saved.status, "held");
      assert.match(String(saved.reason), /original assignment controls/);
      assert.deepEqual(s.effects, []);
      assert.equal(s.q.db.prepare("SELECT 1 FROM usage_turns").get(), undefined);
    });
  }
}

test("a retry retaining the delivery root preserves its external denial", async (t) => {
  const { s, job } = retries(t, engine, 1, false);
  draftDenial(s.q, engine);
  s.restart();
  wakeRetries(s.q, s.now);
  s.reply(job.id, "held");
  await s.workers(1);
  assert.equal(s.effects.length, 1);
  assert.ok(denied(s.q, engine.project, engine.id, "publishDraft"));
  assert.equal(
    s.q.db.prepare("SELECT root FROM deliveries").get()?.root,
    engine.id,
  );
});

function retries(
  t: test.TestContext,
  task: Task,
  count: number,
  queued: boolean,
  attempt = 1,
) {
  const s = scenario(t);
  s.q.add(task);
  s.q.db
    .prepare(
      "INSERT INTO deliveries(root,project,job,stage,attempt,branch,updated) VALUES(?,?,?,'repairing',?,'branch',?)",
    )
    .run(task.id, task.project, task.id, attempt, s.now);
  const jobs = [task];
  for (let n = 0; n < count; n++) {
    const prior = jobs[n]!;
    const reason = n ? "Command failed: docker image inspect" : guestUnavailable;
    s.q.db
      .prepare("UPDATE jobs SET status='held',reason=?,tokens=0 WHERE id=?")
      .run(reason, prior.id);
    rememberBuild(s.q, prior);
    assert.ok(s.q.tx(() => deferInfrastructure(s.q, prior, reason)));
    const id = String(s.q.db.prepare("SELECT job FROM deliveries").get()!.job);
    jobs.push({ ...prior, id });
    s.advance(300000);
    if (queued || n + 1 < count) wakeRetries(s.q, s.now);
  }
  return { s, jobs, job: jobs[count]! };
}

function refunded(t: test.TestContext, depth: number, previous = 2) {
  const { s, job } = retries(t, engine, depth, true, previous);
  s.q.db
    .prepare("UPDATE jobs SET status='held',reason=? WHERE id=?")
    .run(stale, job.id);
  s.q.db.exec(
    "UPDATE deliveries SET attempt=2,feedback='Correct the heading'",
  );
  rememberBuild(s.q, job);
  s.q.db.exec("UPDATE deliveries SET stage='held',attempt=1");
  return { s, job };
}

test("a refunded legacy correction resumes only at its original recorded effort", (t) => {
  const { s, job } = refunded(t, 2);
  s.q.db.exec("UPDATE deliveries SET root='unrelated'");
  s.restart();
  assert.throws(
    () => resumeUnstarted(s.q, job.id, live),
    /scope or permission/,
  );
  assert.equal(flow(s.q, job)?.attempt, 1);
  assert.equal(flow(s.q, job)?.stage, "held");
  s.q.db.prepare("UPDATE deliveries SET root=?").run(engine.id);
  resumeUnstarted(s.q, job.id, live);
  assert.equal(flow(s.q, job)?.attempt, 2);
  assert.equal(modelEffort(s.q, job), "max");
  assert.equal(s.q.status().length, 3);
});

test("a held refund cannot override a conflicting predecessor count", (t) => {
  const { s, job } = refunded(t, 2, 1);
  assert.throws(() => resumeUnstarted(s.q, job.id, live), /reservation/);
  assert.equal(flow(s.q, job)?.attempt, 1);
  assert.equal(flow(s.q, job)?.stage, "held");
});

function legacyResume(t: test.TestContext, depth: number, previous = 2) {
  const { s, job } = refunded(t, depth, previous);
  const next = { ...job, base: live.trustedTip() };
  // The old resume repinned and requeued without restoring the charge.
  s.q.db.exec("UPDATE deliveries SET stage='repairing'");
  s.q.db
    .prepare("UPDATE jobs SET status='queued',reason=NULL,task=? WHERE id=?")
    .run(JSON.stringify(next), job.id);
  s.q.event(
    job.id,
    "Preflight recovered on " + next.base + " without charging another repair",
  );
  return { s, job: next };
}

function connect(s: ReturnType<typeof scenario>) {
  const lane = "premium-1" as const;
  const m = {
    owner: lane,
    at: s.now,
    windows: [
      {
        windowDurationMins: 10080,
        usedPercent: 5,
        resetsAt: s.now / 1000 + 86400,
      },
    ],
  };
  s.q.connect(lane, m, s.now);
  return [{ lane, m }];
}

function claim(s: ReturnType<typeof scenario>, id?: string) {
  return s.q.route(connect(s), s.now, id);
}

for (const stop of ["pause", "freeze"]) {
  for (const mode of ["once", "scheduled", "waiting"]) {
    test(stop + " defers a resumed repair at " + mode + " across restart", (t) => {
      const waiting = mode === "waiting";
      const { s, job } = waiting
        ? legacyResume(t, 2)
        : refunded(t, mode === "once" ? 0 : 1);
      if (waiting)
        s.q.db.prepare("UPDATE jobs SET status='waiting' WHERE id=?").run(job.id);
      else resumeUnstarted(s.q, job.id, live);
      s.q.setImpactScheduling(mode === "scheduled");
      if (stop === "pause")
        s.q.db.prepare("INSERT INTO paused_projects VALUES(?)").run(job.project);
      else
        s.q.db
          .prepare("INSERT INTO controls VALUES(?,'operator')")
          .run("freeze:" + engine.id);
      s.restart();
      const before = flow(s.q, job);
      const id = mode === "once" ? job.id : undefined;
      if (waiting) wakeRetries(s.q, s.now);
      else {
        connect(s);
        s.q.db.exec("PRAGMA query_only=ON");
        for (const impact of [false, true]) {
          const row = s.q.preview(s.now, impact)[0]!;
          assert.match(row.wait!, stop === "pause" ? /paused/ : /operator/);
          assert.equal(row.proposed, null);
        }
        s.q.db.exec("PRAGMA query_only=OFF");
        assert.equal(claim(s, id), undefined);
      }
      s.restart();
      assert.equal(s.q.status()[0]?.status, waiting ? "waiting" : "queued");
      assert.deepEqual(flow(s.q, job), before);
      assert.equal(s.q.db.prepare("SELECT 1 FROM usage_turns").get(), undefined);
      assert.equal(s.q.db.prepare("SELECT 1 FROM notices").get(), undefined);
      if (stop === "pause")
        s.q.db
          .prepare("DELETE FROM paused_projects WHERE project=?")
          .run(job.project);
      else
        s.q.db
          .prepare("DELETE FROM controls WHERE name=?")
          .run("freeze:" + engine.id);
      wakeRetries(s.q, s.now);
      const claimed = claim(s, id)!.task;
      assert.equal(claimed.id, job.id);
      assert.equal(claimed.base, live.trustedTip());
      assert.equal(flow(s.q, claimed)?.attempt, 2);
      rememberBuild(s.q, claimed);
      checkIntent(s.q, claimed);
      assert.equal(
        s.q.db.prepare("SELECT count(*) n FROM usage_turns").get()?.n,
        1,
      );
    });
  }
}

for (const impact of [false, true]) {
  for (const mode of ["waiting", "queued", "once", "direct"]) {
    const label = (impact ? "impact " : "baseline ") + mode;
    test(label + " restores a proven legacy refund before dispatch", (t) => {
      const { s, job } = legacyResume(t, mode === "direct" ? 0 : 2);
      s.q.setImpactScheduling(impact);
      if (mode === "waiting")
        s.q.db.prepare("UPDATE jobs SET status='waiting' WHERE id=?").run(job.id);
      s.restart();
      if (mode === "waiting") {
        wakeRetries(s.q, s.now);
        assert.equal(flow(s.q, job)?.attempt, 2);
        s.restart();
      } else {
        connect(s);
        s.q.db.exec("PRAGMA query_only=ON");
        assert.ok(s.q.preview(s.now)[0]!.proposed);
        s.q.db.exec("PRAGMA query_only=OFF");
        assert.equal(flow(s.q, job)?.attempt, 1);
      }
      const id = mode === "once" ? job.id : undefined;
      assert.equal(claim(s, id)?.task.id, job.id);
      assert.equal(flow(s.q, job)?.attempt, 2);
      assert.equal(modelEffort(s.q, job), "max");
      rememberBuild(s.q, job);
      checkIntent(s.q, job);
    });

    test(label + " holds a conflicting reservation before charging usage", async (t) => {
      const { s, job } = legacyResume(t, mode === "direct" ? 0 : 2, 1);
      s.q.setImpactScheduling(impact);
      if (mode === "direct") s.q.db.exec("UPDATE deliveries SET attempt=3");
      if (mode === "waiting")
        s.q.db.prepare("UPDATE jobs SET status='waiting' WHERE id=?").run(job.id);
      s.restart();
      if (mode === "waiting") wakeRetries(s.q, s.now);
      else {
        s.q.db.exec("PRAGMA query_only=ON");
        assert.equal(s.q.preview(s.now)[0]!.proposed, null);
        s.q.db.exec("PRAGMA query_only=OFF");
        if (mode === "once") assert.equal(claim(s, job.id), undefined);
        else await s.workers(1);
      }
      assert.equal(s.q.status()[0]?.status, "held");
      assert.equal(flow(s.q, job)?.stage, "held");
      assert.equal(flow(s.q, job)?.attempt, mode === "direct" ? 3 : 1);
      assert.deepEqual(s.effects, []);
      assert.equal(s.q.db.prepare("SELECT 1 FROM usage_turns").get(), undefined);
    });
  }
}

test("a refund without a recorded resume stays held for inspection", (t) => {
  const { s, job } = legacyResume(t, 2);
  s.q.db.prepare("DELETE FROM events WHERE job=?").run(job.id);
  assert.equal(claim(s), undefined);
  assert.equal(flow(s.q, job)?.attempt, 1);
  assert.equal(flow(s.q, job)?.stage, "held");
});

test("a failed claim rolls back restoration of a legacy refund", (t) => {
  const { s, job } = legacyResume(t, 2);
  s.q.db.exec(`CREATE TEMP TRIGGER reject_claim BEFORE UPDATE OF status ON jobs
    WHEN NEW.status='running' BEGIN SELECT raise(ABORT,'Lost claim'); END`);
  assert.throws(() => claim(s), /Lost claim/);
  assert.equal(flow(s.q, job)?.attempt, 1);
  assert.equal(s.q.status()[0]?.status, "queued");
  assert.equal(s.q.db.prepare("SELECT 1 FROM usage_turns").get(), undefined);
});

test("a changed charge after claim cannot replace intent or trigger another refund", (t) => {
  const { s, job } = legacyResume(t, 2);
  assert.ok(claim(s, job.id));
  const intent = () =>
    s.q.db
      .prepare("SELECT value FROM controls WHERE name=?")
      .get("intent:" + job.id)!.value;
  const original = intent();
  s.q.db.exec("UPDATE deliveries SET attempt=1");
  assert.throws(() => rememberBuild(s.q, job), /reservation/);
  assert.equal(intent(), original);
  assert.equal(
    s.q.tx(() => deferInfrastructure(s.q, job, "Repair reservation changed")),
    false,
  );
  assert.equal(flow(s.q, job)?.attempt, 1);
});

const launcher = "Command failed: pwsh -File C:\\host\\validation\\start.ps1";
const onions = { ...engine, id: "onions-goal", project: "honest-onions" };
for (const failure of [
  launcher,
  "Command failed: docker stop --timeout 2 guest",
  "Command failed: docker ps -q --no-trunc",
  "Command failed: docker run",
  "Command failed: gh auth status",
  "Guest launch unconfirmed",
  "unknown",
]) {
  test("Honest Onions rejects a new reservation for " + failure, (t) => {
    const { q } = scenario(t);
    q.add(onions);
    q.db.prepare("UPDATE jobs SET status='held',reason=?").run(failure);
    assert.equal(q.tx(() => deferInfrastructure(q, onions, failure)), false);
    assert.equal(q.status().length, 1);
  });
}

for (const task of [engine, onions]) {
  for (const [mode, count, generation, failure] of [
    ["waiting", 1, 0, launcher],
    ["waiting", 2, 0, launcher],
    ["scheduled", 2, 1, launcher],
    ["once", 2, 0, launcher],
    ["once", 1, 0, null],
    ["scheduled", 2, 0, "Command failed: docker stop --timeout 2 guest"],
    ["waiting", 2, 1, "Command failed: docker ps -q --no-trunc"],
    ["waiting", 1, 0, "Guest cleanup unconfirmed"],
    ["scheduled", 1, 0, "Guest launch unconfirmed"],
    ["waiting", 1, 0, guestUnavailable + " (cleanup failed)"],
  ] as const) {
    const label = `${task.project} retry ${count} checks predecessor ${generation} on ${mode}`;
    test(label + " for " + failure, async (t) => {
      const { s, jobs, job } = retries(t, task, count, mode !== "waiting");
      const predecessor = jobs[generation]!;
      s.q.db
        .prepare("UPDATE jobs SET reason=? WHERE id=?")
        .run(failure, predecessor.id);
      s.restart();
      if (mode === "waiting") wakeRetries(s.q, s.now);
      else {
        s.q.db.exec("PRAGMA query_only=ON");
        const row = s.q.preview(s.now)[0]!;
        assert.match(row.wait!, /preflight safety/);
        assert.equal(row.proposed, null);
        s.q.db.exec("PRAGMA query_only=OFF");
        assert.equal(s.q.status()[0]?.status, "queued");
        if (mode === "once") assert.equal(claim(s, job.id), undefined);
        else {
          s.q.setImpactScheduling(true);
          await s.workers(1);
        }
      }
      assert.deepEqual(s.effects, []);
      assert.equal(s.q.db.prepare("SELECT 1 FROM usage_turns").get(), undefined);
      assert.equal(s.q.status()[0]?.status, "held");
      assert.equal(
        s.q.status().find((r) => r.id === predecessor.id)?.reason,
        failure,
      );
      const flow = s.q.db.prepare("SELECT * FROM deliveries").get()!;
      assert.equal(flow.stage, "held");
      assert.equal(flow.attempt, 1);
      assert.equal(flow.job, job.id);
      s.restart();
      wakeRetries(s.q, s.now);
      assert.equal(s.q.db.prepare("SELECT count(*) n FROM notices").get()?.n, 1);
    });
  }

  test(task.project + " allows both safe retries after restart", async (t) => {
    const { s, job } = retries(t, task, 2, false);
    s.restart();
    wakeRetries(s.q, s.now);
    s.restart();
    s.reply(job.id, "held");
    await s.workers(1);
    assert.equal(s.effects.length, 1);
    assert.equal(
      s.q.db.prepare("SELECT attempt FROM deliveries").get()?.attempt,
      1,
    );
  });

  test(task.project + " cannot extend an unsafe retry chain", (t) => {
    const { s, job } = retries(t, task, 1, true);
    s.q.db.prepare("UPDATE jobs SET reason=? WHERE id=?").run(launcher, task.id);
    s.q.db
      .prepare("UPDATE jobs SET status='held',reason=? WHERE id=?")
      .run(guestUnavailable, job.id);
    assert.equal(
      s.q.tx(() => deferInfrastructure(s.q, job, guestUnavailable)),
      false,
    );
    assert.equal(s.q.status().length, 2);
  });
}

test("a preflight reason cannot override evidence of a model turn", (t) => {
  const { s } = retries(t, engine, 1, false);
  s.q.record(engine.id, "model");
  wakeRetries(s.q, s.now);
  assert.equal(s.q.status()[0]?.status, "held");
});

test("a delivery-bound retry cannot claim under a withdrawn incident grant", async (t) => {
  const { s, job } = retries(t, engine, 1, true);
  s.q.db
    .prepare("INSERT INTO controls VALUES(?,'incident')")
    .run("main-assignment:" + engine.project + ":" + engine.id);
  s.restart();
  s.q.db.exec("PRAGMA query_only=ON");
  assert.match(s.q.preview(s.now, false)[0]!.wait!, /incident authority/);
  s.q.db.exec("PRAGMA query_only=OFF");
  await s.workers(1);
  assert.deepEqual(s.effects, []);
  assert.equal(s.q.db.prepare("SELECT 1 FROM usage_turns").get(), undefined);
  assert.equal(s.q.db.prepare("SELECT job FROM deliveries").get()?.job, job.id);
});

test("an inherited retry cannot move to a different assignment", (t) => {
  const { s } = retries(t, engine, 2, false);
  s.q.db.exec("UPDATE deliveries SET root='different'");
  s.restart();
  wakeRetries(s.q, s.now);
  assert.equal(s.q.status()[0]?.status, "held");
});
