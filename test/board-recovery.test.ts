import test from "node:test";
import assert from "node:assert/strict";
import { recoverBoardPreflight, resumeBoard } from "../src/board-recovery.ts";
import { Queue } from "../src/state.ts";
import type { Task } from "../src/policy.ts";
import { advance, control, flow, onOutcome, save } from "../src/delivery.ts";
import {
  bindOutput,
  interruptedExport,
  recordExport,
  rememberBuild,
} from "../src/inflight.ts";
import { reconcile, refreshed } from "../src/reconcile.ts";
import { digest } from "../src/publisher.ts";
import { deferInfrastructure, wakeRetries } from "../src/preflight.ts";
import { guestUnavailable } from "../src/linux.ts";
import { captureBlocked } from "../src/partial.ts";
import { accept, WorkerBlocker } from "../src/response.ts";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { scenario } from "./scenario.ts";

const board: Task = {
  project: "tactus",
  issue: 717171,
  id: "board-tactus-717171",
  base: "a".repeat(40),
  kind: "build",
  work: "issue",
  priority: 1,
  boardDigest: "c".repeat(64),
  paths: [],
  objective: "Implement approved issue",
};
const main = "b".repeat(40);
const active = () => true;
const worker = "Worker reported a blocker. See result.md";
const stale = "Installation inputs changed before checkout";
const answer = {
  verdict: "blocked",
  disposition: "operator",
  publication: null,
  edits: [],
};
const live = {
  tip: () => main,
  current: (t: Task) => assert.deepEqual(t, { ...board, base: main }),
  image: (_q: Queue, t: Task, live: boolean) => {
    assert.equal(t.base, main);
    assert.equal(live, true);
    return "eligible" as const;
  },
  answer: () => JSON.stringify(answer),
};

function held(reason = worker) {
  const q = new Queue(":memory:");
  q.add(board);
  q.db.prepare("UPDATE jobs SET status='held',reason=?,tokens=0").run(reason);
  if (reason === worker) q.record(board.id, "model");
  return q;
}

function captured(t: test.TestContext) {
  const s = scenario(t);
  s.q.add(board);
  s.q.db.exec("UPDATE jobs SET status='running'");
  s.q.record(board.id, "model");
  const file = join(s.root, "answer.json");
  writeFileSync(
    file,
    JSON.stringify({
      ...answer,
      report: "I need the operator to clarify the expected behavior.",
    }),
  );
  assert.throws(
    () => accept(board, s.root, s.root, true),
    (error) => {
      assert.ok(error instanceof WorkerBlocker);
      captureBlocked(s.q, board, "fixture", error, undefined, s.root);
      return true;
    },
  );
  s.q.db
    .prepare("UPDATE jobs SET status='held',reason=?,tokens=50")
    .run(worker);
  const key = "partial:" + board.id;
  const read = () =>
    String(
      s.q.db.prepare("SELECT value FROM controls WHERE name=?").get(key)?.value,
    );
  const receipt = read();
  assert.equal(JSON.parse(receipt).state, "empty");
  const resume = () =>
    resumeBoard(s.q, board.id, main, active, {
      ...live,
      answer: () => readFileSync(file, "utf8"),
    });
  return { s, resume, receipt, read, key };
}

test("an explicit board resume can claim after capture of an empty worker blocker", async (t) => {
  const { s, resume, receipt, read } = captured(t);
  assert.equal(recoverBoardPreflight(s.q, active, live), undefined);
  const id = resume();
  s.restart();
  s.reply(id, "held");
  await s.workers(1);
  assert.deepEqual(
    s.effects.map((e) => e.value),
    [{ id, lane: "premium-1", base: main }],
  );
  assert.equal(read(), receipt);
  assert.equal(s.q.status().find((j) => j.id === board.id)?.reason, worker);
  assert.equal(
    s.q.db.prepare("SELECT attempt FROM deliveries").get()?.attempt,
    0,
  );
});

test("an empty receipt alone cannot authorize a board resume", async (t) => {
  const { s, resume } = captured(t);
  const id = resume();
  s.q.db
    .prepare(
      "UPDATE events SET detail=? WHERE job=? AND detail GLOB 'Operator resumed *'",
    )
    .run("Recovered unstarted board build as " + id + " on " + main, board.id);
  s.restart();
  await s.workers(1);
  assert.deepEqual(s.effects, []);
  assert.equal(s.q.status()[0]?.status, "held");
});

test("board resume rechecks partial evidence after the image probe", (t) => {
  const { s, key } = captured(t);
  assert.throws(
    () =>
      resumeBoard(s.q, board.id, main, active, {
        ...live,
        image: () => {
          s.q.db.prepare("UPDATE controls SET value='{' WHERE name=?").run(key);
          return "eligible";
        },
      }),
    /Board reservation changed/,
  );
  assert.equal(s.q.status().length, 1);
});

for (const change of [
  { state: "failed", reason: "storage" },
  { state: "partial", paths: ["src/code.ts"], digest: "d".repeat(64) },
  { paths: ["src/code.ts"] },
  { root: "another" },
  { attempt: 1 },
  { assignment: "d".repeat(64) },
  { base: main },
  { revision: "e".repeat(64) },
]) {
  test("board rejects changed receipt " + Object.keys(change), async (t) => {
    const { s, resume, receipt, key } = captured(t);
    const replace = (value: string) =>
      s.q.db
        .prepare("UPDATE controls SET value=? WHERE name=?")
        .run(value, key);
    const changed = JSON.stringify({ ...JSON.parse(receipt), ...change });
    replace(changed);
    assert.throws(resume);
    replace(receipt);
    const id = resume();
    replace(changed);
    s.restart();
    await s.workers(1);
    assert.deepEqual(s.effects, []);
    assert.equal(s.q.status().find((j) => j.id === id)?.status, "held");
    assert.equal(
      s.q.db.prepare("SELECT stage FROM deliveries").get()?.stage,
      "held",
    );
  });
}

test("an operator can resume an empty worker blocker once on exact current main while preserving the old evidence", () => {
  const q = held();
  assert.equal(recoverBoardPreflight(q, active, live), undefined);
  const resume = (base: string) => resumeBoard(q, board.id, base, active, live);
  for (const bad of [board.base, "abc", "d".repeat(40)])
    assert.throws(() => resume(bad));
  const id = resume(main);
  assert.throws(() => resume(main));
  assert.equal(
    q.db.prepare("SELECT reason FROM jobs WHERE id=?").get(board.id)?.reason,
    worker,
  );
  const next = JSON.parse(
    String(
      q.db
        .prepare("SELECT task FROM jobs WHERE id=? AND status='queued'")
        .get(id)?.task,
    ),
  );
  assert.deepEqual(next, { ...board, base: main, id });
  onOutcome(q, next, "review", "verified", undefined, true);
  const flow = q.db
    .prepare("SELECT * FROM deliveries WHERE root=?")
    .get(board.id);
  assert.equal(flow?.job, id);
  assert.equal(flow?.stage, "review");
  assert.equal(flow?.attempt, 0);
  assert.equal(flow?.pr, null);
  q.db.close();
});

test("a changed board, image, assignment or operator control prevents recovery", () => {
  const q = held();
  const resume = (changes = {}) =>
    resumeBoard(q, board.id, main, active, { ...live, ...changes });
  for (const changed of [
    { edits: [{}] },
    { publication: {} },
    { verdict: "complete" },
    { disposition: "repair" },
  ])
    assert.throws(() =>
      resume({ answer: () => JSON.stringify({ ...answer, ...changed }) }),
    );
  assert.throws(() =>
    resume({
      current: () => {
        throw Error("board changed");
      },
    }),
  );
  assert.throws(() =>
    resume({ image: () => "needs reviewed validation image" }),
  );
  assert.throws(() =>
    resume({
      image: () => {
        q.db
          .prepare("INSERT INTO controls VALUES(?,'true')")
          .run("freeze:" + board.id);
        return "eligible";
      },
    }),
  );
  q.db.exec("DELETE FROM controls");
  q.add({ ...board, id: "replacement" });
  assert.throws(() => resume());
  assert.equal(q.db.prepare("SELECT count(*) n FROM deliveries").get()?.n, 0);
  q.db.close();
});

test("a retry can join nineteen distinct board issues on the reviewed base", () => {
  const q = held();
  const resume = () => resumeBoard(q, board.id, main, active, live);
  q.add({ ...board, base: main, id: "other", issue: 123 });
  q.add({ ...board, base: main, id: "third", issue: 124 });
  for (let i = 0; i < 18; i++)
    q.add({ ...board, base: main, id: "peer-" + i, issue: 200 + i });
  q.db.exec("UPDATE jobs SET status='waiting' WHERE id='other'");
  assert.throws(resume, /Conflicting/);
  q.db.exec("UPDATE jobs SET status='held' WHERE id='third'");
  assert.equal(resume(), board.id + "-resume");
  q.db.close();
});

test("pauses, board conflicts and existing deliveries cannot be bypassed by an explicit retry", () => {
  const q = held();
  const resume = () => resumeBoard(q, board.id, main, active, live);
  assert.throws(() => resumeBoard(q, board.id, main, () => false, live));
  q.db.prepare("INSERT INTO paused_projects VALUES(?)").run(board.project);
  assert.throws(resume);
  q.db.exec("DELETE FROM paused_projects");
  q.add({ ...board, id: "other", issue: 123 });
  assert.throws(resume, /Conflicting/);
  q.db.exec("UPDATE jobs SET status='held' WHERE id='other'");
  q.db
    .prepare(
      "INSERT INTO deliveries(root,project,job,stage,attempt,branch,updated) VALUES(?,?,?,'held',4,'prior',0)",
    )
    .run(board.id, board.project, "already-repaired");
  assert.throws(resume);
  assert.equal(
    q.db.prepare("SELECT attempt FROM deliveries").get()?.attempt,
    4,
  );
  q.db.close();
});

test("automatic recovery backs off failed image checks, never retries review vetoes or model turns and preserves the original root", () => {
  for (const reason of [
    "Specialist requested correction",
    "Review interrupted",
    stale,
  ]) {
    const q = held(reason);
    if (reason === stale) q.record(board.id, "model");
    assert.equal(recoverBoardPreflight(q, active, live), undefined);
    q.db.close();
  }
  const q = held(stale);
  assert.equal(
    recoverBoardPreflight(q, active, {
      ...live,
      image: () => "needs reviewed validation image",
    }),
    undefined,
  );
  assert.equal(recoverBoardPreflight(q, active, live), undefined);
  q.db.exec("UPDATE controls SET value='0' WHERE name LIKE 'board-probe:%'");
  const id = recoverBoardPreflight(q, active, live);
  assert.ok(id);
  assert.equal(
    q.db.prepare("SELECT job FROM deliveries WHERE root=?").get(board.id)?.job,
    id,
  );
  assert.equal(recoverBoardPreflight(q, active, live), undefined);
  q.db.close();
});
test("automatic resume rechecks job-bound corrections after the image probe", () => {
  const q = held(stale);
  assert.throws(
    () =>
      resumeBoard(q, board.id, undefined, active, {
        ...live,
        image: () => {
          q.db
            .prepare("INSERT INTO controls VALUES(?,'Keep the heading')")
            .run("writer-instruction:" + board.id);
          return "eligible";
        },
      }),
    /Board reservation changed/,
  );
  assert.equal(q.status().length, 1);
  assert.equal(q.db.prepare("SELECT 1 FROM deliveries").get(), undefined);
  q.db.close();
});
test("recovery cannot bypass an explicit rejection through legacy resume", () => {
  const q = held();
  q.db
    .prepare("INSERT INTO controls VALUES(?,'private rationale')")
    .run("rejected:" + board.id);
  assert.throws(() => resumeBoard(q, board.id, main, active, live), /eligible/);
  assert.equal(q.db.prepare("SELECT count(*) n FROM deliveries").get()?.n, 0);
  q.db.close();
});

test("an explicit board resume cannot discard a writer correction either", () => {
  const q = held();
  q.db
    .prepare("INSERT INTO controls VALUES(?,'Keep the heading')")
    .run("writer-instruction:" + board.id);
  assert.throws(() => resumeBoard(q, board.id, main, active, live), /eligible/);
  q.db.close();
});

function resumed(t: test.TestContext, retries = 0, waiting = false) {
  const s = scenario(t);
  s.q.add(board);
  s.q.db.prepare("UPDATE jobs SET status='held',reason=?,tokens=0").run(stale);
  const id = resumeBoard(s.q, board.id, undefined, active, live);
  let next = { ...board, id, base: main };
  for (let n = 0; n < retries; n++) {
    s.q.db
      .prepare("UPDATE jobs SET status='held',reason=? WHERE id=?")
      .run(guestUnavailable, next.id);
    rememberBuild(s.q, next);
    assert.ok(s.q.tx(() => deferInfrastructure(s.q, next, guestUnavailable)));
    const id = String(s.q.db.prepare("SELECT job FROM deliveries").get()!.job);
    next = { ...next, id };
    s.advance(300000);
    if (!waiting) wakeRetries(s.q, s.now);
  }
  return { s, next };
}

for (const mode of ["scheduled", "once", "waiting", "chained"]) {
  test("inherited board correction blocks " + mode + " after restart", async (t) => {
    const retries = mode === "waiting" ? 1 : mode === "chained" ? 2 : 0;
    const { s, next: job } = resumed(t, retries, mode === "waiting");
    // An older release could reserve the resume despite this instruction.
    s.q.db
      .prepare("INSERT INTO controls VALUES(?,'Keep the heading')")
      .run("writer-instruction:" + board.id);
    s.restart();
    if (mode === "waiting") wakeRetries(s.q, s.now);
    else {
      s.q.db.exec("PRAGMA query_only=ON");
      for (const impact of [false, true]) {
        const row = s.q.preview(s.now, impact)[0]!;
        assert.match(row.wait!, /original assignment controls/);
        assert.equal(row.proposed, null);
      }
      s.q.db.exec("PRAGMA query_only=OFF");
      assert.equal(s.q.status()[0]?.status, "queued");
      if (mode === "once") {
        const lane = "premium-1";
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
        assert.equal(s.q.route([{ lane, m }], s.now, job.id), undefined);
      } else await s.workers(1);
    }
    assert.deepEqual(s.effects, []);
    assert.equal(s.q.db.prepare("SELECT 1 FROM usage_turns").get(), undefined);
    assert.equal(s.q.status()[0]?.status, "held");
    const flow = s.q.db.prepare("SELECT * FROM deliveries").get()!;
    assert.equal(flow.root, board.id);
    assert.equal(flow.job, job.id);
    assert.equal(flow.stage, "held");
    assert.equal(flow.attempt, 0);
    assert.equal(s.q.status().find((r) => r.id === board.id)?.reason, stale);
    s.restart();
    wakeRetries(s.q, s.now);
    assert.equal(s.q.db.prepare("SELECT count(*) n FROM notices").get()?.n, 1);
  });
}

function boardExport(t: test.TestContext, retries: number) {
  const { s, next } = resumed(t, retries);
  save(s.q, "writer-instruction:" + next.id, "Correct this heading");
  s.q.db
    .prepare("UPDATE jobs SET status='running',started=? WHERE id=?")
    .run(s.now, next.id);
  rememberBuild(s.q, next);
  const build = bindOutput(
    s.q,
    next,
    [{ path: "packages/core/src/index.ts", before: "", after: "" }],
    "",
  );
  recordExport(s.q, build, "patch");
  s.advance(91 * 60000);
  s.restart();
  s.q.recover(s.now);
  assert.equal(s.q.status()[0]?.status, "held");
  const unexpected = (): never => {
    s.effect("unexpected", build.id);
    throw Error("Unexpected replay operation");
  };
  const io = {
    trustedTip: unexpected,
    assertBoardCurrent: unexpected,
    inspect: unexpected,
    github: unexpected,
    sealedPatch: unexpected,
    prepare: unexpected,
    replayPatch: unexpected,
    verify: unexpected,
  };
  return { s, build, io };
}

for (const retries of [0, 2]) {
  for (const phase of ["interrupted", "refresh"]) {
    test(`board export with ${retries} retries checks original controls at ${phase}`, async (t) => {
      const { s, build, io } = boardExport(t, retries);
      const evidence = control(s.q, "export:" + build.id);
      if (phase === "refresh") {
        interruptedExport(s.q, () => "patch");
        assert.equal(flow(s.q, build)?.stage, "refresh");
      }
      // An older supervisor could lose this instruction on the first resume.
      save(s.q, "writer-instruction:" + board.id, "Keep the original heading");
      s.restart();
      await reconcile(s.q, active, io);
      s.restart();
      await reconcile(s.q, active, io);
      assert.deepEqual(s.effects, []);
      const f = flow(s.q, build)!;
      assert.equal(f.stage, "held");
      assert.equal(f.root, board.id);
      assert.equal(f.attempt, 0);
      assert.equal(f.digest, phase === "refresh" ? digest("patch") : null);
      assert.equal(control(s.q, "export:" + build.id), evidence);
      assert.equal(
        control(s.q, "writer-instruction:" + build.id),
        "Correct this heading",
      );
      assert.equal(
        s.q.db.prepare("SELECT 1 FROM refresh_budget").get(),
        undefined,
      );
      assert.equal(
        s.q.db.prepare("SELECT 1 FROM integrations").get(),
        undefined,
      );
      assert.equal(s.q.status().length, retries + 2);
    });
  }
}

test("an authorized interrupted board replay retains its unpublished retry", (t) => {
  const { s, build } = boardExport(t, 0);
  interruptedExport(s.q, () => "patch");
  s.q.db.exec("UPDATE deliveries SET stage='replaying'");
  s.advance(45 * 60000 + 1);
  s.restart();
  advance(s.q, active);
  assert.equal(flow(s.q, build)?.stage, "refresh");
  assert.equal(flow(s.q, build)?.digest, digest("patch"));
});

test("an expired restricted replay releases reconciliation for a valid board export", async (t) => {
  const { s, build, io } = boardExport(t, 2);
  interruptedExport(s.q, () => "patch");
  const prior: Task = {
    id: "original-goal",
    project: "honest-onions",
    kind: "build",
    work: "goal",
    priority: 1,
    base: main,
    paths: [],
    objective: "Correct the heading",
  };
  s.q.add(prior);
  s.q.db
    .prepare("UPDATE jobs SET status='held',reason=? WHERE id=?")
    .run(guestUnavailable, prior.id);
  assert.ok(s.q.tx(() => deferInfrastructure(s.q, prior, guestUnavailable)));
  s.advance(300000);
  wakeRetries(s.q, s.now);
  const queued = s.q.db.prepare("SELECT task FROM jobs WHERE status='queued'");
  const retry: Task = JSON.parse(String(queued.get()!.task));
  s.q.db.prepare("UPDATE jobs SET status='running' WHERE id=?").run(retry.id);
  rememberBuild(s.q, retry);
  recordExport(s.q, retry, "saved");
  onOutcome(s.q, retry, "review", "saved", undefined, true);
  // The old supervisor died just after reserving the global slot.
  s.q.db
    .prepare("UPDATE deliveries SET stage='replaying' WHERE job=?")
    .run(retry.id);
  s.q.db
    .prepare("INSERT INTO refresh_budget VALUES(?,?,2,1,0)")
    .run(retry.id, s.now);
  save(s.q, "main-assignment:" + prior.project + ":" + prior.id, "withdrawn");
  const before = flow(s.q, retry)!;
  const evidence = control(s.q, "export:" + retry.id);
  const budget = () =>
    s.q.db.prepare("SELECT * FROM refresh_budget WHERE root=?").get(retry.id);
  const reserved = budget();
  s.restart();
  s.advance(45 * 60000);
  s.q.db.prepare("UPDATE jobs SET status='held' WHERE id=?").run(retry.id);
  advance(s.q, active);
  assert.deepEqual(flow(s.q, retry), before);
  await reconcile(s.q, active, io);
  assert.equal(flow(s.q, build)?.stage, "refresh");
  s.advance(1);
  s.q.db.prepare("UPDATE jobs SET status='verifying' WHERE id=?").run(retry.id);
  advance(s.q, active);
  assert.deepEqual(flow(s.q, retry), before);
  s.q.db.prepare("UPDATE jobs SET status='held' WHERE id=?").run(retry.id);
  const failure = t.mock.method(s.q, "notice", () => {
    throw Error("Interrupted notice");
  });
  assert.throws(() => advance(s.q, active), /Interrupted notice/);
  failure.mock.restore();
  assert.deepEqual(flow(s.q, retry), before);
  advance(s.q, active);
  s.restart();
  assert.deepEqual(
    { ...flow(s.q, retry) },
    { ...before, stage: "held", updated: s.now },
  );
  assert.equal(control(s.q, "export:" + retry.id), evidence);
  assert.deepEqual(budget(), reserved);
  await reconcile(s.q, active, {
    ...io,
    trustedTip: () => main,
    assertBoardCurrent: () => {},
    readTree: () => "",
    readInstallation: () => "same",
    sealedPatch: () => "patch",
    prepare: () => "eligible",
    replayPatch(previous, _next, patch) {
      s.effect("replay", previous.id);
      return { patch, files: [] };
    },
    async verify(next, _materialize, record) {
      s.effect("verify", next.id);
      record("patch");
      return "patch";
    },
  });
  const next = refreshed(build, main, true);
  assert.deepEqual(
    s.effects.map((e) => [e.kind, e.value]),
    [
      ["replay", build.id],
      ["verify", next.id],
    ],
  );
  assert.equal(flow(s.q, next)?.stage, "draft");
  assert.equal(
    control(s.q, "writer-instruction:" + build.id),
    "Correct this heading",
  );
});

test("a correction on the current board writer is retained and dispatchable", async (t) => {
  const { s, next } = resumed(t);
  s.q.db
    .prepare("INSERT INTO controls VALUES(?,'Keep the heading')")
    .run("writer-instruction:" + next.id);
  s.restart();
  s.reply(next.id, "held");
  await s.workers(1);
  assert.equal(s.effects.length, 1);
  assert.equal(s.q.db.prepare("SELECT job FROM deliveries").get()?.job, next.id);
});

test("a detached resume cannot run while another job owns the delivery", async (t) => {
  const { s, next } = resumed(t);
  s.q.db.exec("UPDATE deliveries SET job='other'");
  s.restart();
  await s.workers(1);
  assert.deepEqual(s.effects, []);
  assert.equal(s.q.status().find((r) => r.id === next.id)?.status, "held");
  assert.equal(
    s.q.db.prepare("SELECT stage FROM deliveries").get()?.stage,
    "repairing",
  );
});
