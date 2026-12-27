import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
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
