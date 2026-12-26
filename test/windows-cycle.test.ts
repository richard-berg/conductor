import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test(
  "windowless launcher waits for the pinned Node cycle and propagates its exit code",
  { skip: process.platform !== "win32" },
  (t) => {
    const root = mkdtempSync(join(tmpdir(), "conductor cycle & test-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const src = join(root, "src");
    mkdirSync(src);
    // A private temp directory may inherit the checkout's module type.
    writeFileSync(join(root, "package.json"), '{"type":"commonjs"}');
    const launcher = join(src, "cycle.pyw");
    copyFileSync(join(import.meta.dirname, "../src/cycle.pyw"), launcher);
    writeFileSync(
      join(src, "main.ts"),
      [
        'const fs = require("node:fs");',
        "setTimeout(() => {",
        '  fs.writeFileSync("receipt.json", JSON.stringify([process.execPath, ...process.argv.slice(2)]));',
        "  process.exitCode = 37;",
        "}, 100);",
      ].join("\n"),
    );
    const launch = (node: string) =>
      spawnSync("pythonw.exe", ["-I", "-S", launcher, node], {
        cwd: src,
        windowsHide: true,
        timeout: 15000,
        encoding: "utf8",
      });
    const result = launch(process.execPath);
    assert.ifError(result.error);
    assert.equal(result.status, 37);
    assert.deepEqual(
      JSON.parse(readFileSync(join(root, "receipt.json"), "utf8")),
      [process.execPath, "cycle"],
    );
    assert.equal(launch("node.exe").status, 2);
  },
);
