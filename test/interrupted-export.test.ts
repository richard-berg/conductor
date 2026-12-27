import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { scenario } from "./scenario.ts";
import { snapshots } from "../src/candidates.ts";
import { control, flow, save } from "../src/delivery.ts";
import {
  interruptedExport,
  rememberBuild,
  recordExport,
  staleBuild,
} from "../src/inflight.ts";
import {
  admitDraft,
  directedReceipt,
  previewDirected,
} from "../src/live-draft.ts";
import { assignment } from "../src/pilot.ts";
import { pilotKey } from "../src/pilot-scope.ts";
import type { Task } from "../src/policy.ts";
import { digest } from "../src/publisher.ts";
import { reconcile, refreshed } from "../src/reconcile.ts";
import { replayPatch } from "../src/replay.ts";

function fixture(ctx: TestContext) {
  const s = scenario(ctx);
  const repo = s.repo();
  const { cwd, git } = repo;
  const base = repo.commit("dashboard");
  const issue = {
    number: 7,
    state: "OPEN",
    title: "Restore dashboard headings",
    body: "Keep headings visible after refresh.",
    author: { login: "richard-berg" },
    editor: null,
    lastEditedAt: null,
    labels: { nodes: [], totalCount: 0 },
    assignees: { totalCount: 0 },
    closedByPullRequestsReferences: { totalCount: 0 },
  };
  const app = { appId: 1, installationId: 2, slug: "publisher" };
  const options = { cleanReplay: true, stopForReview: true };
  const t = assignment(issue, base);
  t.id = admitDraft(s.q, issue, base, app, () => true, {
    ...options,
    preview: previewDirected(issue, base, app, options).preview,
  });
  const receipt = directedReceipt(s.q, t.id)!.receipt;
  s.q.db
    .prepare(
      "UPDATE jobs SET status='running',started=1,lane='premium-1' WHERE id=?",
    )
    .run(t.id);
  rememberBuild(s.q, t);
  s.q.record(t.id, "model");
  mkdirSync(join(cwd, "test"));
  const file = t.create![0]!;
  writeFileSync(join(cwd, file), "// heading regression\n");
  git("add", file);
  const patch = git("diff", "--cached", base, "--", file) + "\n";
  const snapshot = (task: Task) => snapshots(task, false, cwd).inspect();
  function seal(task: Task) {
    snapshots(task, false, cwd).save(patch);
    return {
      ...snapshot(task),
      base: task.base,
      patch,
      created: true as const,
    };
  }
  recordExport(s.q, t, patch, seal(t));
  s.restart();
  s.q.recover(s.now);
  const load = (task: Task, hash: string) => {
    const bytes = snapshot(task).patch;
    assert.equal(digest(bytes), hash);
    return bytes;
  };
  const recover = () => {
    interruptedExport(s.q, load);
    assert.equal(control(s.q, "interrupted:" + t.id), "reserved");
    assert.equal(flow(s.q, t)?.stage, "refresh");
    s.restart();
  };
  const verified: string[] = [];
  const run = (change: "none" | "bytes" | "reserve" | "finish" = "none") =>
    reconcile(s.q, () => true, {
      trustedTip: () => base,
      assertBoardCurrent: () => assert.fail("Unexpected board assignment"),
      assertCurrent: () => {},
      readTree: (_, sha) => git("ls-tree", "-r", "-z", sha),
      readInstallation: () => "same",
      inspect: () => assert.fail("Unexpected PR inspection"),
      github: () => assert.fail("Unexpected GitHub transport"),
      sealedPatch: load,
      snapshot,
      prepare: () => "eligible",
      replayPatch(previous, next, bytes) {
        const result = replayPatch(previous, next, bytes, cwd);
        if (change === "reserve") save(s.q, "ambiguous:" + t.id, "unknown");
        return change === "bytes"
          ? { ...result, patch: bytes + "changed" }
          : result;
      },
      async verify(next, _materialize, record) {
        verified.push(next.id);
        record(patch, seal(next));
        if (change === "finish") save(s.q, "veto:" + t.id, "operator");
        return patch;
      },
    });
  return { s, t, patch, base, receipt, recover, run, verified };
}

test("interrupted directed export on unchanged main reserves one fresh replay and one draft outcome across restarts", async (ctx) => {
  const { s, t, patch, base, receipt, recover, run, verified } = fixture(ctx);
  recover();
  assert.throws(() => refreshed(t, base), /invalid base/);
  await run();
  s.restart();
  await run();
  const next = refreshed(t, base, true);
  assert.deepEqual(verified, [next.id]);
  const q = s.q;
  const f = flow(q, next)!;
  assert.equal(f.stage, "draft");
  assert.equal(f.root, t.id);
  assert.equal(f.attempt, 0);
  assert.equal(f.digest, digest(patch));
  assert.equal(f.pr, null);
  assert.equal(directedReceipt(q, t.id)?.receipt, receipt);
  assert.equal(
    control(q, "pilot-parent:" + next.id),
    JSON.stringify([t.id, base, base]),
  );
  assert.equal(
    q.db
      .prepare(
        "SELECT count(*) n FROM integrations WHERE job=? AND previous=? AND digest=? AND mode='replay'",
      )
      .get(next.id, t.id, digest(patch))?.n,
    1,
  );
  assert.equal(
    q.db
      .prepare(
        "SELECT count(*) n FROM jobs WHERE json_extract(task,'$.kind')='build'",
      )
      .get()?.n,
    2,
  );
  assert.equal(
    q.db.prepare("SELECT count(*) n FROM history WHERE phase='model'").get()?.n,
    1,
  );
  assert.equal(
    q.db.prepare("SELECT tries FROM refresh_budget WHERE root=?").get(t.id)
      ?.tries,
    1,
  );
  assert.equal(
    q.db
      .prepare(
        "SELECT count(*) n FROM controls WHERE name LIKE 'directed-draft:%'",
      )
      .get()?.n,
    1,
  );
  assert.deepEqual(s.effects, []);
});

test("ordinary stale delivery and a marker alone cannot repeat a directed base", async (ctx) => {
  const { s, t, patch, run, verified } = fixture(ctx);
  assert.ok(staleBuild(s.q, t, patch));
  save(s.q, "interrupted:" + t.id, "reserved");
  s.restart();
  await run();
  assert.equal(flow(s.q, t)?.stage, "held");
  assert.deepEqual(verified, []);
  assert.equal(
    s.q.db.prepare("SELECT count(*) n FROM integrations").get()?.n,
    0,
  );
});

test("changed interruption evidence, authority, replay bytes or reservation cannot produce a draft", async (ctx) => {
  for (const change of [
    "intent",
    "grant",
    "identity",
    "bytes",
    "reserve",
    "finish",
  ] as const) {
    const { s, t, recover, run, verified } = fixture(ctx);
    recover();
    const q = s.q;
    if (change === "intent")
      q.db.prepare("DELETE FROM controls WHERE name=?").run("intent:" + t.id);
    if (change === "grant") {
      const key = pilotKey(7, t);
      save(
        q,
        key,
        JSON.stringify({ ...JSON.parse(control(q, key)!), cleanReplay: false }),
      );
    }
    if (change === "identity") {
      const key = "export:" + t.id;
      save(
        q,
        key,
        JSON.stringify({
          ...JSON.parse(control(q, key)!),
          commit: "f".repeat(40),
        }),
      );
    }
    await run(
      change === "bytes" || change === "reserve" || change === "finish"
        ? change
        : "none",
    );
    s.restart();
    await run();
    assert.equal(verified.length, change === "finish" ? 1 : 0, change);
    assert.equal(
      s.q.db.prepare("SELECT stage FROM deliveries WHERE root=?").get(t.id)
        ?.stage,
      "held",
      change,
    );
    assert.equal(
      s.q.db
        .prepare(
          "SELECT count(*) n FROM controls WHERE name LIKE 'directed-draft:%'",
        )
        .get()?.n,
      0,
      change,
    );
    assert.deepEqual(s.effects, []);
  }
});
