import test from "node:test";
import assert from "node:assert/strict";
import { dependencyInputs, archivePayload } from "../src/intake.ts";
import { resumeUnstarted } from "../src/preflight.ts";
import { Queue } from "../src/state.ts";
test("fixture attributes do not invalidate the workspace install, ancestor attributes still do", () => {
  const tree = [
    "package.json",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    "packages/import/package.json",
    "packages/test-db/src/global-setup.ts",
    "packages/object-store/src/fixtures/garage.ts",
  ]
    .map((x) => "100644 blob " + "a".repeat(40) + "\t" + x)
    .join("\0");
  const key = (dir: string) =>
    dependencyInputs(
      tree +
        (dir
          ? "\0" +
            "100644 blob " +
            "b".repeat(40) +
            "\t" +
            dir +
            "/.gitattributes"
          : ""),
      "tactus",
    );
  assert.equal(
    key("packages/import/src/connectors/choirgenius/fixtures/shapes"),
    key(""),
  );
  for (const p of ["packages", "packages/import"])
    assert.notEqual(key(p), key(""));
});
test("only Git PAX comment metadata can be removed", () => {
  const base = "a".repeat(40),
    bytes = Buffer.alloc(2048);
  bytes.write("pax_global_header");
  bytes[156] = 103;
  bytes.write("52 comment=" + base + "\n", 512);
  bytes.write("actual bytes", 1024);
  assert.equal(
    archivePayload(bytes, base).subarray(0, 12).toString(),
    "actual bytes",
  );
  assert.throws(() => archivePayload(bytes, "b".repeat(40)));
  bytes[620] = 1;
  assert.throws(() => archivePayload(bytes, base));
});
test("preflight recovery rejects substantive failures", () => {
  const q = new Queue(":memory:");
  q.db
    .prepare(
      "INSERT INTO jobs(id,project,task,priority,status,reason) VALUES(?,?,?,0,'held','Specialist requested correction')",
    )
    .run("subject", "tactus", "{}");
  assert.throws(() => resumeUnstarted(q, "subject"), /unstarted/);
  q.db.close();
});
