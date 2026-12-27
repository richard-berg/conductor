import assert from "node:assert/strict";
import test from "node:test";
import { control, flow, onOutcome, save } from "../src/delivery.ts";
import { bindOutput, rememberBuild, recordExport } from "../src/inflight.ts";
import { assertPlan, enqueue } from "../src/intake.ts";
import { UncertainGuest } from "../src/linux.ts";
import type { Task } from "../src/policy.ts";
import { digest } from "../src/publisher.ts";
import { previewReplacement, replaceBoard } from "../src/replacement.ts";
import {
  reverifyReplacement,
  reverifyTarget,
} from "../src/reverify-replacement.ts";
import { panel } from "../src/risk.ts";
import { scenario } from "./scenario.ts";

const root = "board-tactus-122";
const prior: Task = {
  id: root + "-resume",
  project: "tactus",
  issue: 122,
  kind: "build",
  work: "issue",
  base: "a".repeat(40),
  boardDigest: "b".repeat(64),
  paths: [],
  priority: 1,
  objective: "Prior requirements",
};
const next = {
  ...prior,
  id: root,
  base: "c".repeat(40),
  boardDigest: "d".repeat(64),
  objective: "Revised performance criteria",
};
const failure = "Offline proposal validation failed. See proposal-checks.log";
const images = { id: "approved", engine: "pinned" };

// Use the actual replacement receipt, output binding, delivery and failed
// verification transition. Substitute only external board, Git and guest I/O.
function fixture(ctx: test.TestContext, mode = "normal") {
  const s = scenario(ctx);
  const { q } = s;
  q.add({ ...prior, id: root });
  const source = mode === "initial" ? root : prior.id;
  if (source !== root) {
    q.add(prior);
    q.db
      .exec(`INSERT INTO deliveries(root,project,job,stage,attempt,branch,updated)
    VALUES('${root}','tactus','${prior.id}','held',2,'conductor/0123456789abcdef01234567',1)`);
  }
  q.db.exec(
    "UPDATE jobs SET status='held',reason='Worker reported a blocker. See result.md'",
  );
  save(q, "human:" + root, "required");
  if (mode === "local") save(q, "local:" + root, "yes");
  const board = {
    plan: () => next,
    image: () => "eligible",
    current: () => {},
    partial: () => ({ state: "empty" as const }),
  };
  // Changed requirements default to private implementation. Exercise draft
  // recovery only with an explicitly authorized, base-bound draft receipt.
  const draftCI = !["local", "private", "legacy-private"].includes(mode);
  const plan = previewReplacement(q, source, board, false, draftCI);
  assert.equal(plan.delivery, draftCI ? "draft-ci" : "local");
  const id = replaceBoard(
    q,
    source,
    plan.receipt,
    () => true,
    board,
    false,
    undefined,
    draftCI,
  );
  q.db
    .prepare("UPDATE jobs SET status='running',lane='premium-1' WHERE id=?")
    .run(id);
  const build = { ...next, id };
  rememberBuild(q, build);
  const edits = Array.from({ length: 20 }, (_, i) => ({
    path:
      mode === "protected" && !i
        ? "scripts/check.ts"
        : "packages/synthetic/src/file" + i + ".ts",
    before: "",
    after: "",
  }));
  const t = bindOutput(q, build, edits, "");
  const saved = {
    commit: "e".repeat(40),
    tree: "f".repeat(40),
    patch: t.paths
      .map(
        (path) => `diff --git a/${path} b/${path}
new file mode 100644
--- /dev/null
+++ b/${path}
@@ -0,0 +1 @@
+export const value = 1;
`,
      )
      .join(""),
  };
  q.release(t, "premium-1");
  const snapshot = { ...saved, base: t.base, created: true };
  if (mode === "legacy" || mode === "legacy-private")
    save(
      q,
      "export:" + id,
      JSON.stringify({
        task: digest(JSON.stringify(t)),
        patch: digest(saved.patch),
      }),
    );
  else recordExport(q, t, saved.patch, snapshot);
  q.finish(
    t,
    "premium-1",
    "held",
    failure,
    321,
    { owner: "premium-1", at: s.now, windows: [] },
    undefined,
    s.now,
    () => onOutcome(q, t, "held", ""),
  );
  const held = flow(q, t)!;
  s.restart();
  const calls: string[] = [];
  let active = true;
  const live = {
    release: () => "test-release",
    current(
      task: Task,
      own?: { root: string; pr: number | null; branch: string },
    ) {
      calls.push("board");
      assert.deepEqual(task, t);
      assert.equal(own?.root, root);
      assertPlan({ ...task, id: own!.root }, next);
    },
    image() {
      calls.push("image");
      return images;
    },
    inspect(task: Task) {
      calls.push("inspect");
      assert.equal(task.base, snapshot.base);
      return saved;
    },
    async verify(task: Task, patch: string, approved: typeof images) {
      calls.push("verify");
      assert.deepEqual(task, t);
      assert.equal(patch, saved.patch);
      assert.deepEqual(approved, images);
      assert.deepEqual(flow(s.q, t), held);
      assert.equal(s.q.status().find((r) => r.id === id)?.status, "verifying");
      assert.equal(control(s.q, "interrupted:" + id), "inspect");
      assert.deepEqual(JSON.parse(control(s.q, "export:" + id)!), {
        task: digest(JSON.stringify(t)),
        patch: digest(saved.patch),
        commit: saved.commit,
        tree: saved.tree,
      });
      return patch;
    },
  };
  const run = (inspectedCommit?: string) =>
    reverifyReplacement(s.q, id, () => active, inspectedCommit, live);
  return {
    s,
    t,
    id,
    held,
    saved,
    snapshot,
    live,
    calls,
    run,
    pause: () => {
      active = false;
    },
  };
}

test("only a replacement accepts one full inspected commit on the reverify CLI", () => {
  const id = "replace-" + "1".repeat(32);
  const flag = "--inspected-commit";
  const sha = "2".repeat(40);
  assert.equal(reverifyTarget([root]).replacement, false);
  assert.equal(reverifyTarget([id]).inspectedCommit, undefined);
  assert.deepEqual(reverifyTarget([id, flag, sha]), {
    id,
    replacement: true,
    inspectedCommit: sha,
  });
  for (const args of [
    [],
    [root, flag, sha],
    [id, flag],
    [id, flag, sha.slice(1)],
    [id, flag, "g".repeat(40)],
    [id, "--other", sha],
    [id, flag, sha, flag, sha],
  ])
    assert.throws(() => reverifyTarget(args), /Use reverify/);
});

test("recording a replacement requires a fresh snapshot of the bound base and bytes and cannot overwrite it", (ctx) => {
  const { s, t, id, snapshot } = fixture(ctx, "legacy");
  const { q } = s;
  const key = "export:" + id;
  const before = control(q, key);
  for (const invalid of [
    undefined,
    { ...snapshot, created: false },
    { ...snapshot, base: prior.base },
    { ...snapshot, patch: "other" },
    { ...snapshot, commit: "" },
    { ...snapshot, tree: "invalid" },
  ])
    assert.throws(
      () => recordExport(q, t, snapshot.patch, invalid),
      /replacement snapshot/,
    );
  assert.throws(() => recordExport(q, t, snapshot.patch, snapshot), /UNIQUE/);
  assert.equal(control(q, key), before);
});

test("substituting the same tree and patch before the very first reverify leaves the original export on inspection hold", async (ctx) => {
  for (const override of [false, true]) {
    const { s, t, id, held, saved, run, calls } = fixture(ctx);
    const key = "export:" + id;
    const sealed = control(s.q, key)!;
    assert.deepEqual(JSON.parse(sealed), {
      task: digest(JSON.stringify(t)),
      patch: digest(saved.patch),
      commit: saved.commit,
      tree: saved.tree,
    });
    saved.commit = "1".repeat(40);
    await assert.rejects(
      run(override ? saved.commit : undefined),
      /identity changed/,
    );
    s.restart();
    assert.equal(control(s.q, key), sealed);
    assert.equal(control(s.q, "interrupted:" + id), "inspect");
    await assert.rejects(run(), /Inspect the interrupted verification/);
    assert.deepEqual(calls, ["inspect"]);
    assert.deepEqual(flow(s.q, t), held);
    assert.deepEqual(s.q.preview(Date.now()), []);
  }
});

test("legacy exports stay unpinned until the inspected commit, base and patch all match", async (ctx) => {
  const { s, t, id, held, saved, live, run, calls } = fixture(ctx, "legacy");
  const key = "export:" + id;
  const before = control(s.q, key);
  await assert.rejects(run(), /--inspected-commit/);
  assert.deepEqual(calls, []);
  assert.equal(s.q.status().find((r) => r.id === id)?.reason, failure);
  await assert.rejects(run("1".repeat(40)), /Inspected commit/);
  const inspect = live.inspect;
  live.inspect = () => {
    throw Error("Snapshot base mismatch");
  };
  await assert.rejects(run(saved.commit), /base mismatch/);
  live.inspect = () => ({ ...saved, patch: "different" });
  await assert.rejects(run(saved.commit), /sealed export/);
  assert.equal(control(s.q, key), before);
  assert.deepEqual(flow(s.q, t), held);
  assert.deepEqual(calls, ["inspect"]);
  assert.deepEqual(s.q.preview(Date.now()), []);
  live.inspect = inspect;
  assert.equal(await run(saved.commit), true);
  assert.equal(flow(s.q, t)?.stage, "draft");
});

test("a partial identity cannot be treated as an unpinned legacy export", async (ctx) => {
  for (const field of ["commit", "tree"]) {
    const { s, id, run, saved, calls } = fixture(ctx);
    s.q.db
      .prepare("UPDATE controls SET value=json_remove(value,?) WHERE name=?")
      .run("$." + field, "export:" + id);
    await assert.rejects(run(saved.commit), /identity changed/);
    assert.deepEqual(calls, ["inspect"]);
    assert.equal(control(s.q, "interrupted:" + id), "inspect");
  }
});

test("a sealed 20-file replacement rejoins draft and specialist gates exactly once on the original branch and budget", async (ctx) => {
  const { s, t, id, held, saved, run, calls, live } = fixture(ctx);
  const original = live.verify;
  live.verify = async (...args) => {
    await assert.rejects(run());
    assert.equal(enqueue(s.q, next), false);
    return original(...args);
  };
  assert.equal(await run(), true);
  assert.deepEqual(calls, [
    "inspect",
    "image",
    "board",
    "verify",
    "image",
    "board",
    "inspect",
  ]);
  s.restart();
  const f = flow(s.q, t)!;
  assert.deepEqual(
    { ...f },
    {
      ...held,
      stage: "draft",
      updated: f.updated,
      digest: digest(saved.patch),
      feedback: null,
    },
  );
  assert.equal(f.attempt, 2);
  assert.equal(control(s.q, "superseded:" + prior.id), id);
  assert.equal(control(s.q, "human:" + root), "required");
  assert.equal(control(s.q, "interrupted:" + id), undefined);
  assert.equal(s.q.status().find((r) => r.id === id)?.tokens, 321);
  assert.equal(s.q.status().find((r) => r.id === prior.id)?.status, "held");
  const jobs = s.q.preview(Date.now());
  assert.equal(jobs.length, panel(t).length + 1);
  assert.ok(jobs.some((r) => r.task.parent === id));
  for (const role of panel(t))
    assert.ok(
      jobs.some((r) => r.task.specialist === role && r.task.subject === id),
    );
  assert.ok(jobs.every((r) => r.wait === "Waiting for draft or operator"));
  await assert.rejects(run());
  assert.equal(calls.filter((x) => x === "verify").length, 1);
});

test("local and protected replacements still require review and gain no publication approval", async (ctx) => {
  for (const mode of ["local", "private", "legacy-private", "protected"]) {
    const { s, t, saved, run } = fixture(ctx, mode);
    if (mode === "legacy-private")
      await assert.rejects(run(), /--inspected-commit/);
    assert.equal(
      await run(mode === "legacy-private" ? saved.commit : undefined),
      false,
    );
    if (mode !== "protected") assert.ok(control(s.q, "local:" + root));
    assert.equal(flow(s.q, t)?.stage, "review");
    const jobs = s.q.preview(Date.now());
    for (const role of panel(t))
      assert.ok(jobs.some((r) => r.task.specialist === role));
    if (mode === "protected")
      assert.ok(jobs.some((r) => r.task.specialist === "security"));
    assert.equal(
      s.q.db
        .prepare(
          "SELECT 1 FROM controls WHERE name GLOB 'approved:*' OR name GLOB 'safe-ci:*' OR name GLOB 'grant:*'",
        )
        .get(),
      undefined,
    );
  }
});

test("missing provenance, other holds, prior reviews, PRs and competing assignments fail before any verifier", async (ctx) => {
  const { s, id, run, calls, pause } = fixture(ctx);
  for (const sql of [
    "UPDATE jobs SET reason='Worker reported a blocker. See result.md'",
    "UPDATE deliveries SET attempt=1",
    "UPDATE deliveries SET pr=45",
    "UPDATE deliveries SET digest='existing'",
    "DELETE FROM controls WHERE name GLOB 'binding:*'",
    "DELETE FROM controls WHERE name GLOB 'intent:*'",
    "DELETE FROM controls WHERE name GLOB 'replacement-receipt:*'",
    "DELETE FROM controls WHERE name GLOB 'superseded:*'",
    "UPDATE controls SET value=json_set(value,'$.until',1) WHERE name GLOB 'replacement:*'",
    "UPDATE controls SET value=json_set(value,'$.task','changed') WHERE name GLOB 'export:*'",
    "INSERT INTO paused_projects VALUES('tactus')",
    `INSERT INTO controls VALUES('ambiguous:${prior.id}','yes')`,
    `INSERT INTO controls VALUES('single:${id}','yes')`,
    `INSERT INTO controls VALUES('freeze:${root}','yes')`,
    `INSERT INTO controls VALUES('safe-ci:${id}','yes')`,
    `INSERT INTO panel_results VALUES('other','${id}','security','repair','report')`,
    `INSERT INTO revisions(root,job,head) VALUES('${root}','${prior.id}','head')`,
    `INSERT INTO integrations(job,previous,mode) VALUES('${id}','${prior.id}','replay')`,
    `INSERT INTO jobs(id,project,task,priority,status) SELECT 'competing',project,json_set(task,'$.id','competing'),1,'queued' FROM jobs WHERE id='${id}'`,
  ]) {
    // Each refusal starts from a separately persisted failed export.
    const copy = fixture(ctx);
    copy.s.q.db.exec(sql);
    await assert.rejects(copy.run(), sql);
    assert.deepEqual(copy.calls, [], sql);
  }
  pause();
  await assert.rejects(run(), /paused/);
  assert.deepEqual(calls, []);
  assert.equal(s.q.status()[0]?.reason, failure);
});

test("changed inputs, restrictions and failed registration never leak a partial review", async (ctx) => {
  for (const race of [
    "bytes",
    "commit",
    "tree",
    "export",
    "image",
    "board",
    "pause",
    "veto",
    "lineage",
    "approval",
    "branch",
    "review",
    "release",
    "registration",
  ]) {
    const { s, id, t, run, live, saved, pause, calls } = fixture(ctx);
    const { q } = s;
    const original = live.verify;
    live.verify = async (...args) => {
      const patch = await original(...args);
      if (race === "bytes") return patch + "changed";
      if (race === "commit" || race === "tree")
        live.inspect = () => ({ ...saved, [race]: "1".repeat(40) });
      if (race === "export")
        q.db.exec(
          "UPDATE controls SET value=json_remove(value,'$.commit','$.tree') WHERE name GLOB 'export:*'",
        );
      if (race === "image") live.image = () => ({ ...images, id: "changed" });
      if (race === "board")
        live.current = () => {
          throw Error("Competing PR");
        };
      if (race === "pause") pause();
      if (race === "veto") save(q, "veto:" + root, "yes");
      if (race === "lineage") save(q, "superseded:" + prior.id, "other");
      if (race === "approval") save(q, "image:tactus:changed", "different");
      if (race === "branch")
        q.db.exec(
          "UPDATE deliveries SET branch='conductor/abcdef0123456789abcdef01'",
        );
      if (race === "review") save(q, "review-hold:" + id, "veto");
      if (race === "release")
        live.inspect = () => {
          live.release = () => "changed-release";
          return saved;
        };
      if (race === "registration")
        q.db.exec(
          "CREATE TRIGGER deny BEFORE INSERT ON jobs WHEN NEW.id LIKE '%-review' BEGIN SELECT RAISE(ABORT,'review failed'); END",
        );
      return patch;
    };
    await assert.rejects(run(), race);
    assert.equal(flow(q, t)?.stage, "held", race);
    assert.equal(flow(q, t)?.digest, null, race);
    assert.equal(q.status().length, 3, race);
    assert.equal(q.status()[0]?.status, "held", race);
    if (race === "commit" || race === "tree" || race === "export") {
      s.restart();
      assert.equal(control(s.q, "interrupted:" + id), "inspect", race);
      live.verify = original;
      await assert.rejects(run(), /Inspect the interrupted verification/);
      assert.equal(calls.filter((x) => x === "verify").length, 1);
      assert.equal(flow(s.q, t)?.stage, "held");
      assert.deepEqual(s.q.preview(Date.now()), []);
    } else assert.equal(control(q, "interrupted:" + id), undefined, race);
  }
});

test("a legacy pin survives a failed suite and cannot be overridden on retry", async (ctx) => {
  for (const field of ["commit", "tree", "unchanged"]) {
    const { s, id, t, held, live, saved, run, calls } = fixture(ctx, "legacy");
    const original = live.verify;
    live.verify = async (...args) => {
      await original(...args);
      throw Error(failure);
    };
    await assert.rejects(run(saved.commit), /Offline proposal/);
    s.restart();
    const sealed = control(s.q, "export:" + id);
    live.verify = original;
    if (field === "unchanged") {
      await assert.rejects(run("1".repeat(40)), /Inspected commit/);
      assert.equal(await run(), true);
      assert.equal(control(s.q, "export:" + id), sealed);
      continue;
    }
    live.inspect = () => ({ ...saved, [field]: "1".repeat(40) });
    await assert.rejects(run("1".repeat(40)), /identity changed/);
    assert.equal(control(s.q, "export:" + id), sealed);
    assert.equal(control(s.q, "interrupted:" + id), "inspect");
    assert.equal(calls.filter((x) => x === "verify").length, 1);
    assert.deepEqual(flow(s.q, t), held);
    assert.deepEqual(s.q.preview(Date.now()), []);
  }
});

test("bad saved bytes or another suite failure leave the export available only for explicit retry", async (ctx) => {
  const { s, t, held, live, saved, run, calls } = fixture(ctx, "initial");
  assert.equal(held.attempt, 0);
  const sealed = control(s.q, "export:" + t.id);
  live.inspect = () => ({ ...saved, patch: "different" });
  await assert.rejects(run(), /sealed export/);
  assert.equal(control(s.q, "export:" + t.id), sealed);
  assert.deepEqual(calls, []);
  live.inspect = () => saved;
  const original = live.verify;
  live.verify = async () => {
    throw Error(failure);
  };
  await assert.rejects(run(), /Offline proposal/);
  s.restart();
  assert.deepEqual(flow(s.q, t), held);
  assert.deepEqual(s.q.preview(Date.now()), []);
  live.verify = original;
  assert.equal(await run(), true);
  assert.equal(flow(s.q, t)?.attempt, 0);
});

test("an unconfirmed verifier cannot start another guest or resume delivery after restart", async (ctx) => {
  const { s, t, id, held, run, live } = fixture(ctx);
  live.verify = async () => {
    throw new UncertainGuest("Guest cleanup unconfirmed");
  };
  await assert.rejects(run(), UncertainGuest);
  s.restart();
  assert.equal(control(s.q, "interrupted:" + id), "inspect");
  await assert.rejects(run(), /Inspect the interrupted verification/);
  assert.deepEqual(flow(s.q, t), held);
  assert.deepEqual(s.q.preview(Date.now()), []);
});
