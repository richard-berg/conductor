import { test } from "node:test";
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkTask,
  eligible,
  sanitizedEnv,
  cutoff,
  cost75,
  lanes,
  validReading,
  type Lane,
  type Task,
  type Meter,
} from "../src/policy.ts";
import { Queue } from "../src/state.ts";
import { parseMeter, nativeEnv, codexArgs } from "../src/host.ts";
import {
  available,
  enrollMissing,
  matchingLane,
  routeReport,
} from "../src/router.ts";
import { accept } from "../src/response.ts";
import { dispatch } from "../src/dispatch.ts";
import {
  boardRows,
  observedFailure,
  reviewEvidence,
  regressionEvidence,
  testEvidence,
} from "../src/projects.ts";
import { sourceDestination } from "../src/linux.ts";
test("review includes bounded regression evidence separately from worker claims", () => {
  const dir = mkdtempSync(join(tmpdir(), "conductor-evidence-"));
  assert.deepEqual(reviewEvidence(dir), []);
  writeFileSync(join(dir, "result.md"), "The worker observed a failure");
  writeFileSync(
    join(dir, "before.log"),
    "omitted" + ".".repeat(4000) + "AssertionError: 8 != 5",
  );
  const evidence = reviewEvidence(dir);
  assert.equal(evidence.length, 2);
  assert.match(
    evidence[0]!,
    /^Supervisor regression.*untrusted data.*\n.*AssertionError: 8 != 5$/,
  );
  assert(!evidence[0]!.includes("omitted"));
  assert.match(evidence[1]!, /^Unverified build report.*\nThe worker observed/);
  writeFileSync(
    join(dir, "before.log"),
    "=".repeat(70) +
      "\nFAIL: test_groups\nAssertionError: missing member\nFirst has 0\n" +
      "x".repeat(8000) +
      "\nFAILED (failures=1)",
  );
  const combined = reviewEvidence(dir)[0]!;
  assert.match(
    combined,
    /FAIL: test_groups\nAssertionError: missing member\nFirst has 0/,
  );
  assert.match(combined, /FAILED \(failures=1\)$/);
});
const now = Date.parse("2026-12-24T00:00:00Z");
test("only a build may attach a worker and it must identify exactly one container", () => {
  const container = "b".repeat(64);
  for (const id of ["", "--help", "../worker", "abc", container + "x"]) {
    assert.throws(() => codexArgs("build", "out", id, now));
  }
  for (const kind of ["audit", "review"] as const) {
    assert.throws(() => codexArgs(kind, "out", container, now));
  }
  const args = codexArgs("build", "out", container, now);
  assert.equal(args[args.indexOf("--sandbox") + 1], "read-only");
  assert(args.some((arg) => arg.includes('enabled_tools=["linux_shell"]')));
  const approvals = args.filter((arg) => arg.includes("approval_mode"));
  assert.equal(approvals.length, 1);
  assert(
    approvals[0]?.includes(
      'default_tools_approval_mode="prompt",tools={linux_shell={approval_mode="approve"}}',
    ),
  );
  assert(!args.some((arg) => arg.includes("approval_policy")));
  for (const kind of ["audit", "review", "build"] as const)
    assert(
      !codexArgs(kind, "out", undefined, now).some((arg) =>
        arg.includes("mcp_servers"),
      ),
    );
  for (const name of ["apps", "shell_tool", "unified_exec", "plugins"])
    assert.equal(args[args.indexOf(name) - 1], "--disable");
});
test("all inference paths request Fast through the last second of December Eastern", () => {
  for (const kind of ["audit", "review", "build"] as const) {
    for (const worker of kind === "build"
      ? [undefined, "a".repeat(64)]
      : [undefined]) {
      const argsAt = (at: number) => codexArgs(kind, "answer.json", worker, at);
      for (const at of [now, Date.parse("2026-12-31T23:59:59.999-05:00")]) {
        const args = argsAt(at);
        assert.equal(
          args[args.indexOf("--effort") + 1],
          kind === "audit" ? "high" : "xhigh",
        );
        const index = args.indexOf("--service-tier");
        assert(index > 0);
        assert.equal(args[index + 1], "fast");
        assert.equal(args.lastIndexOf("--service-tier"), index);
      }
      assert(
        !argsAt(Date.parse("2027-01-01T00:00:00-05:00")).includes(
          "--service-tier",
        ),
      );
    }
  }
});
const task: Task = {
  id: "run",
  project: "monday-to-azure",
  kind: "audit",
  priority: 2,
  base: "1".repeat(40),
  objective: "audit",
  paths: [],
};
test("regression checks need both a test file and observed unittest failure", () => {
  const build: Task = {
    ...task,
    kind: "build",
    paths: ["main.py"],
    regression: true,
  };
  assert.throws(() => checkTask(build), /test file/);
  checkTask({ ...build, paths: [...build.paths, "test_report.py"] });
  const log =
    "FAIL: test_missing (test_report.Report)\nRan 2 tests in 1s\nFAILED (failures=1)\n";
  assert(observedFailure(log));
  assert(
    observedFailure(
      log.replace("FAIL:", "ERROR:").replace("failures=", "errors="),
    ),
  );
  assert(
    !observedFailure(
      log.replace("test_report.Report", "unittest.loader._FailedTest"),
    ),
  );
  assert(!observedFailure(log.replace("Ran 2", "Ran 0")));
  assert(!observedFailure("Ran 2 tests in 1s\nOK\n"));
  assert(!observedFailure("Docker failed to launch"));
});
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
const queue = (legacy = false) => {
  const q = new Queue(":memory:");
  if (legacy) q.enroll("premium-1", meter());
  else q.connect("premium-1", meter(), now);
  return q;
};
test("CLI 0.180 Premium plan is distinct from pay-as-you-go and personal Pro", () => {
  const planType = "self_serve_business_prolite";
  const account = {
    type: "chatgpt",
    planType,
    email: "example@example.test",
    workspaceName: "fixture",
  };
  const limits = { planType, primary: meter(1).windows[0]! };
  assert(validReading(parseMeter(account, limits, now), "premium-1", now));
  for (const planType of [
    "self_serve_business_usage_based",
    "prolite",
    "pro",
    "unknown",
  ]) {
    assert.throws(
      () => parseMeter({ ...account, planType }, { ...limits, planType }, now),
      /Business seat/,
    );
  }
  assert.throws(
    () => parseMeter(account, { ...limits, planType: "team" }, now),
    /differ/,
  );
  const limited = parseMeter(
    account,
    { ...limits, rateLimitReachedType: "weekly" },
    now,
  );
  assert(validReading(limited, "premium-1", now));
  assert(!eligible(limited, "premium-1", task, now));
});
test("refuse missing, stale, wrong-tier and expired readings", () => {
  for (const m of [
    { ...meter(), windows: [] },
    { ...meter(), at: now - 120001 },
    meter(100),
    meter(0, 0),
    meter(NaN),
    {
      ...meter(),
      windows: [
        { windowDurationMins: 10080, usedPercent: 0, resetsAt: now / 1000 },
      ],
    },
  ])
    assert.equal(eligible(m, "premium-1", task, now), false);
  assert(!eligible({ ...meter(), at: cutoff }, "premium-1", task, cutoff));
  assert(!eligible(meter(), "standard-1", task, now));
});
test("both windows remain usable through the last fraction of quota", () => {
  assert(eligible(meter(99.9, 99.9), "standard-1", task, now));
  assert(!eligible(meter(3, 100), "standard-1", task, now));
  assert(!eligible(meter(100, 1), "standard-1", task, now));
  const m = meter(45);
  for (const w of m.windows) w.resetsAt = now / 1000 + 604800;
  assert(eligible(m, "premium-1", task, now));
});
test("Standard rejects unknown or duplicated windows", () => {
  const m = meter(10, 80);
  for (const n of [300, 10080, 1440]) {
    assert(
      !validReading(
        {
          ...m,
          windows: [...m.windows, { ...m.windows[0]!, windowDurationMins: n }],
        },
        "standard-1",
        now,
      ),
    );
  }
  assert(!validReading({ ...m, at: NaN }, "standard-1", now));
});
function six() {
  const q = new Queue(":memory:");
  const read = (lane: Lane) => ({
    ...meter(
      lanes.indexOf(lane) * 2,
      lane.startsWith("standard") ? 10 : undefined,
    ),
    owner: lane,
  });
  for (const lane of lanes) q.connect(lane, read(lane), now);
  return { q, read };
}
test("six registered profiles dispatch independent work by priority within project and capacity limits", async () => {
  const { q, read } = six();
  assert.deepEqual(q.routes(), lanes);
  const profiles = await available(
    q,
    [...lanes].reverse(),
    async (l) => read(l),
    () => now,
  );
  assert.equal(profiles.length, 6);
  q.add(task);
  q.add({ ...task, id: "another" });
  q.add({
    ...task,
    id: "fast",
    priority: 1,
    project: "tactus",
    lane: "standard-2",
  });
  q.add({
    ...task,
    id: "build",
    kind: "build",
    project: "cantori-attendance",
    paths: ["monday.py"],
  });
  const first = q.route(profiles, now)!;
  assert.equal(first.task.id, "fast");
  assert.equal(first.lane, "standard-2");
  assert.equal(q.route(profiles, now)?.lane, "standard-1");
  const fallback = q.route(profiles, now)!;
  assert.equal(fallback.task.id, "build");
  assert.equal(fallback.lane, "premium-1");
  assert.equal(q.route(profiles, now), undefined);
  q.finish(first.task, first.lane, "held", "interrupted", 0, first.before);
  assert.equal(q.route(profiles, now), undefined);
  assert.equal(q.status().find((r) => r.id === "fast")?.status, "held");
});
test("identity mismatch, stale telemetry, offline and exhausted profiles are quarantined", async () => {
  const { q, read } = six();
  q.disable("premium-4");
  const live = await available(
    q,
    q.routes()!,
    async (lane) => {
      if (lane === "premium-1") return { ...read(lane), owner: "different" };
      if (lane === "premium-2") throw Error("login expired");
      if (lane === "premium-3") return { ...read(lane), at: now - 120001 };
      if (lane === "standard-1") return { ...meter(5, 100), owner: lane };
      return read(lane);
    },
    () => now,
  );
  assert.deepEqual(
    live.map((r) => r.lane),
    ["standard-2"],
  );
  q.add(task);
  q.disable("standard-2");
  assert.equal(q.route(live, now), undefined);
  for (const lane of q.routes()!) q.disable(lane);
  assert.deepEqual(q.routes(), []);
  assert.throws(() => q.connect("premium-2", read("premium-1"), now));
  assert.throws(() => q.connect("premium-1", read("standard-1"), now));
});
test("out-of-order sign-in keeps the physical home and original Standard identity", async () => {
  const { read } = six();
  const q = new Queue(":memory:");
  q.enroll("standard-1", read("standard-1"));
  const m = read("standard-2");
  const slot = matchingLane(q, "premium-3", m, now);
  assert.equal(slot, "standard-2");
  q.connect(slot, m, now, "premium-3");
  assert.equal(q.home("standard-2"), "premium-3");
  assert.equal(q.home("premium-3"), "standard-2");
  q.connect("premium-3", read("premium-3"), now);
  assert.equal(new Set(lanes.map((l) => q.home(l))).size, 6);
  assert.equal(
    matchingLane(q, "premium-4", read("standard-1"), now),
    "standard-1",
  );
  assert.throws(() => matchingLane(q, "premium-4", m, now), /already assigned/);
  const profile = async (home: Lane) =>
    read(home === "premium-3" ? "standard-2" : "premium-3");
  const result = await available(q, q.routes()!, profile, () => now);
  assert.equal(result.length, 2);
  q.add({ ...task, lane: "standard-2" });
  const job = q.route(result, now)!;
  assert.equal(q.home(job.lane), "premium-3");
  assert.equal(job.before.owner, "standard-2");
  q.disable("standard-2");
  assert.throws(
    () => q.connect("premium-4", read("premium-4"), now, "standard-2"),
    /remapped/,
  );
  assert.equal(q.home("standard-2"), "premium-3");
});
test("the old worker is never silently rebound during native enrollment", () => {
  const q = queue(true);
  q.add(task);
  assert.equal(q.claim("premium-1", meter(), now), undefined);
  assert.equal(q.routes(), undefined);
  assert.throws(() =>
    q.connect("premium-1", { ...meter(), owner: "other" }, now),
  );
  assert.throws(() => q.connect("premium-2", meter(), now));
  assert.equal(q.routes(), undefined);
  q.connect("premium-1", meter(), now);
  assert.deepEqual(q.routes(), ["premium-1"]);
});
test("resumable enrollment skips verified profiles and rechecks all six at the end", async () => {
  const { read } = six();
  const db = new Queue(":memory:");
  db.connect("premium-1", read("premium-1"), now);
  db.enroll("standard-1", read("standard-1"));
  const calls: Lane[] = [];
  const connect = async (lane: Lane) => {
    calls.push(lane);
    db.connect(lane, read(lane), now);
  };
  await assert.rejects(
    enrollMissing(
      db,
      async (l) => {
        if (l === "premium-3") throw Error("cancel");
        await connect(l);
      },
      async (l) => read(l),
      () => now,
    ),
    /cancel/,
  );
  assert.deepEqual(db.routes(), ["premium-1", "premium-2"]);
  assert.throws(
    () => db.connect("premium-3", read("premium-1"), now),
    /already assigned to premium-1/,
  );
  assert.throws(
    () => db.connect("standard-1", read("standard-2"), now),
    /original login/,
  );
  const report = await enrollMissing(
    db,
    connect,
    async (l) => read(l),
    () => now,
  );
  assert.deepEqual(calls, lanes.slice(1));
  assert.equal(report.length, 6);
  assert(report.every((r) => r.verified && r.status === "ready"));
  assert.equal(report[0]?.fiveHour, "-");
  assert.match(report[5]!.fiveHour, /90%/);
  assert(!JSON.stringify(report).includes("owner"));
});
test("readiness separates billing windows, login drift, busy profiles and exhaustion", async () => {
  const { q, read } = six();
  q.disable("standard-2");
  q.add(task);
  q.claim("premium-1", read("premium-1"), now);
  const rows = await routeReport(
    q,
    async (lane) => {
      const m: Meter = read(lane);
      if (lane === "premium-2") m.windows[0]!.usedPercent = 100;
      if (lane === "premium-3") m.owner = "wrong";
      if (lane === "premium-4") {
        m.windows[0]!.usedPercent = 50;
        m.windows[0]!.resetsAt = now / 1000 + 604800;
      }
      if (lane === "standard-1") m.windows[1]!.usedPercent = 100;
      return m;
    },
    () => now,
  );
  assert.deepEqual(
    rows.map((r) => r.status),
    [
      "busy",
      "exhausted",
      "identity mismatch",
      "ready",
      "exhausted",
      "inactive",
    ],
  );
  assert.equal(rows[2]!.verified, false);
  assert.equal(rows[2]!.weekly, "-");
});
test("diagnostics show sign-in and provider blocks without echoing errors", async () => {
  const { q, read } = six();
  const rows = await routeReport(
    q,
    async (l) => {
      if (l === "premium-1")
        throw Error("App Server usage check failed (sign-in required)");
      if (l === "premium-2") throw Error("Provider reports a usage limit");
      if (l === "premium-3") throw Error("sensitive detail");
      return read(l);
    },
    () => now,
  );
  assert.deepEqual(
    rows.slice(0, 3).map((r) => r.status),
    ["sign-in required", "provider limit", "unverified"],
  );
  assert(!JSON.stringify(rows).includes("sensitive detail"));
  assert(
    !JSON.stringify(q.db.prepare("SELECT detail FROM events").all()).includes(
      "sensitive detail",
    ),
  );
});
test("unreported usage survives restart, never double counts, and ages out", () => {
  const file = join(
    mkdtempSync(join(tmpdir(), "conductor-budget-")),
    "db.sqlite",
  );
  const db = new Queue(file);
  const m = meter(81);
  m.windows[0]!.resetsAt = now / 1000 + 7200;
  db.connect("premium-1", m, now);
  db.add(task);
  db.add({ ...task, id: "second" });
  assert.equal(db.claim("premium-1", m, now)?.id, task.id);
  db.finish(task, "premium-1", "complete", "ok", 10, m, m, now);
  db.db.close();
  const reopened = new Queue(file);
  assert.equal(reopened.status().find((r) => r.id === task.id)?.weekly, 0);
  assert.equal(
    reopened.budget("premium-1", m, now).windows[0]!.usedPercent,
    84,
  );
  const shifted = structuredClone(m);
  shifted.windows[0]!.resetsAt += 120;
  assert.equal(
    reopened.budget("premium-1", shifted, now).windows[0]!.usedPercent,
    84,
  );
  const live = structuredClone(m);
  live.windows[0]!.usedPercent = 85;
  assert.equal(
    reopened.budget("premium-1", live, now).windows[0]!.usedPercent,
    85,
  );
  const later = now + 11 * 60000;
  assert.equal(
    reopened.budget("premium-1", m, later).windows[0]!.usedPercent,
    81,
  );
  assert.equal(
    reopened.claim("premium-1", { ...m, at: later }, later)?.id,
    "second",
  );
  reopened.db.close();
});
test("a five-hour reset clears only the short estimate and keeps the weekly floor", () => {
  const db = new Queue(":memory:");
  const m = meter(3, 69);
  m.windows[1]!.resetsAt = now / 1000 + 60;
  db.connect("standard-1", m, now);
  db.add(task);
  db.add({ ...task, id: "second" });
  assert(db.claim("standard-1", m, now));
  db.finish(task, "standard-1", "complete", "ok", 10, m, m, now);
  assert.equal(db.budget("standard-1", m, now).windows[1]!.usedPercent, 84);
  const later = now + 61000;
  const fresh = { ...meter(3, 0), at: later };
  fresh.windows[1]!.resetsAt = later / 1000 + 18000;
  assert.deepEqual(
    db.budget("standard-1", fresh, later).windows.map((w) => w.usedPercent),
    [6, 0],
  );
  assert.equal(db.claim("standard-1", fresh, later)?.id, "second");
});
test("native login homes are distinct and provider secrets are excluded", () => {
  const old = process.env.LOCALAPPDATA;
  try {
    process.env.LOCALAPPDATA = tmpdir();
    assert.equal(new Set(lanes.map((l) => nativeEnv(l).CODEX_HOME)).size, 6);
    assert.equal(nativeEnv().CODEX_HOME, undefined);
    assert.throws(() => nativeEnv("../bad" as Lane));
    assert.deepEqual(
      sanitizedEnv({
        CODEX_HOME: "x",
        CODEX_ACCESS_TOKEN: "x",
        CODEX_API_KEY: "x",
      }),
      sanitizedEnv({}),
    );
  } finally {
    if (old === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = old;
  }
});
test("usage estimates reject invalid observations", () => {
  assert.equal(cost75([0, 1, 3, 4, 8, NaN], 6), 4);
  assert.equal(cost75([1, 2], 5), 5);
});
test("Honest Onions builds allow narrow source edits and new tests only", () => {
  const source = "packages/engines/src/core/graph.ts";
  const spec = "packages/engines/test/topo-order.test.ts";
  const build: Task = {
    ...task,
    kind: "build",
    project: "honest-onions",
    paths: [source, spec],
  };
  checkTask(build);
  checkTask({ ...build, paths: [spec], reviewSources: [source] });
  for (const path of ["../secrets", "package.json", spec])
    assert.throws(() => checkTask({ ...build, reviewSources: [path] }));
  checkTask({
    ...build,
    kind: "review",
    parent: build.id,
    id: build.id + "-review",
  });
  for (const file of [
    "test_bad.py",
    "../" + source,
    source + "/../graph.ts",
    "packages/engines/src/core/con.ts",
    "packages/engines/src/core/file.ts:stream",
    "packages/engines/src/cli.ts",
    "packages/recipe-schema/src/schema.ts",
    "packages/engines/test/../test/test.test.ts",
    "packages/engines/test/x.ts",
    "package.json",
    "scripts/verify.ts",
    source,
  ])
    assert.throws(() => checkTask({ ...build, paths: [source, file] }));
  for (const project of [
    "tactus",
    "cantori-attendance",
    "monday-to-azure",
  ] as const)
    assert.throws(() => checkTask({ ...build, project }));
  const dir = mkdtempSync(join(tmpdir(), "conductor-test-"));
  mkdirSync(join(dir, "packages/engines/test"), { recursive: true });
  mkdirSync(join(dir, "packages/engines/src/core"), { recursive: true });
  assert.throws(() => sourceDestination(dir, source));
  assert.equal(sourceDestination(dir, spec), join(dir, spec));
  writeFileSync(join(dir, spec), "golden");
  writeFileSync(join(dir, source), "source");
  assert.throws(() => sourceDestination(dir, spec));
  assert.equal(sourceDestination(dir, source), join(dir, source));
});
test("Honest Onions evidence requires all seven fresh CI steps in order", () => {
  const log = [
    "PASS  typecheck",
    "PASS  lint",
    "PASS  test",
    "PASS  fixtures (hon check)",
    "PASS  build (apps)",
    "PASS  format",
    "PASS  action pins",
    "verify: all checks passed (CI's set, nothing written).",
  ].join("\r\n");
  assert.match(testEvidence("honest-onions", log)!, /pnpm verify --all/);
  for (const bad of [
    log.replace("PASS  test", ""),
    log.replace("PASS  lint", "FAIL  lint"),
    log + " Nothing has changed",
    "GOLDEN FILES CHANGED\n" + log,
    "Ran 4 tests in 0.5s\nOK",
  ])
    assert.equal(testEvidence("honest-onions", bad), undefined);
  assert.equal(testEvidence("monday-to-azure", log), undefined);
});
test("Tactus permits synthetic RNG source and new tests without widening other projects", () => {
  const source = "packages/synthetic/src/random.ts";
  const spec = "packages/synthetic/src/uuid-range.test.ts";
  const build: Task = {
    ...task,
    project: "tactus",
    kind: "build",
    paths: [source, spec],
    regression: true,
  };
  checkTask(build);
  checkTask({
    ...build,
    kind: "review",
    parent: build.id,
    id: build.id + "-review",
  });
  for (const file of [
    "packages/engines/test/ids.test.ts",
    "packages/audience/src/random.ts",
    "packages/synthetic/src/seed/seed.ts",
    "packages/synthetic/src/../../db/src/uuid.ts",
    "packages/synthetic/src/nul.test.ts",
    "packages/synthetic/src/other.ts",
    "scripts/verify.ts",
    "auth.py",
  ])
    assert.throws(() =>
      checkTask({ ...build, regression: false, paths: [file] }),
    );
  for (const file of [spec, source]) {
    assert.throws(() => checkTask({ ...build, paths: [file] }));
    assert.throws(() =>
      checkTask({
        ...build,
        project: "honest-onions",
        regression: false,
        paths: [file],
      }),
    );
  }
  const dir = mkdtempSync(join(tmpdir(), "conductor-synthetic-"));
  mkdirSync(join(dir, "packages/synthetic/src"), { recursive: true });
  assert.equal(sourceDestination(dir, spec), join(dir, spec));
  writeFileSync(join(dir, spec), "existing");
  assert.throws(() => sourceDestination(dir, spec));
});
test("Tactus requires changed-package verification and real failed assertions for regressions", () => {
  const log = [
    "PASS  landed migrations unchanged",
    "PASS  typecheck",
    "PASS  lint",
    "PASS  test",
    "PASS  format",
    "verify: all checks passed (changed since origin/main).",
  ].join("\n");
  assert.match(testEvidence("tactus", log)!, /dependents/);
  for (const bad of [
    log.replace("PASS  test\n", ""),
    "FAIL  docker\n" + log,
    log.replace("origin/main", "HEAD"),
    log.replace("PASS  lint", "FAIL  lint"),
  ])
    assert.equal(testEvidence("tactus", bad), undefined);
  const failure =
    "AssertionError: expected function to throw\n   Tests  1 failed | 2 passed (3)\n";
  assert(regressionEvidence("tactus", failure));
  for (const bad of [
    "Unhandled Error\n" + failure,
    "No test files found\n" + failure,
    "Tests  1 failed",
    "AssertionError: bad setup",
    log,
  ])
    assert(!regressionEvidence("tactus", bad));
});
test("builds require approved project paths and pinned inputs", () => {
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
test("priority and project locks survive duplicate enqueue on a shared profile", () => {
  const q = queue();
  const second = { ...meter(), owner: "second" };
  q.connect("premium-2", second, now);
  q.add(task);
  q.add(task);
  q.add({ ...task, id: "fast", priority: 1 });
  assert.equal(q.claim("premium-1", meter(), now)?.id, "fast");
  assert.equal(q.claim("premium-2", second, now), undefined);
  q.add({ ...task, id: "next", project: "tactus" });
  assert.equal(q.claim("premium-1", meter(), now)?.id, "next");
  assert.equal(q.claim("premium-2", second, now), undefined);
});
test("a single-job authorization never substitutes another queued task", () => {
  const { q, read } = six();
  const r = [{ lane: "premium-1" as const, m: read("premium-1") }];
  q.add(task);
  q.add({ ...task, id: "other", priority: 0 });
  assert.equal(q.route(r, now, "missing"), undefined);
  assert.equal(q.route(r, now, task.id)?.task.id, task.id);
  assert.equal(q.status().find((j) => j.id === "other")?.status, "queued");
});
const dispatchOptions = {
  imageReady: () => true,
  stopped: () => false,
  clock: () => now,
  deadline: now + 600000,
  limit: 4,
};
test("offline Docker defers builds without blocking an audit or consuming the build", async () => {
  const q = queue();
  q.add({ ...task, kind: "build", paths: ["main.py"], priority: 1 });
  q.add({ ...task, id: "audit", project: "tactus" });
  let inspected = 0;
  await dispatch(q, {
    ...dispatchOptions,
    imageReady: () => {
      inspected++;
      return false;
    },
    read: async () => meter(),
    execute: async (t, l, m) => {
      assert.equal(t.id, "audit");
      q.finish(t, l, "complete", "ok", 1, m);
      return t.id;
    },
  });
  assert.equal(inspected, 1);
  assert.equal(q.status().find((r) => r.id === task.id)?.status, "queued");
});
test("one native profile refills with a review before moving across projects", async () => {
  const q = queue();
  q.connect("premium-1", meter(), now);
  q.add({ ...task, kind: "build", paths: ["main.py"], priority: 1 });
  q.add({ ...task, id: "second", project: "tactus" });
  let probes = 0;
  const order: string[] = [];
  await dispatch(q, {
    ...dispatchOptions,
    read: async () => {
      probes++;
      return meter();
    },
    execute: async (t, lane, m) => {
      assert.equal(lane, "premium-1");
      order.push(t.id);
      q.finish(
        t,
        lane,
        t.kind === "build"
          ? "review"
          : t.kind === "review"
            ? "ready"
            : "complete",
        "ok",
        1,
        m,
      );
      return t.id;
    },
  });
  assert.deepEqual(order, ["run", "run-review", "second"]);
  assert.equal(probes, 3);
  assert.equal(q.status().find((r) => r.id === "run")?.status, "ready");
});
test("late verification admits only its own review, with fresh quota and the same stop and job limits", async () => {
  for (const mode of [
    "allowed",
    "paused",
    "expired",
    "quota",
    "limit",
    "crossing",
  ]) {
    const q = queue();
    q.add({ ...task, kind: "build", paths: ["main.py"], priority: 1 });
    let time = now;
    const started: string[] = [];
    const reviewDeadline = now + 30 * 60000;
    await dispatch(q, {
      ...dispatchOptions,
      reviewDeadline,
      limit: mode === "limit" ? 1 : 4,
      stopped: () => mode === "paused" && started.length > 0,
      clock: () => time,
      read: async () => {
        if (mode === "crossing" && started.length) time = reviewDeadline;
        return {
          ...meter(mode === "quota" && started.length ? 100 : 5),
          at: time,
        };
      },
      execute: async (t, lane, m) => {
        started.push(t.id);
        if (t.kind === "build") {
          // An unrelated, higher priority task must still wait.
          q.add({ ...task, id: "other", priority: -1 });
          time = mode === "expired" ? reviewDeadline : now + 15 * 60000;
          q.finish(t, lane, "review", "verified", 1, m, undefined, time);
        } else q.finish(t, lane, "ready", "approved", 1, m, undefined, time);
        return t.id;
      },
    });
    assert.deepEqual(
      started,
      mode === "allowed" ? ["run", "run-review"] : ["run"],
      mode,
    );
    assert.equal(q.status().find((r) => r.id === "other")?.status, "queued");
  }
});
test("a free worker can continue while another project is busy", async () => {
  const { q, read } = six();
  q.add({ ...task, id: "slow" });
  q.add({ ...task, id: "first", project: "tactus" });
  q.add({ ...task, id: "next", project: "tactus" });
  const gate = Promise.withResolvers<void>();
  const order: string[] = [];
  await dispatch(q, {
    ...dispatchOptions,
    read: async (lane) => read(lane),
    execute: async (t, lane, m) => {
      order.push(t.id);
      if (t.id === "slow") await gate.promise;
      if (t.id === "next") gate.resolve();
      q.finish(t, lane, "complete", "ok", 1, m);
      order.push(t.id + " done");
      return t.id;
    },
  });
  assert.deepEqual(order, [
    "slow",
    "first",
    "first done",
    "next",
    "next done",
    "slow done",
  ]);
});
test("stop, deadline, unavailable quota and legacy-only logins leave queued work intact", async () => {
  for (const mode of [
    "pause",
    "deadline",
    "legacy",
    "exhausted",
    "drift",
    "offline",
  ]) {
    const q = queue(mode === "legacy");
    q.add(task);
    let time = now,
      stop = false,
      probes = 0;
    await dispatch(q, {
      ...dispatchOptions,
      stopped: () => stop,
      clock: () => time,
      read: async () => {
        probes++;
        if (mode === "deadline") time = dispatchOptions.deadline;
        if (mode === "pause") stop = true;
        if (mode === "offline") throw Error("offline");
        if (mode === "drift") return { ...meter(), owner: "other" };
        return meter(mode === "exhausted" ? 100 : 5);
      },
      execute: async () => assert.fail("unexpected launch"),
    });
    assert.equal(probes, mode === "legacy" ? 0 : 1);
    assert.equal(q.status()[0]?.status, "queued");
  }
});
test("stop drains a started turn and the cycle limit bounds refills", async () => {
  for (const pause of [true, false]) {
    const q = queue();
    q.connect("premium-1", meter(), now);
    for (let i = 0; i < 5; i++) q.add({ ...task, id: "run-" + i });
    let stop = false;
    await dispatch(q, {
      ...dispatchOptions,
      stopped: () => stop,
      read: async () => meter(),
      execute: async (t, l, m) => {
        stop = pause;
        await Promise.resolve();
        q.finish(t, l, "complete", "ok", 1, m);
        return t.id;
      },
    });
    assert.equal(
      q.status().filter((r) => r.status === "complete").length,
      pause ? 1 : 4,
    );
  }
});
test("a failed lane stays out for the rest of the cycle and never retries its job", async () => {
  const q = queue();
  q.connect("premium-1", meter(), now);
  q.add(task);
  q.add({ ...task, id: "second" });
  await assert.rejects(
    dispatch(q, {
      ...dispatchOptions,
      read: async () => meter(),
      execute: async (t, l, m) => {
        q.finish(t, l, "held", "error", 0, m);
        throw Error("error");
      },
    }),
    /premium-1/,
  );
  assert.deepEqual(
    q.status().map((r) => r.status),
    ["queued", "held"],
  );
});
test("recovery parks a stale review and parent even with no available profiles", async () => {
  const q = queue();
  q.add({ ...task, kind: "build", paths: ["main.py"] });
  const build = q.claim("premium-1", meter(), now)!;
  q.finish(build, "premium-1", "review", "ok", 1, meter());
  q.claim("premium-1", meter(), now);
  await dispatch(q, {
    ...dispatchOptions,
    clock: () => now + 91 * 60000,
    deadline: now + 100 * 60000,
    read: async () => assert.fail(),
    execute: async () => assert.fail(),
  });
  assert.deepEqual(
    q.status().map((r) => r.status),
    ["held", "held"],
  );
});
test("board snapshots exclude unrelated items and keep incomplete blocker lists blocked", () => {
  const item = {
    status: { name: "Ready" },
    executor: { name: "Agent" },
    content: {
      number: 1,
      title: "title",
      state: "OPEN",
      repository: { nameWithOwner: "tactus-project/tactus" },
      blockedBy: { totalCount: 0, nodes: [] },
    },
  };
  const items = [
    item,
    {},
    { ...item, executor: { name: "Operator" } },
    {
      ...item,
      content: {
        ...item.content,
        number: 2,
        blockedBy: { totalCount: 2, nodes: [{ number: 4, state: "CLOSED" }] },
      },
    },
  ];
  assert.deepEqual(
    boardRows("tactus", items).map((r) => r.BlockedBy),
    ["", "incomplete"],
  );
  assert.deepEqual(boardRows("honest-onions", items), []);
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
test("local work replaces only a matching queued task and still requires review", () => {
  const q = queue();
  const build: Task = { ...task, kind: "build", paths: ["main.py"] };
  q.add(build);
  assert.throws(() =>
    q.recordLocal({ ...build, objective: "different" }, "changed"),
  );
  q.recordLocal(build, "verified");
  assert.throws(() => q.recordLocal(build, "duplicate"));
  const review = q.claim("premium-1", meter(), now)!;
  assert.equal(review.parent, build.id);
  assert.throws(() => q.recordLocal(review, "bypass"));
  q.finish(review, "premium-1", "held", "changes", 50, meter());
  assert(q.status().every((row) => row.status === "held"));
});
test("child processes do not inherit provider keys or GitHub tokens", () => {
  const e = sanitizedEnv({
    OPENAI_API_KEY: "no",
    OPENROUTER_API_KEY: "no",
    ANTHROPIC_API_KEY: "no",
    GH_TOKEN: "no",
    Path: "yes",
  });
  if (process.platform === "linux") {
    assert.equal(e.Path, undefined);
    assert(e.PATH?.includes("/usr/bin"));
  } else assert.equal(e.Path, "yes");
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

test("successive turns age out separately without double counting fresh readings", () => {
  const q = queue(),
    lane = "premium-1";
  const read = (minutes: number, used = 5) => ({
    ...meter(used),
    at: now + minutes * 60000,
  });
  const budget = (minutes: number, used = 5) =>
    q.budget(lane, read(minutes, used), now + minutes * 60000).windows[0]!
      .usedPercent;
  for (const n of [0, 4, 8]) {
    const t = { ...task, id: "turn-" + n },
      m = read(n);
    q.add(t);
    assert.equal(q.claim(lane, m, m.at)?.id, t.id);
    q.finish(t, lane, "complete", "ok", 12, m, m, m.at);
  }
  assert.equal(budget(9), 14);
  assert.equal(budget(11), 11);
  assert.equal(budget(11, 12), 12);
  assert.equal(budget(15), 8);
  assert.equal(budget(19), 5);
  q.db.close();
});
test("offline verification finishing later does not extend model reservations", () => {
  const q = queue(),
    m = meter();
  q.add(task);
  assert(q.claim("premium-1", m, now));
  q.release(task, "premium-1", now + 60000);
  q.finish(task, "premium-1", "complete", "ok", 100, m, m, now + 9 * 60000);
  assert.equal(
    q.budget("premium-1", m, now + 12 * 60000).windows[0]!.usedPercent,
    5,
  );
  q.db.close();
});
