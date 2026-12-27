import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { checkRelease } from "../src/release-check.ts";
import { Queue } from "../src/state.ts";

test("release checks run against a private copy while the original queue stays paused", (t) => {
  const root = mkdtempSync(join(tmpdir(), "paused release-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const version = "20261226-000000-12345678";
  const data = join(root, "operator");
  const folder = join(root, "stage");
  const source = join(import.meta.dirname, "..");
  mkdirSync(data);
  new Queue(join(data, "conductor.sqlite")).db.close();
  for (const flag of ["STOP", "board-builds", "delivery"])
    writeFileSync(join(data, flag), "keep");
  mkdirSync(join(folder, "test"), { recursive: true });
  for (const name of [
    "src",
    "projects",
    "adapters",
    "package.json",
    "result.schema.json",
  ])
    cpSync(join(source, name), join(folder, name), { recursive: true });
  const manifest = JSON.stringify({ data, version });
  // Exercise both simulations in the same manifest-bearing layout as deployment.
  for (const name of [
    "scenario.ts",
    "simulation-dashboard.ts",
    "assignment-latency.test.ts",
    "reverify-request.test.ts",
  ])
    cpSync(join(source, "test", name), join(folder, "test", name));
  writeFileSync(join(folder, "release.json"), manifest);
  const probe = join(folder, "test", "probe.test.ts");
  writeFileSync(
    probe,
    `
    import assert from "node:assert/strict";
    import { readdirSync, writeFileSync } from "node:fs";
    import { join } from "node:path";
    import { data } from "../src/host.ts";
    import { snapshot } from "../src/dashboard.ts";
    import { Queue } from "../src/state.ts";
    assert.equal(process.env.RELEASE_TEST_SENTINEL, undefined);
    assert.deepEqual(readdirSync(data), []);
    const q = new Queue(":memory:");
    const view = snapshot(q);
    assert.equal(view.version, "${version}");
    assert.equal(view.paused, false);
    assert.equal(view.delivery, false);
    q.db.close();
    writeFileSync(join(data, "scratch"), "");
    writeFileSync("scratch", "");
    console.log("private probe ran");
  `,
  );
  const files: Record<string, string> = {};
  for (const name of readdirSync(folder, {
    recursive: true,
    encoding: "utf8",
  })) {
    const path = join(folder, name);
    if (statSync(path).isFile())
      files[name] = createHash("sha256")
        .update(readFileSync(path))
        .digest("hex");
  }
  writeFileSync(join(folder, "inventory.json"), JSON.stringify(files));
  // Reproduce validation/typescript/devcontainer.json even on hosted CI.
  const workerTemp = join(root, "node_modules", ".tmp");
  mkdirSync(workerTemp, { recursive: true });
  const run = () =>
    spawnSync(
      process.execPath,
      [join(source, "src", "release-check.ts"), version, data],
      {
        cwd: folder,
        encoding: "utf8",
        windowsHide: true,
        env: {
          ...process.env,
          ...(process.platform === "linux" ? { TMPDIR: workerTemp } : {}),
          RELEASE_TEST_SENTINEL: "private",
        },
      },
    );
  const result = run();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /private probe ran/);
  assert.deepEqual(readdirSync(workerTemp), []);
  assert.equal(readFileSync(join(folder, "release.json"), "utf8"), manifest);
  assert.equal(readFileSync(join(data, "STOP"), "utf8"), "keep");
  for (const dir of [folder, data])
    assert.ok(!readdirSync(dir).includes("scratch"));
  assert.throws(
    () => checkRelease(folder, "stale", data),
    /Unexpected release/,
  );
  writeFileSync(probe, "throw Error('failed staged probe')");
  assert.throws(() => checkRelease(folder, version, data), /checksum mismatch/);
  files[join("test", "probe.test.ts")] = createHash("sha256")
    .update(readFileSync(probe))
    .digest("hex");
  writeFileSync(join(folder, "inventory.json"), JSON.stringify(files));
  const failed = run();
  assert.notEqual(failed.status, 0);
  assert.match(failed.stdout, /failed staged probe/);
});
