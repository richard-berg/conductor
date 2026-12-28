import test from "node:test";
import assert from "node:assert/strict";
import { recoverBoardPreflight, resumeBoard } from "../src/board-recovery.ts";
import { Queue } from "../src/state.ts";
import type { Task } from "../src/policy.ts";
import { onOutcome } from "../src/delivery.ts";
import { deferInfrastructure, wakeRetries } from "../src/preflight.ts";
import { guestUnavailable } from "../src/linux.ts";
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

function resumed(t: test.TestContext) {
  const s = scenario(t);
  s.q.add(board);
  s.q.db.prepare("UPDATE jobs SET status='held',reason=?,tokens=0").run(stale);
  const id = resumeBoard(s.q, board.id, undefined, active, live);
  return { s, next: { ...board, id, base: main } };
}

for (const mode of ["scheduled", "once", "waiting", "chained"]) {
  test("inherited board correction blocks " + mode + " after restart", async (t) => {
    const { s, next } = resumed(t);
    let job = next;
    const retries = mode === "waiting" ? 1 : mode === "chained" ? 2 : 0;
    for (let n = 0; n < retries; n++) {
      s.q.db
        .prepare("UPDATE jobs SET status='held',reason=? WHERE id=?")
        .run(guestUnavailable, job.id);
      assert.ok(s.q.tx(() => deferInfrastructure(s.q, job, guestUnavailable)));
      const id = String(s.q.db.prepare("SELECT job FROM deliveries").get()!.job);
      job = { ...job, id };
      s.advance(300000);
      if (mode !== "waiting") wakeRetries(s.q, s.now);
    }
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
