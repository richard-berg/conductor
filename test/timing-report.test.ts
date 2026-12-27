import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { timingReport } from "../src/timing-report.ts";

function fixture(t: TestContext, file = ":memory:") {
  const db = new DatabaseSync(file);
  t.after(() => {
    if (db.isOpen) db.close();
  });
  db.exec(`
    PRAGMA journal_mode=WAL;
    CREATE TABLE jobs(id TEXT PRIMARY KEY, project TEXT, task TEXT);
    CREATE TABLE history(job TEXT, phase TEXT, at INTEGER);`);
  const add = db.prepare("INSERT INTO jobs VALUES(?,?,?)");
  const record = db.prepare("INSERT INTO history VALUES(?,?,?)");
  function build(
    issue: number,
    history: [string, number][],
    id = "pilot-dashboard-" + issue,
    hash = "private-hash",
    project = "conductor",
    kind = "build",
  ) {
    add.run(
      id,
      project,
      JSON.stringify({
        kind,
        brief: { issue, hash },
        objective: "private text",
        base: "private base",
      }),
    );
    for (const [phase, at] of history) record.run(id, phase, at);
  }
  return { db, build };
}

test("pool adjacent samples across pilots, requeues and overlapping saved rechecks", (t) => {
  const { db, build } = fixture(t);
  build(7, [
    ["review", 190],
    ["verifying", 180],
    ["model", 130],
    ["running", 110],
    ["queued", 100],
    ["held", 70],
    ["verifying", 50],
    ["model", 20],
    ["model", 20],
    ["running", 10],
    ["queued", 0],
  ]);
  build(
    7,
    [
      ["queued", 40],
      ["verifying", 60],
      ["review", 80],
    ],
    "private-retry",
  );
  build(31, [
    ["queued", 30],
    ["running", 35],
    ["model", 40],
    ["verifying", 45],
    ["review", 55],
  ]);
  const report = timingReport(db, [31, 7, 31]);
  assert.deepEqual(report, timingReport(db, [7, 31]));
  assert.equal(report.requestedPilots, 2);
  assert.equal(report.missingPilots, 0);
  assert.equal(report.buildJobs, 3);
  assert.equal(report.withoutSamples, 0);
  assert.equal(report.incomplete, 0);
  // Union [0,80) + [100,190). The triple overlap contributes twice to excess.
  assert.equal(report.coveredMs, 170);
  assert.equal(report.overlapMs, 55);
  assert.deepEqual(report.durations.modelToVerification, {
    samples: 3,
    jobsWithSample: 2,
    jobsWithoutSample: 1,
    p50Ms: 30,
    p95Ms: null,
    totalMs: 85,
  });
  assert.equal(report.durations.queueToClaim!.totalMs, 25);
  assert.equal(report.durations.claimToModel!.totalMs, 35);
  assert.equal(report.durations.verificationToHold!.totalMs, 20);
  assert.equal(report.durations.verificationToReview!.totalMs, 40);
  assert.equal(report.durations.savedQueueToVerification!.totalMs, 20);
  assert.doesNotMatch(JSON.stringify(report), /private|pilot-dashboard/);
});

test("separate absent pilots, empty jobs, conflicting or incomplete history and unmeasured phases", (t) => {
  const { db, build } = fixture(t);
  build(7, []);
  build(
    7,
    [
      ["queued", 0],
      ["running", 10],
      ["model", 10],
      ["verifying", 20],
    ],
    "collision",
  );
  build(
    7,
    [
      ["model", 2],
      ["private unknown", 7],
      ["verifying", 10],
      ["held", 15],
    ],
    "partial",
  );
  const unrelated: [string, number][] = [
    ["queued", 0],
    ["running", 999],
  ];
  build(7, unrelated, "different-brief", "other-hash");
  build(7, unrelated, "other-project", "private-hash", "other");
  build(7, unrelated, "reviewer", "private-hash", "conductor", "review");
  build(8, unrelated, "orphan");
  build(9, unrelated);
  const report = timingReport(db, [7, 8, 10]);
  assert.equal(report.requestedPilots, 3);
  assert.equal(report.missingPilots, 2);
  assert.equal(report.buildJobs, 3);
  assert.equal(report.withoutHistory, 1);
  assert.equal(report.withoutSamples, 2);
  assert.equal(report.incomplete, 4);
  assert.equal(report.coveredMs, 5);
  assert.equal(report.overlapMs, 0);
  assert.deepEqual(report.durations.queueToClaim, {
    samples: 0,
    jobsWithSample: 0,
    jobsWithoutSample: 3,
    p50Ms: null,
    p95Ms: null,
    totalMs: null,
  });
  assert.doesNotMatch(JSON.stringify(report), /private|999/);
  const empty = timingReport(db, [8]);
  assert.equal(empty.buildJobs, 0);
  assert.equal(empty.coveredMs, null);
  assert.equal(empty.overlapMs, null);
  for (const bad of [[], [0], [-1], [7, 2.5], [2 ** 53]])
    assert.throws(() => timingReport(db, bad));
});

test("nearest-rank p95 only appears once it can differ from the maximum", (t) => {
  const { db, build } = fixture(t);
  for (let i = 1; i <= 20; i++) {
    build(i, [
      ["model", 0],
      ["verifying", i],
      ["review", i + 1],
    ]);
  }
  const issues = Array.from({ length: 20 }, (_, i) => i + 1);
  const samples = (n: number) =>
    timingReport(db, issues.slice(0, n)).durations.modelToVerification!;
  assert.equal(samples(19).p95Ms, null);
  assert.equal(samples(20).p95Ms, 19);
  assert.equal(samples(20).p50Ms, 10);
});

test("offline CLI reopens a standalone snapshot without writes or private diagnostics", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "private #snapshot-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "conductor.sqlite");
  const run = (...args: string[]) =>
    spawnSync(
      process.execPath,
      [
        join(import.meta.dirname, "../src/timing-report.ts"),
        "--data",
        dir,
        ...args,
      ],
      { encoding: "utf8" },
    );
  assert.equal(run("7").status, 1);
  assert.deepEqual(readdirSync(dir), []);
  const { db, build } = fixture(t, file);
  build(7, [
    ["queued", 100],
    ["running", 500],
  ]);
  const expected = timingReport(db, [7, 31]);
  db.close();
  const bytes = readFileSync(file);
  for (let i = 0; i < 2; i++) {
    const result = run("7", "31", "7");
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), expected);
  }
  assert.deepEqual(readFileSync(file), bytes);
  assert.deepEqual(readdirSync(dir), ["conductor.sqlite"]);
  assert.equal(run("7", "1e2").status, 1);
  writeFileSync(file + "-wal", "private evidence");
  const failed = run("7");
  assert.equal(failed.status, 1);
  assert.equal(failed.stdout, "");
  assert.doesNotMatch(failed.stderr, /private/);
});
