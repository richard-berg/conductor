import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { assertCandidateBytes } from "../src/projects.ts";

const guest = "a".repeat(64);
const paths = ["src/a.ts", "src/b.ts", "test.ts"];
function record(path: string, bytes: string) {
  return createHash("sha256").update(bytes).digest("hex") + " *" + path;
}
function fixture(t: test.TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), "candidate-bytes-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, "src"));
  const rows = paths.map((path, i) => {
    const bytes = i === 2 ? "" : path + "\r\n";
    writeFileSync(join(cwd, path), bytes);
    return record(path, bytes);
  });
  return { cwd, rows };
}

test("a successful suite checks every candidate file in one guest command", (t) => {
  const { cwd, rows } = fixture(t);
  const calls: string[][] = [];
  assertCandidateBytes(guest, cwd, paths, (cmd, args) => {
    calls.push([cmd, ...args]);
    return rows.join("\n");
  });
  assert.deepEqual(calls, [
    [
      "docker",
      "exec",
      "-w",
      "/source",
      guest,
      "sha256sum",
      "--binary",
      "--",
      ...paths,
    ],
  ]);
});

test("verification rejects partial, ambiguous or changed guest records", (t) => {
  const { cwd, rows } = fixture(t);
  const [a, b, c] = rows;
  for (const output of [
    [],
    [a, b],
    [a, b, c, a],
    [a, a, c],
    [b, a, c],
    [a, b!.replace("src/b.ts", "src/B.ts"), c],
    [a, b, record("test.ts", "changed")],
    [a, b!.slice(0, 64), c],
  ])
    assert.throws(
      () => assertCandidateBytes(guest, cwd, paths, () => output.join("\n")),
      /Verification changed candidate bytes/,
    );
  assert.throws(
    () =>
      assertCandidateBytes(guest, cwd, paths, () => {
        throw Error("guest exited");
      }),
    /guest exited/,
  );
});

test("empty or missing host inputs fail before starting a guest command", (t) => {
  const { cwd } = fixture(t);
  const unexpected = () => assert.fail("unexpected guest command");
  assert.throws(
    () => assertCandidateBytes(guest, cwd, [], unexpected),
    /No edits to verify/,
  );
  assert.throws(
    () =>
      assertCandidateBytes(guest, cwd, [...paths, "missing.ts"], unexpected),
    { code: "ENOENT" },
  );
});

test("a single-file repair needs fresh bytes on both sides", (t) => {
  const { cwd, rows } = fixture(t);
  const check = () =>
    assertCandidateBytes(guest, cwd, ["src/a.ts"], () => rows[0]!);
  check();
  writeFileSync(join(cwd, "src/a.ts"), "repair\n");
  assert.throws(check, /Verification changed candidate bytes/);
  rows[0] = record("src/a.ts", "repair\n");
  check();
});
