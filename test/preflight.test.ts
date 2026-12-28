import test from "node:test";
import assert from "node:assert/strict";
import { dependencyInputs, archivePayload } from "../src/intake.ts";
import {
  deferInfrastructure,
  resumeUnstarted,
  wakeRetries,
} from "../src/preflight.ts";
import {
  inspectionRequired,
  requireInspection,
} from "../src/assignment-gates.ts";
import { rememberBuild } from "../src/inflight.ts";
import { guestUnavailable } from "../src/linux.ts";
import type { Task } from "../src/policy.ts";
import { scenario } from "./scenario.ts";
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

const planned: Task = {
  id: "goal-retire-helper-0",
  proposal: "retire-helper",
  project: "beancount-household",
  kind: "build",
  work: "goal",
  priority: 1,
  objective: "Retire the obsolete helper",
  base: "a".repeat(40),
  paths: ["src/old.py"],
  create: [],
  remove: ["src/old.py"],
};

test("a retry keeps the planned deletion and the delivery's inspection stop", async (t) => {
  const s = scenario(t);
  const repair = { ...planned, id: "repair-helper" };
  s.q.add(planned);
  s.q.add(repair);
  s.q.db.exec("UPDATE jobs SET status='held'");
  s.q.db
    .prepare(
      "INSERT INTO deliveries(root,project,job,stage,attempt,branch,updated) VALUES(?,?,?,'repairing',1,'branch',?)",
    )
    .run(planned.id, planned.project, repair.id, s.now);
  requireInspection(s.q, planned.id, "request");
  rememberBuild(s.q, repair);
  assert.ok(s.q.tx(() => deferInfrastructure(s.q, repair, guestUnavailable)));
  s.restart();
  wakeRetries(s.q, s.now + 600000);
  const row = s.q.db
    .prepare(
      "SELECT j.task,d.root,d.attempt FROM jobs j JOIN deliveries d ON d.job=j.id WHERE j.status='queued'",
    )
    .get()!;
  const retry: Task = JSON.parse(String(row.task));
  assert.notEqual(retry.id, repair.id);
  assert.deepEqual(retry, { ...repair, id: retry.id });
  assert.equal(row.attempt, 1);
  assert.equal(row.root, planned.id);
  assert.ok(inspectionRequired(s.q, planned.id));
  s.restart();
  s.reply(retry.id, "held");
  await s.workers(1);
  assert.equal(s.effects.length, 1);
  assert.equal(s.q.status().find((j) => j.id === retry.id)?.status, "held");
  assert.ok(inspectionRequired(s.q, planned.id));
  s.q.db
    .prepare("INSERT INTO controls VALUES(?,?)")
    .run("writer-instruction:" + retry.id, "Keep the public interface");
  assert.equal(
    s.q.tx(() => deferInfrastructure(s.q, retry, guestUnavailable)),
    false,
  );
  assert.equal(
    s.q.db.prepare("SELECT job FROM deliveries").get()?.job,
    retry.id,
  );
});

test("a selected goal cannot shed its managed deletion restriction by retrying", (t) => {
  const q = new Queue(":memory:");
  t.after(() => q.db.close());
  q.add(planned);
  q.db.exec("UPDATE jobs SET status='held'");
  q.db
    .prepare("INSERT INTO controls VALUES(?,?)")
    .run("main-assignment:" + planned.project + ":" + planned.id, "incident");
  assert.throws(() => rememberBuild(q, planned), /authority changed/);
  assert.equal(
    q.tx(() => deferInfrastructure(q, planned, guestUnavailable)),
    false,
  );
  assert.equal(q.status().length, 1);
});

test("restart checks both predecessors before waking a saved infrastructure retry", (t) => {
  const s = scenario(t);
  s.q.add(planned);
  let job = planned;
  for (let attempt = 0; attempt < 2; attempt++) {
    s.q.db.exec("UPDATE jobs SET status='held'");
    assert.ok(s.q.tx(() => deferInfrastructure(s.q, job, guestUnavailable)));
    s.advance(300000);
    if (attempt === 0) {
      wakeRetries(s.q, s.now);
      const row = s.q.db
        .prepare("SELECT task FROM jobs WHERE status='queued'")
        .get();
      job = JSON.parse(String(row?.task));
    }
  }
  // Reproduce the persisted state of a retry reserved by an older release.
  requireInspection(s.q, planned.id, "original-stop");
  s.restart();
  wakeRetries(s.q, s.now);
  wakeRetries(s.q, s.now);
  assert.deepEqual(
    s.q.status().map((r) => r.status),
    ["held", "held", "held"],
  );
  assert.equal(s.q.db.prepare("SELECT count(*) n FROM notices").get()?.n, 1);
});
