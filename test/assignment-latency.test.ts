import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  Worker,
  isMainThread,
  parentPort,
  workerData,
} from "node:worker_threads";
import { assignmentClient } from "../src/assignment-cli.ts";
import {
  assignmentPreview,
  lookupAssignment,
  submitAssignment,
  type Intent,
} from "../src/assignment-control.ts";
import { trackSupervisorPause } from "../src/assignment-preflight.ts";
import { assignmentBlocked } from "../src/assignment-gates.ts";
import { simulationDashboard } from "./simulation-dashboard.ts";
import { control, flow, save } from "../src/delivery.ts";
import type { Task } from "../src/policy.ts";
import { digest } from "../src/publisher.ts";
import { Queue } from "../src/state.ts";
import { scenario } from "./scenario.ts";

const release = "latency-fixture";
const context = () => ({ release, paused: false, delivery: true });
const base = "a".repeat(40),
  tree = "b".repeat(40),
  commit = "c".repeat(40),
  head = "d".repeat(40);
const patch = "synthetic candidate";
const observation = () => ({ tip: base, snapshot: { patch, tree, commit } });
const task = (issue: number): Task => ({
  id: "board-tactus-" + issue,
  project: "tactus",
  kind: "build",
  priority: 1,
  issue,
  work: "issue",
  objective: "Repair headings",
  boardDigest: "b".repeat(64),
  paths: [],
  base,
});
const build = task(71);
function managed(q: Queue) {
  const bound = {
    ...build,
    paths: ["src/header.ts", "test/header.test.ts"],
    create: [],
  };
  q.add(bound);
  q.recordLocal(bound, "tested");
  q.db.exec("UPDATE jobs SET status='ready'");
  q.db
    .prepare(
      "INSERT INTO deliveries(root,project,job,branch,stage,pr,head,tree,digest,updated) VALUES(?,?,?,'topic','held',22,?,?,?,1)",
    )
    .run(build.id, build.project, build.id, head, tree, digest(patch));
  q.db
    .prepare("INSERT INTO revisions VALUES(?,?,?,?,?,?,?)")
    .run(build.id, build.id, head, base, tree, 22, 1);
  save(q, "draft:" + build.id, "yes");
}
function act(q: Queue, action: Intent["action"]) {
  const view = assignmentPreview(q, build.id, context()).choices[0]!;
  assert.ok(view.options.some((o) => o.action === action));
  return submitAssignment(
    q,
    build.id,
    {
      root: build.id,
      selection: view.selection,
      action,
      feedback: action === "changes" ? "Fix the heading" : "",
      stop: false,
    },
    randomUUID(),
    "cli",
    context,
  );
}

const { dashboard, processAssignments } = await simulationDashboard();
async function open(q: Queue, current = context) {
  const unexpected = (): never => {
    throw Error("Unexpected live verification");
  };
  const server = dashboard(q, 0, () => release, {
    context: current,
    inspect: unexpected,
    validate: unexpected,
    verify: unexpected,
  });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const origin = "http://127.0.0.1:" + address.port;
  const page = await (await fetch(origin + "/assignments")).text();
  const nonce = /nonce="([a-f0-9]{48})"/.exec(page)![1]!;
  const headers = { origin, "x-control": nonce, "x-protocol": "1" };
  const send: typeof fetch = (url, init) => {
    const h = new Headers(init?.headers);
    if (h.has("origin")) h.set("origin", origin);
    return fetch(origin + new URL(String(url)).pathname, {
      ...init,
      headers: h,
    });
  };
  const get = async (path: string) => {
    const response = await fetch(origin + path, {
      headers,
      signal: AbortSignal.timeout(2000),
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  const path = (root: string) => "/api/v1/assignments/" + root;
  const preview = async (root: string) => (await get(path(root))).choices[0];
  const post = async (
    root: string,
    action: Intent["action"],
    samples: number[],
    commits: number[],
  ) => {
    const v = await preview(root);
    assert.ok(v.options.some((o: { action: string }) => o.action === action));
    const key = randomUUID();
    const body = JSON.stringify({
      root,
      selection: v.selection,
      action,
      feedback: action === "changes" ? "Fix the heading" : "",
      stop: false,
    });
    const started = performance.now();
    const response = await fetch(origin + path(root), {
      method: "POST",
      body,
      headers: {
        ...headers,
        "content-type": "application/json",
        "x-source": "dashboard",
        "x-request": key,
      },
      signal: AbortSignal.timeout(2000),
    });
    const receipt = await response.json();
    samples.push(performance.now() - started);
    assert.equal(response.status, action === "changes" ? 202 : 200);
    const timing = /^receipt;dur=(\d+\.\d+)$/.exec(
      response.headers.get("server-timing") ?? "",
    );
    assert.ok(timing);
    commits.push(Number(timing[1]));
    assert.equal(receipt.action, action);
    assert.equal(receipt.release, release);
    assert.equal(receipt.root, root);
    assert.equal(receipt.selection, v.selection);
    assert.equal(
      (await get("/api/v1/assignment-receipts/" + key)).id,
      receipt.id,
    );
    return receipt;
  };
  return {
    origin,
    headers,
    send,
    get,
    preview,
    post,
    close: async () => {
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
    },
  };
}
function distribution(values: number[]) {
  const sorted = values.toSorted((a, b) => a - b);
  assert.ok(sorted.length);
  const percentile = (p: number) => sorted[Math.ceil(sorted.length * p) - 1]!;
  return {
    n: sorted.length,
    p95: percentile(0.95),
    p99: percentile(0.99),
    max: sorted.at(-1)!,
  };
}

if (!isMainThread && workerData?.kind === "assignment-latency-fixture") {
  // Stand in for the existing integration child on the disposable queue only.
  const q = new Queue(join(workerData.root, "queue.sqlite"));
  const flags = new Int32Array(workerData.flags);
  try {
    processAssignments(
      q,
      () => ({ ...context(), paused: !!Atomics.load(flags, 1) }),
      () => {
        assert.equal(q.db.isTransaction, false);
        parentPort!.postMessage("reading");
        Atomics.wait(flags, 0, 0, 180000);
        return observation();
      },
    );
    assert.equal(Atomics.load(flags, 0), 1);
  } finally {
    q.db.close();
  }
} else {
  test(
    "dashboard and CLI acknowledge while integration and verification are blocked",
    { timeout: 200000 },
    async (t) => {
      const s = scenario(t),
        { q } = s;
      managed(q);
      const full = process.env.CONDUCTOR_ASSIGNMENT_QUALIFY === "1";
      const flags = new Int32Array(new SharedArrayBuffer(8));
      const current = () => ({
        ...context(),
        paused: !!Atomics.load(flags, 1),
      });
      const api = await open(q, current);
      const web: number[] = [],
        commits: number[] = [],
        cli: number[] = [],
        state: number[] = [],
        correction: number[] = [];
      let worker: Worker | undefined;
      let done: Promise<unknown[]> | undefined;
      let verification: Promise<void> | undefined;
      let unblock!: () => void;
      const blocked = new Promise<void>((resolve) => {
        unblock = resolve;
      });
      try {
        const r = await api.post(build.id, "changes", correction, commits);
        assert.equal(r.state, "recorded");
        assert.equal(flow(q, build)?.stage, "held");
        let inline = 0;
        processAssignments(q, current, () => {
          inline++;
          return observation();
        });
        assert.equal(inline, 0);
        assert.equal(lookupAssignment(q, r.id)?.state, "recorded");
        worker = new Worker(new URL(import.meta.url), {
          workerData: {
            kind: "assignment-latency-fixture",
            root: s.root,
            flags: flags.buffer,
          },
        });
        done = once(worker, "exit");
        const [message] = await Promise.race([once(worker, "message"), done]);
        assert.equal(message, "reading");
        // A successful reverification creates a review. Supply the resolved
        // build scope required by the product review contract.
        const suite = {
            ...task(72),
            paths: ["src/suite.ts", "test/suite.test.ts"],
            create: [],
          },
          agent = task(73),
          browser = task(74);
        q.add(suite);
        q.db.prepare("UPDATE jobs SET status='held' WHERE id=?").run(suite.id);
        let checking = false;
        verification = q.reverify(suite.id, async () => {
          checking = true;
          await blocked;
          checking = false;
        });
        await delay(0);
        assert.ok(checking);
        q.add(agent);
        q.add(browser);
        q.db
          .prepare(
            "UPDATE jobs SET status='running',started=?,lane='premium-1' WHERE id=?",
          )
          .run(Date.now(), agent.id);
        Atomics.store(flags, 1, 1);
        const started = performance.now();
        if (full)
          console.log(
            "Disposable paused dashboard for foreground measurements",
            api.origin + "/assignments#" + browser.id,
          );
        const count = full ? 100 : 4;
        for (let i = 0; i < count; i++) {
          for (const action of ["pause", "resume"] as const) {
            const receipt = await api.post(build.id, action, web, commits);
            assert.equal(receipt.state, "applied");
            assert.equal(
              lookupAssignment(q, r.id)?.state,
              action === "pause" ? "paused" : "recorded",
            );
            const lines: string[] = [];
            let submitted = 0;
            const code = await assignmentClient(
              [agent.id],
              async () => "1",
              async (url, init) => {
                if (init?.method === "POST") submitted = performance.now();
                return api.send(url, init);
              },
              (line) => lines.push(line),
            );
            assert.ok(submitted);
            cli.push(performance.now() - submitted);
            assert.equal(code, 0);
            const reply = JSON.parse(lines.at(-1)!);
            assert.equal(reply.action, action);
            assert.equal(lookupAssignment(q, reply.id)?.state, "applied");
          }
          const before = performance.now();
          const view = await api.get("/state?minutes=60");
          state.push(performance.now() - before);
          assert.equal(view.paused, true);
          assert.ok(
            view.activeWork.some((j: { job: string }) => j.job === suite.id),
          );
          assert.ok(
            view.activeWork.some((j: { job: string }) => j.job === agent.id),
          );
          assert.ok(checking);
          assert.equal(Atomics.load(flags, 0), 0);
          if (full)
            await delay(
              Math.max(
                0,
                started + (127000 * (i + 1)) / count - performance.now(),
              ),
            );
        }
        if (full) {
          while (performance.now() - started < 127000) await delay(2);
        }
        await api.post(suite.id, "pause", web, commits);
        await api.post(suite.id, "resume", web, commits);
        await api.post(build.id, "cancel", web, commits);
        await api.post(agent.id, "cancel", web, commits);
        assert.equal(lookupAssignment(q, r.id)?.state, "cancelled");
        assert.ok(assignmentBlocked(q, build.id));
        assert.ok(assignmentBlocked(q, agent.id));
        assert.ok(checking);
        assert.equal(Atomics.load(flags, 0), 0);
        assert.equal(flow(q, build)?.attempt, 0);
        const metrics = {
          receiptTransaction: distribution(commits),
          correctionHttp: distribution(correction),
          dashboardHttp: distribution(web),
          cli: distribution(cli),
          dashboardState: distribution(state),
        };
        t.diagnostic(
          JSON.stringify({
            milliseconds: metrics,
            blockedMs: performance.now() - started,
          }),
        );
        assert.ok(metrics.dashboardHttp.p95 <= 500);
        assert.ok(metrics.cli.p95 <= 1000);
        for (const result of Object.values(metrics))
          assert.ok(result.p99 < 2000);
      } finally {
        Atomics.store(flags, 0, 1);
        Atomics.notify(flags, 0);
        unblock();
        try {
          const [exit, checked] = await Promise.allSettled([
            done,
            verification,
          ]);
          if (checked.status === "rejected") throw checked.reason;
          if (exit.status === "rejected") throw exit.reason;
          if (exit.value) assert.equal(exit.value[0], 0);
        } finally {
          await api.close();
        }
      }
      s.restart();
      assert.equal(
        s.q.db
          .prepare("SELECT status FROM jobs WHERE id=?")
          .get(task(72).id + "-review")?.status,
        "queued",
      );
      assert.equal(flow(s.q, build)?.stage, "held");
      assert.equal(flow(s.q, build)?.attempt, 0);
      assert.ok(assignmentBlocked(s.q, build.id));
      assert.equal(control(s.q, "requested-repair:" + build.id), undefined);
    },
  );

  test("lost CLI response and matching dashboard request survive restart with one execution", async (t) => {
    const s = scenario(t);
    s.q.add(build);
    const api = await open(s.q);
    let key = "",
      otherKey = randomUUID(),
      id = "";
    try {
      const path = "/api/v1/assignments/" + build.id;
      const old = await fetch(api.origin + path, {
        headers: { ...api.headers, "x-protocol": "0" },
      });
      assert.equal(old.status, 400);
      await old.text();
      assert.equal(
        s.q.db
          .prepare(
            "SELECT count(*) n FROM controls WHERE name GLOB 'assignment-receipt:*'",
          )
          .get()?.n,
        0,
      );
      const responses: Response[] = [];
      await assert.rejects(
        assignmentClient(
          [build.id],
          async (prompt) =>
            prompt.startsWith("Correction")
              ? "Fix the heading"
              : prompt.startsWith("Stop")
                ? "n"
                : "1",
          async (url, init) => {
            if (init?.method !== "POST") return api.send(url, init);
            const headers = new Headers(init.headers);
            key = headers.get("x-request")!;
            headers.set("x-request", otherKey);
            headers.set("x-source", "dashboard");
            responses.push(
              ...(await Promise.all([
                api.send(url, init),
                api.send(url, { ...init, headers }),
              ])),
            );
            await responses[0]!.body?.cancel();
            throw Error("Lost acknowledgement");
          },
          () => {},
        ),
        /Outcome unknown/,
      );
      assert.ok(key);
      assert.equal(responses.length, 2);
      assert.equal(responses[0]!.status, 202);
      assert.equal(responses[1]!.status, 202);
      id = (await responses[1]!.json()).id;
      assert.equal(lookupAssignment(s.q, key)?.id, id);
      assert.equal(lookupAssignment(s.q, otherKey)?.id, id);
      assert.equal(control(s.q, "writer-instruction:" + build.id), undefined);
    } finally {
      await api.close();
    }
    const offline = performance.now();
    await assert.rejects(
      assignmentClient(
        [build.id],
        async () => "1",
        api.send,
        () => {},
      ),
      /No request sent/,
    );
    t.diagnostic(
      "Offline refusal ms " + (performance.now() - offline).toFixed(2),
    );
    s.restart();
    const next = await open(s.q);
    try {
      const oldToken = await fetch(
        next.origin + "/api/v1/assignment-receipts/" + key,
        { headers: { ...api.headers, origin: next.origin } },
      );
      assert.equal(oldToken.status, 403);
      const output: string[] = [];
      assert.equal(
        await assignmentClient(
          [key, "--receipt"],
          async () => "",
          next.send,
          (line) => output.push(line),
        ),
        0,
      );
      assert.equal(JSON.parse(output[0]!).id, id);
      assert.equal(
        (await next.get("/api/v1/assignment-receipts/" + otherKey)).state,
        "recorded",
      );
    } finally {
      await next.close();
    }
    const noRead = (): never =>
      assert.fail("Queued correction needs no remote read");
    processAssignments(s.q, context, noRead);
    s.restart();
    processAssignments(s.q, context, noRead);
    assert.equal(lookupAssignment(s.q, key)?.state, "applied");
    assert.equal(lookupAssignment(s.q, otherKey)?.id, id);
    assert.match(
      control(s.q, "writer-instruction:" + build.id)!,
      /Fix the heading/,
    );
    assert.equal(
      s.q.db
        .prepare(
          "SELECT count(*) n FROM controls WHERE name GLOB 'assignment-receipt:*'",
        )
        .get()?.n,
      1,
    );
    assert.equal(
      s.q.db
        .prepare("SELECT count(*) n FROM events WHERE detail LIKE ?")
        .get("Local request " + id + " · changes · applied%")?.n,
      1,
    );
    s.reply(build.id, "held");
    assert.equal(await s.workers(2), build.id + " held");
    assert.equal(s.q.status().length, 1);
  });

  test("preflight excludes concurrent readers and discards a result spanning pause and resume", (t) => {
    const s = scenario(t),
      { q } = s;
    managed(q);
    const r = act(q, "changes");
    let reads = 0;
    processAssignments(q, context, () => {
      reads++;
      assert.equal(q.db.isTransaction, false);
      processAssignments(q, context, () => {
        reads++;
        return observation();
      });
      act(q, "pause");
      act(q, "resume");
      return observation();
    });
    assert.equal(reads, 1);
    assert.equal(flow(q, build)?.stage, "held");
    assert.equal(lookupAssignment(q, r.id)?.state, "recorded");
    assert.ok(assignmentBlocked(q, build.id));
    s.restart();
    processAssignments(s.q, context, observation);
    assert.equal(lookupAssignment(s.q, r.id)?.state, "applied");
    assert.equal(flow(s.q, build)?.stage, "repair");
  });

  test("supervisor pause and resume invalidate successful and failed observations", (t) => {
    for (const sampled of [false, true]) {
      for (const failed of [false, true]) {
        const s = scenario(t),
          { q } = s;
        managed(q);
        const r = act(q, "changes");
        const track = trackSupervisorPause(q);
        let paused = false,
          reads = 0,
          allowed = true;
        const current = () => ({ ...context(), paused });
        processAssignments(q, current, (_q, _t, _d, active) => {
          reads++;
          paused = true;
          if (sampled) allowed = active();
          else track(paused);
          paused = false;
          if (!sampled) track(paused);
          if (failed) throw Error("Interrupted observation");
          return observation();
        });
        assert.equal(reads, 1);
        if (sampled) assert.equal(allowed, false);
        assert.equal(lookupAssignment(q, r.id)?.state, "recorded");
        assert.equal(flow(q, build)?.stage, "held");
        assert.equal(control(q, "requested-repair:" + build.id), undefined);
        assert.ok(assignmentBlocked(q, build.id));
        s.restart();
        processAssignments(s.q, current, () => {
          reads++;
          return observation();
        });
        assert.equal(reads, 2);
        assert.equal(lookupAssignment(s.q, r.id)?.state, "applied");
        assert.equal(flow(s.q, build)?.stage, "repair");
      }
    }
  });

  test("busy reservation cleanup preserves the committed result and continues the pass", (t) => {
    const s = scenario(t),
      { q } = s;
    managed(q);
    const first = act(q, "changes");
    const other = task(72);
    q.add(other);
    const view = assignmentPreview(q, other.id, context()).choices[0]!;
    const second = submitAssignment(
      q,
      other.id,
      {
        root: other.id,
        selection: view.selection,
        action: "changes",
        feedback: "Second correction",
        stop: false,
      },
      randomUUID(),
      "cli",
      context,
    );
    const busy = new DatabaseSync(join(s.root, "queue.sqlite"));
    let locked = false;
    const current = () => {
      if (
        !q.db.isTransaction &&
        !locked &&
        lookupAssignment(q, first.id)?.state === "applied"
      ) {
        busy.exec("BEGIN IMMEDIATE");
        locked = true;
      } else if (busy.isTransaction) {
        busy.exec("ROLLBACK");
      }
      return context();
    };
    try {
      q.db.exec("PRAGMA busy_timeout=0");
      processAssignments(q, current, observation);
      assert.ok(locked);
      assert.equal(lookupAssignment(q, first.id)?.state, "applied");
      assert.equal(flow(q, build)?.stage, "repair");
      assert.equal(
        JSON.parse(control(q, "assignment-preflight:" + build.id)!).id,
        first.id,
      );
      assert.equal(lookupAssignment(q, second.id)?.state, "applied");
      assert.match(
        control(q, "writer-instruction:" + other.id)!,
        /Second correction/,
      );
    } finally {
      busy.close();
      q.db.exec("PRAGMA busy_timeout=5000");
    }
  });

  test("expired preflight cannot overwrite a successor or release its reservation", (t) => {
    const { q } = scenario(t);
    managed(q);
    const r = act(q, "changes");
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    let reads = 0;
    processAssignments(q, context, () => {
      reads++;
      now += 12 * 60000 + 1;
      processAssignments(q, context, () => {
        reads++;
        return observation();
      });
      throw Error("Late failure");
    });
    assert.equal(reads, 2);
    assert.equal(lookupAssignment(q, r.id)?.state, "applied");
    assert.equal(flow(q, build)?.stage, "repair");
    assert.equal(flow(q, build)?.attempt, 0);
    assert.equal(control(q, "assignment-preflight:" + build.id), undefined);
  });

  test("busy receipt fails promptly and leaves no alias or assignment hold", async (t) => {
    const s = scenario(t);
    s.q.add(build);
    const api = await open(s.q);
    const busy = new DatabaseSync(join(s.root, "queue.sqlite"));
    try {
      const v = await api.preview(build.id);
      const key = randomUUID();
      busy.exec("BEGIN IMMEDIATE");
      const start = performance.now();
      const response = await fetch(
        api.origin + "/api/v1/assignments/" + build.id,
        {
          method: "POST",
          headers: {
            ...api.headers,
            "x-request": key,
            "x-source": "dashboard",
            "content-type": "application/json",
          },
          body: JSON.stringify({
            root: build.id,
            selection: v.selection,
            action: "pause",
            feedback: "",
            stop: false,
          }),
          signal: AbortSignal.timeout(2000),
        },
      );
      assert.equal(response.status, 503);
      await response.json();
      const elapsed = performance.now() - start;
      t.diagnostic("Busy refusal ms " + elapsed.toFixed(2));
      assert.ok(elapsed < 1000);
      assert.equal(lookupAssignment(s.q, key), undefined);
      assert.equal(assignmentBlocked(s.q, build.id), false);
      assert.equal(s.q.db.prepare("PRAGMA busy_timeout").get()?.timeout, 5000);
    } finally {
      busy.close();
      await api.close();
    }
  });
}
