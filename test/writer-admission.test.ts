import assert from "node:assert/strict";
import { Socket } from "node:net";
import processes, { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { Server } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { Duplex } from "node:stream";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import {
  chmodSync,
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { Queue } from "../src/state.ts";
import threads, { type WorkerOptions } from "node:worker_threads";
import { runInNewContext } from "node:vm";
import type { Check, Reply } from "../src/reverify-host.ts";
import { decisionCli } from "../src/decision-cli.ts";
import { gates } from "../src/protected-integration.ts";
import { operator } from "../src/identity.ts";
import { targetFor } from "../src/watch-main.ts";

const first = "20261227-120000-11111111";
const next = "20261227-120100-22222222";
const refusal = /Use the selected Conductor release/;

function fixture(t: test.TestContext, installedOnly = false) {
  // Like release-check, keep executable TypeScript outside node_modules
  // when TMPDIR points into the Linux worker's dependency directory.
  const temp = realpathSync.native(tmpdir());
  const parent =
    process.platform === "linux" && temp.split("/").includes("node_modules")
      ? "/tmp"
      : temp;
  const dir = mkdtempSync(join(parent, "writer admission-"));
  // The offline suite runs with HOME=/tmp. Each installed fixture needs
  // a private home even for direct in-process scheduler imports.
  const previousHome = process.env.HOME;
  process.env.HOME = dir;
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
  });
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const source = join(import.meta.dirname, "..");
  const checkout = join(dir, "checkout");
  const data = join(checkout, "data");
  const file = join(data, "conductor.sqlite");
  const home = join(dir, "Conductor");
  const pointer = join(home, "current.txt");
  const release = (version: string) => join(home, "releases", version);
  function copy(folder: string) {
    for (const name of [
      "src",
      "projects",
      "adapters",
      "package.json",
      "result.schema.json",
    ])
      cpSync(join(source, name), join(folder, name), { recursive: true });
  }
  function install(version: string, storage = data) {
    const folder = release(version);
    copy(folder);
    const manifest = JSON.stringify({
      version,
      data: storage,
      source: { dirty: false, commit: "a".repeat(40) },
    });
    writeFileSync(join(folder, "release.json"), manifest);
    writeFileSync(
      join(folder, "inventory.json"),
      JSON.stringify({
        "release.json": createHash("sha256")
          .update(manifest)
          .digest("hex")
          .toUpperCase(),
      }),
    );
    return folder;
  }
  if (installedOnly) mkdirSync(checkout, { recursive: true });
  else copy(checkout);
  mkdirSync(data);
  writeFileSync(join(data, "supervisor-home.txt"), home + "\r\n");
  const active = install(first);
  writeFileSync(pointer, first + "\n");
  const env = {
    SystemRoot: process.env.SystemRoot,
    HOME: dir,
    USERPROFILE: dir,
    LOCALAPPDATA: dir,
    TMP: dir,
    TEMP: dir,
    TMPDIR: dir,
  };
  function run(cwd: string, ...args: string[]) {
    const result = spawnSync(process.execPath, args, {
      cwd,
      encoding: "utf8",
      windowsHide: true,
      timeout: 30000,
      env,
    });
    assert.ifError(result.error);
    return result;
  }
  function main(cwd: string, ...args: string[]) {
    const result = run(cwd, "src/main.ts", ...args);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  }
  const snapshot = () =>
    readdirSync(data).map((name) => [name, readFileSync(join(data, name))]);
  function refused(cwd: string, ...args: string[]) {
    const before = snapshot();
    const result = run(cwd, ...args);
    assert.notEqual(result.status, 0, args.join(" "));
    assert.match(result.stderr, refusal);
    assert.deepEqual(snapshot(), before);
  }
  return {
    dir,
    env,
    checkout,
    data,
    file,
    active,
    install,
    pointer,
    run,
    main,
    refused,
  };
}

test("checkout cannot initialize, migrate or operate an installed queue", (t) => {
  const { checkout, data, file, refused, dir } = fixture(t);
  refused(checkout, "src/main.ts", "stop");
  assert.ok(!existsSync(file));
  const db = new DatabaseSync(file);
  db.exec(
    "CREATE TABLE legacy(id INTEGER); CREATE INDEX one_writer ON legacy(id)",
  );
  db.close();
  assert.throws(() => new Queue(file), refusal);
  const alias = join(dir, "alias");
  symlinkSync(data, alias, "junction");
  assert.throws(() => new Queue(join(alias, "conductor.sqlite")), refusal);
  for (const args of [
    ["reverify", "missing"],
    ["inbox", "ack", "1"],
    ["observe-upgrade"],
    ["delivery", "off"],
  ])
    refused(checkout, "src/main.ts", ...args);
  const link = join(dir, "alias.sqlite");
  linkSync(file, link);
  assert.throws(() => new Queue(link), refusal);
});

// Exercise installed admission, the actual dashboard handlers, #24, timers,
// release change and restart. Only the crash case starts a real worker
// thread, which exits without running any guest or external checks.
for (const outcome of [
  "pass",
  "recorded",
  "preflight",
  "preflight-uncertain",
  "preflight-failed",
  "handoff",
  "drain",
  "lost",
  "evidence",
  "uncertain-before",
  "uncertain-after",
  "lost-validation",
]) {
  test("installed Reverify · " + outcome, { timeout: 15000 }, async (t) => {
    let q: Queue;
    t.after(() => q?.db.close());
    const { active, data, file, pointer, run } = fixture(t, true);
    const source = (name: string) =>
      pathToFileURL(join(active, "src", name + ".ts")).href;
    const { Queue: InstalledQueue }: typeof import("../src/state.ts") =
      await import(source("state"));
    const { rememberBuild, recordExport }: typeof import("../src/inflight.ts") =
      await import(source("inflight"));
    const {
      dashboard,
      snapshot,
      supervisorDashboard,
    }: typeof import("../src/dashboard.ts") = await import(source("dashboard"));
    q = new InstalledQueue(file);
    const task = {
      id: "board-honest-onions-637",
      project: "honest-onions",
      issue: 637,
      kind: "build",
      work: "issue",
      priority: 1,
      base: "a".repeat(40),
      boardDigest: "b".repeat(64),
      paths: ["apps/api/test/draft-concurrent.test.ts"],
      create: [],
      objective: "Repair the draft fixture.",
    } as const;
    const build = { ...task, paths: [...task.paths], create: [] };
    const patch = "fixture diff";
    q.add(build);
    q.db.exec(
      "UPDATE jobs SET status='held',reason='Saved commit verification failed',tokens=123",
    );
    rememberBuild(q, build);
    recordExport(q, build, patch);
    writeFileSync(join(data, "delivery"), "");
    const stop = join(data, "STOP");
    const disposable = new InstalledQueue(":memory:");
    assert.throws(
      () =>
        supervisorDashboard(
          disposable,
          () => first,
          () => false,
        ),
      /selected supervisor queue/,
    );
    disposable.db.close();
    assert.throws(
      () => dashboard(q, 0, () => first, {} as never),
      /isolated supervisor/,
    );
    if (outcome === "pass") {
      const result = run(active, "src/main.ts", "reverify", task.id);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /decision ISSUE_URL --reverify/);
    }

    t.mock.timers.enable({
      apis: ["Date", "setInterval"],
      now: Date.UTC(2026, 11, 27),
    });
    const signals = (["SIGINT", "SIGTERM"] as const).map((signal) => ({
      signal,
      before: process.listeners(signal),
    }));
    let listener!: Server;
    const listen = t.mock.method(
      Server.prototype,
      "listen",
      function (this: Server, port: number, host: string) {
        assert.equal(port, 43127);
        assert.equal(host, "127.0.0.1");
        listener = this;
        return this;
      },
    );
    const close = t.mock.method(
      Server.prototype,
      "close",
      function (this: Server, done: () => void) {
        done();
        return this;
      },
    );
    const gate = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const operations: string[] = [];
    const recorded = outcome === "recorded";
    const preflight = [
      "preflight",
      "preflight-uncertain",
      "preflight-failed",
      "uncertain-before",
    ].includes(outcome);
    const handoff = [
      "recorded",
      "preflight",
      "preflight-uncertain",
      "handoff",
    ].includes(outcome);
    const crashed = Promise.withResolvers<number>();
    const original = threads.Worker;
    class Worker extends EventEmitter {
      constructor(entry: URL, options: WorkerOptions) {
        super();
        assert.equal(entry.href, source("reverify-worker"));
        assert.deepEqual(options.execArgv, []);
        const check: Check = options.workerData;
        operations.push(check.kind);
        const stall = recorded
          ? check.kind === "inspect" &&
            !!q.db
              .prepare(
                "SELECT 1 FROM controls WHERE name GLOB 'reverify-receipt:*' AND json_extract(value,'$.state')='recorded'",
              )
              .get()
          : preflight
            ? check.kind === "validate"
            : check.kind === "verify";
        const finish = () => {
          if (check.kind === "validate") {
            const after = operations.includes("verify");
            if (after && outcome === "lost-validation") {
              this.emit("exit", 1);
              return;
            }
            if (!after && outcome === "preflight-failed") {
              this.emit("message", {
                kind: "failed",
                reason: "board",
              } satisfies Reply);
              this.emit("exit", 0);
              return;
            }
            if (
              outcome === (after ? "uncertain-after" : "uncertain-before") ||
              (!after && outcome === "preflight-uncertain")
            ) {
              this.emit("message", { kind: "uncertain" } satisfies Reply);
              this.emit("exit", 0);
              return;
            }
          }
          if (check.kind === "verify" && outcome === "lost") {
            // Lose a real thread after reservation, without a verifier reply.
            const worker = new original(
              new URL("data:text/javascript,process.exit(1)"),
              { env: options.env, execArgv: [] },
            );
            worker.once("error", crashed.reject);
            worker.once("exit", (code) => {
              this.emit("exit", code);
              crashed.resolve(code);
            });
            return;
          }
          const reply: Reply =
            check.kind === "inspect"
              ? {
                  kind: "inspect",
                  saved: {
                    commit: "c".repeat(40),
                    tree: "d".repeat(40),
                    patch,
                  },
                }
              : check.kind === "validate"
                ? { kind: "validate", images: { id: "approved", engine: "" } }
                : outcome === "evidence"
                  ? { kind: "failed", reason: "evidence" }
                  : { kind: "verify", patch: check.patch };
          this.emit("message", reply);
          this.emit("exit", 0);
        };
        if (stall) {
          started.resolve();
          void gate.promise.then(finish);
        } else queueMicrotask(finish);
      }
    }
    threads.Worker = Worker as unknown as typeof original;
    syncBuiltinESMExports();
    t.after(() => {
      gate.resolve();
      threads.Worker = original;
      syncBuiltinESMExports();
      listen.mock.restore();
      close.mock.restore();
      for (const { signal, before } of signals)
        for (const handler of process.listeners(signal))
          if (!before.includes(handler)) process.off(signal, handler);
    });
    const origin = "http://127.0.0.1:43127";
    const path = "/api/v1/reverify/honest-onions/issues/637";
    let token = "";
    function request(url: string, method = "GET", headers = {}) {
      return new Promise<Response>((resolve) => {
        const res = {
          statusCode: 200,
          setHeader() {},
          writeHead(status: number) {
            this.statusCode = status;
          },
          end(body: string) {
            resolve(new Response(body, { status: this.statusCode }));
          },
        };
        listener.emit(
          "request",
          {
            url,
            method,
            headers: {
              host: "127.0.0.1:43127",
              origin,
              "x-control": token,
              ...headers,
            },
          },
          res,
        );
      });
    }
    const get = async (url: string) => (await request(url)).json();
    async function start(index: number) {
      writeFileSync(pointer, first);
      writeFileSync(stop, "paused");
      await import(source("scheduler") + "?" + index);
      listener.emit("listening");
      rmSync(stop);
      token = (await (await request("/")).text()).match(/nonce="(\w+)"/)![1]!;
    }
    await start(1);
    const running = await get("/state?minutes=60");
    assert.equal(running.reverifyProtocol, 1);
    assert.equal(running.version, first);
    assert.equal(running.commit, "a".repeat(40));
    const other = { release: next, paused: false, delivery: true };
    assert.equal(snapshot(q, Date.now(), 60, other).commit, undefined);
    const offer = await get(path);
    assert.equal(offer.release, first);
    const headers = {
      "x-source": "dashboard",
      "x-selection": offer.selection,
      "x-protocol": "1",
      "x-request": crypto.randomUUID(),
    };
    assert.equal(
      (await request(path, "POST", { ...headers, "x-protocol": "2" })).status,
      400,
    );
    assert.equal(
      (await request(path, "POST", { ...headers, "x-control": "old" })).status,
      403,
    );
    const page = await (await request("/reverify")).text();
    const nodes: Record<string, any> = {};
    let poll!: () => Promise<void>;
    const hashes: string[] = [];
    const http = (url: string, init?: RequestInit) =>
      request(url.replace(origin, "") || "/", init?.method, init?.headers);
    t.mock.method(globalThis, "fetch", http);
    await runInNewContext(
      page.match(/<script nonce="\w+">([\s\S]+)<\/script>/)![1]!,
      {
        crypto,
        AbortSignal,
        fetch: http,
        location: { hash: "#honest-onions/issues/637" },
        document: { querySelector: (id: string) => (nodes[id] ??= {}) },
        history: {
          replaceState: (_: null, _title: string, hash: string) =>
            hashes.push(hash.slice(1)),
        },
        setTimeout: (callback: typeof poll) => {
          poll = callback;
        },
      },
    );
    assert.match(
      nodes["#evidence"].textContent,
      /Saved commit verification failed/,
    );
    const cli = await decisionCli(
      [
        "https://github.com/honest-onions/honest-onions/issues/637",
        "--reverify",
      ],
      async () => {
        await nodes.button.onclick();
        assert.match(nodes["#status"].textContent, /^recorded/);
        return true;
      },
    );
    assert.equal(cli, 0);
    assert.equal(hashes[1], offer.id);
    await started.promise;
    assert.equal(
      q.db
        .prepare(
          "SELECT count(*) n FROM controls WHERE name GLOB 'reverify-source:*'",
        )
        .get()?.n,
      2,
    );
    assert.equal((await get(path)).id, offer.id);
    const state = recorded ? "recorded" : "running";
    const controlValue = (name: string) =>
      q.db.prepare("SELECT value FROM controls WHERE name=?").get(name)?.value;
    const fence = () => controlValue("interrupted:" + task.id);
    assert.equal((await get(offer.url)).state, state);
    assert.equal(fence(), recorded ? undefined : offer.id);
    assert.equal(
      q.db.prepare("SELECT status FROM jobs WHERE id=?").get(task.id)?.status,
      recorded || preflight ? "held" : "verifying",
    );
    assert.deepEqual(
      operations.filter((kind) => kind !== "inspect"),
      recorded ? [] : preflight ? ["validate"] : ["validate", "verify"],
    );
    assert.equal((await get("/state")).issues[0].reverify.state, state);
    await poll();
    assert.ok(nodes["#status"].textContent.startsWith(state));
    const version = q.db.prepare("PRAGMA data_version");
    let reconciledVersion: ReturnType<typeof version.get>;
    if (handoff) {
      const before = version.get();
      writeFileSync(pointer, next);
      t.mock.timers.tick(16000);
      assert.equal(close.mock.callCount(), 1);
      assert.deepEqual(version.get(), before);
      const old = token;
      await start(2);
      assert.equal(
        (await request(path, "POST", { ...headers, "x-control": old })).status,
        403,
      );
      assert.equal(
        (await get(offer.url)).state,
        recorded ? "recorded" : "reconciling",
      );
      assert.equal(fence(), recorded ? undefined : offer.id);
      if (!recorded) {
        reconciledVersion = version.get();
        assert.ok(reconciledVersion);
      }
    } else if (outcome === "drain") {
      const signal = signals[1]!;
      const drain = process
        .listeners(signal.signal)
        .find((fn) => !signal.before.includes(fn))!;
      drain(signal.signal);
      t.mock.timers.tick(3000);
      assert.equal(close.mock.callCount(), 1);
    }
    gate.resolve();
    if (outcome === "lost") assert.equal(await crashed.promise, 1);
    await setImmediate();
    await setImmediate();
    if (handoff && !recorded)
      assert.deepEqual(
        version.get(),
        reconciledVersion,
        "stale supervisor wrote after reconciliation",
      );
    const raw = () =>
      JSON.parse(
        String(
          q.db
            .prepare("SELECT value FROM controls WHERE name=?")
            .get("reverify-receipt:" + offer.id)?.value,
        ),
      );
    const succeeded = outcome === "pass" || recorded;
    const uncertain = [
      "preflight",
      "preflight-uncertain",
      "handoff",
      "lost",
      "uncertain-before",
      "uncertain-after",
      "lost-validation",
    ].includes(outcome);
    assert.equal(
      raw().state,
      succeeded ? "succeeded" : uncertain ? "reconciling" : "failed",
    );
    assert.equal(
      operations.filter((k) => k === "verify").length,
      preflight ? 0 : 1,
    );
    assert.equal(
      operations.filter((k) => k === "validate").length,
      succeeded || ["uncertain-after", "lost-validation"].includes(outcome)
        ? 2
        : 1,
    );
    assert.equal(fence(), uncertain ? offer.id : undefined);
    assert.equal(
      controlValue("reverify-retry:" + raw().subjectId),
      outcome === "preflight-failed" ? offer.id : undefined,
    );
    assert.equal(
      q.db.prepare("SELECT count(*) n FROM deliveries").get()?.n,
      Number(succeeded),
    );
    assert.equal(
      q.db.prepare("SELECT tokens FROM jobs WHERE id=?").get(task.id)?.tokens,
      123,
    );
    if (outcome !== "drain") {
      const result = await get(offer.url);
      if (succeeded) {
        assert.equal(result.progress.stage, "draft");
        assert.equal(result.progress.pr, null);
        assert.ok(
          result.progress.reviews.some(
            (r: any) => r.role === "review" && r.status === "queued",
          ),
        );
        if (outcome === "pass") {
          await poll();
          assert.match(nodes["#progress"].textContent, /publication pending/);
          const head = "e".repeat(40);
          q.db
            .prepare("UPDATE deliveries SET stage='review',pr=77,head=?,tree=?")
            .run(head, offer.tree);
          assert.equal((await get(offer.url)).progress.pr, null);
          q.db
            .prepare("INSERT INTO revisions VALUES(?,?,?,?,?,?,?)")
            .run(task.id, task.id, head, task.base, offer.tree, 77, Date.now());
          assert.equal((await get(offer.url)).progress.pr, 77);
        }
      }
      if (outcome === "preflight-failed") {
        assert.match(result.next, /Recheck current issue approval/);
        const fresh = await get(path);
        assert.equal(fresh.previous, offer.id);
        assert.equal(fresh.state, undefined);
        assert.notEqual(fresh.selection, offer.selection);
      }
      if (uncertain) {
        assert.equal(fence(), offer.id);
        assert.match(result.next, /guest cleanup/);
        q.recover(Date.now() + 91 * 60000);
        assert.equal(fence(), offer.id);
        const { interruptedExport } = await import(source("inflight"));
        interruptedExport(q, () =>
          assert.fail("uncertain verification replayed"),
        );
        assert.equal((await request(path)).status, 409);
      }
      if (outcome === "evidence")
        assert.match(result.next, /rejected its evidence/);
      const beforeReplay = [...operations];
      const replay = await (await request(path, "POST", headers)).json();
      assert.equal(replay.id, offer.id);
      assert.equal(replay.state, result.state);
      await setImmediate();
      assert.deepEqual(operations, beforeReplay);
      writeFileSync(pointer, next);
      t.mock.timers.tick(3000);
    }
  });
}

test("selected CLI and paused children survive restart and hand off to the next selection", (t) => {
  const { checkout, active, install, pointer, main, refused, data, dir } =
    fixture(t);
  main(active, "stop");
  const file = join(data, "conductor.sqlite");
  const before = readFileSync(file);
  assert.match(main(checkout, "status"), /paused/);
  main(checkout, "inbox", "all");
  main(checkout, "main-health");
  main(checkout, "report");
  main(checkout, "review-history", "missing");
  assert.deepEqual(readFileSync(file), before);
  main(active, "meters");
  const replacement = install(next);
  refused(replacement, "src/main.ts", "stop");
  writeFileSync(pointer, next);
  refused(active, "src/main.ts", "reverify", "missing");
  refused(active, "src/main.ts", "meters");
  assert.match(main(active, "status"), /paused/);
  main(replacement, "stop");
  assert.ok(existsSync(join(data, "STOP")));
  const copy = join(dir, "copy");
  cpSync(replacement, copy, { recursive: true });
  refused(copy, "src/main.ts", "stop");
  for (const invalid of ["", "../" + next, first]) {
    writeFileSync(pointer, invalid);
    refused(replacement, "src/main.ts", "stop");
  }
  rmSync(pointer);
  refused(replacement, "src/main.ts", "stop");
  writeFileSync(pointer, next);
  const manifest = join(replacement, "release.json");
  writeFileSync(manifest, readFileSync(manifest, "utf8") + " ");
  refused(replacement, "src/main.ts", "stop");
  const missing = join(dir, "missing");
  writeFileSync(manifest, JSON.stringify({ version: next, data: missing }));
  refused(replacement, "src/main.ts", "stop");
  assert.ok(!existsSync(missing));
});

test("release switches during enrollment, resume and once block stale work and preserve STOP", (t) => {
  const { active, data, file, pointer, run } = fixture(t, true);
  const stop = join(data, "STOP");
  writeFileSync(stop, "paused");
  // Exercise the installed CLI and router. Substitute the terminal, login
  // status and probe in the child, with no external client or real account.
  const script = `
    import processes from "node:child_process";
    import readline from "node:readline/promises";
    import { registerHooks, syncBuiltinESMExports } from "node:module";
    import { writeFileSync } from "node:fs";
    import { Queue } from "./src/state.ts";
    import { lanes } from "./src/policy.ts";
    const [, mode, command] = process.argv;
    const now = Date.UTC(2026, 11, 27);
    Date.now = () => now;
    const reading = (lane, usedPercent = 5) => ({
      owner: lane, at: now,
      windows: (lane.startsWith("standard") ? [10080, 300] : [10080])
        .map(windowDurationMins => ({
          windowDurationMins, usedPercent, resetsAt: now / 1000 + 600
        }))
    });
    const q = new Queue(${JSON.stringify(file)});
    if (command !== "connect" && !q.routes()) {
      for (const lane of lanes) q.connect(lane, reading(lane), now);
      q.add({
        id: "one", project: "monday-to-azure", kind: "audit", priority: 2,
        base: "1".repeat(40), objective: "audit", paths: []
      });
    }
    q.db.close();
    const switchRelease = () => writeFileSync(${JSON.stringify(pointer)}, "${next}");
    for (const stream of [process.stdin, process.stdout])
      Object.defineProperty(stream, "isTTY", { value: true });
    processes.spawnSync = () => ({ status: 0 });
    processes.execFileSync = processes.spawn = () => { throw Error("Unexpected external client"); };
    readline.createInterface = () => ({ question: async () => "premium-1", close() {} });
    syncBuiltinESMExports();
    let probes = 0;
    globalThis.testProbe = async lane => {
      probes++;
      if (mode === "failure") {
        if (probes === 1) switchRelease();
        throw Error("Sign-in required");
      }
      if (mode === "probe" && probes === (command === "connect" ? 2 : 1))
        switchRelease();
      return reading(lane, mode === "probe" ? 90 : 5);
    };
    globalThis.testCheckout = () => {
      console.log("checkout started");
      if (mode === "checkout") switchRelease();
    };
    globalThis.testWorker = () => {
      console.log("worker started");
      throw Error("Unexpected worker");
    };
    registerHooks({
      resolve(specifier, context, next) {
        const real = next(specifier, context);
        const main = context.parentURL?.endsWith("/main.ts");
        let source = 'export * from "' + real.url + '";';
        if (specifier === "./host.ts" && (main || context.parentURL?.endsWith("/router.ts")))
          source += 'export const probe = globalThis.testProbe, runCodex = globalThis.testWorker;';
        else if (main && specifier === "./plan-bridge.ts")
          source += 'export const session = () => {};';
        else if (main && specifier === "./projects.ts")
          source += 'export const assertCurrent = () => {}, checkout = globalThis.testCheckout;';
        else return real;
        return { url: "data:text/javascript," + encodeURIComponent(source), shortCircuit: true };
      }
    });
    if (mode === "report") console.table = switchRelease;
    if (mode === "ready") {
      const placement = Queue.prototype.placement;
      Queue.prototype.placement = function(lane, ...args) {
        const result = placement.call(this, lane, ...args);
        if (lane === lanes.at(-1)) switchRelease();
        return result;
      };
    }
    await import("./src/main.ts");
    console.log("probes=" + probes);
  `;
  function attempt(mode: string, probes: number, ...args: string[]) {
    writeFileSync(pointer, first);
    const result = run(
      active,
      "--input-type=module",
      "-e",
      script,
      mode,
      ...args,
    );
    assert.match(
      result.stdout,
      new RegExp("probes=" + probes + "\\b"),
      result.stderr,
    );
    if (mode === "stable") {
      assert.equal(result.status, 0, result.stderr);
      return;
    }
    assert.equal(result.status, 1);
    assert.doesNotMatch(result.stdout, /worker started/);
    if (mode === "checkout") {
      assert.match(result.stdout, /checkout started/);
      assert.match(result.stderr, /Stopped or reading expired before dispatch/);
    } else {
      assert.doesNotMatch(result.stdout, /checkout started/);
      assert.match(result.stderr, refusal);
    }
    assert.equal(readFileSync(stop, "utf8"), "paused");
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      assert.equal(
        db.prepare("SELECT 1 FROM events WHERE job IN ('error','scheduler')")
          .get(),
        undefined,
      );
      assert.equal(
        db.prepare(
          "SELECT 1 FROM workers WHERE json_extract(reading,'$[0].usedPercent')<>5",
        ).get(),
        undefined,
      );
      assert.equal(
        db.prepare("SELECT 1 FROM meter_status WHERE problem IS NOT NULL").get(),
        undefined,
      );
      if (args[0] === "connect") {
        assert.equal(db.prepare("SELECT 1 FROM workers").get(), undefined);
        assert.equal(db.prepare("SELECT 1 FROM native_routes").get(), undefined);
      }
      return db.prepare("SELECT * FROM jobs WHERE id='one'").get();
    } finally {
      db.close();
    }
  }
  attempt("probe", 2, "connect", "premium-1");
  attempt("report", 12, "connect-all", "--resume");
  attempt("probe", 6, "resume");
  attempt("failure", 6, "resume");
  const queued = attempt("ready", 6, "resume");
  assert.equal(queued?.status, "queued");
  assert.deepEqual(attempt("ready", 1, "once", "standard-2", "one"), queued);
  const claimed = attempt("checkout", 1, "once", "standard-2", "one");
  assert.equal(claimed?.status, "held");
  attempt("stable", 12, "connect-all", "--resume");
  assert.ok(!existsSync(stop));
});

test("cycle failure reporting and alert scans stop writing on release replacement", (t) => {
  // Fail before any external polling. Seed an expired observation so that
  // the inbox scan itself has a pending write before it records the summary.
  const script = `
    import { registerHooks } from "node:module";
    import { writeFileSync } from "node:fs";
    Date.now = () => Date.UTC(2026, 11, 27);
    const [, mode, , pointer] = process.argv;
    globalThis.switchRelease = () => writeFileSync(pointer, "${next}");
    globalThis.fail = q => {
      q.db.prepare("INSERT OR REPLACE INTO controls VALUES(?,?)")
        .run("inbox-dependency-times:v1", JSON.stringify([["old", Date.now()]]));
      if (mode === "failure") globalThis.switchRelease();
      if (mode === "notice") {
        const event = q.event.bind(q);
        q.event = (job, detail) => {
          event(job, detail);
          if (job === "error") globalThis.switchRelease();
        };
      }
      throw Error("Synthetic cycle failure");
    };
    registerHooks({
      resolve(specifier, context, next) {
        const real = next(specifier, context);
        let source;
        if (specifier === "./watch-main.ts" && context.parentURL?.endsWith("/main.ts"))
          source = "export const mainReport = globalThis.fail;";
        else if (mode === "scan" && specifier === "./inbox.ts" && context.parentURL?.endsWith("/notify.ts"))
          source = 'export * from "' + real.url + '"; import { inbox as scan } from "' + real.url + '";' +
            'export function inbox(...args) { const result = scan(...args); globalThis.switchRelease(); return result; }';
        else return real;
        return { url: "data:text/javascript," + encodeURIComponent(source), shortCircuit: true };
      }
    });
    await import("./src/main.ts");
  `;
  for (const mode of ["failure", "notice", "scan", "stable"]) {
    const { active, data, file, pointer, run } = fixture(t, true);
    mkdirSync(join(data, "manifests"));
    writeFileSync(
      join(data, "manifests", "notifications.json"),
      JSON.stringify({ alerts: "silent", summaryHour: 0 }),
    );
    const result = run(
      active,
      "--input-type=module",
      "-e",
      script,
      mode,
      "cycle",
      pointer,
    );
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Synthetic cycle failure/);
    assert.equal(
      readFileSync(pointer, "utf8").trim(),
      mode === "stable" ? first : next,
    );
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const count = (table: string, filter = "1") =>
        db.prepare("SELECT count(*) n FROM " + table + " WHERE " + filter)
          .get()?.n;
      const notice = Number(mode === "scan" || mode === "stable");
      assert.equal(count("events", "job='error'"), Number(mode !== "failure"));
      assert.equal(count("events", "job='cycle'"), notice);
      assert.equal(count("notices", "job='cycle'"), notice);
      assert.equal(count("inbox_alerts"), Number(mode === "stable"));
      assert.equal(
        count("controls", "name='inbox-dependency-times:v1' AND value='[]'"),
        Number(mode === "stable"),
      );
    } finally {
      db.close();
    }
  }
});

test("installed Linux scheduler rejects missing or invalid HOME before opening the queue", (t) => {
  const { active, data, dir, run } = fixture(t, true);
  const before = readdirSync(data);
  const script = `
    import { Server } from "node:http";
    Server.prototype.listen = () => { throw Error("Unexpected dashboard"); };
    Object.defineProperty(process, "platform", { value: "linux" });
    if (process.argv[1]) process.env.HOME = process.argv[1];
    else delete process.env.HOME;
    await import("./src/scheduler.ts");
  `;
  for (const home of ["", "/", "relative", "/home/private/../other"]) {
    const result = run(active, "--input-type=module", "-e", script, home);
    assert.notEqual(result.status, 0);
    assert.deepEqual(readdirSync(data), before);
    assert.match(result.stderr, /Missing Linux service home/);
    assert.doesNotMatch(result.stderr, /\/home\/private/);
  }
  if (process.platform === "linux") {
    const link = join(dir, "link");
    symlinkSync(join(dir, "Conductor"), link);
    const writable = join(dir, "writable");
    mkdirSync(writable);
    chmodSync(writable, 0o777);
    for (const home of [link, join(link, "releases"), writable]) {
      const result = run(active, "--input-type=module", "-e", script, home);
      assert.notEqual(result.status, 0);
      assert.deepEqual(readdirSync(data), before);
      assert.match(result.stderr, /Unsafe Linux service home/);
    }
  }
});

// Keep Windows path, credential and service-home checks native while
// exercising the same Linux lease implementation on both CI platforms.
const leasePlatform = `
  import { registerHooks as leaseHooks } from "node:module";
  if (process.platform !== "linux") leaseHooks({
    load(url, context, next) {
      const result = next(url, context);
      if (!url.endsWith("/src/supervisor-lease.ts")) return result;
      return { ...result, source: 'const process = { platform: "linux" };' + result.source };
    },
  });
`;

test(
  "Linux installed schedulers fence competing ports before queue open and recover after crash and handoff",
  { timeout: 60000 },
  async (t) => {
    const { dir, env, active, data, file, pointer, install, refused, run } =
      fixture(t, true);
    const replacement = install(next);
    writeFileSync(join(data, "STOP"), "paused");
    // Exercise the Linux gate on Windows too. Give each disposable scheduler
    // an independent listener that always succeeds, without opening sockets.
    const preload = join(dir, "listener.mjs");
    writeFileSync(
      preload,
      `
      import processes from "node:child_process";
      import { EventEmitter } from "node:events";
      import { Server } from "node:http";
      import { syncBuiltinESMExports } from "node:module";
      import { mock } from "node:test";
      ${leasePlatform}
      Date.now = () => Date.UTC(2026, 11, 27);
      mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
      // Stub external work. Leave meters running under its real watchdog.
      processes.spawn = (_, args) => {
        const child = new EventEmitter();
        if (args[1] !== "meters") queueMicrotask(() => child.emit("close", 0));
        return Object.assign(child, {
          pid: 123, exitCode: null,
          kill() {
            child.emit("close", null);
            process.send(args[1]);
          },
        });
      };
      syncBuiltinESMExports();
      Server.prototype.listen = function () {
        if (!process.send) throw Error("Unexpected listener");
        const port = Number(process.argv[2]);
        this.address = () => ({ port, address: "127.0.0.1" });
        setImmediate(() => {
          this.emit("listening");
          // Finish first-step child callbacks before changing selection.
          setImmediate(() => process.send(this.address().port));
        });
        return this;
      };
      process.on("message", (action) => {
        if (action === "cutoff") Date.now = () => Date.UTC(2027, 2, 1);
        mock.timers.tick(action === "timeout" ? 60000 : 3000);
        if (action === "cutoff") setImmediate(() => process.send("drained"));
      });
    `,
    );
    const args = ["--import", pathToFileURL(preload).href, "src/scheduler.ts"];
    refused(replacement, ...args);
    const lease = join(data, "supervisor.sqlite");
    assert.ok(!existsSync(lease));
    const busy = /Another scheduler owns this Conductor installation/;
    const held = new DatabaseSync(lease);
    try {
      held.exec("BEGIN IMMEDIATE");
      const attempt = run(active, ...args);
      assert.equal(attempt.status, 1);
      assert.match(attempt.stderr, busy);
      assert.ok(!existsSync(file), "contender initialized the queue");
    } finally {
      held.close();
    }
    const children = new Set<ReturnType<typeof spawn>>();
    function start(cwd: string, port: number) {
      const child = spawn(process.execPath, [...args, String(port)], {
        cwd,
        env,
        windowsHide: true,
        timeout: 50000,
        killSignal: "SIGKILL",
        stdio: ["ignore", "ignore", "pipe", "ipc"],
      });
      children.add(child);
      let errors = "";
      child.stderr!.on("data", (chunk) => (errors += chunk));
      const exited = once(child, "close").then(([code]) => {
        children.delete(child);
        return code;
      });
      const message = () =>
        Promise.race([once(child, "message").then(([value]) => value), exited]);
      return { child, port, exited, message, errors: () => errors };
    }
    try {
      // Race two real processes against the file left by the previous owner.
      const a = start(active, 41001);
      const b = start(active, 41002);
      const [left, right] = await Promise.all([a.message(), b.message()]);
      const owner = left === a.port ? a : b;
      const loser = owner === a ? b : a;
      assert.deepEqual(
        [left, right],
        owner === a ? [a.port, 1] : [1, b.port],
        a.errors() + b.errors(),
      );
      assert.match(loser.errors(), busy);
      const pulse = () => {
        const db = new DatabaseSync(file, { readOnly: true });
        try {
          return db
            .prepare("SELECT phase,pid FROM pulses WHERE id='@supervisor'")
            .get()!;
        } finally {
          db.close();
        }
      };
      assert.equal(pulse().phase, "paused");
      assert.equal(pulse().pid, owner.child.pid);
      owner.child.kill("SIGKILL");
      await owner.exited;
      assert.ok(existsSync(lease));
      rmSync(join(data, "STOP"));
      const restarted = start(active, 41003);
      assert.equal(
        await restarted.message(),
        restarted.port,
        restarted.errors(),
      );
      assert.equal(pulse().pid, restarted.child.pid);
      assert.equal(pulse().phase, "online");
      writeFileSync(join(data, "STOP"), "paused");
      writeFileSync(pointer, next);
      const early = run(replacement, ...args);
      assert.equal(early.status, 1);
      assert.match(early.stderr, busy);
      assert.equal(pulse().pid, restarted.child.pid);
      restarted.child.send("tick");
      assert.equal(await restarted.message(), "released");
      const current = start(replacement, 41004);
      assert.equal(await current.message(), current.port, current.errors());
      assert.equal(restarted.child.exitCode, null);
      assert.equal(pulse().phase, "paused");
      restarted.child.send("timeout");
      assert.equal(await restarted.message(), "meters");
      assert.equal(pulse().pid, current.child.pid);
      current.child.send("cutoff");
      assert.equal(await current.message(), "drained");
      assert.equal(pulse().phase, "draining");
      const probe = new DatabaseSync(lease);
      try {
        probe.exec("BEGIN IMMEDIATE");
      } finally {
        probe.close();
      }
    } finally {
      await Promise.all(
        [...children].map(async (child) => {
          const closed = once(child, "close");
          child.kill("SIGKILL");
          await closed;
        }),
      );
    }
  },
);

for (const admitted of [false, true]) {
  test(
    "Linux handoff fences a protected decision " +
      (admitted ? "inside its transaction" : "before admission") +
      " across selection restoration",
    (t) => {
      const { dir, active, data, file, pointer, run } = fixture(t, true);
      const stop = join(data, "STOP");
      writeFileSync(stop, "paused");
      const folder = join(dir, "Conductor", "protected-operator");
      mkdirSync(folder);
      const { repositoryId: repository, branch } = targetFor("conductor")!;
      const release = "a".repeat(40);
      const operatorKey = "b".repeat(64);
      const evidence = Object.fromEntries(
        gates.map((gate) => {
          const record = JSON.stringify({
            gate,
            operator,
            repository,
            release,
            passed: true,
            record: "fixture",
          });
          writeFileSync(join(folder, gate + ".json"), record);
          return [gate, createHash("sha256").update(record).digest("hex")];
        }),
      );
      writeFileSync(
        join(folder, "qualification.json"),
        JSON.stringify({
          protocol: 1,
          purpose: "manual-protected-handoffs",
          version: first,
          operatorKey,
          policy: {
            operator,
            repository,
            branch,
            release,
            mode: "managed",
            automaticApproval: false,
            expires: Date.UTC(2027, 0, 1),
            evidence,
          },
        }),
      );
      // Keep the installed dashboard, authentication, worker lifecycle and
      // shared decision fence. Substitute a gated SQLite write for remote
      // observations and the receipt, on the worker's own queue connection.
      writeFileSync(
        join(active, "decision.mjs"),
        `
        import assert from "node:assert/strict";
        import { once } from "node:events";
        import { parentPort, workerData } from "node:worker_threads";
        import { protectedFence } from "./src/protected-control.ts";
        import { Queue } from "./src/state.ts";
        import { selectedRelease } from "./src/writer.ts";
        const fence = protectedFence(workerData.fence);
        const q = new Queue(${JSON.stringify(file)});
        const write = () => {
          q.db.exec("BEGIN IMMEDIATE");
          fence.enter();
          q.db.exec("INSERT INTO controls VALUES('test-decision','committed')");
        };
        if (${admitted}) write();
        parentPort.postMessage("waiting");
        await once(parentPort, "message");
        assert.equal(selectedRelease(), "${first}");
        if (!${admitted}) assert.throws(write, /Protected control unavailable/);
        q.db.exec(${admitted} ? "COMMIT" : "ROLLBACK");
        q.db.close();
      `,
      );
      const preload = join(active, "handoff.mjs");
      writeFileSync(
        preload,
        `
        import assert from "node:assert/strict";
        import processes from "node:child_process";
        import { createHmac } from "node:crypto";
        import { rmSync, writeFileSync } from "node:fs";
        import { Server } from "node:http";
        import { syncBuiltinESMExports } from "node:module";
        import { DatabaseSync } from "node:sqlite";
        import { mock } from "node:test";
        import { setImmediate as turn } from "node:timers/promises";
        import threads from "node:worker_threads";
        import { protectedFence } from "./src/protected-control.ts";
        ${leasePlatform}
        Date.now = () => Date.UTC(2026, 11, 27);
        mock.timers.enable({ apis: ["setInterval"] });
        const pointer = ${JSON.stringify(pointer)};
        const ready = Promise.withResolvers();
        let worker, fence, releases = 0;
        processes.spawn = () => assert.fail("Unexpected dispatch");
        threads.Worker = class extends threads.Worker {
          constructor(url, { workerData }) {
            assert.equal(workerData.kind, "protected-operator-v1");
            super(new URL("./decision.mjs", import.meta.url), {
              execArgv: [], workerData: { fence: workerData.fence },
            });
            worker = this;
            fence = protectedFence(workerData.fence);
            this.once("message", ready.resolve);
            this.once("error", error => { throw error; });
          }
        };
        syncBuiltinESMExports();
        function acquire() {
          const db = new DatabaseSync(${JSON.stringify(join(data, "supervisor.sqlite"))});
          try { db.exec("BEGIN IMMEDIATE"); } finally { db.close(); }
        }
        Object.defineProperty(process, "connected", { value: true });
        process.send = message => {
          assert.equal(message, "released");
          acquire(); // The launcher may replace us synchronously.
          releases++;
        };
        Server.prototype.listen = function () {
          setImmediate(async () => {
            this.emit("listening");
            rmSync(${JSON.stringify(stop)});
            const host = "127.0.0.1:43127";
            const request = (url, method, headers = {}) => new Promise(resolve => {
              this.emit("request", {
                url, method, headers: { host, origin: "http://" + host, ...headers },
              }, {
                setHeader() {}, writeHead() {}, end: resolve,
              });
            });
            const page = await request("/protected", "GET");
            const nonce = page.match(/nonce="(\\w+)"/)[1];
            const path = "/api/v1/protected/richard-berg/conductor/pull/33";
            const proof = createHmac("sha256", Buffer.from("${operatorKey}", "hex"))
              .update([nonce, "POST", path, "dashboard", "fixture"].join("\\n")).digest("hex");
            const result = request(path, "POST", {
              "x-control": nonce, "x-protocol": "1", "x-source": "dashboard",
              "x-selection": "fixture", "x-operator-proof": proof,
            });
            assert.equal(await Promise.race([ready.promise, result]), "waiting");
            writeFileSync(pointer, "${next}");
            mock.timers.tick(3000);
            assert.ok(fence.stopping);
            writeFileSync(pointer, "${first}");
            await turn();
            assert.equal(fence.draining, ${!admitted});
            assert.equal(releases, ${admitted ? 0 : 1});
            if (${admitted}) assert.throws(acquire, /locked/);
            worker.postMessage("finish");
            await result;
            await turn();
            assert.ok(fence.draining);
            assert.throws(() => fence.enter());
            assert.equal(releases, 1);
            console.log("handoff complete");
          });
          return this;
        };
      `,
      );
      const result = run(
        active,
        "--import",
        pathToFileURL(preload).href,
        "src/scheduler.ts",
      );
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /handoff complete/);
      const db = new DatabaseSync(file, { readOnly: true });
      try {
        assert.equal(
          db.prepare("SELECT value FROM controls WHERE name='test-decision'")
            .get()?.value,
          admitted ? "committed" : undefined,
        );
      } finally {
        db.close();
      }
    },
  );
}

test("paused supervisor starts only on the selected version and drains on replacement", (t) => {
  const { checkout, active, data, install, pointer, run, refused } = fixture(t);
  const replacement = install(next);
  writeFileSync(join(data, "STOP"), "paused");
  // Keep production port selection and simulation guards intact. Intercept
  // listen only in this disposable process and observe the real first step.
  const script = `
    import assert from "node:assert/strict";
    import { Server } from "node:http";
    import { writeFileSync } from "node:fs";
    import { DatabaseSync } from "node:sqlite";
    Date.now = () => Date.UTC(2026, 11, 27);
    const listen = Server.prototype.listen;
    Server.prototype.listen = function(port, host) {
      this.once("listening", () => setImmediate(() => {
        const db = new DatabaseSync(${JSON.stringify(join(data, "conductor.sqlite"))}, {readOnly:true});
        const row = db.prepare("SELECT phase,pid FROM pulses WHERE id='@supervisor'").get();
        db.close();
        assert.equal(row.phase, "paused");
        assert.equal(row.pid, process.pid);
        console.log("paused");
        writeFileSync(${JSON.stringify(pointer)}, process.argv[1]);
      }));
      return listen.call(this, 0, "127.0.0.1");
    };
    await import("./src/supervisor.ts");
  `;
  const args = ["--input-type=module", "-e", script];
  refused(checkout, ...args, next);
  for (const [folder, change] of [
    [active, next],
    [replacement, first],
  ] as const) {
    const result = run(folder, ...args, change);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /paused/);
    refused(folder, ...args, change);
  }
});

for (const outcome of ["paused", "completion", "timeout"]) {
  test(
    "release handoff " +
      (outcome === "paused"
        ? "closes immediately when paused with no children"
        : "keeps reads until worker " + outcome),
    // This wall-clock watchdog includes copying and importing the installed
    // release. The simulated clock below enforces the actual drain deadlines.
    { timeout: 60000 },
    async (t) => {
      // Exercise the installed release only. Avoid copying an unused checkout.
      const { active, data, file, pointer } = fixture(t, true);
      const source = (name: string) =>
        pathToFileURL(join(active, "src", name)).href;
      const stop = join(data, "STOP");
      writeFileSync(stop, "paused");
      writeFileSync(join(data, "delivery"), "");
      t.mock.timers.enable({
        apis: ["Date", "setInterval", "setTimeout"],
        now: Date.UTC(2026, 11, 27),
      });
      const { Queue: InstalledQueue }: typeof import("../src/state.ts") =
        await import(source("state.ts"));
      const seed = new InstalledQueue(file);
      seed.add({
        id: "board-tactus-71",
        project: "tactus",
        issue: 71,
        kind: "build",
        work: "issue",
        boardDigest: "1".repeat(64),
        priority: 1,
        base: "b".repeat(40),
        paths: [],
        objective: "Test drain",
      });
      seed.db.close();

      // Run the installed entry point with its real queue and HTTP listener.
      // Substitute only child processes, time and the production port.
      const children = new Map<string, EventEmitter>();
      const killed: string[] = [];
      const clear = t.mock.method(globalThis, "clearInterval");
      const spawn = t.mock.method(
        processes,
        "spawn",
        (_node: string, args: string[]) => {
          const child = Object.assign(new EventEmitter(), {
            pid: 123,
            exitCode: null,
            kill: () => {
              killed.push(args[1]!);
              child.emit("close", null);
            },
          });
          children.set(args[1]!, child);
          return child;
        },
      );
      const sync = t.mock.method(processes, "spawnSync", () =>
        assert.fail("unexpected notification"),
      );
      syncBuiltinESMExports();
      let server!: Server;
      const listen = Server.prototype.listen;
      t.mock.method(Server.prototype, "listen", function (this: Server) {
        server = this;
        return Reflect.apply(listen, this, [0, "127.0.0.1"]);
      });
      const signals = (["SIGINT", "SIGTERM"] as const).map((signal) => ({
        signal,
        before: process.listeners(signal),
      }));
      try {
        await import(source("supervisor.ts"));
        if (!server.listening) await once(server, "listening");
        const host = "127.0.0.1:43127";
        // Exercise Node's HTTP parser and real handlers without network access.
        function connection() {
          const chunks: Buffer[] = [];
          const socket = new Duplex({
            read() {},
            write(chunk, _encoding, done) {
              chunks.push(chunk);
              done();
            },
          });
          server.emit("connection", socket);
          return { socket, chunks };
        }
        async function send(path: string, method = "GET", headers = {}) {
          assert.ok(server.listening);
          const { socket, chunks } = connection();
          const finished = once(socket, "finish");
          socket.push(
            [
              method + " " + path + " HTTP/1.1",
              "Host: " + host,
              "Connection: close",
              "Content-Length: 0",
              ...Object.entries(headers).map(
                ([key, value]) => key + ": " + value,
              ),
              "",
              "",
            ].join("\r\n"),
          );
          await finished;
          socket.destroy();
          const [head, body] = Buffer.concat(chunks)
            .toString()
            .split("\r\n\r\n");
          return { status: Number(head!.split(" ")[1]), body: body! };
        }
        const state = async () => JSON.parse((await send("/state")).body);
        assert.equal((await state()).service, "paused");
        assert.equal(children.size, 0);
        if (outcome === "paused") {
          const closed = once(server, "close");
          writeFileSync(pointer, next);
          t.mock.timers.tick(3000);
          assert.equal(server.listening, false);
          await closed;
          assert.ok(existsSync(stop));
          assert.equal(spawn.mock.callCount(), 0);
          return;
        }
        rmSync(stop);
        t.mock.timers.tick(3000);
        const worker = children.get("work");
        assert.ok(worker);
        const admitted = spawn.mock.callCount();
        const page = await send("/projects");
        const preview = JSON.parse(
          (await send("/project-control/tactus")).body,
        );
        const headers = {
          origin: "http://" + host,
          "x-control": page.body.match(/nonce="(\w+)"/)![1]!,
          "x-request": preview.id,
        };
        assert.equal(
          (await send("/pause/tactus", "POST", headers)).status,
          200,
        );
        const resume = JSON.parse((await send("/project-control/tactus")).body);
        assert.equal(resume.action, "resume");
        const db = new DatabaseSync(file, { readOnly: true });
        try {
          const version = db.prepare("PRAGMA data_version");
          const before = version.get();
          writeFileSync(pointer, next);
          // Exercise both timer detection and a control arriving before the tick.
          if (outcome === "timeout") t.mock.timers.tick(3000);
          assert.equal(
            (await send("/pause/tactus", "POST", headers)).status,
            409,
          );
          assert.ok(clear.mock.callCount() > 0);
          writeFileSync(pointer, first);
          for (const route of [
            "/retry-reconciliation/board-tactus-71/1",
            "/api/v1/reverify/tactus/issues/71",
          ])
            assert.equal((await send(route, "POST", headers)).status, 403);
          assert.equal((await send("/project-control/tactus")).status, 503);
          assert.equal(
            (
              await send("/resume/tactus", "POST", {
                ...headers,
                "x-request": resume.id,
              })
            ).status,
            409,
          );
          for (const [name, child] of children) {
            if (name === "work" || name === "meters") continue;
            child.emit("error", Error("late failure"));
            child.emit("close", 1);
          }
          t.mock.timers.tick(80 * 60000);
          const view = await state();
          assert.equal(view.service, "draining");
          assert.equal(view.readOnly, true);
          assert.equal(view.upNext[0].wait, "Release handoff");
          assert.equal(
            db.prepare("SELECT project FROM paused_projects").get()?.project,
            "tactus",
          );
          assert.ok(
            view.projects.every((p: { control?: unknown }) => !p.control),
          );
          assert.equal((await send("/")).status, 200);
          assert.equal(spawn.mock.callCount(), admitted);
          assert.deepEqual(version.get(), before);

          const { socket: slow } = connection();
          slow.push("GET /state HTTP/1.1\r\n");
          const closed = once(server, "close");
          if (outcome === "timeout") t.mock.timers.tick(5 * 60000);
          else worker.emit("close", 1);
          assert.equal(server.listening, false);
          await closed;
          await setImmediate();
          assert.ok(slow.destroyed);
          t.mock.timers.tick(90 * 60000);
          assert.deepEqual(
            killed,
            outcome === "timeout" ? ["meters", "work"] : ["meters"],
          );
          assert.equal(spawn.mock.callCount(), admitted);
          assert.deepEqual(version.get(), before);
        } finally {
          db.close();
        }
      } finally {
        spawn.mock.restore();
        sync.mock.restore();
        // Restore real timers before publishing the built-in ESM bindings.
        // Later process tests wait on node:timers/promises.
        t.mock.timers.reset();
        syncBuiltinESMExports();
        for (const { signal, before } of signals)
          for (const listener of process.listeners(signal))
            if (!before.includes(listener)) process.off(signal, listener);
        if (server?.listening) {
          server.close();
          server.closeAllConnections();
        }
      }
    },
  );
}

test(
  "replacement serves the dashboard and dispatches while prior children finish",
  { timeout: 60000 },
  async (t) => {
    const { active, data, file, install, pointer, dir, run } = fixture(t);
    const replacement = install(next);
    const { status, stderr } = run(
      active,
      "--input-type=module",
      "-e",
      `
    import { Queue } from "./src/state.ts";
    const q = new Queue(${JSON.stringify(file)});
    for (const id of ["first", "second"]) {
      q.db.prepare("INSERT INTO jobs(id,project,task,priority,status) VALUES(?,?,?,1,'queued')")
        .run(id,"tactus", JSON.stringify({id, project:"tactus", kind:"audit", objective:"Check handoff", paths:[], base:"a".repeat(40)}));
    }
    q.db.close();
  `,
    );
    assert.equal(status, 0, stderr);
    const marker = (name: string) => join(dir, name);
    const waitFor = async (ready: () => boolean, reason: string) => {
      for (let i = 0; i < 200; i++) {
        if (ready()) return;
        await delay(50);
      }
      assert.fail(reason);
    };
    // Use one ephemeral loopback port across both releases. Keep the real
    // dashboard, supervisor, child lifetimes and queue. Stub external work.
    function start(cwd: string, port: number) {
      const dashboard = join(cwd, "src/dashboard.ts");
      writeFileSync(
        dashboard,
        readFileSync(dashboard, "utf8").replace("port = 43127", "port = 0") +
          `
        import { writeFileSync } from "node:fs";
        import { Server } from "node:http";
        Date.now = () => Date.UTC(2026,11,27);
        const listen = Server.prototype.listen;
        Server.prototype.listen = function () {
          this.once("listening", () => writeFileSync("port", String(this.address().port)));
          return listen.call(this, ${port}, "127.0.0.1");
        };
      `,
      );
      writeFileSync(
        join(cwd, "src/main.ts"),
        `
      import { existsSync, writeFileSync } from "node:fs";
      import { setTimeout as delay } from "node:timers/promises";
      import { Queue } from "./state.ts";
      const command = process.argv[2];
      const prior = ${cwd === active};
      const dir = ${JSON.stringify(dir + "/")};
      if (command === "work") {
        const q = new Queue(${JSON.stringify(file)});
        const id = prior ? "first" : "second";
        q.db.prepare("UPDATE jobs SET status='running',started=? WHERE id=? AND status='queued'")
          .run(Date.UTC(2026,11,27),id);
        q.db.close();
      }
      if (command === "work" || command === "integrate") {
        writeFileSync(command, "started");
        for (let i=0; i<900 && !existsSync(dir + "finish"); i++) await delay(50);
        writeFileSync(command + "-done", "done");
      }
    `,
      );
      return spawn(process.execPath, ["src/supervisor.ts"], {
        cwd,
        windowsHide: true,
        stdio: ["ignore", "ignore", "inherit"],
        env: {
          SystemRoot: process.env.SystemRoot,
          HOME: dir,
          USERPROFILE: dir,
          TEMP: dir,
          TMP: dir,
          LOCALAPPDATA: dir,
        },
      });
    }
    const old = start(active, 0);
    let current: ReturnType<typeof spawn> | undefined;
    const socket = new Socket();
    try {
      await waitFor(
        () =>
          existsSync(join(active, "work")) &&
          existsSync(join(active, "integrate")),
        "initial children",
      );
      const port = Number(readFileSync(join(active, "port"), "utf8"));
      const state = async () => {
        const response = await fetch("http://127.0.0.1:" + port + "/state", {
          signal: AbortSignal.timeout(3000),
        });
        assert.equal(response.status, 200);
        return (await response.json()) as {
          version: string;
          service: string;
          active: number;
        };
      };
      const url = "http://127.0.0.1:" + port;
      const page = await (await fetch(url)).text();
      const token = page.match(/nonce="(\w+)"/)![1]!;
      const headers = { "x-control": token };
      assert.equal((await fetch(url + "/state", { headers })).status, 200);
      assert.equal((await state()).version, first);
      // Both handlers belong to the same selected supervisor. Serving the
      // operator page does not authorize any protected operation.
      assert.equal((await fetch(url + "/protected")).status, 200);
      assert.equal(
        (await fetch(url + "/api/v1/protected/preview")).status,
        403,
      );
      // A client that never completes its headers cannot block handoff.
      socket.on("error", () => {});
      socket.connect(port, "127.0.0.1");
      await once(socket, "connect");
      socket.write("GET /state HTTP/1.1\r\n");
      writeFileSync(join(data, "STOP"), "paused");
      writeFileSync(pointer, next);
      // As in launch.pyw, start only after the original entry point returns.
      await waitFor(
        () => old.exitCode !== null,
        "launcher blocked by prior release",
      );
      assert.equal(old.exitCode, 0);
      current = start(replacement, port);
      await waitFor(
        () => existsSync(join(replacement, "port")),
        "replacement dashboard",
      );
      const paused = await state();
      assert.equal(paused.version, next);
      assert.equal(paused.service, "paused");
      assert.equal(paused.active, 1);
      assert.equal((await fetch(url + "/state", { headers })).status, 403);
      rmSync(join(data, "STOP"));
      await waitFor(
        () => existsSync(join(replacement, "work")),
        "replacement dispatch",
      );
      const online = await state();
      assert.equal(online.service, "online");
      assert.equal(online.active, 2);
      assert.ok(!existsSync(join(active, "work-done")));
      assert.ok(!existsSync(join(replacement, "integrate")));
      writeFileSync(marker("finish"), "");
      await waitFor(
        () =>
          existsSync(join(active, "work-done")) &&
          existsSync(join(active, "integrate-done")) &&
          existsSync(join(replacement, "integrate")),
        "singleton released",
      );
      assert.equal((await state()).version, next);
    } finally {
      socket.destroy();
      writeFileSync(marker("finish"), "");
      rmSync(pointer, { force: true });
      for (const child of [old, current]) {
        if (child && child.exitCode === null)
          await waitFor(() => child.exitCode !== null, "supervisor shutdown");
      }
    }
  },
);

test("installed monitoring starts only four readers, fences writes and cancels in-flight observations", t => {
  const {active,data,run,main,file}=fixture(t,true);
  const stop = join(data,"STOP");
  writeFileSync(stop,"private hold");
  main(active,"monitor","on");
  assert.equal(readFileSync(stop,"utf8"),"private hold");
  assert.match(main(active,"status"),/paused \(monitoring\)/);
  for(const args of [["resume"],["delivery","on"],["board-builds","on"],["once","premium-1","unowned"]]){
    const denied=run(active,"src/main.ts",...args);
    assert.notEqual(denied.status,0);
    assert.match(denied.stderr,/Read-only monitoring/);
  }
  const script = `
    import assert from "node:assert/strict";
    import processes from "node:child_process";
    import {EventEmitter} from "node:events";
    import {Server} from "node:http";
    import {syncBuiltinESMExports} from "node:module";
    import {mock} from "node:test";
    import {stopAll} from "./src/monitoring.ts";
    const launched=[],cancelled=[];
    mock.timers.enable({apis:["setInterval","setTimeout"]});
    processes.spawn=(_,args)=>{
      const [,name,grant]=args;
      assert.ok(grant);
      launched.push(name);
      const child=new EventEmitter();
      return Object.assign(child,{pid:99999999,exitCode:null,signalCode:null,kill(signal){
        assert.equal(signal,"SIGKILL");
        cancelled.push(name);
        child.emit("close",null);
      }});
    };
    syncBuiltinESMExports();
    Server.prototype.listen=function(){
      setImmediate(()=>{
        this.emit("listening");
        const expected=["meters","monitor-github","openrouter","sessions"];
        assert.deepEqual(launched.sort(),expected);
        stopAll();
        mock.timers.tick(1000);
        assert.deepEqual(cancelled.sort(),expected);
        mock.timers.tick(310000);
        assert.deepEqual(launched.sort(),expected);
        process.exit(0);
      });
      return this;
    };
    await import("./src/scheduler.ts");
  `;
  const result=run(active,"--input-type=module","-e",script);
  assert.equal(result.status,0,result.stderr);
  assert.ok(existsSync(stop));
  for(const flag of ["board-builds","delivery"]) assert(!existsSync(join(data,flag)));
  const db=new DatabaseSync(file);
  try{
    for(const table of ["jobs","deliveries","merge_entries","proposals","native_routes"])
      assert.equal(db.prepare("SELECT count(*) n FROM "+table).get()?.n,0);
    db.exec("BEGIN IMMEDIATE");
    main(active,"emergency-stop");
  }finally{db.close();}
  assert.doesNotMatch(main(active,"status"),/\(monitoring\)/);
});
