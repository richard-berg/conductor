import assert from "node:assert/strict";
import processes from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import test from "node:test";
import { checkJournalAppend } from "../adapters/migrations.ts";
import { bindOutput, checkIntent, rememberBuild } from "../src/inflight.ts";
import { checkMigrationExport } from "../src/migrations.ts";
import { checkTask, creates, localOnly, type Task } from "../src/policy.ts";
import { candidate } from "../src/publisher.ts";
import { refreshed } from "../src/reconcile.ts";
import { replayPatch } from "../src/replay.ts";
import { operatorBoundary, panel, risk } from "../src/risk.ts";
import { bindFiles } from "../src/scope.ts";
import { Queue } from "../src/state.ts";

const task: Task = {
  id: "board-tactus-71",
  issue: 71,
  work: "issue",
  kind: "build",
  project: "tactus",
  priority: 1,
  paths: [],
  base: "a".repeat(40),
  boardDigest: "b".repeat(64),
  objective: "Add tables for the new feature",
};
const dir = "packages/db/migrations/";
const journal = dir + "meta/_journal.json";
const entry = (idx: number) => ({
  idx,
  version: "7",
  when: 1700000000000 + idx,
  tag: String(idx).padStart(4, "0") + "_add_table",
  breakpoints: true,
});
const document = (entries: unknown[]) => ({
  version: "7",
  dialect: "postgresql",
  entries,
});
const bytes = (value: unknown) => Buffer.from(JSON.stringify(value));
const history = Array.from({ length: 68 }, (_, i) => entry(i));
const base = bytes(document(history));
const appended = [68, 69, 70, 71].map(entry);
const proposal = Buffer.from(
  JSON.stringify(document([...history, ...appended]), null, 2),
);
const sql = appended.map((e) => dir + e.tag + ".sql");
const snapshots = appended.map(
  (e) => dir + "meta/" + e.tag.slice(0, 4) + "_snapshot.json",
);
const paths = [journal, ...sql, ...snapshots];
const edits = (names: string[]) =>
  names.map((path) => ({ path, before: "", after: "" }));
const blob = (path: string, mode = "100644") =>
  mode + " blob " + "c".repeat(40) + "\t" + path + "\0";
const oldSQL = dir + "0067_add_table.sql";
const oldSnapshot = dir + "meta/0067_snapshot.json";
const tree = blob(journal) + blob(oldSQL) + blob(oldSnapshot);

// Only the two read-only Git operations are available to the host check.
function exported(
  t: Task,
  actual = paths,
  original = base,
  proposed = proposal,
  pinned = tree,
  sqlBytes = Buffer.from("SELECT 1;"),
) {
  checkMigrationExport(
    t,
    actual,
    (path) => {
      if (sql.includes(path)) return sqlBytes;
      assert.equal(path, journal);
      return proposed;
    },
    "unused",
    (args) => {
      if (args[0] === "ls-tree") {
        assert.deepEqual(args, ["ls-tree", "-rz", t.base]);
        return Buffer.from(pinned);
      }
      assert.deepEqual(args, ["cat-file", "blob", t.base + ":" + journal]);
      return original;
    },
  );
}

test("Tactus #71 binds 0068–0071 as additions and keeps the journal under human review", () => {
  const q = new Queue(":memory:");
  try {
    q.add(task);
    q.db.exec("UPDATE jobs SET status='running'");
    rememberBuild(q, task);
    const t = bindOutput(q, task, edits(paths), tree);
    checkTask(t);
    checkIntent(q, t);
    assert.deepEqual(t.create, [...sql, ...snapshots]);
    assert.equal(creates(t, journal), false);
    assert.equal(risk(t), "R3");
    assert.ok(panel(t).includes("security"));
    assert.ok(operatorBoundary(t, ""));
    assert.equal(localOnly(t), false);
    exported(t, [...paths].reverse());
    assert.throws(() => exported(t, paths, base, base), /append/);
  } finally {
    q.db.close();
  }
});

test("scope admits only the exact existing regular Tactus journal with new SQL", () => {
  const bind = (names: string[], pinned = tree, project = task.project) =>
    bindFiles({ ...task, project }, edits(names), pinned);
  for (const p of [oldSQL, oldSnapshot])
    assert.throws(() => bind([...paths, p]), /immutable/);
  for (const p of ["db/migrations/meta/_journal.json", dir + "meta/other.json"])
    assert.throws(() => bind([...paths, p], tree + blob(p)), /immutable/);
  assert.throws(() => bind(paths, tree, "honest-onions"), /immutable/);
  assert.throws(() => bind(paths, ""));
  assert.throws(() => bind([journal]));
  assert.throws(() => bind([...sql, ...snapshots]));
  assert.throws(() => bind([journal.toUpperCase(), ...sql]));
  assert.throws(() => bind(paths, blob(journal.toUpperCase()) + tree));
  assert.throws(() => bind(paths, blob(journal, "120000")));
  assert.throws(() => bind(paths, blob(journal, "100755")));
  assert.throws(() => bind(paths, tree + blob(sql[0]!)));
});

test("recovered and replayed exports require the actual files and the current pinned history", () => {
  const t = bindFiles(task, edits(paths), tree);
  const next = refreshed(t, "d".repeat(40));
  exported(next);
  const changed = history.with(67, { ...entry(67), breakpoints: false });
  assert.throws(
    () => exported(next, paths, bytes(document(changed))),
    /append/,
  );
  for (const file of paths)
    assert.throws(
      () =>
        exported(
          t,
          paths.filter((p) => p !== file),
        ),
      /Incomplete/,
    );
  assert.throws(() => exported({ ...t, create: paths }), /scope changed/);
  for (const invalid of [Buffer.alloc(0), Buffer.from([0]), Buffer.from([255])])
    assert.throws(
      () => exported(t, paths, base, proposal, tree, invalid),
      /migration SQL/,
    );
  assert.throws(
    () => exported(next, paths, base, proposal, tree + blob(snapshots[0]!)),
    /immutable/,
  );
  assert.throws(
    () => exported(next, paths, base, proposal, tree + blob(sql[0]!)),
    /immutable/,
  );
  assert.throws(
    () => exported({ ...t, paths: sql, create: sql }, sql),
    /Missing/,
  );
});

test("an unmerged journal permits a scoped SQL replay but no partial candidate", (ctx) => {
  const previous = bindFiles(
    task,
    edits([journal, ...sql, "README.md"]),
    tree + blob("README.md"),
  );
  const next = refreshed(previous, "d".repeat(40));
  const zero = "0".repeat(40);
  const id = "1".repeat(40);
  const metadata = `:100644 100644 ${id} ${"2".repeat(40)} M\t${journal}`;
  const additions = sql
    .map((p) => `:000000 100644 ${zero} ${id} A\t${p}`)
    .join("\n");
  let partial = additions;
  let conflict = journal;
  let pinned = tree;
  let written = 0;
  // Model Git's unmerged index. The AM diff omits the conflicted journal.
  const temp = fs.mkdtempSync;
  ctx.mock.method(fs, "mkdtempSync", (prefix: string) =>
    prefix.endsWith("conductor-index-") ? "unused" : temp(prefix),
  );
  ctx.mock.method(processes, "spawnSync", (cmd: string, args: string[]) => {
    assert.equal(cmd, "git");
    assert.equal(args[0], "apply");
    return { status: 1 };
  });
  ctx.mock.method(processes, "execFileSync", (cmd: string, args: string[]) => {
    assert.equal(cmd, "git");
    switch (args[0]) {
      case "read-tree":
      case "apply":
        return Buffer.alloc(0);
      case "diff-index":
        return Buffer.from(
          args.includes(previous.base) ? metadata + "\n" + additions : partial,
        );
      case "ls-tree":
        return Buffer.from(args.includes(previous.base) ? tree : pinned);
      case "cat-file":
        if (args[2] === id) return Buffer.from("SELECT 1;");
        return args[2]?.endsWith(":" + journal) ? base : proposal;
      case "write-tree":
        written++;
        return Buffer.from("3".repeat(40));
      case "diff":
        if (args.includes("--diff-filter=U")) return conflict + "\0";
        return args.includes("--diff-filter=AM") ? "SQL only" : "full";
      default:
        assert.fail("Unexpected Git command");
    }
  });
  syncBuiltinESMExports();
  try {
    const replay = () => replayPatch(previous, next, "original", "unused");
    assert.deepEqual(replay(), {
      patch: "original",
      files: [journal],
      partial: "SQL only",
    });
    assert.equal(written, 1, "only the original candidate gets a tree");
    assert.throws(() => candidate(next, "SQL only", "unused"), /Incomplete/);
    conflict = "README.md";
    assert.throws(replay, /Incomplete/);
    conflict = journal;
    partial = additions.slice(additions.indexOf("\n") + 1);
    assert.throws(replay, /Incomplete/);
    partial = additions;
    pinned = blob(journal, "120000");
    assert.throws(replay, /pinned regular file/);
    pinned = tree + blob(sql[0]!);
    assert.throws(replay, /immutable/);
    pinned = tree;
    partial = additions.replace("100644", "100755");
    assert.throws(replay, /path or mode/);
    partial = additions.replace(sql[0]!, "other.sql");
    assert.throws(replay, /path or mode/);
  } finally {
    ctx.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test("history and metadata cannot be replaced, reordered, truncated or silently parsed twice", () => {
  const first = entry(0),
    second = entry(1),
    third = entry(2);
  const old = bytes(document([first, second]));
  const value = document([first, second, third]);
  const added = [dir + third.tag + ".sql"];
  const check = (next: Buffer, before = old) =>
    checkJournalAppend(before, next, added);
  check(bytes(value));
  for (const invalid of [
    null,
    {},
    { ...value, version: "8" },
    { ...value, dialect: "sqlite" },
    { ...value, other: true },
    document([first]),
    document([second, first, third]),
    document([first, third]),
    document([{ ...first, tag: "0000_rewritten" }, second, third]),
    document([first, { ...second, breakpoints: false }, third]),
    document([first, { ...second, version: "6" }, third]),
    document([{ ...first, when: first.when - 1 }, second, third]),
  ])
    assert.throws(() => check(bytes(invalid)));
  for (const bad of [
    "{",
    '{"entries":[]}',
    JSON.stringify(value).replace('"entries":', '"entries":[],"entries":'),
    JSON.stringify(value).replace('"idx":2', '"idx":9,"\\u0069dx":2'),
    JSON.stringify(value).replace('"idx":2', '"idx":2.00000000000000001'),
  ]) {
    assert.throws(() => check(Buffer.from(bad)));
    assert.throws(() => check(bytes(value), Buffer.from(bad)));
  }
  const ambiguousBase = old.toString().replace('"idx":0', '"idx":1,"idx":0');
  assert.throws(
    () => check(bytes(value), Buffer.from(ambiguousBase)),
    /Ambiguous/,
  );
});

test("appends require complete, ordered Drizzle entries and an exact one-to-one SQL match", () => {
  const one = entry(0),
    two = entry(1);
  const old = bytes(document([one]));
  const path = dir + two.tag + ".sql";
  for (const invalid of [
    null,
    {},
    { idx: 1, tag: two.tag },
    { ...two, idx: 0 },
    { ...two, idx: 2 },
    { ...two, idx: "1" },
    { ...two, tag: one.tag },
    { ...two, tag: "0001_../x" },
    { ...two, tag: "0002_other" },
    { ...two, version: "6" },
    { ...two, breakpoints: 1 },
    { ...two, extra: true },
    { ...two, when: one.when },
    { ...two, when: -1 },
    { ...two, when: 1.5 },
    { ...two, when: 2 ** 53 },
  ])
    assert.throws(() =>
      checkJournalAppend(old, bytes(document([one, invalid])), [path]),
    );
  const next = bytes(document([one, two]));
  for (const files of [
    [],
    [path, path],
    [path, oldSQL],
    [path.toUpperCase()],
    [dir + "0001_other.sql"],
    ["elsewhere/" + two.tag + ".sql"],
  ])
    assert.throws(() => checkJournalAppend(old, next, files));
  assert.throws(() => checkJournalAppend(old, old, []));
});
