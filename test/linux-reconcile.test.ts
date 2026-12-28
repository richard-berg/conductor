import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  truncateSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import type { Entry } from "../src/decision-history.ts";
import type { DenialEvent, Effect } from "../src/denials.ts";
import { reconcileLinux } from "../src/linux-reconcile.ts";
import { stageRepositories } from "../src/linux-repositories.ts";
import { importState, validateState } from "../src/linux-state.ts";
import { codes } from "../src/outcomes.ts";
import type { Task } from "../src/policy.ts";
import { Queue } from "../src/state.ts";

const sha = (value: string | Buffer) =>
  createHash("sha256").update(value).digest("hex");
const base = "a".repeat(40),
  tree = "b".repeat(40),
  commit = "c".repeat(40);
const head = "d".repeat(40),
  patch = sha("private draft"),
  project = "demo";
const task = (id: string) =>
  JSON.stringify({ id, project, base, kind: "build" });
const candidate = (id: string, kind = "builds") => ({
  ref: "refs/conductor/" + kind + "/" + id,
  commit,
  base,
  tree,
  patchSha256: patch,
});
const checkout = (id: string) => ({
  id,
  filesSha256: sha("files"),
  linked: {
    project,
    admin: id + "1",
    head: base,
    indexSha256: sha("index"),
    indexChanged: false,
    changes: { modified: 0, untracked: 0, deleted: 0, modeChanges: 0 },
  },
});

function fixture(t: TestContext, initialize?: (file: string) => void) {
  const root = mkdtempSync(join(process.cwd(), "offline #%-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const state = join(root, "state"),
    companion = join(root, "companion");
  const file = join(state, "conductor.sqlite"),
    json = join(companion, "repositories.json");
  const write = (file: string, value: string) =>
    writeFileSync(file, value, { mode: 0o600 });
  for (const dir of [state, companion]) {
    mkdirSync(dir, { mode: 0o700 });
    write(join(dir, "STOP"), "Offline\n");
  }
  function sql(query: string) {
    const db = new DatabaseSync(file);
    try {
      db.exec(query);
    } finally {
      db.close();
    }
  }
  if (initialize) initialize(file);
  else
    sql(`
    CREATE TABLE jobs(id TEXT PRIMARY KEY, project TEXT, task TEXT, status TEXT);
    CREATE TABLE deliveries(root TEXT PRIMARY KEY, job TEXT UNIQUE, project TEXT,
      stage TEXT, attempt INTEGER, digest TEXT, pr INTEGER, head TEXT, tree TEXT);
    CREATE TABLE controls(name TEXT PRIMARY KEY, value TEXT);
    INSERT INTO jobs VALUES ('one','demo','${task("one")}','ready');
    INSERT INTO deliveries VALUES ('one','one','demo','local',0,'${patch}',NULL,NULL,NULL);
    INSERT INTO controls VALUES ('export:one','${JSON.stringify({
      task: sha(task("one")),
      patch,
      tree,
      commit,
    })}'),('review-snapshot:one','${JSON.stringify({ base, commit, tree, patch })}');
  `);
  chmodSync(file, 0o600);
  const refs: Record<string, string> = {
    [candidate("one").ref]: commit,
    "refs/heads/main": base,
  };
  const repo = {
    project,
    head: base,
    shallow: [base],
    filesSha256: sha("repo"),
    refs,
    snapshots: [candidate("one")],
  };
  const report = {
    status: "staged",
    sourceSha256: sha("source"),
    repositories: [repo],
    worktrees: [checkout("one")],
    holds: [] as { target: string; reason: string }[],
  } satisfies ReturnType<typeof stageRepositories>;
  const args = () =>
    [
      state,
      companion,
      sha(readFileSync(file)),
      sha(readFileSync(json)),
    ] as const;
  const save = () => write(json, JSON.stringify(report, null, 2) + "\n");
  save();
  const run = () => {
    save();
    return reconcileLinux(...args());
  };
  function held(...reasons: string[]) {
    const result = run();
    assert.equal(result.status, "held");
    assert.equal(result.authority, "none");
    assert.equal(result.paused, true);
    for (const r of reasons)
      assert.ok(
        result.findings.some((f) => f.reason === r),
        JSON.stringify(result),
      );
    return result;
  }
  return {
    root,
    state,
    companion,
    file,
    json,
    sql,
    repo,
    report,
    args,
    save,
    run,
    held,
    write,
  };
}

test("matches only pinned staged evidence, leaves all bytes and timestamps alone", (t) => {
  const f = fixture(t);
  const before = () =>
    [f.state, f.companion].map((dir) =>
      readdirSync(dir).map((name) => {
        const path = join(dir, name);
        return [
          name,
          sha(readFileSync(path)),
          statSync(path, { bigint: true }).mtimeNs,
        ];
      }),
    );
  const initial = before(),
    pins = f.args();
  const result = reconcileLinux(...pins);
  assert.equal(result.status, "matched");
  assert.equal(result.authority, "none");
  assert.equal(result.paused, true);
  assert.equal(result.holds, 0);
  assert.equal(result.counts.expectedSnapshots, 1);
  assert.equal(result.counts.digestOnly, 0);
  assert.deepEqual(before(), initial);
  assert.throws(() =>
    reconcileLinux(f.state, f.companion, sha("foreign"), pins[3]),
  );
  assert.throws(() =>
    reconcileLinux(f.state, f.companion, pins[2], f.report.sourceSha256),
  );
  assert.throws(() => reconcileLinux(f.state, f.companion, pins[2], ""));
  f.sql("UPDATE jobs SET status='running'");
  assert.throws(() => reconcileLinux(...pins));
});

test("rejects overlap, missing STOP, linked files, sidecars and a WAL header", (t) => {
  const f = fixture(t);
  const [, , db, report] = f.args();
  assert.throws(() => reconcileLinux(f.state, f.state, db, report));
  const nested = join(f.state, "nested");
  mkdirSync(nested, { mode: 0o700 });
  f.write(join(nested, "STOP"), "");
  f.write(join(nested, "repositories.json"), readFileSync(f.json, "utf8"));
  assert.throws(() => reconcileLinux(f.state, nested, db, report));
  for (const dir of [f.companion, f.state]) {
    const stop = join(dir, "STOP");
    unlinkSync(stop);
    assert.throws(f.run);
    f.write(stop, "");
    const link = join(dir, "alias");
    linkSync(stop, link);
    assert.throws(f.run);
    unlinkSync(link);
  }
  for (const suffix of ["-wal", "-shm", "-journal", "-unexpected"]) {
    f.write(f.file + suffix, "");
    assert.throws(f.run);
    unlinkSync(f.file + suffix);
  }
  const bytes = readFileSync(f.file);
  bytes[18] = bytes[19] = 2;
  writeFileSync(f.file, bytes);
  assert.throws(f.run);
});

test("checks snapshots against each receipt and the raw ref map", (t) => {
  const f = fixture(t),
    s = f.repo.snapshots[0]!;
  s.commit = head;
  assert.throws(f.run);
  f.repo.refs[s.ref] = head;
  s.tree = commit;
  s.base = tree;
  s.patchSha256 = sha("changed");
  f.held("snapshot-base", "snapshot-commit", "snapshot-tree", "snapshot-patch");
  f.repo.snapshots.push(s);
  assert.throws(f.run);
  f.repo.snapshots.length = 0;
  assert.throws(f.run);
  delete f.repo.refs[s.ref];
  f.held("missing-candidate");
  const extra = candidate("unknown");
  f.repo.snapshots.push(extra);
  f.repo.refs[extra.ref] = commit;
  f.held("surplus-ref");
});

test("worktree identities, project coverage, changes and companion holds", (t) => {
  const f = fixture(t),
    w = f.report.worktrees[0]!;
  w.linked.head = head;
  f.held("worktree-pin");
  w.linked.head = base;
  w.linked.indexChanged = true;
  f.held("changed-worktree");
  w.linked.indexChanged = false;
  w.linked.changes.untracked = 1;
  f.held("changed-worktree");
  f.report.worktrees.push(w);
  assert.throws(f.run);
  f.report.worktrees = [checkout("unknown")];
  f.held("surplus-worktree", "missing-worktree");
  f.repo.project = "other";
  f.report.worktrees[0]!.linked.project = "other";
  f.held(
    "surplus-repository",
    "missing-repository",
    "missing-candidate",
    "surplus-ref",
  );
  f.report.holds.push({ target: "sensitive", reason: "private" });
  assert.throws(f.run);
  f.report.status = "held";
  const held = f.held("companion-hold");
  assert.doesNotMatch(JSON.stringify(held), /sensitive|private/);
});

test("legacy partials compare separately and cannot establish a ready or reviewed build", (t) => {
  const f = fixture(t);
  const draft = candidate("one", "partial");
  f.repo.refs = { [draft.ref]: commit };
  f.repo.snapshots = [draft];
  f.sql(`DELETE FROM controls;
    INSERT INTO controls VALUES('partial:one','${patch}')`);
  for (const status of ["ready", "review"]) {
    f.sql(`UPDATE jobs SET status='${status}'`);
    const result = f.held("missing-candidate-record");
    assert.equal(result.counts.partials, 1);
    assert.equal(result.counts.digestOnly, 1);
  }
  f.sql("UPDATE jobs SET status='held'; UPDATE deliveries SET stage='held'");
  assert.equal(f.held("held-job", "held-delivery").holds, 2);
  draft.patchSha256 = sha("different draft");
  f.held("snapshot-patch");
  f.sql(`UPDATE deliveries SET digest='${draft.patchSha256}'`);
  f.held("conflicting-patch");
});

test("partial receipts bind the exact task, paths, state and distinct ref namespace", (t) => {
  const f = fixture(t);
  const draft = candidate("one", "partial");
  f.sql(`DELETE FROM controls;
    UPDATE jobs SET status='held';
    UPDATE deliveries SET stage='held', digest=NULL;
    INSERT INTO controls VALUES('partial:one','${patch}')`);
  const missing = f.held(
    "held-job",
    "held-delivery",
    "missing-partial",
    "surplus-ref",
  );
  assert.equal(missing.counts.digestOnly, 0);
  f.repo.refs = { [draft.ref]: commit };
  f.repo.snapshots = [draft];
  f.sql(`UPDATE deliveries SET digest='${patch}'`);
  assert.equal(f.run().counts.digestOnly, 1);
  assert.equal(f.run().holds, 2);
  f.sql("UPDATE deliveries SET digest=NULL");
  const identity = {
    project,
    job: "one",
    root: "one",
    attempt: 0,
    base,
    assignment: sha(task("one")),
  };
  const receipt = (data: object) =>
    f.sql(
      `UPDATE controls SET value='${JSON.stringify({
        ...identity,
        ...data,
      })}'`,
    );
  receipt({ state: "partial", paths: ["draft.txt"], digest: patch });
  assert.equal(f.run().holds, 2);
  f.sql(`UPDATE deliveries SET digest='${patch}'`);
  f.held("missing-candidate", "mixed-snapshots");
  f.sql("UPDATE deliveries SET digest=NULL");
  draft.patchSha256 = sha("wrong");
  f.held("snapshot-patch");
  receipt({ state: "partial", paths: [], digest: patch });
  assert.throws(f.run);
  receipt({ state: "empty", assignment: sha("wrong") });
  assert.throws(f.run);
  receipt({ state: "empty" });
  f.held("surplus-ref");
  f.repo.snapshots = [];
  f.repo.refs = {};
  assert.equal(f.run().holds, 2);
  receipt({ state: "failed", reason: "storage" });
  f.held("failed-partial");
});

test("a pilot operator merge observation still requires inspection when the delivery has no PR", (t) => {
  const f = fixture(t);
  const observation = {
    checked: 2,
    root: "one",
    patch,
    match: { pr: 42, head: commit, tree, sha: head, at: 1 },
  };
  f.sql(`UPDATE deliveries SET stage='merged';
    INSERT INTO controls VALUES ('pilot-merge:one','${JSON.stringify(observation)}')`);
  assert.deepEqual(f.held("missing-publication").findings, [
    { reason: "missing-publication", target: "one" },
  ]);
});

test("published history belongs to the earlier job, not the repair or its local commit", (t) => {
  const f = fixture(t);
  f.sql(`
    CREATE TABLE revisions(root TEXT, job TEXT, head TEXT, base TEXT, tree TEXT, pr INTEGER);
    INSERT INTO revisions VALUES ('one','one','${head}','${base}','${tree}',12);
    INSERT INTO jobs VALUES ('two','demo','${task("two")}','queued');
    UPDATE deliveries SET job='two',stage='repairing',attempt=1,digest=NULL,
      pr=12,head='${head}',tree='${tree}';
  `);
  f.report.worktrees = [];
  const result = f.run();
  assert.equal(result.status, "matched");
  assert.equal(result.counts.historicalWithoutCheckout, 1);
  f.sql(`INSERT INTO controls VALUES ('feedback:two','${head}')`);
  assert.equal(f.run().status, "matched");
  f.sql("UPDATE controls SET name='feedback:one' WHERE name='feedback:two'");
  assert.deepEqual(f.held("feedback").findings, [
    { reason: "feedback", target: "one" },
  ]);
  f.sql("DELETE FROM controls WHERE name='feedback:one'");
  f.sql(`UPDATE revisions SET tree='${head}'`);
  f.held("published-revision", "conflicting-tree", "snapshot-tree");
  f.sql("DELETE FROM revisions");
  f.held("missing-revision");
});

test("traces effects through old revisions, integrations and superseded predecessors", (t) => {
  const f = fixture(t);
  f.sql(`
    INSERT INTO jobs VALUES
      ('middle','demo','${task("middle")}','queued'),
      ('prior','demo','${task("prior")}','queued'),
      ('older','demo','${task("older")}','queued');
    CREATE TABLE superseded_predecessors(job TEXT PRIMARY KEY, successor TEXT);
    INSERT INTO superseded_predecessors VALUES ('prior','middle');
    CREATE TABLE integrations(job TEXT PRIMARY KEY, previous TEXT, digest TEXT, mode TEXT);
    INSERT INTO integrations VALUES ('prior','older','${patch}','replay');
    CREATE TABLE revisions(root TEXT, job TEXT, head TEXT, base TEXT, tree TEXT, pr INTEGER);
    INSERT INTO revisions VALUES ('one','middle','${head}','${base}','${tree}',7);
    INSERT INTO controls VALUES ('ambiguous:older','yes'),
      ('export:middle','${JSON.stringify({ task: sha(task("middle")), patch })}');
  `);
  const result = f.held("ambiguous", "unconfirmed-predecessor");
  assert.equal(result.counts.unconfirmedJobs, 4);
  assert.ok(
    result.findings.some(
      (f) => f.reason === "unconfirmed-predecessor" && f.target === "one",
    ),
  );
  f.sql(`
    DELETE FROM controls WHERE name='ambiguous:older';
    INSERT INTO controls VALUES ('ambiguous-notice:middle','reserved'),
      ('freeze:one','x'),('assignment-pause:one','p'),('assignment-pending:one','r');
    CREATE TABLE merge_entries(job TEXT, project TEXT, payload TEXT);
    INSERT INTO merge_entries VALUES ('one','demo','{"job":"one","root":"one","project":"demo"}');
  `);
  f.held(
    "ambiguous-notice",
    "freeze",
    "assignment-pause",
    "assignment-pending",
    "unconfirmed-integration",
  );
});

test("unpublished repairs and retries carry ambiguity forward without requiring historical checkouts", (t) => {
  const f = fixture(t);
  const middle = candidate("middle");
  f.repo.snapshots.push(middle);
  f.repo.refs[middle.ref] = commit;
  f.report.worktrees = [];
  f.sql(`
    INSERT INTO jobs VALUES ('middle','demo','${task("middle")}','ready'),
      ('current','demo','${task("current")}','waiting');
    UPDATE deliveries SET job='current',stage='repairing',attempt=1,digest=NULL;
    INSERT INTO controls VALUES ('export:middle','${JSON.stringify({
      task: sha(task("middle")),
      patch,
    })}');
    CREATE TABLE events(time INTEGER,job TEXT,detail TEXT);
    INSERT INTO events VALUES
      (1,'middle','Infrastructure retry current reserved without another repair'),
      (1,'middle','Bounded repair of one'),
      (1,'middle','Bounded repair of one');
  `);
  const matched = f.run();
  assert.equal(matched.status, "matched");
  assert.equal(matched.counts.historicalWithoutCheckout, 2);
  assert.equal(matched.counts.expectedSnapshots, 2);
  f.sql("INSERT INTO controls VALUES ('ambiguous:middle','PRIVATE')");
  for (const [owner, detail] of [
    ["middle", "Infrastructure retry current reserved without another repair"],
    ["current", "Bounded repair of middle"],
  ] as const) {
    f.sql(`DELETE FROM events WHERE detail != 'Bounded repair of one';
      INSERT INTO events VALUES (2,'${owner}','${detail}')`);
    const result = f.held("ambiguous", "unconfirmed-predecessor");
    assert.equal(result.counts.unconfirmedJobs, 2);
    assert.deepEqual(result.findings, [
      { reason: "ambiguous", target: "middle" },
      { reason: "unconfirmed-predecessor", target: "current" },
    ]);
  }
  f.repo.snapshots.pop();
  delete f.repo.refs[middle.ref];
  f.held("missing-candidate");
  f.sql("DELETE FROM events WHERE job='current'");
  f.held("missing-worktree");
});

test("reservation links require exact details, build identities, matching issue and project, and later admission", (t) => {
  const f = fixture(t);
  f.sql(`
    CREATE TABLE events(time INTEGER,job TEXT,detail TEXT);
    INSERT INTO jobs VALUES
      ('prior','demo',json_set('${task("prior")}','$.brief',json_object('issue',42)),'complete'),
      ('after','demo',json_set('${task("after")}','$.issue',42),'queued');
    INSERT INTO controls VALUES ('ambiguous:prior','PRIVATE');
    INSERT INTO events VALUES
      (1,'after','Bounded repair of prior PRIVATE'),
      (1,'prior','Infrastructure retry after reserved without another repair.'),
      (1,'after','note: Bounded repair of prior');
  `);
  const unrelated = f.held("ambiguous", "missing-worktree");
  assert.equal(unrelated.holds, 2);
  assert.equal(unrelated.counts.unconfirmedJobs, 1);
  f.sql("INSERT INTO events VALUES (2,'after','Bounded repair of prior')");
  const linked = f.held("unconfirmed-predecessor");
  assert.equal(linked.counts.historicalWithoutCheckout, 1);
  assert.equal(linked.holds, 2);
  const original = readFileSync(f.file);
  for (const change of [
    "UPDATE jobs SET task=json_set(task,'$.issue',43) WHERE id='after'",
    "UPDATE jobs SET task=json_remove(task,'$.issue') WHERE id='after'",
    "UPDATE jobs SET task=json_set(task,'$.kind','audit') WHERE id='prior'",
    "UPDATE jobs SET task=json_set(task,'$.kind','review') WHERE id='after'",
    "UPDATE jobs SET project='other',task=json_set(task,'$.project','other') WHERE id='after'",
    "UPDATE jobs SET rowid=10 WHERE id='prior'",
    "UPDATE events SET job='absent' WHERE time=2",
    "UPDATE events SET job='prior' WHERE time=2",
    "UPDATE events SET job='after',detail='Infrastructure retry prior reserved without another repair' WHERE time=2",
  ]) {
    f.sql(change);
    const invalid = f.held("invalid-reservation", "missing-worktree");
    assert.equal(invalid.counts.unconfirmedJobs, 1);
    assert.equal(invalid.counts.historicalWithoutCheckout, 0);
    assert.doesNotMatch(JSON.stringify(invalid), /PRIVATE/);
    writeFileSync(f.file, original);
  }
  f.sql("UPDATE events SET detail=detail||char(0)||'extra' WHERE time=2");
  assert.throws(f.run);
  writeFileSync(f.file, original);
  f.sql("UPDATE events SET detail=CAST(detail AS BLOB) WHERE time=2");
  assert.throws(f.run);
  writeFileSync(f.file, original);
  f.sql("ALTER TABLE jobs ADD COLUMN rowid INTEGER");
  assert.throws(f.run);
});

function publishedFixture(t: TestContext) {
  const now = Date.now();
  t.mock.method(Date, "now", () => now);
  const build: Task = {
    id: "one",
    project: "tactus",
    kind: "build",
    base,
    objective: "Check the synthetic fixture",
    priority: 1,
    paths: ["src/example.ts"],
    create: [],
    work: "issue",
    issue: 42,
    boardDigest: sha("synthetic issue"),
  };
  const f = fixture(t, (file) => {
    const q = new Queue(file);
    try {
      q.add(build);
      q.db.exec(`
        UPDATE jobs SET status='ready', ended=${now};
        INSERT INTO deliveries(root,project,job,stage,branch,digest,updated,pr,head,tree)
          VALUES ('one','tactus','one','ci','conductor/one','${patch}',${now},42,'${head}','${tree}');
        INSERT INTO revisions VALUES ('one','one','${head}','${base}','${tree}',42,${now});
        INSERT INTO controls VALUES
          ('export:one','${JSON.stringify({ task: sha(JSON.stringify(build)), patch })}'),
          ('review-snapshot:one','${JSON.stringify({ base, commit, tree, patch })}');
        INSERT INTO pulses VALUES ('@supervisor',${now - 90_000},'draining',123);
        PRAGMA journal_mode=DELETE;`);
    } finally {
      q.db.close();
    }
  });
  f.repo.project = build.project;
  f.report.worktrees[0]!.linked.project = build.project;
  return f;
}

test("fresh Queue schema accepts an aged supervisor pulse and holds a recent one", (t) => {
  const f = publishedFixture(t);
  assert.equal(f.run().status, "matched");
  f.sql("UPDATE pulses SET at=at+1");
  assert.deepEqual(f.held("recent-pulse").findings, [
    { reason: "recent-pulse", target: "@supervisor" },
  ]);
  for (const id of ["@supervisor2", "@Supervisor", "@other"]) {
    f.sql(`UPDATE pulses SET id='${id}'`);
    assert.throws(f.run);
  }
});

test("the offline reader recognizes every current job status and delivery stage on the older schema", (t) => {
  const f = fixture(t);
  for (const status of codes.job)
    f.sql(
      `INSERT INTO jobs VALUES ('${status}','demo','${task(status)}','${status}')`,
    );
  for (const stage of codes.delivery) {
    const id = "delivery-" + stage;
    f.sql(`INSERT INTO jobs VALUES ('${id}','demo','${task(id)}','ready');
      INSERT INTO deliveries VALUES ('${id}','${id}','demo','${stage}',0,'${patch}',NULL,NULL,NULL)`);
  }
  const result = f.held(
    "active-job",
    "held-job",
    "held-delivery",
    "active-replay",
  );
  assert.equal(result.counts.jobs, codes.job.length + codes.delivery.length + 1);
  assert.equal(result.counts.deliveries, codes.delivery.length + 1);
});

test("closed jobs need no checkout but retain snapshot and restriction checks", (t) => {
  const f = publishedFixture(t);
  f.sql("UPDATE jobs SET status='closed'");
  f.report.worktrees = [];
  const result = f.run();
  assert.equal(result.status, "matched");
  assert.equal(result.counts.historicalWithoutCheckout, 1);
  f.sql("INSERT INTO controls VALUES ('freeze:one','yes')");
  f.repo.snapshots = [];
  delete f.repo.refs[candidate("one").ref];
  assert.equal(f.held("freeze", "missing-candidate").holds, 2);
});

test("reconciles a validated Queue import with pinned companion bytes and preserves staging holds", async (t) => {
  const f = publishedFixture(t);
  const state = join(f.root, "imported");
  const manifest = await importState(f.state, state);
  validateState(state, manifest);
  const { output } = JSON.parse(
    readFileSync(join(state, "linux-state.json"), "utf8"),
  );
  const pin = output.files.find(
    (entry: { path: string }) => entry.path === "conductor.sqlite",
  ).sha256;
  f.save();
  const matched = reconcileLinux(
    state,
    f.companion,
    pin,
    sha(readFileSync(f.json)),
  );
  assert.equal(matched.status, "matched");
  assert.equal(matched.paused, true);
  assert.equal(matched.authority, "none");

  // Empty backup exercises the actual companion handoff without invoking Git.
  const backup = join(f.root, "backup");
  const stage = join(f.root, "staged");
  for (const path of [backup, join(backup, "repos"), join(backup, "work")])
    mkdirSync(path, { mode: 0o700 });
  const staged = stageRepositories(backup, stage);
  assert.equal(staged.status, "held");
  const report = sha(readFileSync(join(stage, "repositories.json")));
  const held = reconcileLinux(state, stage, pin, report);
  assert.equal(held.status, "held");
  assert.equal(held.authority, "none");
  assert.deepEqual(
    held.findings.map((f) => f.reason),
    [
      "companion-hold",
      "missing-repository",
      "missing-candidate",
      "missing-worktree",
    ],
  );
  assert.throws(() => reconcileLinux(state, stage, pin, staged.sourceSha256));
  validateState(state, manifest);
});

function denial(
  id: string,
  operation: Effect,
  supersedes: string | null = null,
  root = "one",
) {
  const issue = operation === "publishIssue";
  const event: DenialEvent = {
    protocol: 1,
    id,
    project: "tactus",
    root,
    attempt: root,
    base,
    pr: issue ? null : 42,
    head: issue ? null : head,
    tree: issue ? null : tree,
    patch: issue ? null : patch,
    scope: sha("scope"),
    revision: sha("revision"),
    release: "synthetic",
    source: "cli",
    actor: "operator",
    reviewer: "external (operator reported)",
    at: 1,
    operation,
    reason: "policy",
    supersedes,
    outcome: supersedes ? "clearance checked" : "reported",
    next: "PRIVATE-REMEDY",
  };
  return `INSERT INTO controls VALUES ('denial-event:${root}:${id}','${JSON.stringify(event)}');`;
}

test("external denials survive a head change, with ordered incident-specific clearance and no decision table", (t) => {
  const f = publishedFixture(t);
  const incident = "f".repeat(64),
    clearance = "1".repeat(64);
  f.sql(denial(incident, "merge"));
  f.sql(`INSERT INTO controls VALUES ('denial-notice:one:${incident}','1'),
    ('denial-receipt:${incident}','PRIVATE-LINK');
    UPDATE deliveries SET head='${commit}';
    INSERT INTO revisions VALUES ('one','one','${commit}','${base}','${tree}',42,2)`);
  const result = f.held("external-denial");
  assert.deepEqual(result.findings, [
    { reason: "external-denial", target: "one" },
  ]);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE|f{64}|policy/);
  // Clearance sorts before the report by name. Row order is authoritative.
  const other = sha("draft");
  f.sql(denial(other, "publishDraft") + denial(clearance, "merge", incident));
  assert.equal(f.held("external-denial").holds, 1);
  f.sql(denial(sha("draft cleared"), "publishDraft", other));
  assert.equal(f.run().status, "matched");
  f.sql(denial(sha("duplicate"), "merge", incident));
  assert.throws(f.run);
});

test("an issue denial can precede a job and delivery", (t) => {
  const f = publishedFixture(t);
  const root = "finding-" + "e".repeat(30),
    incident = sha("issue");
  f.sql(
    `INSERT INTO proposals(id,project,state) VALUES('${root}','tactus','awaiting issue');` +
      denial(incident, "publishIssue", null, root),
  );
  assert.deepEqual(f.held("external-denial").findings, [
    { reason: "external-denial", target: root },
  ]);
  f.sql(denial(sha("issue cleared"), "publishIssue", incident, root));
  assert.equal(f.run().status, "matched");
});

test("a denial clearance cannot precede its report or cross a root or project", (t) => {
  const f = publishedFixture(t);
  const id = sha("refusal"),
    clear = sha("clear");
  f.sql(denial(clear, "ready", id) + denial(id, "ready"));
  assert.throws(f.run);
  f.sql(
    `DELETE FROM controls WHERE name='denial-event:one:${clear}';` +
      denial(clear, "ready", id, "other"),
  );
  assert.throws(f.run);
  f.sql(
    `DELETE FROM controls WHERE name='denial-event:other:${clear}';` +
      denial(clear, "ready", id),
  );
  assert.equal(f.run().status, "matched");
  f.sql(`UPDATE controls SET value=json_set(value,'$.project','other')
    WHERE name='denial-event:one:${clear}'`);
  assert.throws(f.run);
});

test("trusted merge observations require a matching clearance even alongside other decisions", (t) => {
  const f = publishedFixture(t);
  function observation(
    id: string,
    sequence: number,
    reason: Entry["event"]["reason"],
  ) {
    const entry: Entry = {
      event: {
        version: 1,
        project: "tactus",
        root: "one",
        attempt: "one",
        id,
        sequence,
        patch,
        scope: sha("scope"),
        revision: sha("revision"),
        release: "synthetic",
        occurred: 1,
        recorded: 1,
        actor: "supervisor",
        reason,
        outcome: "opened",
        supersedes: null,
      },
      topic: {
        key: id,
        behavior: "PRIVATE",
        assumptions: "PRIVATE",
        audience: "PRIVATE",
      },
      rationale: "PRIVATE merge-denied",
      source: "PRIVATE",
    };
    return `INSERT INTO decision_events_v1 VALUES('tactus','one',${sequence},'${id}','${sha(id)}','${JSON.stringify(entry)}');`;
  }
  f.sql(
    `CREATE TABLE decision_events_v1(
    project TEXT NOT NULL, root TEXT NOT NULL, sequence INTEGER NOT NULL,
    id TEXT UNIQUE NOT NULL, fingerprint TEXT NOT NULL, record TEXT NOT NULL,
    PRIMARY KEY(project,root,sequence));` +
      observation("question", 1, "product-question"),
  );
  assert.equal(f.run().status, "matched");
  f.sql(observation("trusted-refusal", 2, "merge-denied"));
  const result = f.held("external-denial");
  assert.equal(result.holds, 1);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE|trusted-refusal/);
  const key = sha("clear observation");
  f.sql(denial(key, "ready", "trusted-refusal"));
  assert.throws(f.run);
  f.sql(
    `DELETE FROM controls WHERE name='denial-event:one:${key}';` +
      denial(key, "merge", "trusted-refusal"),
  );
  assert.equal(f.run().status, "matched");
  f.sql("UPDATE decision_events_v1 SET id='other' WHERE sequence=2");
  assert.throws(f.run);
  f.sql("DROP TABLE decision_events_v1");
  assert.throws(f.run);
});

test("only current-head controls and inherited review or operator feedback hold the delivery root", (t) => {
  const f = publishedFixture(t);
  f.sql(`INSERT INTO discussion(root,head,kind,id,actor,body,outcome) VALUES
    ('one','${base}','review',1,999,'PRIVATE','published'),
    ('one','${base}','issue',2,23229242,'PRIVATE','approval recorded'),
    ('one','${base}','inline',3,999,'PRIVATE','feedback'),
    ('other','${head}','review',4,999,'PRIVATE','feedback');
    INSERT INTO controls VALUES ('feedback:one','${base}'), ('feedback:other','${head}')`);
  assert.equal(f.run().status, "matched");
  f.sql(`UPDATE controls SET value='${head}' WHERE name='feedback:one'`);
  assert.deepEqual(f.held("feedback").findings, [
    { reason: "feedback", target: "one" },
  ]);
  f.sql(`UPDATE deliveries SET head='${commit}';
    INSERT INTO revisions VALUES ('one','one','${commit}','${base}','${tree}',42,2)`);
  assert.equal(f.run().status, "matched");
  for (const [kind, actor] of [
    ["review", 999],
    ["inline", 23229242],
    ["issue", 23229242],
  ] as const) {
    f.sql(`INSERT INTO discussion(root,head,kind,id,actor,body,outcome)
      VALUES ('one','${head}','${kind}',5,${actor},'PRIVATE','feedback')`);
    const result = f.held("discussion-feedback");
    assert.deepEqual(result.findings, [
      { reason: "discussion-feedback", target: "one" },
    ]);
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE|23229242/);
    f.sql("DELETE FROM discussion WHERE id=5");
    assert.equal(f.run().status, "matched");
  }
});

test("only queued builds inherit the image wait, including without a delivery", (t) => {
  const f = fixture(t);
  f.sql(`DELETE FROM deliveries;
    INSERT INTO jobs VALUES ('pending','demo','${task("pending")}','queued');
    INSERT INTO jobs VALUES ('audit','demo',json_set('${task("audit")}','$.kind','audit'),'queued');
    INSERT INTO controls VALUES ('blocked:one','old'), ('blocked:audit','old'), ('blocked:pending','PRIVATE-IMAGE')`);
  const result = f.held("image-wait");
  assert.equal(result.counts.deliveries, 0);
  assert.deepEqual(result.findings, [
    { reason: "image-wait", target: "pending" },
  ]);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE/);
  f.sql("UPDATE jobs SET status='waiting' WHERE id='pending'");
  assert.equal(f.run().status, "matched");
  f.sql("UPDATE jobs SET status='queued' WHERE id='pending'");
  f.held("image-wait");
  f.sql("DELETE FROM controls WHERE name='blocked:pending'");
  assert.equal(f.run().status, "matched");
});

test("each feedback control holds independently", (t) => {
  const f = fixture(t);
  for (const [type, value] of [
    ["feedback-stop", head],
    ["feedback-incomplete", "Check incomplete or changed GitHub discussion."],
  ] as const) {
    f.sql(`INSERT INTO controls VALUES ('${type}:one','${value}')`);
    assert.deepEqual(f.held(type).findings, [{ reason: type, target: "one" }]);
    f.sql(`DELETE FROM controls WHERE name='${type}:one'`);
    assert.equal(f.run().status, "matched");
  }
});

test("outstanding retests hold without a delivery, even after a submitted update expires", (t) => {
  const f = fixture(t);
  const proof = JSON.stringify({
    branch: "private-operator-branch",
    draft: false,
    mode: "managed",
    source: 10,
    sourceAttempt: 1,
    testedBase: base,
    failures: ["test"],
    tree,
  });
  f.sql(`DELETE FROM deliveries;
    CREATE TABLE retests(project TEXT,pr INTEGER,incident INTEGER,head TEXT,tip TEXT,status TEXT,updated INTEGER,proof TEXT,
      PRIMARY KEY(project,pr,incident,head,tip));
    INSERT INTO retests VALUES ('demo',42,1,'${head}','${commit}','submitted',1,'${proof}')`);
  for (const status of [
    "submitted",
    "Inspect uncertain refresh or missing checks",
    "pending",
    "managed",
    "queued",
  ]) {
    f.sql(`UPDATE retests SET status='${status}'`);
    const result = f.held("outstanding-retest");
    assert.equal(result.counts.deliveries, 0);
    assert.deepEqual(result.findings, [
      { reason: "outstanding-retest", target: "demo#42" },
    ]);
    assert.doesNotMatch(JSON.stringify(result), /private-operator-branch/);
  }
  for (const status of ["verified", "Closed or retargeted"]) {
    f.sql(`UPDATE retests SET status='${status}'`);
    assert.equal(f.run().status, "matched");
  }
  f.sql(
    "ALTER TABLE retests DROP COLUMN proof; UPDATE retests SET status='submitted'",
  );
  f.held("outstanding-retest");
});

test("active work, fresh pulses, effect stages, project pauses and archived quota attempts", (t) => {
  const f = fixture(t);
  for (const status of ["running", "verifying"]) {
    f.sql(`UPDATE jobs SET status='${status}'`);
    f.held("active-job");
  }
  f.sql("UPDATE jobs SET status='ready'");
  for (const stage of ["sync", "merging", "publishing", "replaying"]) {
    f.sql(`UPDATE deliveries SET stage='${stage}'`);
    f.held(stage === "replaying" ? "active-replay" : "unconfirmed-" + stage);
  }
  f.sql(`UPDATE deliveries SET stage='local';
    CREATE TABLE pulses(id TEXT PRIMARY KEY, at INTEGER);
    INSERT INTO pulses VALUES ('one',1);
    INSERT INTO jobs VALUES ('pending','demo','${task("pending")}','waiting')`);
  assert.equal(f.run().status, "matched");
  mkdirSync(join(f.state, "quota-xyz"), { mode: 0o700 });
  mkdirSync(join(f.state, "archive"), { mode: 0o700 });
  f.sql(`UPDATE pulses SET at=${Date.now()};
    CREATE TABLE paused_projects(project TEXT);
    INSERT INTO paused_projects VALUES('demo')`);
  const result = f.held("quota-archives", "recent-pulse", "paused-project");
  assert.deepEqual(result.archives, { quota: 1, archive: true });
});

test("rejects duplicate JSON keys, invalid text, wrong assignments and hidden tables", (t) => {
  const f = fixture(t);
  const valid = readFileSync(f.json, "utf8");
  f.write(f.json, valid.replace('"status":', '"status":"held","status":'));
  assert.throws(() => reconcileLinux(...f.args()));
  f.sql(`UPDATE controls SET value='{"task":"${sha("other")}","patch":"${patch}"}'
    WHERE name='export:one'`);
  assert.throws(f.run);
  f.sql("DELETE FROM controls; UPDATE jobs SET id=id||char(0)||'suffix'");
  assert.throws(f.run);
  f.sql(`UPDATE jobs SET id='one',task='${task("other")}'`);
  assert.throws(f.run);
  f.sql(`UPDATE jobs SET task='${task("one")}',status='unexpected'`);
  assert.throws(f.run);
  f.sql(
    "UPDATE jobs SET status='ready'; CREATE VIEW revisions AS SELECT * FROM jobs",
  );
  assert.throws(f.run);
  f.sql("DROP VIEW revisions; DROP TABLE deliveries");
  assert.throws(f.run);
});

test("does not accept cyclic ancestry, missing exports or unresolved filing", (t) => {
  const f = fixture(t);
  f.sql(`CREATE TABLE proposals(state TEXT);
    INSERT INTO proposals VALUES ('filing');
    DELETE FROM controls WHERE name='export:one'`);
  f.held("unconfirmed-issue", "missing-export");
  f.sql(`INSERT INTO jobs VALUES ('other','demo','${task("other")}','queued');
    INSERT INTO controls VALUES ('superseded:other','one'),('superseded:one','other')`);
  assert.throws(f.run);
});

test("bounded findings retain total holds, invalid digests do not become missing pins", (t) => {
  const f = fixture(t);
  f.sql(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<105)
    INSERT INTO controls SELECT 'ambiguous:prior-'||i, 'yes' FROM n`);
  const result = f.held("ambiguous");
  assert.equal(result.holds, 105);
  assert.equal(result.omitted, 5);
  assert.equal(result.findings.length, 100);
  f.sql("UPDATE deliveries SET digest=''");
  assert.throws(f.run);
});

test("refuses oversized reports and computed evidence, compares older digest-only exports", (t) => {
  const f = fixture(t);
  const [state, companion, db, report] = f.args();
  truncateSync(f.json, 16 * 1024 * 1024 + 1);
  assert.throws(() => reconcileLinux(state, companion, db, report));
  f.sql(`DELETE FROM controls;
    INSERT INTO controls VALUES('export:one','${JSON.stringify({ task: sha(task("one")), patch })}')`);
  const result = f.run();
  assert.equal(result.status, "matched");
  assert.equal(result.counts.digestOnly, 1);
  f.repo.snapshots = [];
  delete f.repo.refs[candidate("one").ref];
  const missing = f.held("missing-candidate");
  assert.equal(missing.counts.expectedSnapshots, 1);
  assert.equal(missing.counts.digestOnly, 0);
  f.repo.snapshots = [candidate("one")];
  f.repo.refs[candidate("one").ref] = commit;
  f.sql(`UPDATE deliveries SET digest='${sha("wrong")}'`);
  f.held("conflicting-patch");
  f.sql(`ALTER TABLE jobs RENAME COLUMN status TO previous;
    ALTER TABLE jobs ADD COLUMN status TEXT AS (previous)`);
  assert.throws(f.run);
});

test("CLI distinguishes matched, held and invalid without printing paths or payloads", (t) => {
  const f = fixture(t);
  const cli = () =>
    spawnSync(process.execPath, ["src/linux-reconcile.ts", ...f.args()], {
      encoding: "utf8",
      windowsHide: true,
    });
  const ok = cli();
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(JSON.parse(ok.stdout).authority, "none");
  f.sql("UPDATE deliveries SET stage='held'");
  assert.equal(cli().status, 2);
  f.sql("UPDATE jobs SET task='DO-NOT-PRINT'");
  const failed = cli();
  assert.equal(failed.status, 1);
  assert.equal(failed.stdout, "");
  assert.doesNotMatch(
    failed.stderr,
    /DO-NOT-PRINT|offline #|conductor\.sqlite/,
  );
});
