import assert from "node:assert/strict";
import processes, { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { Server } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { Duplex } from "node:stream";
import { setImmediate } from "node:timers/promises";
import {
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

const first = "20261227-120000-11111111";
const next = "20261227-120100-22222222";
const refusal = /Use the selected Conductor release/;

function fixture(t: test.TestContext) {
  // Like release-check, keep executable TypeScript outside node_modules
  // when TMPDIR points into the Linux worker's dependency directory.
  const temp = realpathSync.native(tmpdir());
  const parent =
    process.platform === "linux" && temp.split("/").includes("node_modules")
      ? "/tmp"
      : temp;
  const dir = mkdtempSync(join(parent, "writer admission-"));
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
  copy(checkout);
  mkdirSync(data);
  writeFileSync(join(data, "supervisor-home.txt"), home + "\r\n");
  const active = install(first);
  writeFileSync(pointer, first + "\n");
  function run(cwd: string, ...args: string[]) {
    const result = spawnSync(process.execPath, args, {
      cwd,
      encoding: "utf8",
      windowsHide: true,
      timeout: 30000,
      env: {
        SystemRoot: process.env.SystemRoot,
        HOME: dir,
        USERPROFILE: dir,
        LOCALAPPDATA: dir,
        TMP: dir,
        TEMP: dir,
        TMPDIR: dir,
      },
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
    { timeout: 10000 },
    async (t) => {
      const { active, data, file, pointer } = fixture(t);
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
