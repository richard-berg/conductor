import { writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { snapshots } from "../src/candidates.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { scenario } from "./scenario.ts";
import { refreshed } from "../src/reconcile.ts";
import { digest } from "../src/publisher.ts";
import { checkReplay, replayBytes } from "../src/failed-replay.ts";
import type { Task } from "../src/policy.ts";
import { inventory } from "../src/inventory.ts";
import { reverifySaved } from "../src/recovery.ts";

const old: Task = {
  id: "permissions",
  project: "tactus",
  kind: "build",
  manual: true,
  publish: true,
  priority: 1,
  paths: ["packages/db/src/bootstrap.ts"],
  base: "a".repeat(40),
  objective: "Synthetic permissions",
};
const failed = refreshed(old, "b".repeat(40)),
  head = "c".repeat(40),
  tree = "d".repeat(40),
  base = "e".repeat(40),
  hash = digest("patch");
function fixture(ctx: test.TestContext) {
  const s = scenario(ctx);
  s.q.add(old);
  s.q.add(failed);
  s.q.db
    .exec(`UPDATE jobs SET status='held';UPDATE jobs SET reason='Saved patch verification failed' WHERE id='${failed.id}';
 INSERT INTO integrations VALUES('${failed.id}','permissions','${hash}','replay');
 INSERT INTO controls VALUES('draft:permissions','yes'),('human:permissions','required');
 INSERT INTO deliveries(root,job,project,pr,branch,stage,attempt,head,tree,updated) VALUES('permissions','${failed.id}','tactus',249,'conductor/0123456789abcdef01234567','held',1,'${head}','${tree}',1);
 INSERT INTO revisions VALUES('permissions','permissions','${head}','${old.base}','${tree}',249,1);
 INSERT INTO refresh_budget VALUES('permissions',1,3,2,0)`);
  const deps = {
    read: (_: Task, expected?: string) => {
      if (expected) assert.equal(expected, tree);
      return "patch";
    },
    preflight: () => {},
    verify: async (t: Task, bytes: string) => {
      s.effect("verify", t.id);
      assert.equal(t.base, base);
      return bytes;
    },
  };
  const run = () =>
    checkReplay(s.q, failed.id, head, hash, base, () => true, deps);
  return { s, deps, run };
}
test("a failed stale draft can be tested once without reviving the draft or spending repair budget", async (ctx) => {
  const { s, run } = fixture(ctx);
  const delivery = () => s.q.db.prepare("SELECT * FROM deliveries").get();
  const before = delivery();
  const id = await run();
  s.restart();
  assert.equal(await run(), id);
  assert.equal(s.effects.length, 1);
  assert.deepEqual(delivery(), before);
  assert.equal(
    s.q.db.prepare("SELECT count(*) n FROM jobs WHERE status!='held'").get()?.n,
    0,
  );
  assert.equal(
    s.q.db.prepare("SELECT tries FROM refresh_budget").get()?.tries,
    3,
  );
  assert.equal(inventory(s.q.db, s.root).length, 1);
  await assert.rejects(
    reverifySaved(
      s.q,
      id,
      () => true,
      async () => "patch",
    ),
    /diagnostic/i,
  );
});
test("changed bytes, review veto, pause and PR races never authorize a retry", async (ctx) => {
  const { s, deps, run } = fixture(ctx);
  assert.throws(
    () =>
      replayBytes(s.q.db, failed, (_, expected) =>
        expected ? "patch" : "other",
      ),
    /match/,
  );
  s.q.db.exec("INSERT INTO paused_projects VALUES('tactus')");
  await assert.rejects(run);
  s.q.db.exec(
    "DELETE FROM paused_projects;INSERT INTO controls VALUES('review-hold:permissions','veto')",
  );
  await assert.rejects(run);
  s.q.db.exec("DELETE FROM controls WHERE name='review-hold:permissions'");
  deps.preflight = () => {
    s.q.db.exec("UPDATE deliveries SET head='changed'");
  };
  await assert.rejects(run);
  assert.equal(s.effects.length, 0);
});
test("an interrupted or failed check cannot create a second verification or become a build", async (ctx) => {
  const { s, deps, run } = fixture(ctx);
  deps.verify = async () => {
    s.effect("verify", failed.id);
    throw Error("offline check failed");
  };
  await assert.rejects(run, /offline check failed/);
  s.restart();
  await assert.rejects(run, /already attempted/);
  assert.equal(s.effects.length, 1);
  assert.equal(
    s.q.db.prepare("SELECT job FROM deliveries").get()?.job,
    failed.id,
  );
  assert.equal(
    s.q.db.prepare("SELECT reason FROM jobs WHERE id=?").get(failed.id)?.reason,
    "Saved patch verification failed",
  );
});
test("a pause during verification cannot record a pass", async (ctx) => {
  const { s, deps, run } = fixture(ctx);
  deps.verify = async () => {
    s.q.db.exec("INSERT INTO paused_projects VALUES('tactus')");
    return "patch";
  };
  await assert.rejects(run, /eligible/);
  assert.equal(
    s.q.db
      .prepare(
        "SELECT count(*) n FROM controls WHERE name LIKE 'diagnostic:%' AND value='passed'",
      )
      .get()?.n,
    0,
  );
  assert.equal(
    s.q.db.prepare("SELECT count(*) n FROM jobs WHERE status!='held'").get()?.n,
    0,
  );
});

test("Git proves a legacy failed verification without a delivery digest and rejects the wrong tree", (ctx) => {
  const s = scenario(ctx),
    { git, cwd } = s.repo();
  git("config", "core.autocrlf", "false");
  const file = old.paths[0]!;
  mkdirSync(dirname(join(cwd, file)), { recursive: true });
  writeFileSync(join(cwd, file), "export const version = 1;\n");
  git("add", file);
  git("commit", "-m", "original");
  const prior = { ...old, base: git("rev-parse", "HEAD") };
  git("commit", "--allow-empty", "-m", "main advanced");
  const replay = refreshed(prior, git("rev-parse", "HEAD"));
  writeFileSync(join(cwd, file), "export const version = 2;\n");
  const bytes = git("diff", "--no-color", "--", file) + "\n";
  const sealed = snapshots(prior, false, cwd);
  sealed.save(bytes);
  const originalTree = git("rev-parse", sealed.ref + "^{tree}");
  snapshots(replay, false, cwd).save(bytes);
  s.q.add(prior);
  s.q.add(replay);
  s.q.db
    .exec(`UPDATE jobs SET status='held';UPDATE jobs SET reason='Saved commit verification failed' WHERE id='${replay.id}';
 INSERT INTO integrations VALUES('${replay.id}','permissions','${digest(bytes)}','replay');
 INSERT INTO deliveries(root,job,project,pr,branch,stage,attempt,head,tree,updated) VALUES('permissions','${replay.id}','tactus',249,'conductor/0123456789abcdef01234567','held',1,'${head}','${originalTree}',1);
 INSERT INTO revisions VALUES('permissions','permissions','${head}','${prior.base}','${originalTree}',249,1)`);
  const proof = () =>
    replayBytes(s.q.db, replay, (t, expected) =>
      snapshots(t, false, cwd).read(expected),
    );
  assert.equal(proof().bytes, bytes);
  s.q.db.exec(
    `UPDATE revisions SET tree='${tree}';UPDATE deliveries SET tree='${tree}'`,
  );
  assert.throws(proof, /tree mismatch/);
});
