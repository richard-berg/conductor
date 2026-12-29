import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { monitoring, stopAll, emergencyGeneration } from "../src/monitoring.ts";
import { pollMeters } from "../src/router.ts";
import { Queue } from "../src/state.ts";
import { snapshot } from "../src/dashboard.ts";
import { lanes } from "../src/policy.ts";

const at = Date.parse("2026-12-28T00:00:00Z");
test("monitoring is opt-in and tied to one stopped release with both gates off", (t) => {
  t.mock.method(Date, "now", () => at);
  const folder = mkdtempSync(join(tmpdir(), "monitor-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const control = monitoring(folder, "one");
  assert.throws(control.enable);
  const stop = join(folder, "STOP");
  writeFileSync(stop, "");
  assert.equal(control.current(), undefined);
  for (const flag of ["board-builds", "delivery"]) {
    writeFileSync(join(folder, flag), "on");
    assert.throws(control.enable);
    rmSync(join(folder, flag));
  }
  control.enable();
  const grant = control.current();
  assert.ok(grant);
  assert.equal(monitoring(folder, "two").current(), undefined);
  writeFileSync(stop, "paused again");
  assert.equal(control.current(), undefined);
  control.enable();
  assert.notEqual(control.current(), grant);
  const before = emergencyGeneration(folder);
  stopAll(folder);
  assert.notEqual(emergencyGeneration(folder), before);
  assert.equal(control.current(), undefined);
  assert.ok(existsSync(stop));
});
test("six slots show missing profiles and a cancelled reading cannot refresh one", async () => {
  const q = new Queue(":memory:");
  assert.deepEqual(
    snapshot(q, at).accounts.map((a) => a.lane),
    lanes,
  );
  assert.ok(snapshot(q, at).accounts.every((a) => a.status === "not enrolled"));
  const meter = {
    owner: "private",
    at,
    windows: [
      {
        usedPercent: 10,
        resetsAt: at / 1000 + 5000,
        windowDurationMins: 10080,
      },
    ],
  };
  q.connect("premium-1", meter, at);
  let active = true;
  const result = await pollMeters(
    q,
    async () => {
      active = false;
      return { ...meter, at: at + 60000 };
    },
    () => at + 60000,
    () => active,
  );
  assert.equal(result.verified, 0);
  assert.equal(
    snapshot(q, at + 60000).accounts[0]?.lastVerified,
    new Date(at).toISOString(),
  );
  assert.equal(q.status().length, 0);
  q.db.close();
});

test("meter-only enrollment verifies all six accounts without enabling any route", async () => {
  const q = new Queue(":memory:");
  for (const lane of lanes) {
    const windows = [10080, ...(lane.startsWith("standard") ? [300] : [])].map(
      (windowDurationMins) => ({
        windowDurationMins,
        resetsAt: at / 1000 + 500,
        usedPercent: 10,
      }),
    );
    q.connect(lane, { at, owner: "private-" + lane, windows }, at, lane, true);
  }
  assert.deepEqual(q.routes(), []);
  const results = await pollMeters(
    q,
    async (lane) => ({
      at: at + 60000,
      owner: "private-" + lane,
      windows: [10080, ...(lane.startsWith("standard") ? [300] : [])].map(
        (windowDurationMins) => ({
          windowDurationMins,
          resetsAt: at / 1000 + 500,
          usedPercent: 20,
        }),
      ),
    }),
    () => at + 60000,
  );
  assert.equal(results.verified, 6);
  assert(
    snapshot(q, at + 60000).accounts.every((a) => a.status === "meter only"),
  );
  assert.deepEqual(q.routes(), []);
  q.disable("standard-1");
  assert(!q.meterOnly("standard-1"));
  q.db.close();
});
