import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { scenario } from "./scenario.ts";
import { finishPanel } from "../src/quality.ts";
import {
  checkHarness,
  correction,
  harnessRecord,
  type Run,
} from "../src/harness.ts";

const code = `import unittest
from sdk import payload
class Challenge(unittest.TestCase):
    def test_message(self):
        # SDK value lookup: use pinned serializer casing
        self.assertEqual(payload["message"], "fixed")
`;
// Only the hard-coded synthetic fixture runs locally. Real challenges run in guests.
function run(dir: string, source: string, fields: string): Run {
  writeFileSync(join(dir, "sdk.py"), "payload = " + fields + "\n");
  writeFileSync(join(dir, "test_conductor_challenge.py"), source);
  const r = spawnSync(
    process.platform === "win32" ? "python" : "python3",
    ["-B", "-m", "unittest", "test_conductor_challenge.py"],
    { cwd: dir, encoding: "utf8", windowsHide: true },
  );
  assert.ifError(r.error);
  return { status: r.status, log: r.stdout + r.stderr };
}
const pin = {
  job: "panel-challenge",
  subject: "build",
  base: "a".repeat(40),
  patch: "b".repeat(64),
};
const bad = '{"Message":"old"}',
  good = '{"Message":"fixed"}';
test("Cantori #46 corrects the lookup once, catches the bad control and still needs review", async (t) => {
  const s = scenario(t);
  const original = run(s.root, code, good);
  assert.match(original.log, /KeyError: 'message'/);
  s.q.db.exec(
    "INSERT INTO jobs(id,project,task,priority,status) VALUES('build','cantori-attendance','{}',1,'review'),('build-review','cantori-attendance','{}',0,'queued'); INSERT INTO deliveries(root,project,job,stage,attempt,branch,updated) VALUES('build','cantori-attendance','build','review',1,'fixture',1)",
  );
  const check = () =>
    checkHarness(
      s.q,
      pin,
      code,
      original,
      async (side, source) => {
        s.effect(side, source);
        return run(s.root, source, side === "base" ? bad : good);
      },
      () => pin,
    );
  assert.equal(await check(), "corrected");
  s.restart();
  assert.equal(await check(), "corrected");
  assert.deepEqual(
    s.effects.map((e) => e.kind),
    ["base", "base", "candidate"],
  );
  const result = harnessRecord(s.q, pin.job)!;
  assert.equal(result.attempts, 1);
  assert.match(result.original.log, /KeyError/);
  assert.match(result.control!.log, /AssertionError/);
  assert.match(result.rerun!.log, /OK/);
  assert.equal(result.corrected, code.replace('"message"', '"Message"'));
  assert.equal(
    s.q.db.prepare("SELECT status FROM jobs WHERE id='build-review'").get()!
      .status,
    "queued",
  );
  assert.equal(
    s.q.db.prepare("SELECT attempt FROM deliveries").get()!.attempt,
    1,
  );
  await assert.rejects(
    () =>
      checkHarness(
        s.q,
        { ...pin, patch: "c".repeat(64) },
        code,
        original,
        async () => original,
        () => pin,
      ),
    /changed/,
  );
});

test("unclear failures, assertion weakening and a nondiscriminating control stay unresolved", async (t) => {
  const s = scenario(t),
    original = run(s.root, code, good);
  for (const source of [
    code.replace(
      "# SDK value lookup: use pinned serializer casing",
      "# Key spelling is part of the contract",
    ),
    code.replace("assertEqual", "assertTrue"),
    code.replace('"fixed"', 'payload["Message"]'),
    code.replace("assertEqual", "assertNotEqual"),
  ]) {
    assert.equal(correction(source, original), undefined);
  }
  const res = await checkHarness(
    s.q,
    pin,
    code,
    original,
    async (side, source) => {
      assert.equal(side, "base");
      return run(s.root, source, good);
    },
    () => pin,
  );
  assert.equal(res, "unresolved");
  assert.equal(harnessRecord(s.q, pin.job)!.rerun, undefined);
});
for (const failure of [
  "repeat",
  "product",
  "stale",
  "interrupted",
  "assertion",
] as const)
  test(
    "review challenge handles " +
      failure +
      " without another product or fixture repair",
    async (t) => {
      const s = scenario(t);
      const original = run(
        s.root,
        code,
        failure === "assertion" ? '{"message":"old"}' : good,
      );
      s.q.db.exec(
        "INSERT INTO jobs(id,project,task,priority,status) VALUES('build','cantori-attendance','{}',1,'review'),('build-review','cantori-attendance','{}',0,'queued'); INSERT INTO deliveries(root,project,job,stage,attempt,branch,updated) VALUES('build','cantori-attendance','build','review',1,'fixture',1)",
      );
      let changed = false;
      const check = () =>
        checkHarness(
          s.q,
          pin,
          code,
          original,
          async (side, source) => {
            s.effect(side, source);
            if (side === "candidate") {
              if (failure === "stale") changed = true;
              if (failure === "interrupted") throw Error("interrupted");
              if (failure === "repeat") return run(s.root, source, "{}");
            }
            return run(s.root, source, bad);
          },
          () => (changed ? { ...pin, patch: "d".repeat(64) } : pin),
        );
      if (failure === "stale") await assert.rejects(check, /changed/);
      else if (failure === "interrupted")
        await assert.rejects(check, /interrupted/);
      else
        assert.equal(
          await check(),
          failure === "repeat" ? "unresolved" : "product",
        );
      s.restart();
      if (!changed) assert.notEqual(await check(), "corrected");
      const record = harnessRecord(s.q, pin.job)!;
      assert.equal(record.attempts, failure === "assertion" ? 0 : 1);
      assert.equal(s.effects.length, failure === "assertion" ? 0 : 3);
      s.q.tx(() =>
        finishPanel(
          s.q,
          {
            id: pin.job,
            subject: pin.subject,
            specialist: "challenge",
            kind: "audit",
            base: pin.base,
            paths: [],
            priority: 0,
            objective: "Independent check",
            project: "cantori-attendance",
          },
          false,
        ),
      );
      assert.equal(
        s.q.db.prepare("SELECT attempt FROM deliveries").get()!.attempt,
        1,
      );
      assert.equal(
        s.q.db.prepare("SELECT stage FROM deliveries").get()!.stage,
        "held",
      );
      assert.match(
        String(
          s.q.db
            .prepare("SELECT reason FROM jobs WHERE id='build-review'")
            .get()!.reason,
        ),
        /Engineering/,
      );
      assert.equal(
        s.q.db.prepare("SELECT count(*) n FROM notices").get()!.n,
        1,
      );
    },
  );
