import { writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { snapshots } from "../src/candidates.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { scenario } from "./scenario.ts";
import { refreshed } from "../src/reconcile.ts";
import { digest } from "../src/publisher.ts";
import {
  checkReplay,
  replayBytes,
  replayInputs,
} from "../src/failed-replay.ts";
import { compatibleBase, dependencyInputs } from "../src/intake.ts";
import { fixtures } from "../adapters/engine.ts";
import { save } from "../src/delivery.ts";
import { rememberBuild, recordExport } from "../src/inflight.ts";
import type { GuestImages } from "../src/linux.ts";
import type { Queue } from "../src/state.ts";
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
const images = {
  id: "sha256:" + "1".repeat(64),
  engine: "sha256:" + "2".repeat(64),
};
const approval = JSON.stringify({ ...images, base });
const entry = (path: string, blob = tree) =>
  "100644 blob " + blob + "\t" + path + "\0";
const files = (tip: string) =>
  entry(old.paths[0]!) +
  entry("package.json") +
  entry("pnpm-workspace.yaml") +
  entry("pnpm-lock.yaml", tip) +
  entry("packages/test-db/src/global-setup.ts") +
  entry("packages/object-store/src/fixtures/garage.ts") +
  entry("packages/unrelated/package.json", tip);
const fingerprint = (project: string, _: string, value: string) =>
  "image:" + project + ":" + digest(dependencyInputs(value, project));
const key = fingerprint(old.project, base, files(base));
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
  save(s.q, key, approval);
  const host = {
    treeAt: (_: string, tip: string) => files(tip),
    fingerprint,
    prepare: (q: Queue, task: Task, live: boolean) => {
      assert.equal(q, s.q);
      assert.equal(task.base, base);
      assert.equal(live, true);
      return "eligible";
    },
    checkSavedImage: (task: Task, approvals: ReadonlyMap<string, string>) => {
      assert.equal(task.base, base);
      assert.deepEqual([...approvals.keys()], [key]);
      return JSON.parse(approvals.get(key)!) as GuestImages;
    },
  };
  const deps = {
    read: (_: Task, expected?: string) => {
      if (expected) assert.equal(expected, tree);
      return "patch";
    },
    preflight: (
      q: Queue,
      t: Task,
      next: Task,
      _: Task,
      _bytes: string,
      existing: boolean,
    ) => replayInputs(q, t, next, existing, host),
    verify: async (t: Task, bytes: string, pinned?: GuestImages) => {
      s.effect("verify", t.id);
      assert.equal(t.base, base);
      assert.deepEqual(pinned, images);
      return bytes;
    },
  };
  const run = () =>
    checkReplay(s.q, failed.id, head, hash, base, () => true, deps);
  return { s, deps, run, host };
}
test("a saved diagnostic cannot replay an incident assignment on a new tip", async (ctx) => {
  const { s, run } = fixture(ctx);
  save(s.q, "main-assignment:" + old.project + ":" + old.id, "incident");
  s.restart();
  await assert.rejects(run(), /Replay no longer eligible/);
  assert.deepEqual(s.effects, []);
  assert.equal(s.q.status().length, 2);
});
test("Tactus #159 draft #249 checks a newly reviewed install once without reviving the draft or spending repair budget", async (ctx) => {
  const { s, run, host } = fixture(ctx);
  assert.throws(
    () => compatibleBase(failed, base, host.treeAt, host.fingerprint),
    /Installation inputs changed/,
  );
  s.q.db.exec(`UPDATE deliveries SET feedback='unresolved correction';
    INSERT INTO panel_results VALUES('security','${failed.id}','security','repair','unresolved');
    INSERT INTO controls VALUES('approved:permissions','${head}:${old.base}:${hash}')`);
  const original = () => ({
    controls: s.q.db
      .prepare(
        "SELECT * FROM controls WHERE name NOT LIKE '%diagnostic%' ORDER BY name",
      )
      .all(),
    findings: s.q.db.prepare("SELECT * FROM panel_results").all(),
    budget: s.q.db.prepare("SELECT * FROM refresh_budget").get(),
    revisions: s.q.db.prepare("SELECT * FROM revisions").all(),
  });
  const preserved = original();
  const delivery = () => s.q.db.prepare("SELECT * FROM deliveries").get();
  const before = delivery();
  const id = await run();
  s.restart();
  assert.equal(await run(), id);
  assert.equal(s.effects.length, 1);
  assert.deepEqual(delivery(), before);
  assert.deepEqual(original(), preserved);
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
test("a pre-Garage Tactus replay can only run against approved current inputs", async (ctx) => {
  const { s, host, run } = fixture(ctx);
  const current = files(base);
  const historical = current.replace(entry(fixtures.garage), "");
  host.treeAt = (_, tip) => (tip === base ? current : historical);
  assert.throws(
    () => compatibleBase(failed, base, host.treeAt, host.fingerprint),
    /Incomplete workspace/,
  );
  const regression = { ...failed, regression: true };
  assert.throws(
    () => replayInputs(s.q, regression, { ...regression, base }, false, host),
    /Installation inputs changed/,
  );
  s.q.db.prepare("DELETE FROM controls WHERE name=?").run(key);
  await assert.rejects(run, /reviewed validation image/);
  save(s.q, key, approval);
  const id = await run();
  assert.equal(await run(), id);
  assert.equal(s.effects.length, 1);
});

test("only the historical Garage fixture may be absent", async (ctx) => {
  const { s, host, run } = fixture(ctx);
  const current = files(base);
  const historical = current.replace(entry(fixtures.garage), "");
  for (const missing of [
    entry(fixtures.postgres),
    entry("package.json"),
    entry("pnpm-lock.yaml", base),
  ]) {
    host.treeAt = (_, tip) =>
      tip === base ? current : historical.replace(missing, "");
    await assert.rejects(run, /Incomplete workspace/);
  }
  host.treeAt = () => historical;
  await assert.rejects(run, /Incomplete workspace/);
  const link = entry(fixtures.garage).replace("100644", "120000");
  host.treeAt = (_, tip) => (tip === base ? current : historical + link);
  await assert.rejects(run, /Unexpected dependency entry/);
  assert.equal(s.effects.length, 0);
});

test("a former approval, missing engine or unmet prerequisite cannot authorize changed install inputs", async (ctx) => {
  const { s, host, run } = fixture(ctx);
  s.q.db.prepare("DELETE FROM controls WHERE name=?").run(key);
  save(
    s.q,
    fingerprint(old.project, failed.base, files(failed.base)),
    approval,
  );
  await assert.rejects(run, /reviewed validation image/);
  save(s.q, key, JSON.stringify({ ...images, engine: "", base }));
  await assert.rejects(run, /validation image identities/);
  save(s.q, key, approval);
  host.prepare = () => "Prerequisite missing";
  await assert.rejects(run, /Prerequisite/);
  host.prepare = () => "image tag differs from approved image";
  await assert.rejects(run, /tag differs/);
  assert.equal(s.effects.length, 0);
  assert.equal(s.q.db.prepare("SELECT count(*) n FROM jobs").get()?.n, 2);
});

test("a reviewed image never waives scope, policy, guidance, workflow or configuration checks", async (ctx) => {
  const { host, run, s } = fixture(ctx);
  for (const path of [
    old.paths[0]!,
    "AGENTS.md",
    ".agents/skills/tactus-tests/SKILL.md",
    ".gitattributes",
    ".github/workflows/ci.yml",
    "packages/db/tsconfig.json",
    "vitest.config.ts",
  ]) {
    host.treeAt = (_, tip) => {
      const tree = files(tip);
      return tip === base
        ? tree.replace(entry(path), "") + entry(path, head)
        : tree;
    };
    await assert.rejects(run, /inputs changed/, path);
  }
  assert.equal(s.effects.length, 0);
});

test("a changed image approval during the suite cannot yield a pass or a duplicate attempt", async (ctx) => {
  const { s, deps, run } = fixture(ctx);
  const verify = deps.verify;
  deps.verify = async (...args) => {
    const result = await verify(...args);
    save(
      s.q,
      key,
      JSON.stringify({ ...images, id: "sha256:" + "3".repeat(64), base }),
    );
    return result;
  };
  await assert.rejects(run, /approval changed/);
  s.restart();
  save(s.q, key, approval);
  await assert.rejects(run, /already attempted/);
  assert.equal(s.effects.length, 1);
});

test("postflight must confirm the pinned worker and engine before recording a result", async (ctx) => {
  const { s, host, run } = fixture(ctx);
  host.checkSavedImage = () => ({
    ...images,
    engine: "sha256:" + "3".repeat(64),
  });
  await assert.rejects(run, /identity changed/);
  assert.equal(s.effects.length, 1);
  assert.equal(
    s.q.db
      .prepare(
        "SELECT 1 FROM controls WHERE name LIKE 'diagnostic:%' AND value='passed'",
      )
      .get(),
    undefined,
  );
});

test("the sealed draft and failed snapshot must still agree after the suite", async (ctx) => {
  const { s, deps, run } = fixture(ctx);
  deps.read = (_, expected) =>
    !expected && s.effects.length ? "changed" : "patch";
  await assert.rejects(run, /Replay bytes do not match/);
  assert.equal(s.effects.length, 1);
  await assert.rejects(run, /already attempted/);
});

test("a prior pass is not current evidence after the reviewed image changes", async (ctx) => {
  const { s, run } = fixture(ctx);
  await run();
  s.restart();
  save(
    s.q,
    key,
    JSON.stringify({ ...images, id: "sha256:" + "4".repeat(64), base }),
  );
  await assert.rejects(run, /Diagnostic inputs changed/);
  assert.equal(s.effects.length, 1);
});

test("a recorded export and original permissions remain binding on an authorized check", async (ctx) => {
  const { s, run } = fixture(ctx);
  rememberBuild(s.q, failed);
  recordExport(s.q, failed, "different patch");
  await assert.rejects(run, /export changed/);
  recordExport(s.q, failed, "patch");
  s.q.db.exec("UPDATE deliveries SET attempt=2");
  await assert.rejects(run, /permission changed/);
  assert.equal(s.effects.length, 0);
  s.q.db.exec("UPDATE deliveries SET attempt=1");
  await run();
  assert.equal(s.effects.length, 1);
});

test("a regression baseline still requires identical install inputs", (ctx) => {
  const { s, host } = fixture(ctx);
  const task = {
    ...failed,
    regression: true,
    paths: [...failed.paths, "packages/db/src/bootstrap.test.ts"],
  };
  assert.throws(
    () => replayInputs(s.q, task, { ...task, base }, false, host),
    /Installation inputs changed/,
  );
  host.treeAt = () => files(base);
  assert.deepEqual(
    replayInputs(s.q, task, { ...task, base }, false, host).images,
    images,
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
  const preflight = deps.preflight;
  deps.preflight = (...args) => {
    s.q.db.exec("UPDATE deliveries SET head='changed'");
    return preflight(...args);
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
