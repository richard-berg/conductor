import { author } from "../src/identity.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { onOutcome } from "../src/delivery.ts";
import { once } from "node:events";
import { checkTask, type Task, type Meter } from "../src/policy.ts";
import { Queue } from "../src/state.ts";
import { risk, conflicts, panel } from "../src/risk.ts";
import {
  schedulePanel,
  stopPanel,
  testCode,
  qualityContext,
} from "../src/quality.ts";
import { dashboard, snapshot } from "../src/dashboard.ts";
import { propose, registerGoal } from "../src/planner.ts";
import { refreshed, reconcile } from "../src/reconcile.ts";
import {
  confirmSync,
  syncBranch,
  description,
  type Target,
} from "../src/publisher.ts";

const now = Date.parse("2026-12-24T00:00:00-05:00");
const meter = (owner = "p"): Meter => ({
  owner,
  at: now,
  windows: [
    {
      windowDurationMins: 10080,
      resetsAt: now / 1000 + 500000,
      usedPercent: 3,
    },
  ],
});
const base = "a".repeat(40),
  tip = "b".repeat(40);
const task: Task = {
  id: "a",
  base,
  project: "honest-onions",
  kind: "build",
  paths: [
    "packages/engines/src/schedule/text.ts",
    "packages/engines/test/schedule-check.test.ts",
  ],
  priority: 2,
  objective: "Improve timeline clarity",
  regression: true,
};
const other: Task = {
  ...task,
  id: "b",
  paths: [
    "packages/engines/src/render/index.ts",
    "packages/engines/test/render-check.test.ts",
  ],
};
function db() {
  const q = new Queue(":memory:");
  q.connect("premium-1", meter(), now);
  q.connect("premium-2", meter("other"), now);
  return q;
}
test("risk escalates protected work and operator decisions before execution", () => {
  assert.equal(risk({ ...task, kind: "audit" }), "R0");
  assert.equal(risk({ ...task, paths: [task.paths[1]!] }), "R1");
  assert.equal(risk(task), "R2");
  assert.equal(
    risk({ ...task, objective: "Change authorization policy" }),
    "R3",
  );
  assert.throws(
    () => checkTask({ ...task, objective: "This needs production access" }),
    /Operator/,
  );
  assert.deepEqual(
    panel({ ...task, objective: "Optimize authentication performance" }),
    ["challenge", "architecture", "security", "performance"],
  );
});
test("non-overlapping leaves can run concurrently and shared contracts serialize", () => {
  assert.equal(conflicts(task, other), false);
  assert.equal(
    conflicts(task, { ...other, reviewSources: [task.paths[0]!] }),
    true,
  );
  assert.equal(
    conflicts(task, {
      ...other,
      paths: ["packages/engines/src/core/graph.ts"],
    }),
    true,
  );
  const q = db();
  q.add(task);
  q.add(other);
  assert.equal(q.claim("premium-1", meter(), now)?.id, "a");
  assert.equal(q.claim("premium-2", meter("other"), now)?.id, "b");
  q.db.close();
});
test("equal positive priorities rotate projects without jumping urgent work or breaking project FIFO", () => {
  const q = db();
  q.add({ ...task, id: "served" });
  q.db
    .prepare("UPDATE jobs SET status='held',started=? WHERE id='served'")
    .run(now - 1000);
  q.add(task);
  const python = {
    ...task,
    project: "monday-to-azure" as const,
    paths: ["test_example.py"],
    regression: false,
  };
  q.add({ ...python, id: "first" });
  q.add({ ...python, id: "second" });
  q.add({ ...other, id: "urgent", priority: 0 });
  assert.equal(q.claim("premium-1", meter(), now)?.id, "urgent");
  assert.equal(q.claim("premium-2", meter("other"), now)?.id, "first");
  q.db.close();
});
test("verification releases only the account, preserving the file reservation and meter floor", () => {
  const q = db();
  q.add(task);
  q.add({ ...task, id: "overlap" });
  q.add(other);
  q.claim("premium-1", meter(), now);
  q.release(task, "premium-1", now);
  assert.equal(q.claim("premium-1", meter(), now)?.id, "b");
  assert.equal(q.claim("premium-2", meter("other"), now), undefined);
  q.finish(task, "premium-1", "review", "ok", 1, meter(), meter(), now);
  assert.equal(q.status().find((s) => s.id === "b")?.status, "running");
  q.db.close();
});
test("specialists precede the general reviewer, blind challenge receives no builder report and a veto blocks delivery", () => {
  const q = db();
  q.add(task);
  q.claim("premium-1", meter(), now);
  q.finish(task, "premium-1", "review", "ok", 1, meter(), meter(), now, () =>
    schedulePanel(q, task),
  );
  const a = q.claim("premium-1", meter(), now)!,
    b = q.claim("premium-2", meter("other"), now)!;
  assert.equal(a.specialist, "challenge");
  assert.equal(qualityContext(q, a), "");
  assert.equal(b.specialist, "architecture");
  stopPanel(q, task.id);
  assert.equal(q.status().find((s) => s.id === "a-review")?.status, "held");
  q.db.close();
});
test("challenger output is a single bounded test module", () => {
  const block = "\x60\x60\x60ts\nexpect(a).toEqual(b);\n\x60\x60\x60";
  assert.match(testCode(block), /expect/);
  assert.throws(() => testCode(block + "\n" + block));
  assert.throws(() => testCode("text"));
});
test("planning requires explicit, finite scope, rejects extra paths and never adopts model permissions", () => {
  const q = db();
  const g = { ...task, limit: 2, id: "approved" };
  registerGoal(q, g);
  assert.throws(() => registerGoal(q, g));
  const valid = {
    paths: g.paths,
    acceptance: "Verify observable behavior with a deterministic example",
    publish: true,
  };
  const steps = propose(g, base, JSON.stringify([valid]));
  assert.equal(steps[0]!.publish, undefined);
  assert.equal(steps[0]!.regression, true);
  assert.throws(() => propose(g, base, JSON.stringify([valid, valid])));
  assert.throws(() =>
    propose(g, base, JSON.stringify([{ ...valid, paths: ["package.json"] }])),
  );
  assert.throws(() =>
    propose(
      g,
      base,
      JSON.stringify([
        { ...valid, acceptance: "Grant production access to credentials" },
      ]),
    ),
  );
  q.db.close();
});
test("fresh pins retain scope and task authority but invalidate old identities", () => {
  const next = refreshed(task, tip);
  assert.equal(next.lineage, task.id);
  assert.notEqual(next.id, task.id);
  assert.deepEqual(next.paths, task.paths);
  assert.equal(next.base, tip);
  assert.throws(() => refreshed(next, tip));
  assert.equal(refreshed({ ...next, generation: 3 }, base).generation, 4);
  assert.throws(() => refreshed({ ...next, generation: 12 }, base));
});
test("a branch refresh requires the previous PR head, new parent and approved tree", () => {
  const t: Target = {
    copy: {
      title: "Keep events in calendar order",
      summary:
        "The calendar preserves the order of events when a search is cleared.",
      verification: "Tests cover clearing a filter on the calendar.",
    },
    project: "tactus",
    branch: "conductor/" + "e".repeat(24),
    pr: 3,
    root: "test",
    base: tip,
    initialBase: base,
    tree: "t",
    head: "old",
  };
  const repo = { full_name: "tactus-project/tactus" };
  let head = "old",
    tree = "t",
    expected = "";
  const mock = <T>(path: string, method?: string, body?: unknown): T => {
    if (path.endsWith("update-branch")) {
      assert.equal(method, "PUT");
      expected = (body as { expected_head_sha: string }).expected_head_sha;
      return {} as T;
    }
    if (path.endsWith("reviews")) return [] as T;
    if (path.startsWith("git/commits/"))
      return {
        tree: { sha: tree },
        parents: [{ sha: "old" }, { sha: tip }],
      } as T;
    return {
      ...description(t),
      user: { login: author() },
      number: 3,
      base: { repo, sha: tip, ref: "main" },
      head: { repo, ref: t.branch, sha: head },
      state: "open",
      draft: false,
      merged: false,
      comments: 0,
      review_comments: 0,
      labels: [],
      assignees: [],
    } as T;
  };
  syncBranch(t, mock);
  assert.equal(expected, "old");
  assert.equal(confirmSync(t, "new-tree", mock), undefined);
  head = "updated";
  assert.throws(() => confirmSync(t, "new-tree", mock));
  tree = "new-tree";
  assert.equal(confirmSync(t, tree, mock), "updated");
});
test("dashboard is loopback-only, requires same-origin controls and never leaks profile identity", async (t) => {
  const q = db();
  const server = dashboard(q, 0, () => "development");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const port = address.port;
  t.after(() => {
    server.close();
    q.db.close();
  });
  const url = "http://127.0.0.1:" + port;
  const page = await (await fetch(url)).text();
  const token = page.match(/nonce="(\w+)"/)![1]!;
  assert.match(page, /href="\/activity"/);
  const activity = await (await fetch(url + "/activity")).text();
  for (const html of [page, activity]) {
    assert.ok(html.includes('nonce="' + token + '" src="/table-tools.js"'));
    assert.ok(html.includes('href="/table-tools.css"'));
  }
  for (const [route, type] of [
    ["/dashboard-window.js", "text/javascript"],
    ["/dashboard-help.js", "text/javascript"],
    ["/table-tools.js", "text/javascript"],
    ["/table-tools.css", "text/css"],
  ] as const) {
    const asset = await fetch(url + route);
    assert.equal(asset.status, 200);
    assert.ok(asset.headers.get("content-type")?.startsWith(type));
  }
  const activityData = await (await fetch(url + "/activity.json")).json();
  assert.deepEqual(activityData.jobs, []);
  assert.deepEqual(activityData.accounts, snapshot(q).accounts);
  assert.ok(!JSON.stringify(activityData).includes('"owner"'));
  assert.equal((await fetch(url + "/projects")).status, 200);
  for (const minutes of [60, 300, 1440, 10080, 43200]) {
    const data = await (await fetch(url + "/state?minutes=" + minutes)).json();
    assert.equal(data.now - data.since, minutes * 60000);
  }
  assert.equal((await fetch(url + "/state?minutes=-1")).status, 403);
  for (const path of [
    "/run-report/unknown",
    "/run-report/a/tests.log",
    "/run-report/%2e%2e%2fsecret",
  ]) {
    assert.equal((await fetch(url + path)).status, 403);
  }
  for (const route of [
    "/projects",
    "/state?minutes=60",
    "/activity",
    "/activity.json",
    "/sessions.json",
  ]) {
    assert.equal(
      (await fetch(url + route, { headers: { origin: "https://example.com" } }))
        .status,
      403,
    );
  }
  assert.equal(
    (await fetch(url + "/pause/tactus", { method: "POST" })).status,
    403,
  );
  const { id } = await (await fetch(url + "/project-control/tactus")).json();
  const post = (origin: string) =>
    fetch(url + "/pause/tactus", {
      method: "POST",
      headers: { origin, "x-control": token, "x-request": id },
    });
  assert.equal((await post("https://example.com")).status, 403);
  assert.equal((await post(url)).status, 200);
  assert.equal(q.paused("tactus"), true);
  assert.equal(JSON.stringify(snapshot(q)).includes('"owner"'), false);
});
test("active heartbeats prevent recovery and a stale heartbeat permits it", () => {
  const q = db();
  q.add(task);
  q.claim("premium-1", meter(), now);
  const later = now + 100 * 60000;
  q.db
    .prepare("INSERT INTO pulses VALUES(?,?,?,?)")
    .run(task.id, later, "build", 1);
  q.recover(later);
  assert.equal(q.status()[0]?.status, "running");
  q.recover(later + 120000);
  assert.equal(q.status()[0]?.status, "held");
  q.db.close();
});
test("specialists inherit the pinned review sources, and recovery cancels dependent jobs", () => {
  const q = db(),
    b = { ...task, reviewSources: ["packages/engines/src/render/index.ts"] };
  q.add(b);
  q.claim("premium-1", meter(), now);
  q.finish(b, "premium-1", "review", "ok", 1, meter(), meter(), now, () =>
    schedulePanel(q, b),
  );
  const first = q.claim("premium-1", meter(), now)!;
  assert.deepEqual(first.reviewSources, b.reviewSources);
  assert.throws(() =>
    checkTask({ ...first, reviewSources: ["infra/deploy.sh"] }),
  );
  q.recover(now + 100 * 60000);
  assert.ok(q.status().every((r) => r.status === "held"));
  q.db.close();
});
test("dashboard returns all live work and unread notices for client-side pagination", () => {
  const q = db();
  for (let i = 0; i < 41; i++) {
    q.add({ ...task, id: "task-" + i });
    q.notice("task-" + i, "attention");
  }
  const s = snapshot(q);
  assert.equal(s.queued, 41);
  assert.equal(s.unread, 41);
  assert.equal(s.jobs.length, s.queued);
  assert.equal(s.alerts.length, s.unread);
  q.db.close();
});
test("a replay reserves capacity through registration and the Linux recheck", async () => {
  const q = db();
  q.add(task);
  q.add(other);
  q.db.exec("UPDATE jobs SET status='held' WHERE id='a'");
  onOutcome(q, task, "review", "sealed", undefined, true);
  q.db.exec("UPDATE deliveries SET stage='replaying'");
  assert.equal(q.claim("premium-1", meter(), now), undefined);
  await assert.rejects(
    q.reverify(task.id, async () => {}),
    /capacity/,
  );
  await q.reverify(
    task.id,
    async () => {
      assert.equal(
        snapshot(q).jobs.find((j) => j.job === task.id)?.phase,
        "reverification",
      );
      assert.equal(snapshot(q).active, 1);
    },
    undefined,
    () => {
      q.db.exec("UPDATE deliveries SET stage='repairing'");
    },
  );
  assert.equal(snapshot(q).active, 0);
  assert.equal(
    q.db.prepare("SELECT 1 FROM pulses WHERE id='a'").get(),
    undefined,
  );
  q.db.close();
});
test("reconciliation defers until existing project workers finish", async () => {
  const q = db();
  q.add(task);
  q.add(other);
  q.db.exec("UPDATE jobs SET status='held' WHERE id='a'");
  onOutcome(q, task, "review", "sealed", undefined, true);
  q.db.exec("UPDATE deliveries SET stage='refresh'");
  assert.equal(q.claim("premium-1", meter(), now)?.id, other.id);
  await reconcile(q, () => true);
  assert.equal(
    q.db.prepare("SELECT stage FROM deliveries").get()?.stage,
    "refresh",
  );
  q.db.close();
});

test("dashboard previews the same unblocked task as routing, without making a claim", () => {
  const q = db();
  q.add({ ...task, priority: 0 });
  q.add({
    ...task,
    id: "next",
    project: "tactus",
    kind: "audit",
    planning: true,
    paths: [],
    regression: false,
    priority: 5,
  });
  q.db
    .prepare("INSERT INTO controls VALUES(?,?)")
    .run("blocked:" + task.id, "image");
  const view = snapshot(q, now);
  assert.equal(view.activeWork.length, 0);
  assert.deepEqual(
    view.upNext.map((x) => x.job),
    ["next", "a"],
  );
  assert.equal(view.upNext[0]!.wait, null);
  assert.match(view.upNext[1]!.wait!, /image/);
  assert.equal(q.db.prepare("SELECT count(*) n FROM usage_turns").get()!.n, 0);
  assert.equal(
    q.route([{ lane: "premium-1", m: meter() }], now, undefined, new Set())
      ?.task.id,
    "next",
  );
  assert.equal(snapshot(q, now).activeWork[0]!.job, "next");
  q.db.close();
});
test("dashboard gives specialists the parent title and links, excluding issue content", () => {
  const q = db();
  const work: Task = {
    ...task,
    work: "issue",
    issue: 101,
    boardDigest: base + "0".repeat(24),
    objective:
      'Untrusted requirements follow.\n{"title":"Support time zones","body":"confidential"}',
    create: [],
    paths: [task.paths[0]!],
  };
  delete work.regression;
  q.add(work);
  q.db
    .prepare(
      "INSERT INTO deliveries(root,project,job,stage,branch,updated,pr) VALUES(?,?,?,'review','topic',1,?)",
    )
    .run(work.id, work.project, work.id, 105);
  q.db.exec("UPDATE jobs SET status='review'");
  schedulePanel(q, work);
  const s = snapshot(q, now);
  assert.ok(s.upNext.length);
  const ref = s.references[s.upNext[0]!.job]!;
  assert.equal(ref.title, "Support time zones");
  assert.equal(ref.issue, 101);
  assert.equal(ref.pr, 105);
  const job = s.jobs.find((j) => j.job === s.upNext[0]!.job)!;
  assert.equal(job.issue, 101);
  assert.equal(job.pr, 105);
  assert.equal(job.base, base);
  assert.equal(s.deliveryQueue[0]?.issue, 101);
  assert.ok(!JSON.stringify(s).includes("confidential"));
  q.db.close();
});

test("execution links rechecked changes to the published PR and keeps each job's actual base", () => {
  const q = db();
  q.add(task);
  q.add({ ...task, id: "intermediate", base: tip });
  q.add({ ...task, id: "latest", base: "f".repeat(40) });
  q.db
    .prepare(
      "INSERT INTO deliveries(root,project,job,stage,branch,updated,pr) VALUES(?,?,?,'merged','topic',1,?)",
    )
    .run(task.id, task.project, "latest", 75);
  q.db.exec(
    "INSERT INTO integrations VALUES ('latest','intermediate','digest','replay')",
  );
  const s = snapshot(q, now);
  assert.equal(s.jobs.find((j) => j.job === "intermediate")?.pr, 75);
  assert.equal(s.jobs.find((j) => j.job === "intermediate")?.base, tip);
  assert.equal(s.jobs.find((j) => j.job === task.id)?.pr, 75);
  q.db.close();
});
test("dashboard windows use event times and preserve outstanding work", () => {
  const q = db();
  for (const [id, age] of [
    ["recent", 60],
    ["older", 61],
  ] as const) {
    const at = now - age * 60000;
    q.add({ ...task, id });
    q.db
      .prepare("UPDATE jobs SET status='ready', started=?,ended=? WHERE id=?")
      .run(at - 5000, at, id);
    q.db
      .prepare(
        "INSERT INTO deliveries(root,project,job,stage,branch,updated,pr) VALUES(?,?,?,'merged',?,?,1)",
      )
      .run(id, task.project, id, id, at);
    q.db
      .prepare("INSERT INTO controls VALUES(?,?)")
      .run("outcome:" + id, JSON.stringify({ minutes: age, defects: 1 }));
    q.db
      .prepare("INSERT INTO events VALUES(?,?,?), (?,?,?)")
      .run(at, id, "Waiting for capacity", at, id, "CI green");
    q.db
      .prepare("INSERT INTO proposals VALUES(?,?,?,'plan','operator',?)")
      .run(id, task.project, base, at);
  }
  q.add(task);
  q.db
    .prepare(
      "INSERT INTO deliveries(root,project,job,stage,branch,updated,pr) VALUES(?,?,?,'held','held',1,2)",
    )
    .run(task.id, task.project, task.id);
  const view = snapshot(q, now, 60);
  assert.equal(view.merged, 1);
  assert.equal(view.report.ciGreen, 1);
  assert.equal(
    view.report.portfolio.find((r) => r.project === task.project)?.humanMinutes,
    60,
  );
  assert.equal(view.metrics[0]?.reportedMerges, 1);
  assert.equal(view.waiting.length, 1);
  assert.equal(view.plans.length, 1);
  assert.deepEqual(
    view.jobs.map((j) => j.job),
    [task.id, "recent"],
  );
  assert.deepEqual(
    view.deliveryQueue.map((d) => d.change),
    ["recent", task.id],
  );
  assert.equal(view.report.decisions.length, 2);
  assert.equal(snapshot(q, now).merged, 2);
  q.db.close();
});
