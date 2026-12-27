import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { Socket } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { createHash } from "node:crypto";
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

test("replacement serves the dashboard and dispatches while prior children finish", async (t) => {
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
});
