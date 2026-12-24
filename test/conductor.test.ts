import { test } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkTask,
  eligible,
  sanitizedEnv,
  cutoff,
  cost75,
  type Task,
  type Meter,
} from "../src/policy.ts";
import { Queue } from "../src/state.ts";
import { parseMeter } from "../src/host.ts";
import { accept } from "../src/response.ts";
const now = Date.parse("2026-12-24T00:00:00Z");
const task: Task = {
  id: "run",
  project: "monday-to-azure",
  kind: "audit",
  priority: 2,
  base: "1".repeat(40),
  objective: "audit",
  paths: [],
};
const meter = (weekly = 5, short?: number): Meter => ({
  at: now,
  owner: "premium",
  windows: [
    {
      windowDurationMins: 10080,
      usedPercent: weekly,
      resetsAt: now / 1000 + 86400,
    },
    ...(short === undefined
      ? []
      : [
          {
            windowDurationMins: 300,
            usedPercent: short,
            resetsAt: now / 1000 + 6000,
          },
        ]),
  ],
});
const queue = () => {
  const q = new Queue(":memory:");
  q.enroll("premium-1", meter());
  return q;
};
test("refuse missing, stale, wrong-tier and expired readings", () => {
  for (const m of [
    { ...meter(), windows: [] },
    { ...meter(), at: now - 120001 },
    meter(84),
    meter(0, 0),
    meter(NaN),
    {
      ...meter(),
      windows: [
        { windowDurationMins: 10080, usedPercent: 0, resetsAt: now / 1000 },
      ],
    },
  ])
    assert.equal(eligible(m, "premium-1", task, now, 3, 10), false);
  assert(
    !eligible({ ...meter(), at: cutoff }, "premium-1", task, cutoff, 3, 10),
  );
  assert(!eligible(meter(), "standard-1", task, now, 3, 10));
});
test("both windows and the interactive reserve bind", () => {
  assert(eligible(meter(3, 10), "standard-1", task, now, 3, 10));
  assert(!eligible(meter(3, 76), "standard-1", task, now, 3, 10));
  assert(!eligible(meter(84, 1), "standard-1", task, now, 3, 10));
  const m = meter(45);
  for (const w of m.windows) w.resetsAt = now / 1000 + 604800;
  assert(!eligible(m, "premium-1", task, now, 3, 10));
});
test("usage estimates reject invalid observations", () => {
  assert.equal(cost75([0, 1, 3, 4, 8, NaN], 6), 4);
  assert.equal(cost75([1, 2], 5), 5);
});
test("only approved Python paths are eligible for build tasks", () => {
  for (const t of [
    { ...task, id: "../escape" },
    { ...task, base: "main" },
    {
      ...task,
      kind: "build" as const,
      project: "tactus" as const,
      paths: ["x.py"],
    },
    { ...task, kind: "build" as const, paths: ["../top.py"] },
  ])
    assert.throws(() => checkTask(t));
});
test("an installed account binds once and cannot change via refresh", () => {
  const q = queue();
  assert.throws(() => q.enroll("premium-2", meter()));
  assert.throws(() =>
    q.claim("premium-1", { ...meter(), owner: "other" }, now),
  );
  assert.throws(() =>
    parseMeter({ type: "apiKey", email: "x", planType: "team" }, {}, now),
  );
});
test("priority, project locks and worker locks survive duplicate enqueue", () => {
  const q = queue();
  const second = { ...meter(), owner: "second" };
  q.enroll("premium-2", second);
  q.add(task);
  q.add(task);
  q.add({ ...task, id: "fast", priority: 1 });
  assert.equal(q.claim("premium-1", meter(), now)?.id, "fast");
  assert.equal(q.claim("premium-2", second, now), undefined);
  q.add({ ...task, id: "next", project: "tactus" });
  assert.equal(q.claim("premium-1", meter(), now), undefined);
  assert.equal(q.claim("premium-2", second, now)?.id, "next");
});
test("stale jobs park instead of silently rerunning", () => {
  const q = queue();
  q.add(task);
  q.claim("premium-1", meter(), now);
  const later = now + 91 * 60000;
  assert.equal(
    q.claim("premium-1", { ...meter(), at: later }, later),
    undefined,
  );
  assert.equal(q.status()[0]?.status, "held");
});
test("verified change requires a separate review, never publishes", () => {
  const q = queue();
  const build: Task = { ...task, kind: "build", paths: ["main.py"] };
  q.add(build);
  q.claim("premium-1", meter(), now);
  q.finish(build, "premium-1", "review", "ok", 100, meter(), meter(7));
  const review = q.claim("premium-1", meter(), now);
  assert(review && review.kind === "review");
  q.finish(review, "premium-1", "ready", "ok", 80, meter());
  assert(q.status().every((r) => r.status === "ready"));
  assert.equal(q.status()[1]?.weekly, 2);
});
test("child processes do not inherit provider keys or GitHub tokens", () => {
  const e = sanitizedEnv({
    OPENAI_API_KEY: "no",
    OPENROUTER_API_KEY: "no",
    ANTHROPIC_API_KEY: "no",
    GH_TOKEN: "no",
    Path: "yes",
  });
  assert.equal(e.Path, "yes");
  assert(!Object.values(e).includes("no"));
});
test("blocked output cannot count as success. Apply changes only after checking every replacement", () => {
  const dir = mkdtempSync(join(tmpdir(), "conductor-"));
  const file = join(dir, "a.py");
  writeFileSync(file, "one\ntwo\n");
  const build: Task = { ...task, kind: "build", paths: ["a.py"] };
  const edit = { path: "a.py", before: "one", after: "zero" };
  function response(verdict: string, edits: unknown[]) {
    writeFileSync(
      join(dir, "answer.json"),
      JSON.stringify({
        verdict,
        report: "A deliberately long and detailed synthetic test message.",
        edits,
      }),
    );
    accept(build, dir, dir);
  }
  assert.throws(() => response("blocked", []));
  assert.throws(() => response("complete", [edit, { ...edit, path: "b.py" }]));
  assert.throws(() => response("complete", [edit, edit]));
  assert.equal(readFileSync(file, "utf8"), "one\ntwo\n");
  response("complete", [edit]);
  assert.equal(readFileSync(file, "utf8"), "zero\ntwo\n");
});
