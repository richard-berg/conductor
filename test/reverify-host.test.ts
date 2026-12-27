import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { Worker } from "node:worker_threads";
import type { WorkerOptions } from "node:worker_threads";
import type { Reply } from "../src/reverify-host.ts";
import { sanitizedEnv } from "../src/policy.ts";
import { scenario } from "./scenario.ts";
import { planIssue } from "../src/intake.ts";
import { recordExport, rememberBuild } from "../src/inflight.ts";
import { flow, save } from "../src/delivery.ts";
import { digest } from "../src/publisher.ts";
import { fixtureArchiveTime } from "./reverify-archive.ts";

const project = "honest-onions";
const selector = project + "/issues/637";
const file = "apps/api/test/draft-concurrent.test.ts";
const issue = {
  number: 637,
  title: "Draft fixture",
  state: "OPEN",
  body: "Limit edits to " + file + ". Preserve all assertions.",
  author: { login: "richard-berg" },
  editor: null,
  lastEditedAt: null,
  labels: { totalCount: 0, nodes: [] },
  blockedBy: { totalCount: 0, nodes: [] },
  assignees: { totalCount: 0 },
  closedByPullRequestsReferences: { totalCount: 0 },
};
const source = join(import.meta.dirname, "..");

async function fixture(t: test.TestContext) {
  const s = scenario(t);
  // Even under #110 the whole module graph (including the worker) must
  // resolve its own private mirror, work and run paths. Never copy data.
  const root =
    process.platform === "linux" &&
    s.root.split(/[\\/]/).includes("node_modules")
      ? mkdtempSync("/tmp/reverify-")
      : s.root;
  if (root !== s.root)
    t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const entry of [
    "src",
    "adapters",
    "projects",
    "package.json",
    "result.schema.json",
    "validation/build.ps1",
    "validation/typescript/Dockerfile",
  ])
    cpSync(join(source, entry), join(root, entry), { recursive: true });
  const load = (name: string) =>
    import(pathToFileURL(join(root, "src", name + ".ts")).href);
  const { dashboard }: typeof import("../src/dashboard.ts") =
    await load("dashboard");
  const { reverifyHost }: typeof import("../src/reverify-host.ts") =
    await load("reverify-host");
  const { reverifyRequests }: typeof import("../src/reverify-request.ts") =
    await load("reverify-request");
  const { snapshots }: typeof import("../src/candidates.ts") =
    await load("candidates");
  const { fingerprint, treeAt }: typeof import("../src/intake.ts") =
    await load("intake");

  const repo = s.repo(fixtureArchiveTime);
  repo.git("config", "core.autocrlf", "false");
  mkdirSync(join(repo.cwd, "apps/api/test"), { recursive: true });
  for (const group of ["apps", "packages", "tooling"]) {
    const pkg = join(repo.cwd, group, "example");
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(pkg, "package.json"), "{}\n");
  }
  for (const name of [
    "package.json",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    file,
  ])
    writeFileSync(join(repo.cwd, name), "original\n");
  repo.git("add", ".");
  repo.git("commit", "-qm", "base");
  const base = repo.git("rev-parse", "HEAD");
  const plan = planIssue(
    project,
    base,
    { Issue: 637, Title: issue.title, Priority: "P1", BlockedBy: "" },
    issue,
    [],
  );
  if (typeof plan === "string") throw Error(plan);
  const task = { ...plan, paths: [file], create: [] };
  const data = join(root, "data");
  cpSync(join(repo.cwd, ".git"), join(data, "repos", project + ".git"), {
    recursive: true,
  });
  mkdirSync(join(data, "runs", task.id), { recursive: true });
  writeFileSync(join(repo.cwd, file), "corrected\n");
  const patch = repo.git("diff") + "\n";
  cpSync(repo.cwd, join(data, "work", task.id), { recursive: true });
  const commit = snapshots(task).save(patch);
  const key = fingerprint(project, base, treeAt(project, base));
  const image = "sha256:" + "a".repeat(64);
  save(s.q, key, JSON.stringify({ base, id: image, engine: "" }));
  s.q.add(task);
  s.q.db.exec(
    "UPDATE jobs SET status='held',reason='Saved commit verification failed'",
  );
  rememberBuild(s.q, task);
  recordExport(s.q, task, patch);

  const gate = new Int32Array(new SharedArrayBuffer(16));
  function release() {
    Atomics.store(gate, 1, 1);
    Atomics.notify(gate, 1);
  }
  t.after(release);
  const io = {
    issue,
    gate,
    image,
    engine: "sha256:" + "c".repeat(64),
    change: "",
  };
  const context = () => ({
    release: "synthetic",
    paused: false,
    delivery: true,
  });
  function start(entry: URL, options: WorkerOptions) {
    assert.equal(s.q.db.isTransaction, false);
    const { kind } = options.workerData;
    s.effect(kind, task.id);
    return new Worker(entry, {
      ...options,
      env: {
        ...(options.env as NodeJS.ProcessEnv),
        HOME: root,
        USERPROFILE: root,
        APPDATA: root,
        LOCALAPPDATA: root,
      },
      execArgv: ["--import", new URL("./reverify-io.ts", import.meta.url).href],
      workerData: { ...options.workerData, fixture: io },
    });
  }
  function host() {
    return reverifyHost(s.q, context, start);
  }
  const done = Promise.withResolvers<void>();
  const event = s.q.event.bind(s.q);
  s.q.event = (job, detail) => {
    event(job, detail);
    if (/ · (succeeded|failed|superseded|reconciling)$/.test(detail))
      done.resolve();
  };
  const started = async () => {
    await Promise.race([
      Atomics.waitAsync(gate, 0, 0, 30000).value,
      done.promise,
    ]);
    assert.equal(Atomics.load(gate, 0), 1);
  };
  return {
    s,
    task,
    start,
    root,
    host,
    io,
    release,
    started,
    commit,
    patch,
    key,
    done: done.promise,
    requests: () => reverifyRequests(s.q, host()),
    dashboard,
  };
}

test(
  "synchronous #637 suite stall leaves inspection and project pause responsive",
  { timeout: 60000 },
  async (t) => {
    const { s, task, host, started, release, done, dashboard } =
      await fixture(t);
    const server = dashboard(s.q, 0, () => "synthetic", host());
    t.after(() => server.close());
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const origin = "http://127.0.0.1:" + address.port;
    const token = (await (await fetch(origin)).text()).match(
      /nonce="(\w+)"/,
    )![1]!;
    const headers = { origin, "x-control": token, "x-protocol": "1" };
    const get = async (path: string) =>
      (await fetch(origin + path, { headers })).json();
    const path = "/api/v1/reverify/" + selector;
    const { selection } = await get(path);
    const post = async (source: string) =>
      (
        await fetch(origin + path, {
          method: "POST",
          headers: {
            ...headers,
            "x-source": source,
            "x-selection": selection,
            "x-request": randomUUID(),
          },
        })
      ).json();
    const receipt = await post("dashboard");
    assert.equal(receipt.state, "recorded");
    await started();
    s.advance(127000);
    try {
      const before = performance.now();
      assert.equal((await post("cli")).id, receipt.id);
      assert.equal((await get(receipt.url)).state, "running");
      assert.equal(
        (await get("/api/v1/decisions/" + selector)).stage,
        "verifying",
      );
      const current = (await get("/state")).projects.find(
        (p: { name: string }) => p.name === project,
      );
      const response = await fetch(origin + "/pause/" + project, {
        method: "POST",
        headers: { ...headers, "x-request": current.control.id },
      });
      assert.equal(response.status, 200);
      assert.ok(s.q.paused(project));
      t.diagnostic(
        "Retry, receipt, decision, state and pause during stall in " +
          (performance.now() - before).toFixed(1) +
          " ms",
      );
    } finally {
      release();
    }
    await done;
    assert.equal((await get(receipt.url)).state, "failed");
    assert.equal(flow(s.q, task), undefined);
    assert.equal(s.effects.filter((e) => e.kind === "verify").length, 1);
    assert.equal(s.effects.at(-1)?.kind, "verify");
  },
);

test(
  "restart during a blocked verifier fences a late pass and redelivery",
  { timeout: 60000 },
  async (t) => {
    const { s, task, io, requests, started, release } = await fixture(t);
    const finished = Promise.withResolvers<void>();
    const original = s.q.reverify.bind(s.q);
    s.q.reverify = (...args) => original(...args).finally(finished.resolve);
    const api = requests();
    const offer = await api.preview(selector);
    const key = randomUUID();
    const receipt = api.submit(selector, offer.selection, key, "cli");
    await started();
    s.restart();
    const resumed = requests();
    resumed.resume();
    assert.equal(resumed.lookup(key)?.state, "reconciling");
    assert.equal(
      resumed.submit(selector, offer.selection, randomUUID(), "dashboard").id,
      receipt.id,
    );
    release();
    await finished.promise;
    s.q.recover(Date.now() + 91 * 60000);
    resumed.resume();
    assert.equal(resumed.lookup(key)?.state, "reconciling");
    assert.equal(flow(s.q, task), undefined);
    assert.deepEqual(
      s.q.status().map((j) => j.status),
      ["held"],
    );
    await assert.rejects(resumed.preview(selector), /Reconcile/);
    assert.equal(Atomics.load(io.gate, 0), 1);
    assert.equal(s.effects.filter((e) => e.kind === "verify").length, 1);
  },
);

for (const outcome of [
  "pass",
  "base",
  "superseded",
  "exit",
  "stop",
  "launch",
  "failed",
  "retag",
]) {
  test(
    "real #24 worker and restart · " + outcome,
    { timeout: 60000 },
    async (t) => {
      const { s, task, io, commit, patch, requests, started, release, done } =
        await fixture(t);
      io.change = outcome === "base" ? "" : outcome;
      const api = requests();
      const offer = await api.preview(selector);
      assert.equal(offer.commit, commit);
      const id = randomUUID();
      const receipt = api.submit(selector, offer.selection, id, "cli");
      if (outcome !== "launch") await started();
      if (outcome === "base") io.change = "base";
      if (outcome === "superseded")
        save(s.q, "superseded:" + task.id, "successor");
      release();
      await done;
      s.restart();
      const resumed = requests();
      resumed.resume();
      const expected = {
        pass: "succeeded",
        base: "failed",
        superseded: "superseded",
        exit: "reconciling",
        stop: "reconciling",
        launch: "reconciling",
        failed: "failed",
        retag: "failed",
      }[outcome];
      assert.equal(resumed.lookup(id)?.state, expected);
      assert.equal(
        resumed.submit(selector, offer.selection, randomUUID(), "dashboard").id,
        receipt.id,
      );
      if (outcome === "pass") {
        const draft = flow(s.q, task);
        assert.equal(draft?.stage, "draft");
        assert.equal(draft?.digest, digest(patch));
        assert.equal(draft?.attempt, 0);
        assert.equal(draft?.pr, null);
      } else {
        assert.equal(flow(s.q, task), undefined);
        assert.deepEqual(
          s.q.status().map((j) => j.status),
          ["held"],
        );
      }
      if (expected === "reconciling")
        await assert.rejects(resumed.preview(selector), /Reconcile/);
      if (outcome === "retag") {
        assert.equal(
          Atomics.load(io.gate, 2),
          1,
          "tag moved during board refresh",
        );
        assert.equal(
          Atomics.load(io.gate, 3),
          1,
          "launch pinned to the approval",
        );
      }
      assert.equal(Atomics.load(io.gate, 0), outcome === "launch" ? 0 : 1);
      assert.equal(s.effects.filter((e) => e.kind === "verify").length, 1);
    },
  );
}

test("worker uses immutable Python and engine IDs and reports uncertain guest outcomes", async (t) => {
  const { task, root, start, io, patch, release } = await fixture(t);
  release();
  for (const project of ["cantori-attendance", "tactus"]) {
    const build = { ...task, project, id: "board-" + project + "-637" };
    const work = join(root, "data", "work");
    cpSync(join(work, task.id), join(work, build.id), { recursive: true });
    mkdirSync(join(root, "data", "runs", build.id));
    const images = {
      id: io.image,
      engine: project === "tactus" ? io.engine : "",
    };
    const verify = async (change: string) => {
      io.change = change;
      Atomics.store(io.gate, 3, 0);
      const worker = start(
        pathToFileURL(join(root, "src", "reverify-worker.ts")),
        {
          env: sanitizedEnv(),
          workerData: { kind: "verify", task: build, patch, images },
        },
      );
      const [[message], [code]] = await Promise.all([
        once(worker, "message"),
        once(worker, "exit"),
      ]);
      assert.equal(code, 0);
      return (message as Reply).kind;
    };
    if (project === "tactus") {
      assert.equal(await verify("engine-stop"), "uncertain");
      // Worker and engine pins reached the launcher and a lost VM stop
      // did not prevent the separate worker stop.
      assert.equal(Atomics.load(io.gate, 3), 7);
      images.engine = "";
      assert.equal(await verify("missing-engine"), "failed");
      assert.equal(Atomics.load(io.gate, 3), 0);
    } else {
      assert.equal(await verify("python"), "verify");
      assert.equal(Atomics.load(io.gate, 3), 1);
      assert.equal(await verify("timeout"), "uncertain");
    }
  }
});

test("trusted validation requires approval, no competing PR and a matching existing image", async (t) => {
  const { host, io, s, key, task } = await fixture(t);
  const adapter = host();
  await adapter.validate(task);
  for (io.change of ["approval", "pr", "tag"])
    await assert.rejects(adapter.validate(task));
  io.change = "";
  s.q.db.prepare("DELETE FROM controls WHERE name=?").run(key);
  await assert.rejects(adapter.validate(task));
  assert.equal(Atomics.load(io.gate, 0), 0);
});
