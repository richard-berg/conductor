import { test } from "node:test";
import assert from "node:assert/strict";
import { scenario } from "./scenario.ts";
import type { Task } from "../src/policy.ts";
import {
  bindOutput,
  rememberBuild,
  recordExport,
  checkIntent,
  staleBuild,
} from "../src/inflight.ts";

const file = "packages/core/src/index.ts",
  regression = "packages/core/test/regression.test.ts";
const tree = "100644 blob " + "f".repeat(40) + "\t" + file + "\0";
const edits = [file, regression].map((path) => ({
  path,
  before: "",
  after: "",
}));
const t: Task = {
  id: "board-tactus-71-fix-1",
  project: "tactus",
  issue: 71,
  work: "issue",
  kind: "build",
  paths: [file],
  create: [],
  priority: 1,
  objective: "Fix regression",
  boardDigest: "d".repeat(64),
  base: "a".repeat(40),
};
function fixture(ctx: test.TestContext) {
  const s = scenario(ctx);
  s.q.add(t);
  s.q.db.exec(
    `UPDATE jobs SET status='running';INSERT INTO deliveries(root,job,project,attempt,branch,stage,updated) VALUES('board-tactus-71','${t.id}','tactus',1,'conductor/0123456789abcdef01234567','repairing',1)`,
  );
  rememberBuild(s.q, t);
  return s;
}
test("successful issue repair can add a host-validated regression test before sealing", (ctx) => {
  const s = fixture(ctx);
  const bound = bindOutput(s.q, t, edits, tree);
  assert.deepEqual(bound.create, [regression]);
  assert.throws(() => bindOutput(s.q, bound, edits, tree), /already bound/);
  recordExport(s.q, bound, "exact repair");
  s.restart();
  checkIntent(s.q, bound);
  assert.throws(() => checkIntent(s.q, t));
  assert.throws(() => checkIntent(s.q, { ...bound, objective: "different" }));
  assert.throws(() =>
    checkIntent(s.q, { ...bound, paths: [...bound.paths, "extra.ts"] }),
  );
  s.q.db.exec("UPDATE jobs SET status='held'");
  assert.equal(staleBuild(s.q, bound, "exact repair"), true);
  const held = s.q.db.prepare("SELECT stage,attempt FROM deliveries").get()!;
  assert.equal(held.stage, "refresh");
  assert.equal(held.attempt, 1);
});
test("an unsafe path, expired reservation or later veto cannot change the binding", (ctx) => {
  const s = fixture(ctx);
  assert.throws(() =>
    bindOutput(
      s.q,
      t,
      [...edits, { path: "../secrets", before: "", after: "" }],
      tree,
    ),
  );
  s.q.db.exec("UPDATE jobs SET status='held'");
  assert.throws(() => bindOutput(s.q, t, edits, tree), /reservation/);
  assert.equal(
    s.q.db.prepare("SELECT task FROM jobs").get()?.task,
    JSON.stringify(t),
  );
  s.q.db.exec(
    "UPDATE jobs SET status='running';INSERT INTO controls VALUES('veto:board-tactus-71','blocked')",
  );
  assert.throws(() => bindOutput(s.q, t, edits, tree), /authority/);
  assert.equal(
    s.q.db
      .prepare("SELECT count(*) n FROM controls WHERE name LIKE 'binding:%'")
      .get()?.n,
    0,
  );
});
test("an explicit review hold racing a stale result prevents a fresh replay", (ctx) => {
  const s = fixture(ctx);
  const bound = bindOutput(s.q, t, edits, tree);
  recordExport(s.q, bound, "exact repair");
  s.q.db.exec(`INSERT INTO controls VALUES('review-hold:${t.id}','veto')`);
  assert.equal(staleBuild(s.q, bound, "exact repair"), false);
});
test("a preassigned file set outside a repair must stay fixed", (ctx) => {
  const s = scenario(ctx);
  s.q.add(t);
  s.q.db.exec("UPDATE jobs SET status='running'");
  rememberBuild(s.q, t);
  assert.throws(() => bindOutput(s.q, t, edits, tree));
  assert.deepEqual(bindOutput(s.q, t, edits.slice(0, 1), tree), t);
});
