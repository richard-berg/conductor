import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { objectiveReport } from "../src/objective-report.ts";

const w = { from: 100, until: 200 };
const project = "tactus",
  base = "a".repeat(40),
  tree = "b".repeat(40),
  head = "c".repeat(40);
const secret = "PRIVATE-ANSWER@example.com";
function fixture(path = ":memory:") {
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE jobs(id TEXT PRIMARY KEY,project,task,status);
    CREATE TABLE integrations(job,mode);
    CREATE TABLE history(job,phase,at);
    CREATE TABLE deliveries(root,project,job,stage,updated,pr,head,tree);
    CREATE TABLE revisions(root,job,head,base,tree,pr,created);
    CREATE TABLE pull_status(job,state,checked,verified);
    CREATE TABLE events(time,job,detail);
    CREATE TABLE controls(name TEXT PRIMARY KEY,value);
    CREATE TABLE proposals(id,project,state,created,plan);`);
  function build(
    id: string,
    issue: number,
    at: number,
    claim?: number,
    p = project,
  ) {
    db.prepare("INSERT INTO jobs VALUES(?,?,?,?)").run(
      id,
      p,
      JSON.stringify({
        id,
        project: p,
        kind: "build",
        work: "issue",
        boardDigest: "f".repeat(64),
        base,
        issue,
        objective: secret,
      }),
      claim ? "held" : "queued",
    );
    const record = db.prepare("INSERT INTO history VALUES(?,?,?)");
    if (claim) record.run(id, "running", claim);
    record.run(id, "queued", at);
    record.run(id, "queued", at);
  }
  function merge(root: string, job: string, pr: number, at: number) {
    db.prepare("INSERT INTO deliveries VALUES(?,?,?,'merged',?,?,?,?)").run(
      root,
      project,
      job,
      at,
      pr,
      head,
      tree,
    );
    db.prepare("INSERT INTO revisions VALUES(?,?,?,?,?,?,?)").run(
      root,
      job,
      head,
      base,
      tree,
      pr,
      at - 1,
    );
  }
  function journal(root: string) {
    db.exec(
      "CREATE TABLE IF NOT EXISTS decision_events_v1(project,root,sequence,id,record)",
    );
    return (
      sequence: number,
      occurred: number,
      outcome = "opened",
      supersedes: number | null = null,
      reason = "product-question",
    ) => {
      const id = "event-" + sequence;
      db.prepare("INSERT INTO decision_events_v1 VALUES(?,?,?,?,?)").run(
        project,
        root,
        sequence,
        id,
        JSON.stringify({
          event: {
            version: 1,
            sequence,
            occurred,
            recorded: occurred,
            project,
            root,
            attempt: root,
            id,
            scope: "e".repeat(64),
            revision: secret,
            release: secret,
            actor: outcome === "opened" ? "supervisor" : "operator",
            reason,
            outcome,
            supersedes: supersedes === null ? null : "event-" + supersedes,
          },
          topic: { key: secret },
          rationale: secret,
          source: secret,
        }),
      );
    };
  }
  return { db, build, merge, journal };
}

function history(path = ":memory:") {
  const { db, build, merge, journal } = fixture(path);
  build("private-label", 7, 60, 120);
  build("next", 7, 170);
  build("other", 7, 120, 130, "cantori-attendance");
  const event = journal("private-label");
  event(5, 140, "resolved", 2);
  event(2, 110);
  event(6, 160, "reopened", 4);
  event(4, 130, "resolved", 1);
  event(4, 130, "resolved", 1);
  event(3, 115, "opened", null, "merge-denied");
  event(1, 80);
  event(7, 200, "resolved", 6);
  const root = "board-tactus-8",
    next = root + "-resume";
  build(root, 8, 95, 105);
  build(next, 8, 111, 125);
  merge(root, next, 18, 180);
  const log = db.prepare("INSERT INTO events VALUES(?,?,?)");
  for (let i = 0; i < 2; i++)
    log.run(
      112,
      root,
      "Recovered unstarted board build as " + next + " on " + base,
    );
  log.run(
    113,
    root,
    "Operator resumed blocked board build as other on " + base,
  );
  build("another", 8, 140, 150);
  merge("another", "another", 19, 190);
  db.prepare("INSERT INTO proposals VALUES(?,?,?,?,?)").run(
    "finding-" + "a".repeat(30),
    project,
    "discarded",
    145,
    secret,
  );
  db.prepare("INSERT INTO controls VALUES(?,?)").run(
    "review-follow-up:" + root + ":item",
    secret,
  );
  for (const phase of ["panel", "review"])
    db.prepare("INSERT INTO controls VALUES(?,?)").run(
      "review-round:" + root + ":" + next + ":" + phase,
      JSON.stringify({
        at: 151,
        pin: { root },
        decision: { followUps: ["item"] },
        inputs: [secret],
      }),
    );
  return db;
}

test("replay unions overlapping waits by project and issue and separates autonomous resumption from delivery", () => {
  const db = history();
  const all = objectiveReport(db, w);
  const p = objectiveReport(db, w, project).projects[0]!;
  assert.deepEqual(
    all.projects.find((r) => r.project === project),
    p,
  );
  assert.equal(
    all.projects.find((r) => r.project === "cantori-attendance")!.totals
      .queueMs,
    10,
  );
  const output = JSON.stringify(all);
  for (const value of [
    secret,
    "private-label",
    base,
    tree,
    head,
    "event-1",
    "board-tactus-8",
  ])
    assert.ok(!output.includes(value));
  assert.deepEqual(p.totals, {
    issues: 2,
    firstAdmissions: 0,
    buildAdmissions: 3,
    issuesWithMerge: 1,
    firstRecordedMerges: 1,
    mergedPRs: 2,
    duplicateReceipts: 0,
    unclassifiedMerges: 0,
    retries: 0,
    repairs: 0,
    superseded: 0,
    automaticResumes: 1,
    operatorResumes: 0,
    journalInterventions: 3,
    unclassifiedJournals: 0,
    unrecordedJournals: 4,
    unknownQueue: 0,
    findings: 1,
    discardedBeforeBuild: 1,
    queueMs: 79,
    productQuestionMs: 80,
    eitherMs: 109,
    bothMs: 50,
    completed: 6,
    open: 2,
  });
  const [a, b] = p.issues;
  assert.deepEqual(a!.elapsed, {
    queueMs: 50,
    productQuestionMs: 80,
    eitherMs: 80,
    bothMs: 50,
  });
  assert.deepEqual(
    a!.attempts
      .flatMap((r) => r.waits)
      .filter((t) => t.end === null)
      .map((t) => t.ageMs),
    [30, 40],
  );
  assert.deepEqual(a!.attempts[1]!.journal, {
    resolved: 2,
    reopened: 1,
    imageMissing: 0,
    mergeDenied: 1,
  });
  assert.equal(b!.firstAdmission, 95);
  assert.equal(b!.firstRecordedMerge, 180);
  assert.equal(
    b!.attempts.find((r) => r.delivery?.pr === 18)?.followUpCount,
    1,
  );
  const later = objectiveReport(db, { from: 185, until: 210 }, project)
    .projects[0]!;
  assert.equal(later.totals.firstRecordedMerges, 0);
  assert.equal(later.totals.mergedPRs, 1);
  assert.equal(later.totals.productQuestionMs, 15);
  assert.equal(later.totals.journalInterventions, 1);
  db.close();
});

test("automatic and operator reservations survive a later refreshBrief repin", () => {
  const { db, build } = fixture();
  const reserved = "d".repeat(40);
  const refreshed = "e".repeat(40);
  const pin = db.prepare(
    "UPDATE jobs SET task=json_set(task,'$.base',?) WHERE id=?",
  );
  const event = db.prepare("INSERT INTO events VALUES(?,?,?)");
  for (const issue of [8, 9]) {
    const root = "board-tactus-" + issue;
    const next = root + "-resume";
    build(root, issue, 80, 90);
    build(next, issue, 110, 130);
    pin.run(reserved, next);
    db.prepare(
      "INSERT INTO deliveries VALUES(?,?,?,'repairing',110,NULL,NULL,NULL)",
    ).run(root, project, next);
    const action =
      issue === 8
        ? "Recovered unstarted board build"
        : "Operator resumed blocked board build";
    event.run(111, root, action + " as " + next + " on " + reserved);
  }
  const report = () => objectiveReport(db, { from: 100, until: 120 }, project);
  const before = report();
  assert.equal(before.projects[0]!.totals.automaticResumes, 1);
  assert.equal(before.projects[0]!.totals.operatorResumes, 1);
  for (const issue of [8, 9]) {
    const next = "board-tactus-" + issue + "-resume";
    pin.run(refreshed, next);
    event.run(
      131,
      next,
      "Unchanged scope verified on " + refreshed.slice(0, 12),
    );
  }
  assert.deepEqual(report(), before);
  db.exec(
    "UPDATE events SET detail=substr(detail,1,length(detail)-1) WHERE time=111",
  );
  assert.equal(report().projects[0]!.totals.automaticResumes, 0);
  assert.equal(report().projects[0]!.totals.operatorResumes, 0);
  db.close();
});

test("a malformed terminal timestamp cannot turn a resolution into an open wait", () => {
  const { db, build, journal } = fixture();
  build("first", 7, 110, 120);
  const record = journal("first");
  record(1, 130);
  record(2, 170, "resolved", 1);
  const report = () => objectiveReport(db, w, project).projects[0]!.totals;
  assert.equal(report().productQuestionMs, 40);
  const damage = db.prepare(
    "UPDATE decision_events_v1 SET record=json_set(record,'$.event.occurred',json(?)) WHERE sequence=2",
  );
  for (const occurred of ["170", null, 201.5, Number.MAX_SAFE_INTEGER + 1]) {
    damage.run(JSON.stringify(occurred));
    const totals = report();
    assert.equal(totals.unclassifiedJournals, 1);
    assert.equal(totals.productQuestionMs, null);
    assert.equal(totals.journalInterventions, null);
    assert.equal(totals.open, 0);
    assert.equal(totals.eitherMs, 10);
  }
  db.close();
});

test("absent journal, gaps, invalid actors, scope changes, ambiguous admissions and retirement stay unknown", () => {
  const { db, build, journal, merge } = fixture();
  build("first", 7, 120, 140);
  const report = () => objectiveReport(db, w, project).projects[0]!;
  assert.equal(report().totals.productQuestionMs, null);
  assert.equal(report().totals.journalInterventions, null);
  const record = journal("first");
  record(1, 150);
  record(3, 170, "resolved", 1);
  assert.equal(report().totals.unclassifiedJournals, 1);
  record(2, 160, "opened", null, "image-missing");
  assert.equal(report().totals.productQuestionMs, 20);
  for (const [field, value] of [
    ["scope", "a".repeat(64)],
    ["actor", "supervisor"],
    ["attempt", "other"],
    ["root", "other"],
    ["occurred", 120],
  ]) {
    db.exec("SAVEPOINT damage");
    db.prepare(
      "UPDATE decision_events_v1 SET record=json_set(record,?,?) WHERE sequence=3",
    ).run("$.event." + field!, value!);
    assert.equal(report().totals.unclassifiedJournals, 1);
    db.exec("ROLLBACK TO damage; RELEASE damage");
  }
  db.exec("DELETE FROM decision_events_v1 WHERE sequence=3");
  merge("first", "first", 99, 190);
  assert.equal(report().totals.open, 0);
  assert.equal(report().issues[0]!.attempts[0]!.unansweredAtRetirement, 1);
  db.exec(
    "INSERT INTO history VALUES('first','running',120); UPDATE decision_events_v1 SET record='{'",
  );
  assert.equal(report().totals.unknownQueue, 1);
  assert.equal(report().coverage.missingAdmission, 1);
  assert.equal(report().totals.unclassifiedJournals, 1);
  db.close();
});

test("PR duplicates, mismatched revisions, technical retries and supersession are separate evidence", () => {
  const { db, build, merge } = fixture();
  for (const id of ["first", "second", "third", "last"]) build(id, 1, 102, 110);
  merge("first", "first", 70, 170);
  merge("second", "second", 70, 170);
  merge("third", "third", 71, 180);
  db.exec(`UPDATE revisions SET tree='invalid' WHERE pr=71;
    INSERT INTO events VALUES(103,'first','Infrastructure retry second reserved without another repair'),
      (103,'first','Infrastructure retry second reserved without another repair'),
      (103,'third','Bounded repair of second'),(103,'third','Operator authorized rebuild as last');
    INSERT INTO controls VALUES('superseded:third','last');`);
  const report = () => objectiveReport(db, w, project).projects[0]!.totals;
  assert.equal(report().mergedPRs, 1);
  assert.equal(report().duplicateReceipts, 1);
  assert.equal(report().unclassifiedMerges, 1);
  assert.equal(report().repairs, 1);
  assert.equal(report().retries, 1);
  assert.equal(report().superseded, 1);
  db.exec("UPDATE jobs SET task=json_set(task,'$.issue',2) WHERE id='second'");
  assert.equal(report().mergedPRs, 0);
  assert.equal(report().retries, 0);
  assert.equal(report().repairs, 0);
  db.close();
});

test("a reopened issue with a new assignment retains one admission and first merge", () => {
  const { db, build, merge } = fixture();
  build("original", 7, 30, 40);
  merge("original", "original", 11, 70);
  build("reopened", 7, 110, 120);
  merge("reopened", "reopened", 12, 140);
  build("unrelated", 8, 5, 10);
  db.exec(
    "INSERT INTO history VALUES('reopened','queued',121),('reopened','running',130)",
  );
  const p = objectiveReport(db, w, project).projects[0]!;
  assert.equal(p.issues.length, 1);
  assert.equal(p.issues[0]!.firstAdmission, 30);
  assert.equal(p.issues[0]!.firstRecordedMerge, 70);
  assert.equal(p.issues[0]!.admissionsAfterMerge, 1);
  assert.equal(p.totals.firstRecordedMerges, 0);
  assert.equal(p.totals.firstAdmissions, 0);
  assert.equal(p.totals.buildAdmissions, 1);
  assert.equal(p.totals.queueMs, 19);
  assert.equal(p.totals.mergedPRs, 1);
  db.close();
});

test("offline CLI repeats after restart without sidecars, data changes or private diagnostics", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "objective # "));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "conductor.sqlite");
  const run = (until = "1970-01-02", folder = dir) =>
    spawnSync(
      process.execPath,
      [
        "src/objective-report.ts",
        "--data",
        folder,
        "--from",
        "1970-01-01",
        "--until",
        until,
        "--project",
        project,
      ],
      { encoding: "utf8" },
    );
  assert.equal(run().status, 1);
  assert.deepEqual(readdirSync(dir), []);
  const db = history(file);
  assert.equal(run().status, 1);
  db.close();
  const before = readFileSync(file);
  const weekly = (selection: string) =>
    spawnSync(
      process.execPath,
      [
        "src/objective-report.ts",
        "--data",
        dir,
        "--week-ending",
        "1970-01-08",
        "--project",
        selection,
      ],
      { encoding: "utf8" },
    );
  const baseline = weekly(project);
  assert.equal(baseline.status, 0);
  assert.equal(JSON.parse(baseline.stdout).projects[0].activity, null);
  assert.equal(weekly(secret).status, 1);
  assert.ok(!baseline.stdout.includes(secret));
  const first = run();
  assert.equal(first.status, 0, first.stderr);
  assert.equal(JSON.parse(first.stdout).projects[0].totals.mergedPRs, 2);
  assert.equal(run().stdout, first.stdout);
  assert.deepEqual(readFileSync(file), before);
  assert.deepEqual(readdirSync(dir), ["conductor.sqlite"]);
  for (const bad of [
    run("1970-01-01"),
    run(secret),
    run("1970-01-02", join(dir, secret)),
  ]) {
    assert.equal(bad.status, 1);
    assert.ok(!bad.stderr.includes(secret));
    assert.equal(bad.stdout, "");
  }
});
