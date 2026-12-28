import assert from "node:assert/strict";
import processes, { type SpawnOptions } from "node:child_process";
import { EventEmitter, once } from "node:events";
import fs, {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { spawnScheduled } from "../src/scheduled-command.ts";

function simulate(
  t: test.TestContext,
  platform: NodeJS.Platform = "linux",
  launch: "normal" | "wrong-session" | "handle-only" = "normal",
) {
  const pid = process.pid + 123;
  const child = Object.assign(new EventEmitter(), {
    pid,
    exitCode: null,
    signalCode: null,
    kill: t.mock.fn(),
  });
  const group = { parent: process.pid, pgid: pid, sid: pid, start: 12345 };
  const probes = { gone: false, denied: false };
  const signals: [number, string | number][] = [];
  const timeout = t.mock.fn();
  const closed: [number | null, boolean][] = [];
  t.mock.property(process, "platform", platform);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(
    processes,
    "spawn",
    (file: string, args: string[], options: SpawnOptions) => {
      assert.equal(file, "node");
      assert.deepEqual(args, ["src/main.ts", "integrate"]);
      assert.deepEqual(options, {
        cwd: "fixture",
        env: {},
        windowsHide: true,
        stdio: "ignore",
        detached: platform === "linux",
      });
      return child;
    },
  );
  t.mock.method(fs, "readFileSync", (path: string) => {
    assert.equal(path, `/proc/${pid}/stat`);
    const { parent, pgid, sid, start } = group;
    const prefix = [pid, "(child ) name)", "S", parent, pgid, sid];
    return [...prefix, ...Array(15).fill(0), start, 0].join(" ");
  });
  t.mock.method(process, "kill", (target: number, signal: string | number) => {
    signals.push([target, signal]);
    if (probes.denied) throw Object.assign(Error(), { code: "EPERM" });
    if (probes.gone) throw Object.assign(Error(), { code: "ESRCH" });
    return true;
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.reset();
    syncBuiltinESMExports();
  });
  spawnScheduled(
    "node",
    ["src/main.ts", "integrate"],
    { cwd: "fixture", env: {} },
    1000,
    timeout,
    (code, uncertain) => closed.push([code, uncertain]),
  );
  if (launch === "wrong-session") group.sid++;
  if (launch !== "handle-only") child.emit("spawn");
  return { pid, child, group, probes, signals, timeout, closed };
}

test("Linux timeout kills once and delays command release until the group exits", (t) => {
  const { pid, child, probes, signals, timeout, closed } = simulate(t);
  t.mock.timers.tick(999);
  assert.deepEqual(signals, []);
  t.mock.timers.tick(1);
  assert.deepEqual(signals, [[-pid, "SIGKILL"]]);
  assert.equal(timeout.mock.callCount(), 1);
  child.emit("exit", null);
  child.emit("close", null);
  assert.deepEqual(closed, []);
  probes.gone = true;
  t.mock.timers.tick(50);
  assert.deepEqual(closed, [[null, false]]);
  t.mock.timers.tick(10000);
  assert.deepEqual(signals.slice(1), [[-pid, 0], [-pid, 0]]);
  assert.equal(child.kill.mock.callCount(), 0);
});

test("a lingering group has a bounded observation window and no second signal", (t) => {
  const { child, signals, closed } = simulate(t);
  t.mock.timers.tick(1000);
  child.emit("close", null);
  for (let i = 0; i < 40; i++) t.mock.timers.tick(50);
  assert.deepEqual(closed, [[null, true]]);
  assert.ok(signals.slice(1).every(([, signal]) => signal === 0));
});

for (const field of ["parent", "pgid", "sid", "start"] as const) {
  test("Linux refuses all signals after a change in " + field, (t) => {
    const { child, group, signals, closed } = simulate(t);
    group[field]++;
    t.mock.timers.tick(1000);
    assert.deepEqual(signals, []);
    assert.equal(child.kill.mock.callCount(), 0);
    child.emit("close", null);
    assert.deepEqual(closed, [[null, true]]);
  });
}

test("a wrong session at launch never authorizes a signal", (t) => {
  const { child, group, signals } = simulate(t, "linux", "wrong-session");
  group.sid = child.pid;
  t.mock.timers.tick(1000);
  assert.deepEqual(signals, []);
  assert.equal(child.kill.mock.callCount(), 0);
});

test("a supervisor child handle alone never authorizes a group signal", (t) => {
  const { child, signals } = simulate(t, "linux", "handle-only");
  t.mock.timers.tick(1000);
  assert.deepEqual(signals, []);
  assert.equal(child.kill.mock.callCount(), 1);
});

test("a denied group kill falls back to the owned handle and reports uncertainty", (t) => {
  const { pid, child, probes, signals, closed } = simulate(t);
  probes.denied = true;
  t.mock.timers.tick(1000);
  child.emit("close", null);
  assert.deepEqual(signals, [[-pid, "SIGKILL"]]);
  assert.equal(child.kill.mock.callCount(), 1);
  assert.deepEqual(closed, [[null, true]]);
});

test("normal exit disarms the watchdog even before close", (t) => {
  const { child, timeout, signals, closed } = simulate(t);
  child.emit("exit", 3);
  t.mock.timers.tick(1000);
  child.emit("close", 3);
  assert.deepEqual(signals, []);
  assert.equal(timeout.mock.callCount(), 0);
  assert.equal(child.kill.mock.callCount(), 0);
  assert.deepEqual(closed, [[3, false]]);
});

test("Windows retains direct child timeout and immediate close handling", (t) => {
  const { child, timeout, signals, closed } = simulate(t, "win32");
  t.mock.timers.tick(1000);
  child.emit("close", null);
  assert.deepEqual(signals, []);
  assert.equal(timeout.mock.callCount(), 1);
  assert.deepEqual(child.kill.mock.calls[0]?.arguments, []);
  assert.deepEqual(closed, [[null, false]]);
});

test(
  "Linux kills a TERM-resistant command and grandchild but spares a sibling",
  { skip: process.platform !== "linux", timeout: 30000 },
  async (t) => {
    const cwd = mkdtempSync(join(tmpdir(), "scheduler-timeout-"));
    const options = { cwd, env: {} };
    // The stop file and lifetime cap also cover failures before the watchdog.
    const wait = `
      const fs = require("node:fs");
      setInterval(() => { if (fs.existsSync("stop")) process.exit(0); }, 25);
      setTimeout(() => process.exit(9), 15000);
    `;
    const resist = wait + `process.on("SIGTERM", () => {});`;
    const grandchild =
      resist +
      `
      fs.writeFileSync("pid", String(process.pid));
      fs.renameSync("pid", "ready");
    `;
    const leader =
      resist +
      `
      require("node:child_process").spawn(
        process.execPath, ["-e", ${JSON.stringify(grandchild)}], { stdio: "ignore" }
      );
    `;
    const sibling = processes.spawn(process.execPath, ["-e", wait], {
      ...options,
      stdio: "ignore",
    });
    const siblingClosed = once(sibling, "close");
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const timeout = t.mock.fn();
    const finished = t.mock.fn();
    const child = spawnScheduled(
      process.execPath,
      ["-e", leader],
      options,
      1000,
      timeout,
      finished,
    );
    const closed = once(child, "close");
    t.after(async () => {
      writeFileSync(join(cwd, "stop"), "");
      await Promise.allSettled([closed, siblingClosed]);
      rmSync(cwd, { recursive: true, force: true });
    });
    const ready = join(cwd, "ready");
    for (let i = 0; i < 200 && !existsSync(ready); i++) await delay(25);
    const descendant = Number(readFileSync(ready, "utf8"));
    assert.ok(child.pid && sibling.pid);
    function stat(pid: number) {
      const s = readFileSync(`/proc/${pid}/stat`, "utf8");
      const [state, parent, group, session] = s
        .slice(s.lastIndexOf(")") + 2)
        .split(" ");
      return {
        state,
        parent: Number(parent),
        group: Number(group),
        session: Number(session),
      };
    }
    assert.equal(stat(child.pid).group, child.pid);
    assert.equal(stat(descendant).parent, child.pid);
    assert.equal(stat(descendant).group, child.pid);
    assert.equal(stat(descendant).session, child.pid);
    assert.notEqual(stat(sibling.pid).group, child.pid);

    t.mock.timers.tick(1000);
    assert.equal(timeout.mock.callCount(), 1);
    assert.deepEqual(await closed, [null, "SIGKILL"]);
    for (let i = 0; i < 40 && !finished.mock.callCount(); i++) {
      await delay(50);
      t.mock.timers.tick(50);
    }
    assert.equal(finished.mock.callCount(), 1);
    // Container PID 1 may not reap the orphan. A zombie cannot do work.
    try {
      assert.match(stat(descendant).state!, /^[ZX]$/);
    } catch (error) {
      if (
        !(error instanceof Error && "code" in error && error.code === "ENOENT")
      )
        throw error;
    }
    assert.equal(sibling.exitCode, null);
    assert.equal(sibling.signalCode, null);
    writeFileSync(join(cwd, "stop"), "");
    assert.deepEqual(await siblingClosed, [0, null]);
  },
);
