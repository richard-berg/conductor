import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { scenario } from "./scenario.ts";
import { refreshBrief } from "../src/intake.ts";
import { reverifySaved } from "../src/recovery.ts";
import { recheckHeld } from "../src/backfill.ts";
import {
  deferInfrastructure,
  resumeUnstarted,
  wakeRetries,
} from "../src/preflight.ts";
import { guestUnavailable } from "../src/linux.ts";
import { digest } from "../src/publisher.ts";
import { flow, onOutcome, repair, nextPublished } from "../src/delivery.ts";
import { regressionPair, schedulePanel } from "../src/quality.ts";
import type { Run as GuestRun } from "../src/harness.ts";
import {
  bindOutput,
  interruptedExport,
  recordExport,
  rememberBuild,
  staleBuild,
} from "../src/inflight.ts";
import { panel } from "../src/risk.ts";
import { observe, type Run } from "../src/main-health.ts";
import { targetFor } from "../src/watch-main.ts";
import type { Task } from "../src/policy.ts";
import {
  coordinate,
  checkRepairTip,
  changesCoverage,
  classify,
  recordIntegration,
  requireRepairProof,
  settleRecovery,
  blocked,
  effort,
  managedRepair,
  recoveryRoot,
  type Authority,
} from "../src/main-repair.ts";

const project = "honest-onions",
  target = targetFor(project)!;
const good = "a".repeat(40),
  bad = "b".repeat(40),
  next = "c".repeat(40),
  fixed = "d".repeat(40);
const signal = "e".repeat(64);
const permission: Authority = {
  protect: true,
  repair: {
    signal,
    paths: ["apps/api/test/draft-concurrent.test.ts"],
    expires: Date.UTC(2027, 0, 1),
  },
};
function run(sha: string, id: number, result = "failure"): Run {
  return {
    sha,
    id,
    event: "push",
    attempt: 1,
    workflow: target.workflow,
    jobs: {
      ...Object.fromEntries(target.jobs.map((j) => [j, "success"])),
      test: result,
    },
    signals: { test: signal },
  };
}
test("one confirmed main repair across restart, a failed fix and external recovery", (t) => {
  const s = scenario(t);
  assert.equal(blocked(s.q, project, "unrelated", permission), true);
  assert.equal(blocked(s.q, project, "unrelated"), false);
  const record = (r: Run) => {
    s.advance(1);
    return observe(s.q, target, r.sha, [r], s.now);
  };
  const send = (existing: string | undefined = undefined) =>
    coordinate(
      s.q,
      project,
      permission,
      s.now,
      () => existing,
      () => true,
    );
  record(run(good, 1, "success"));
  record(run(bad, 2));
  assert.equal(blocked(s.q, project, "unrelated", permission), true);
  assert.equal(blocked(s.q, project, "unrelated"), true);
  send();
  assert.equal(s.q.db.prepare("SELECT count(*) n FROM jobs").get()?.n, 0);
  record(run(next, 3));
  s.q.db.prepare("INSERT INTO paused_projects VALUES(?)").run(project);
  send();
  s.q.db.prepare("DELETE FROM paused_projects").run();
  send();
  s.restart();
  send();
  const root = recoveryRoot(s.q, project)!;
  assert.ok(root);
  assert.equal(
    s.q.preview(s.now).find((x) => x.task.id === root)?.reason,
    "Confirmed main repair",
  );
  assert.equal(blocked(s.q, project, root, permission, s.now), false);
  assert.equal(blocked(s.q, project, "unrelated", permission), true);
  assert.equal(s.q.db.prepare("SELECT count(*) n FROM notices").get()?.n, 1);
  record(run("f".repeat(40), 4));
  send();
  assert.equal(s.q.db.prepare("SELECT count(*) n FROM jobs").get()?.n, 1);
  assert.equal(blocked(s.q, project, root, permission, s.now), true);
  assert.notEqual(
    s.q.preview(s.now).find((x) => x.task.id === root)?.reason,
    "Confirmed main repair",
  );
  record(run(fixed, 5, "success"));
  send();
  assert.equal(blocked(s.q, project, "unrelated", permission), false);
  assert.equal(recoveryRoot(s.q, project), undefined);
  assert.equal(s.q.db.prepare("SELECT count(*) n FROM deliveries").get()?.n, 0);
});
function confirmFailure(s: ReturnType<typeof scenario>) {
  for (const r of [run(good, 1, "success"), run(bad, 2), run(next, 3)])
    observe(s.q, target, r.sha, [r], s.now);
  return () =>
    coordinate(
      s.q,
      project,
      permission,
      s.now,
      () => undefined,
      () => true,
    );
}
const ordinary: Task = {
  id: "ordinary",
  project,
  base: next,
  kind: "build",
  work: "goal",
  priority: 0,
  paths: ["apps/api/test/search.test.ts"],
  create: [],
  objective: "Cover search pagination",
};

// Exercise the actual grant, incident and tip checks without installing a
// policy or starting any guest. Each case gets private module instances.
async function isolatedRepair(
  folder: string,
  policy: Authority,
  queue?: ReturnType<typeof scenario>["q"],
) {
  const source = (file: string) =>
    new URL(
      "../src/" + file + ".ts?" + encodeURIComponent(folder),
      import.meta.url,
    ).href;
  const repair = source("main-repair");
  const quality = source("quality");
  const replay = source("reconcile");
  const recovery = source("recovery");
  const projects = source("projects");
  const main = source("main");
  const stub = "data:text/javascript," + encodeURIComponent(`
    export const live = { folder: ${JSON.stringify(folder)} };
    export const installedRecovery = () => live.policy;
    export const trustedTip = () => live.tip;
    export const enabled = () => true;
    export const reports = () => live.folder;
    export const reviewContext = () => {};
    export const assertScope = t => t.paths;
    export const snapshots = () => ({read: () => live.patch});
    export const inWorker = (_, ready) => live.run(ready);
    export const execFileSync = (_, args) => live.guest(args);
    export const engineImages = () => live.images?.();
    export const checkout = () => live.checkout();
    export const assertCurrent = () => {};
    export const session = () => {};
    export const refreshBrief = () => {};
    export const dispatchImages = () => { live.images(); return {}; };
    export const current = () => {};
    export const data = live.folder, root = data, env = () => ({});
    export function run(command, args) {
      if (command === "docker" && args.includes("restore")) return live.restore();
      if (command !== "git") throw Error("Unexpected command");
      if (args[0] === "rev-parse") return live.tip;
      if (args.includes("--name-status")) return live.paths.map(p => "M\\t" + p).join("\\n");
      return "";
    }
    export const spawnSync = () => ({ status: 0, stdout: live.patch });
    export const execFile = () => { live.executed = true; throw Error("Unexpected suite"); };
    export const copyCandidate = () => {};
    export const prepare = () => { throw Error("Unexpected preflight") };
    export const archiveInterrupted = () => { throw Error("Unexpected archive") };
  `);
  const { live } = await import(stub) as {
    live: {
      policy: Authority | undefined;
      tip: string;
      patch: string;
      paths: string[];
      images: () => void;
      checkout: () => void;
      guest: (args: string[]) => string;
      queue?: ReturnType<typeof scenario>["q"];
      restore: () => void;
      executed?: boolean;
      run: (
        ready: (id: string) => Promise<GuestRun>,
      ) => GuestRun | Promise<GuestRun>;
    };
  };
  live.policy = policy;
  live.tip = next;
  if (queue) live.queue = queue;
  const overrides = new Map([
    [main + "./plan-bridge.ts", "session"],
    [main + "./intake.ts", "refreshBrief,engineImages"],
    [main + "./projects.ts", "assertCurrent,checkout"],
    [main + "./linux.ts", "inWorker"],
    [main + "./delivery.ts", "enabled"],
    [recovery + "./delivery.ts", "current"],
    [projects + "./linux.ts", "copyCandidate,inWorker"],
  ]);
  const hooks = registerHooks({
    load(url, context, load) {
      if (url !== main) return load(url, context);
      // Exercise execute without running the CLI or opening its database.
      const code = readFileSync(new URL(url), "utf8");
      const cli = code.indexOf("if (process.argv");
      const start = code.indexOf("async function execute(");
      const end = code.indexOf("function inboxContext(");
      assert.ok(cli > 0 && start > cli && end > start);
      return {
        format: "module-typescript",
        shortCircuit: true,
        source:
          code.slice(0, cli) +
          `import { live } from "${stub}";
           const db = live.queue, command = "cycle";
           export ` +
          code.slice(start, end),
      };
    },
    resolve(name, context, resolve) {
      const parent = context.parentURL;
      if (
        [quality, replay, recovery, main].includes(parent ?? "") &&
        name === "./main-repair.ts"
      )
        return { url: repair, shortCircuit: true };
      if (parent === recovery && name === "./projects.ts")
        return { url: projects, shortCircuit: true };
      const names = overrides.get(parent + name);
      if (names) {
        const real = resolve(name, context);
        const code = `export * from "${real.url}"; export { ${names} } from "${stub}";`;
        return {
          url: "data:text/javascript," + encodeURIComponent(code),
          shortCircuit: true,
        };
      }
      if (
        (parent === recovery &&
          ["./intake.ts", "./candidates.ts"].includes(name)) ||
        (parent === projects &&
          ["./host.ts", "node:child_process"].includes(name)) ||
        (parent === repair &&
          ["./recovery-policy.ts", "./intake.ts"].includes(name)) ||
        (parent === quality &&
          [
            "./delivery.ts",
            "./intake.ts",
            "./projects.ts",
            "./candidates.ts",
            "./linux.ts",
            "node:child_process",
          ].includes(name))
      )
        return { url: stub, shortCircuit: true };
      return resolve(name, context);
    },
  });
  try {
    const { challenge }: typeof import("../src/quality.ts") =
      await import(quality);
    const { reconcile }: typeof import("../src/reconcile.ts") =
      await import(replay);
    const { reverifySaved }: typeof import("../src/recovery.ts") =
      await import(recovery);
    const { verifyBuild }: typeof import("../src/projects.ts") =
      await import(projects);
    const { repairVerification }: typeof import("../src/main-repair.ts") =
      await import(repair);
    return {
      live,
      execute: queue ? (await import(main)).execute : undefined,
      challenge,
      reconcile,
      reverifySaved,
      verifyBuild,
      repairVerification,
    };
  } finally {
    hooks.deregister();
  }
}

test("an ordinary challenge needs no repair grant during an unrelated incident", async (t) => {
  const s = scenario(t);
  s.q.add(ordinary);
  confirmFailure(s)();
  const { live, challenge } = await isolatedRepair(s.root, permission);
  live.policy = undefined;
  live.tip = fixed;
  s.q.db.prepare("UPDATE jobs SET status='review' WHERE id=?").run(ordinary.id);
  onOutcome(s.q, ordinary, "review", "ordinary change", undefined, true);
  writeFileSync(join(s.root, "result.md"), "```ts\nexpect(value).toBe(1);\n```");
  live.run = () => {
    s.effect("challenge", ordinary.id);
    return { status: 0, log: "Tests 1 passed" };
  };
  await challenge(s.q, {
    ...ordinary,
    id: "ordinary-challenge",
    kind: "audit",
    specialist: "challenge",
    subject: ordinary.id,
  });
  assert.equal(s.effects.length, 1);
  assert.equal(flow(s.q, ordinary)?.stage, "review");
});

for (const warm of [false, true]) {
  test("baseline withdrawal before execution stops both checks, warm=" + warm, async (t) => {
    const s = scenario(t);
    const { live, verifyBuild } = await isolatedRepair(s.root, permission);
    const build: Task = {
      id: "synthetic",
      project: "tactus",
      kind: "build",
      base: next,
      priority: 1,
      objective: "Exercise regression checks",
      paths: [
        "packages/synthetic/src/validate.ts",
        "packages/synthetic/src/validate.test.ts",
      ],
      regression: true,
    };
    live.paths = build.paths;
    live.patch = "patch";
    live.restore = () => {
      s.effect("restore", build.id);
      live.policy = undefined;
    };
    live.run = (ready) => {
      s.effect("launch", build.id);
      return ready("synthetic");
    };
    const images = {
      id: "sha256:" + "1".repeat(64),
      engine: "sha256:" + "2".repeat(64),
    };
    await assert.rejects(
      verifyBuild(
        build,
        images,
        live.patch,
        warm ? { use: (fn) => fn("warm"), dispose: async () => {} } : undefined,
        undefined,
        () => {
          if (!live.policy) throw Error("Withdrawn");
        },
      ),
      /Withdrawn/,
    );
    assert.deepEqual(
      s.effects.map((e) => e.kind),
      warm ? ["restore"] : ["launch", "restore"],
    );
    assert.ok(!live.executed);
  });
}

test("ordinary detached retries retain their original scope through binding and restart", async (t) => {
  const s = scenario(t);
  let build: Task = { ...ordinary, paths: [] };
  s.q.add(build);
  for (let count = 0; count < 2; count++) {
    s.q.db
      .prepare("UPDATE jobs SET status='held',reason=? WHERE id=?")
      .run(guestUnavailable, build.id);
    assert.ok(s.q.tx(() => deferInfrastructure(s.q, build, guestUnavailable)));
    s.advance(300000);
    wakeRetries(s.q, s.now);
    const row = s.q.db
      .prepare("SELECT task FROM jobs WHERE status='queued'")
      .get()!;
    build = JSON.parse(String(row.task));
  }
  s.q.db
    .prepare("UPDATE jobs SET status='held',reason=? WHERE id=?")
    .run("needs reviewed validation image", build.id);
  rememberBuild(s.q, build);
  resumeUnstarted(s.q, build.id, {
    trustedTip: () => fixed,
    repin: (_q, task, base) => ({ ...task, base }),
  });
  s.restart();
  assert.equal(managedRepair(s.q, project, build.id), false);
  build = { ...build, base: fixed };
  s.q.db.exec("UPDATE jobs SET status='running' WHERE status='queued'");
  rememberBuild(s.q, build);
  const path = ordinary.paths[0]!;
  const bound = bindOutput(
    s.q,
    build,
    [{ path, before: "", after: "" }],
    "100644 blob " + good + "\t" + path + "\0",
  );
  recordExport(s.q, bound, "change");
  s.q.db.exec("UPDATE jobs SET status='held' WHERE status='running'");
  s.restart();
  assert.equal(managedRepair(s.q, project, bound.id), false);
  await reverifySaved(s.q, bound.id, () => true, async () => "change");
  assert.equal(flow(s.q, bound)?.digest, digest("change"));
  assert.equal(managedRepair(s.q, project, bound.id), false);
});

for (const source of ["commissioned", "selected"]) {
  function assigned(t: TestContext) {
    const s = scenario(t);
    confirmFailure(s);
    const policy: Authority = {
      protect: true,
      repair: {
        ...permission.repair!,
        expires: s.now + 60000,
        identity: "synthetic",
        job: "test",
        tip: next,
        ...(source === "selected" ? { assignment: ordinary.id } : {}),
      },
    };
    if (source === "selected") {
      s.q.add({
        ...ordinary,
        paths: policy.repair!.paths,
        publish: true,
        proposal: "repair-draft",
        objective: `Repair https://github.com/${target.repo}/actions/runs/3`,
      });
    }
    coordinate(s.q, project, policy, s.now, () => undefined, () => true);
    const root = recoveryRoot(s.q, project)!;
    assert.ok(root);
    const task: Task = JSON.parse(
      String(s.q.db.prepare("SELECT task FROM jobs WHERE id=?").get(root)?.task),
    );
    assert.equal(blocked(s.q, project, root, policy), false);
    return { s, root, task, policy };
  }
  test(source + " stale repair cannot use local recovery without its grant", async (t) => {
    const { s, task, root } = assigned(t);
    s.q.db.exec("UPDATE jobs SET status='running'");
    rememberBuild(s.q, task);
    recordExport(s.q, task, "repair");
    s.q.db.exec("UPDATE jobs SET status='held'");
    s.restart();
    assert.equal(staleBuild(s.q, task, "repair"), false);
    assert.equal(flow(s.q, task), undefined);
    await assert.rejects(
      reverifySaved(
        s.q,
        root,
        () => true,
        async () => assert.fail("Unexpected verification"),
      ),
      /permission/,
    );
    onOutcome(s.q, task, "review", "repair", undefined, true);
    assert.equal(
      staleBuild(s.q, { ...task, parent: root, kind: "review" }, ""),
      false,
    );
    assert.equal(flow(s.q, task)?.stage, "review");
    onOutcome(s.q, task, "held", "", undefined, true);
    assert.equal(flow(s.q, task)?.stage, "held");
    s.q.db.exec("UPDATE jobs SET reason='Specialist review needs attention'");
    await assert.rejects(
      recheckHeld(s.q, root, () => true),
      /Ineligible backfill/,
    );
    assert.equal(s.q.db.prepare("SELECT 1 FROM refresh_budget").get(), undefined);
  });
  for (const stage of ["refresh", "image-wait"]) {
    for (const change of ["tip", "withdrawal"]) {
      test(source + " persisted " + stage + " holds before replay on " + change, async (t) => {
        const { s, task, root, policy } = assigned(t);
        const { live, reconcile } = await isolatedRepair(s.root, policy);
        s.q.db.exec("UPDATE jobs SET status='held'");
        rememberBuild(s.q, task);
        recordExport(s.q, task, "repair");
        onOutcome(s.q, task, "review", "repair", undefined, true);
        s.q.db
          .prepare("UPDATE deliveries SET stage=?,updated=?")
          .run(stage, s.now - 300001);
        s.restart();
        if (change === "tip") live.tip = fixed;
        else live.policy = undefined;
        const unexpected = () => {
          s.effect("unexpected", stage);
          throw Error("Unexpected replay");
        };
        await reconcile(s.q, () => true, {
          trustedTip: () => live.tip,
          assertBoardCurrent: unexpected,
          assertCurrent: unexpected,
          inspect: unexpected,
          github: unexpected,
          sealedPatch: unexpected,
          prepare: unexpected,
          replayPatch: unexpected,
          readTree: unexpected,
          verify: unexpected,
        });
        assert.deepEqual(s.effects, []);
        assert.equal(flow(s.q, task)?.stage, "held");
        assert.equal(flow(s.q, task)?.job, root);
        assert.equal(flow(s.q, task)?.digest, digest("repair"));
        assert.equal(s.q.status().length, 1);
        for (const table of ["refresh_budget", "integrations"])
          assert.equal(s.q.db.prepare("SELECT 1 FROM " + table).get(), undefined);
        const notice = s.q.db
          .prepare("SELECT detail FROM notices WHERE job=? ORDER BY rowid DESC")
          .get(root);
        assert.match(
          String(notice?.detail),
          change === "tip" ? /authorized base/ : /permission|authorized/,
        );
      });
    }
  }
  test(source + " interrupted replay never returns ownership to a stale predecessor", (t) => {
    const { s, root, task } = assigned(t);
    const id = "refresh-abandoned";
    s.q.add({ ...task, id, base: fixed });
    s.q.db.exec(
      "UPDATE jobs SET status='held',reason='Interrupted. Inspect checkout before requeue.'",
    );
    rememberBuild(s.q, task);
    s.q.db
      .prepare("INSERT INTO integrations VALUES(?,?,?,'replay')")
      .run(id, root, digest("repair"));
    s.q.db
      .prepare(
        "INSERT INTO deliveries(root,project,job,stage,branch,updated) VALUES(?,?,?,'repairing','branch',?)",
      )
      .run(root, project, id, s.now);
    s.restart();
    interruptedExport(s.q, () => assert.fail("Unexpected export"));
    const f = flow(s.q, { ...task, id });
    assert.equal(f?.stage, "held");
    assert.equal(f?.digest, null);
    assert.equal(f?.root, root);
  });

  for (const phase of ["prepare", "replay", "images", "verify", "unchanged"]) {
    test(source + " same-tip replay checks authority through " + phase, async (t) => {
      const { s, root, task, policy } = assigned(t);
      const { live, reconcile } = await isolatedRepair(s.root, policy);
      const path = task.paths[0]!;
      const patch = [
        `diff --git a/${path} b/${path}`,
        "index abc1234..def5678 100644",
        "--- a/" + path,
        "+++ b/" + path,
        "@@ -22,3 +22,4 @@",
        " const fixture = {",
        '   ports: ["result"],',
        '+  outputs: { result: "ready" },',
        " };",
        "",
      ].join("\n");
      s.q.db.exec("UPDATE jobs SET status='held'");
      rememberBuild(s.q, task);
      recordExport(s.q, task, patch);
      onOutcome(s.q, task, "review", patch, undefined, true);
      s.q.db.exec("UPDATE deliveries SET stage='refresh'");
      s.q.db
        .prepare("INSERT INTO controls VALUES(?,'reserved')")
        .run("interrupted:" + root);
      s.restart();
      const calls: string[] = [];
      await reconcile(s.q, () => true, {
        trustedTip: () => live.tip,
        readTree: () => "",
        readInstallation: () => "same",
        assertCurrent: () => {},
        assertBoardCurrent: () => assert.fail("Unexpected board"),
        inspect: () => assert.fail("Unexpected PR"),
        github: () => assert.fail("Unexpected transport"),
        sealedPatch: () => patch,
        prepare() {
          calls.push("prepare");
          if (phase === "prepare") live.tip = fixed;
          return "eligible";
        },
        replayPatch() {
          calls.push("replay");
          if (phase === "replay") live.policy = undefined;
          return { patch, files: [] };
        },
        async verify(build, _materialize, record, _q, check) {
          calls.push("images");
          if (phase === "images") live.policy = undefined;
          check?.();
          calls.push("verify");
          assert.equal(build.base, next);
          record(patch);
          if (phase === "verify") live.tip = fixed;
          return patch;
        },
      });
      const steps = ["prepare", "replay", "images", "verify"];
      assert.deepEqual(
        calls,
        phase === "unchanged" ? steps : steps.slice(0, steps.indexOf(phase) + 1),
      );
      const delivery = s.q.db.prepare("SELECT * FROM deliveries").get()!;
      assert.equal(delivery.root, root);
      assert.equal(delivery.job === root, !calls.includes("images"));
      assert.equal(delivery.stage, phase === "unchanged" ? "review" : "held");
      assert.equal(
        !!s.q.db.prepare("SELECT 1 FROM jobs WHERE status='queued'").get(),
        phase === "unchanged",
      );
    });
  }

  for (const phase of ["images", "checkout"]) {
    test(source + " withdrawal during " + phase + " prevents worker launch", async (t) => {
      const { s, task, policy } = assigned(t);
      const { live, execute } = await isolatedRepair(s.root, policy, s.q);
      s.q.db.exec("UPDATE jobs SET status='running',lane='premium-1'");
      live.images = () => {
        s.effect("images", task.id);
        if (phase === "images") live.policy = undefined;
      };
      live.checkout = () => {
        s.effect("checkout", task.id);
        if (phase === "checkout") live.policy = undefined;
      };
      live.run = () => assert.fail("Unexpected worker launch");
      const meter = { owner: "premium-1", at: s.now, windows: [] };
      await assert.rejects(
        execute(task, "premium-1", meter, () => false),
        /permission/,
      );
      assert.deepEqual(s.effects.map((e) => e.kind), ["images", "checkout"]);
      assert.equal(s.q.status()[0]?.status, "held");
    });
  }
  for (const phase of ["meter", "images", "provisioning", "result"] as const) {
    test(source + " verification loses authority during " + phase, async (t) => {
      const { s, task, root, policy } = assigned(t);
      const { live, reverifySaved, verifyBuild, repairVerification } =
        await isolatedRepair(s.root, policy);
      live.paths = task.paths;
      live.patch = "repair";
      live.images = () => {
        s.effect("images", root);
        if (phase === "images") live.policy = undefined;
      };
      live.run = (ready) => {
        s.effect("launch", root);
        live.policy = undefined;
        return ready("synthetic");
      };
      s.q.db.exec("UPDATE jobs SET status='held'");
      if (phase === "meter") {
        const check = repairVerification(s.q, task, root, () => true);
        assert.ok(check);
        live.policy = undefined;
        await assert.rejects(
          verifyBuild(task, undefined, live.patch, undefined, undefined, check),
          /permission/,
        );
      } else {
        await assert.rejects(
          reverifySaved(
            s.q,
            root,
            () => true,
            phase === "result"
              ? async () => {
                  s.effect("verify", root);
                  live.policy = undefined;
                  return live.patch;
                }
              : undefined,
          ),
          /permission/,
        );
      }
      const expected = {
        meter: [],
        images: ["images"],
        provisioning: ["images", "launch"],
        result: ["verify"],
      };
      assert.deepEqual(s.effects.map((e) => e.kind), expected[phase]);
      assert.ok(!live.executed);
      assert.equal(s.q.status()[0]?.status, "held");
      assert.equal(flow(s.q, task), undefined);
    });
  }

  for (const [change, after] of [
    ["expiry", 0],
    ["tip", 0],
    ["provisioning", 1],
    ["copy", 3],
    ["withdrawal", 1],
    ["expiry", 2],
    ["tip", 3],
    ["none", 3],
  ] as const) {
    test(source + " challenge checks " + change + " after " + after + " launches", async (t) => {
      const { s, task, policy } = assigned(t);
      const { live, challenge } = await isolatedRepair(s.root, policy);
      const file = task.paths[0]!;
      live.patch = "fixture correction";
      s.q.db.exec("UPDATE jobs SET status='review'");
      onOutcome(s.q, task, "review", live.patch, undefined, true);
      schedulePanel(s.q, task);
      const row = s.q.db
        .prepare(
          "SELECT task FROM jobs WHERE json_extract(task,'$.specialist')='challenge'",
        )
        .get()!;
      const specialist: Task = JSON.parse(String(row.task));
      writeFileSync(
        join(s.root, "result.md"),
        "```ts\nexpect(value).toBe(1);\n```",
      );
      let launches = 0;
      const invalidate = () => {
        if (change === "expiry") s.advance(60000);
        if (change === "withdrawal") live.policy = undefined;
        if (change === "tip") live.tip = fixed;
      };
      if (!after) invalidate();
      live.guest = (args) => {
        assert.ok(args.includes("challenge"), "Unexpected test execution");
        s.effect("copy", specialist.id);
        live.policy = undefined;
        return "";
      };
      live.run = (ready) => {
        if (++launches === after) invalidate();
        if (change === "provisioning") {
          live.policy = undefined;
          return ready("synthetic");
        }
        if (launches === 3 && change === "copy") return ready("synthetic");
        if (launches === 3) return { status: 0, log: "Tests 1 passed" };
        const failed = launches === 1;
        return {
          status: Number(failed),
          log: JSON.stringify({
            success: !failed,
            numTotalTests: 1,
            numFailedTests: Number(failed),
            numPassedTests: Number(!failed),
            numPendingTests: 0,
            numTodoTests: 0,
            testResults: [
              {
                name: file,
                assertionResults: [
                  {
                    fullName: "concurrent drafts",
                    status: failed ? "failed" : "passed",
                    failureMessages: failed ? ["AssertionError"] : [],
                  },
                ],
              },
            ],
          }),
        };
      };
      if (change === "none") await challenge(s.q, specialist);
      else
        await assert.rejects(challenge(s.q, specialist), /permission|authorized/);
      assert.equal(launches, after);
      if (change === "copy") assert.equal(s.effects.length, 1);
      const receipt = s.q.db.prepare("SELECT 1 FROM controls WHERE name=?");
      assert.equal(!!receipt.get("main-probe:" + specialist.id), after > 0);
      assert.equal(!!receipt.get("main-proof:" + task.id), change === "none");
    });
  }
  for (const retry of [false, true]) {
    const label = source + (retry ? " delivery retry" : " assignment");
    test(label + " cannot follow main beyond the incident grant", (t) => {
      const { s, root, task, policy } = assigned(t);
      if (retry) {
        s.q.db
          .prepare("UPDATE jobs SET status='held',reason=?")
          .run(guestUnavailable);
        s.q.db
          .prepare(
            "INSERT INTO deliveries(root,project,job,stage,attempt,branch,updated) VALUES(?,?,?,'repairing',1,'branch',?)",
          )
          .run(root, project, root, s.now);
        assert.ok(
          s.q.tx(() => deferInfrastructure(s.q, task, guestUnavailable)),
        );
        wakeRetries(s.q, s.now + 120000);
      }
      s.restart();
      const build: Task = JSON.parse(
        String(
          s.q.db.prepare("SELECT task FROM jobs WHERE status='queued'").get()!
            .task,
        ),
      );
      assert.equal(build.id !== root, retry);
      assert.equal(flow(s.q, build)?.root ?? build.id, root);
      s.q.db.exec("UPDATE jobs SET status='running' WHERE status='queued'");
      let tip = next;
      const readTip = () => tip;
      refreshBrief(s.q, build, readTip);
      checkRepairTip(s.q, build, root, readTip);
      // Main advances during provisioning, without another health poll.
      tip = fixed;
      assert.equal(blocked(s.q, project, root, policy), false);
      assert.throws(
        () => checkRepairTip(s.q, build, root, readTip),
        /authorized base/,
      );
      assert.throws(() => refreshBrief(s.q, build, readTip), /authorized base/);
      assert.equal(build.base, next);
      assert.equal(blocked(s.q, project, root, policy), false);

      // A previous release could have already saved the new base. Even
      // matching the live tip no longer suffices to claim that assignment.
      const moved = { ...build, base: fixed };
      s.q.db
        .prepare("UPDATE jobs SET task=?,status='queued' WHERE id=?")
        .run(JSON.stringify(moved), build.id);
      s.restart();
      assert.equal(effort(s.q, project)?.tip, next);
      assert.equal(blocked(s.q, project, root, policy), true);
      assert.throws(
        () => checkRepairTip(s.q, moved, root, readTip),
        /authorized base/,
      );
      assert.equal(s.q.db.prepare("SELECT 1 FROM usage_turns").get(), undefined);
    });
  }
  function inherited(t: TestContext, waiting = false) {
    const { s, root, task, policy } = assigned(t);
    s.q.db
      .prepare("UPDATE jobs SET status='held',reason=?")
      .run(guestUnavailable);
    assert.equal(
      s.q.tx(() => deferInfrastructure(s.q, task, guestUnavailable)),
      false,
    );
    s.restart();
    wakeRetries(s.q, s.now + 600000);
    assert.equal(blocked(s.q, project, root, policy), false);
    assert.equal(blocked(s.q, project, root, { protect: false }), true);
    assert.deepEqual(
      s.q.status().map((j) => [j.id, j.status]),
      [[root, "held"]],
    );
    assert.throws(
      () => requireRepairProof(s.q, project, root, root, next, signal),
      /before\/after/,
    );
    // An older release could already have reserved this detached successor.
    const id = "retry-" + digest(root).slice(0, 28);
    s.q.add({ ...task, id }, root);
    if (waiting)
      s.q.db.prepare("UPDATE jobs SET status='waiting' WHERE id=?").run(id);
    s.q.db
      .prepare("INSERT INTO controls VALUES(?,'1'),(?,'1')")
      .run("preflight:" + id, "after:" + id);
    s.q.event(
      root,
      "Infrastructure retry " + id + " reserved without another repair",
    );
    s.restart();
    assert.equal(blocked(s.q, project, root, undefined, s.now), true);
    return { s, id, root, task: { ...task, id }, policy };
  }
  for (const chain of ["intact", "missing", "forged"]) {
    test(source + " detached export stays held after restart with " + chain + " ancestry", async (t) => {
      const { s, id, task, root, policy } = inherited(t);
      s.q.db.prepare("UPDATE jobs SET status='running' WHERE id=?").run(id);
      rememberBuild(s.q, task);
      recordExport(s.q, task, "repair");
      s.q.db
        .prepare("UPDATE jobs SET status='held',reason=? WHERE id=?")
        .run("Interrupted. Inspect checkout before requeue.", id);
      if (chain === "missing")
        s.q.db
          .prepare("DELETE FROM controls WHERE name=?")
          .run("preflight:" + id);
      if (chain === "forged") {
        s.q.add({ ...task, id: "decoy" });
        s.q.db
          .prepare("UPDATE jobs SET status='held',reason=? WHERE id='decoy'")
          .run(guestUnavailable);
        s.q.db
          .prepare(
            "UPDATE events SET job='decoy' WHERE job=? AND detail LIKE 'Infrastructure retry %'",
          )
          .run(root);
      }
      // The live effort may have been retired before the upgrade.
      s.q.db
        .prepare("DELETE FROM controls WHERE name=?")
        .run("main-effort:" + project);
      s.restart();
      const unexpected = () => {
        s.effect("unexpected", id);
        throw Error("Unexpected recovery");
      };
      assert.equal(staleBuild(s.q, task, "repair"), false);
      interruptedExport(s.q, unexpected);
      const marker = s.q.db.prepare("SELECT value FROM controls WHERE name=?");
      assert.equal(marker.get("interrupted:" + id)?.value, "inspect");
      s.restart();
      await assert.rejects(
        reverifySaved(s.q, id, () => true, unexpected),
        /permission|authorized/,
      );
      assert.equal(flow(s.q, task), undefined);
      // The previous release may already have converted it to a delivery.
      onOutcome(s.q, task, "review", "repair", undefined, true);
      s.q.db.exec("UPDATE deliveries SET stage='refresh'");
      s.restart();
      const { reconcile } = await isolatedRepair(s.root, policy);
      await reconcile(s.q, () => true, {
        trustedTip: unexpected,
        assertCurrent: unexpected,
        assertBoardCurrent: unexpected,
        inspect: unexpected,
        github: unexpected,
        sealedPatch: unexpected,
        prepare: unexpected,
        replayPatch: unexpected,
        verify: unexpected,
      });
      assert.deepEqual(s.effects, []);
      assert.equal(flow(s.q, task)?.stage, "held");
      assert.equal(flow(s.q, task)?.digest, digest("repair"));
      assert.equal(
        s.q.db.prepare("SELECT 1 FROM refresh_budget").get(),
        undefined,
      );
      assert.equal(
        s.q.db.prepare("SELECT 1 FROM jobs WHERE status='queued'").get(),
        undefined,
      );
    });
  }
  test(source + " repair stays held when authority is withdrawn", (t) => {
    const { s, id } = inherited(t, true);
    wakeRetries(s.q, s.now);
    assert.equal(s.q.status().find((j) => j.id === id)?.status, "held");
  });
  test(source + " repair cannot dispatch a detached queued retry after withdrawal", async (t) => {
    const { s, id } = inherited(t);
    s.q.setImpactScheduling(true);
    s.q.db.exec("PRAGMA query_only=ON");
    assert.match(s.q.preview(s.now)[0]!.wait!, /original assignment controls/);
    s.q.db.exec("PRAGMA query_only=OFF");
    assert.equal(s.q.status().find((j) => j.id === id)?.status, "queued");
    await s.workers(1);
    assert.deepEqual(s.effects, []);
    assert.equal(s.q.status().find((j) => j.id === id)?.status, "held");
    assert.equal(s.q.db.prepare("SELECT 1 FROM usage_turns").get(), undefined);
  });
  test(source + " repair cannot claim a detached queued retry with once", (t) => {
    const { s, id } = inherited(t);
    const lane = "premium-1";
    const m = {
      owner: lane,
      at: s.now,
      windows: [
        {
          windowDurationMins: 10080,
          usedPercent: 5,
          resetsAt: s.now / 1000 + 86400,
        },
      ],
    };
    s.q.connect(lane, m, s.now);
    assert.equal(s.q.route([{ lane, m }], s.now, id), undefined);
    assert.equal(s.q.status().find((j) => j.id === id)?.status, "held");
    assert.equal(s.q.db.prepare("SELECT 1 FROM usage_turns").get(), undefined);
  });
}

test("legacy scheduling skips a commissioned repair without its current grant after restart", async (t) => {
  const s = scenario(t);
  s.q.add(ordinary);
  const send = confirmFailure(s);
  send();
  const root = recoveryRoot(s.q, project);
  assert.ok(root);
  s.restart();
  send();
  assert.equal(recoveryRoot(s.q, project), root);
  assert.equal(s.q.status().length, 2);
  assert.equal(blocked(s.q, project, ordinary.id, permission, s.now), true);
  assert.equal(blocked(s.q, project, root, permission, s.now), false);
  // The grant used at commissioning isn't installed for the new supervisor.
  assert.equal(blocked(s.q, project, root, undefined, s.now), true);
  checkRepairTip(s.q, ordinary, ordinary.id, () =>
    assert.fail("Ordinary work must not probe the incident tip"),
  );
  assert.match(
    s.q.preview(s.now).find((r) => r.task.id === root)!.wait!,
    /incident authority/,
  );
  s.reply(ordinary.id, "held");
  await s.workers(1);
  assert.equal(s.q.status().find((j) => j.id === root)?.status, "queued");
  assert.equal(
    s.q.status().find((j) => j.id === ordinary.id)?.status,
    "held",
  );
  assert.equal(
    s.q.db.prepare("SELECT 1 FROM usage_turns WHERE job=?").get(root),
    undefined,
  );
  assert.equal(
    s.q.db.prepare("SELECT count(*) n FROM refresh_budget").get()?.n,
    0,
  );
});
for (const [match, fields] of Object.entries({
  scope: { paths: permission.repair!.paths },
  "case-insensitive scope": {
    paths: permission.repair!.paths.map((p) => p.toUpperCase()),
  },
  "confirming push": {
    objective:
      "Repair https://github.com/" + target.repo + "/actions/runs/3/attempts/1",
  },
})) {
  test(
    "a queued operator fix matching the " + match + " blocks a second writer",
    (t) => {
      const s = scenario(t);
      const send = confirmFailure(s);
      s.q.add({ ...ordinary, ...fields, id: "operator-fix" });
      send();
      assert.equal(
        effort(s.q, project)?.reason,
        "Inspect matching job operator-fix",
      );
      assert.equal(recoveryRoot(s.q, project), undefined);
      assert.equal(s.q.status().length, 1);
    },
  );
}
for (const [reference, suffix] of Object.entries({
  run: "",
  attempt: "/attempts/1",
})) {
  test(`a queued fix referencing the intermediate ${reference} keeps precedence during one-poll catch-up`, (t) => {
    const s = scenario(t);
    observe(s.q, target, good, [run(good, 1, "success")], s.now);
    s.q.add({
      ...ordinary,
      id: "operator-fix",
      objective: `Repair https://github.com/${target.repo}/actions/runs/3${suffix}`,
    });
    s.advance(1);
    // pollMain replays missed failures and observes the tip in one transaction.
    s.q.tx(() => {
      for (const r of [run(bad, 2), run(next, 3), run("f".repeat(40), 4)])
        observe(s.q, target, r.sha, [r], s.now);
    });
    s.restart();
    coordinate(
      s.q,
      project,
      permission,
      s.now,
      () => undefined,
      () => true,
    );
    assert.equal(
      effort(s.q, project)?.reason,
      "Inspect matching job operator-fix",
    );
    assert.equal(recoveryRoot(s.q, project), undefined);
    assert.equal(s.q.status().length, 1);
  });
}
test("longer run and attempt numbers do not link an unrelated queued build", (t) => {
  const s = scenario(t);
  const send = confirmFailure(s);
  const runs = `https://github.com/${target.repo}/actions/runs`;
  s.q.add({
    ...ordinary,
    objective: `Compare ${runs}/30 with ${runs}/3/attempts/10`,
  });
  send();
  assert.ok(recoveryRoot(s.q, project));
});
test("a later failing push preserves operator fix matches until the jobs finish", (t) => {
  const s = scenario(t);
  const send = confirmFailure(s);
  for (const id of ["operator-fix", "second-fix"])
    s.q.add({
      ...ordinary,
      id,
      objective: `Repair https://github.com/${target.repo}/actions/runs/3/attempts/1`,
    });
  send();
  assert.equal(recoveryRoot(s.q, project), undefined);
  s.restart();
  s.advance(1);
  const later = run("f".repeat(40), 4);
  observe(s.q, target, later.sha, [later], s.now);
  send();
  assert.equal(recoveryRoot(s.q, project), undefined);
  s.q.db.exec("UPDATE jobs SET status='closed' WHERE id='operator-fix'");
  send();
  assert.equal(effort(s.q, project)?.reason, "Inspect matching job second-fix");
  assert.equal(s.q.status().length, 2);
  s.q.db.exec("UPDATE jobs SET status='complete' WHERE id='second-fix'");
  send();
  assert.ok(recoveryRoot(s.q, project));
});
test("a queued product repair can expand beyond its inherited paths", (t) => {
  const s = scenario(t);
  const send = confirmFailure(s);
  s.q.add(ordinary);
  onOutcome(s.q, ordinary, "review", "patch", undefined, true);
  s.q.db.exec(
    "UPDATE jobs SET status='complete'; UPDATE deliveries SET stage='repair'",
  );
  repair(s.q, ordinary, flow(s.q, ordinary)!, "Add coverage", "patch");
  send();
  assert.equal(recoveryRoot(s.q, project), undefined);
  assert.equal(
    effort(s.q, project)?.reason,
    "Check competing project writer before commissioning recovery",
  );
  assert.equal(s.q.status().length, 2);
});
test("unknown scope and active project writers still defer an approved repair", (t) => {
  const s = scenario(t);
  const send = confirmFailure(s);
  s.q.add({ ...ordinary, paths: [] });
  send();
  assert.equal(recoveryRoot(s.q, project), undefined);
  for (const status of ["running", "verifying", "review"]) {
    s.q.db
      .prepare("UPDATE jobs SET task=?,status=? WHERE id=?")
      .run(JSON.stringify(ordinary), status, ordinary.id);
    send();
    assert.equal(recoveryRoot(s.q, project), undefined, status);
  }
  assert.equal(s.q.status().length, 1);
});
test("operator fix or missing authorization never commissions a competing writer", (t) => {
  const s = scenario(t);
  confirmFailure(s);
  coordinate(
    s.q,
    project,
    { protect: true },
    s.now,
    () => undefined,
    () => true,
  );
  coordinate(
    s.q,
    project,
    permission,
    s.now,
    () => "operator PR #636",
    () => true,
  );
  s.restart();
  coordinate(
    s.q,
    project,
    permission,
    s.now,
    () => "operator PR #636",
    () => true,
  );
  assert.equal(s.q.db.prepare("SELECT count(*) n FROM jobs").get()?.n, 0);
  assert.equal(s.q.db.prepare("SELECT count(*) n FROM notices").get()?.n, 1);
});

function repairInCI(s: ReturnType<typeof scenario>) {
  const send = confirmFailure(s);
  send();
  const root = recoveryRoot(s.q, project)!;
  assert.ok(root);
  const task: Task = JSON.parse(
    String(s.q.db.prepare("SELECT task FROM jobs WHERE id=?").get(root)!.task),
  );
  assert.ok(panel(task).includes("challenge"));
  onOutcome(s.q, task, "review", "fixture patch", undefined, true);
  s.q.db.prepare("UPDATE jobs SET status='ready' WHERE id=?").run(root);
  s.q.db
    .prepare(
      "UPDATE deliveries SET stage='ci',head=?,tree=?,pr=636,updated=? WHERE root=?",
    )
    .run("1".repeat(40), "2".repeat(40), s.now, root);
  s.q.add(ordinary);
  onOutcome(s.q, ordinary, "review", "ordinary patch", undefined, true);
  s.q.db
    .prepare("UPDATE deliveries SET stage='ci',pr=637 WHERE root=?")
    .run(ordinary.id);
  return { root, task, send };
}

test("verified external recovery retires only the obsolete CI reservation across restart", (t) => {
  const s = scenario(t);
  const { root, task, send } = repairInCI(s);
  assert.equal(nextPublished(s.q, project), root);
  assert.equal(blocked(s.q, project, ordinary.id, permission, s.now), true);
  assert.equal(blocked(s.q, "tactus", ordinary.id), false);
  assert.throws(
    () =>
      requireRepairProof(
        s.q,
        project,
        root,
        root,
        next,
        flow(s.q, task)!.digest!,
      ),
    /before\/after/,
  );
  s.advance(1);
  observe(s.q, target, fixed, [run(fixed, 4, "pending")], s.now);
  send();
  assert.equal(flow(s.q, task)?.stage, "ci");
  s.restart();
  s.advance(1);
  observe(s.q, target, fixed, [run(fixed, 4, "success")], s.now);
  send();
  assert.equal(flow(s.q, task)?.stage, "held");
  assert.equal(flow(s.q, task)?.pr, 636);
  assert.equal(flow(s.q, ordinary)?.stage, "ci");
  assert.equal(nextPublished(s.q, project), ordinary.id);
  assert.equal(blocked(s.q, project, ordinary.id, permission, s.now), false);
  assert.equal(effort(s.q, project)?.recovery?.kind, "external");
  s.restart();
  send();
  assert.equal(
    s.q.db.prepare("SELECT count(*) n FROM notices WHERE job=?").get(root)?.n,
    1,
  );
  assert.equal(
    s.q.db
      .prepare(
        "SELECT count(*) n FROM controls WHERE name GLOB 'main-recovery:*'",
      )
      .get()?.n,
    1,
  );
  assert.equal(
    s.q.db.prepare("SELECT count(*) n FROM refresh_budget").get()?.n,
    0,
  );
  assert.equal(s.q.status().length, 2);
});

for (const protection of [
  "freeze",
  "ambiguous",
  "integration-investigate",
  "paused",
  "merging",
  "history",
  "stale",
]) {
  test(
    "recovery preserves " +
      protection +
      " evidence and never guesses ownership",
    (t) => {
      const s = scenario(t);
      const { root, task } = repairInCI(s);
      s.advance(1);
      observe(s.q, target, fixed, [run(fixed, 4, "success")], s.now);
      if (protection === "paused")
        s.q.db.prepare("INSERT INTO paused_projects VALUES(?)").run(project);
      else if (protection === "merging")
        s.q.db
          .prepare("UPDATE deliveries SET stage='merging' WHERE root=?")
          .run(root);
      else if (protection === "history")
        s.q.db.exec("DELETE FROM incident_history");
      else if (protection === "stale") s.advance(120001);
      else
        s.q.db
          .prepare("INSERT INTO controls VALUES(?,?)")
          .run(protection + ":" + root, "yes");
      s.restart();
      settleRecovery(s.q, project, s.now);
      assert.equal(
        flow(s.q, task)?.stage,
        protection === "merging" ? "merging" : "ci",
      );
      assert.equal(flow(s.q, ordinary)?.stage, "ci");
      if (["history", "stale", "paused"].includes(protection))
        assert.equal(effort(s.q, project)?.recovery, undefined);
      if (protection === "ambiguous" || protection === "merging")
        assert.equal(effort(s.q, project)?.recovery?.kind, "unresolved");
    },
  );
}

test("a newer verified rerun on the original SHA also retires obsolete CI", (t) => {
  const s = scenario(t);
  const { task, send } = repairInCI(s);
  s.advance(1);
  observe(
    s.q,
    target,
    next,
    [{ ...run(next, 3, "success"), attempt: 2 }],
    s.now,
  );
  send();
  assert.equal(flow(s.q, task)?.stage, "held");
  assert.equal(effort(s.q, project)?.recovery?.evidence.attempt, 2);
});

for (const failedAfterMerge of [false, true]) {
  test(
    "managed merge requires exact green target evidence, post-merge failure=" +
      failedAfterMerge,
    (t) => {
      const s = scenario(t);
      const { root, task, send } = repairInCI(s);
      const d = flow(s.q, task)!;
      s.q.db
        .prepare("UPDATE deliveries SET stage='merged' WHERE root=?")
        .run(root);
      recordIntegration(
        s.q,
        {
          project,
          root,
          job: root,
          base: next,
          head: d.head!,
          digest: d.digest!,
          pr: 636,
        },
        fixed,
      );
      assert.equal(blocked(s.q, project, ordinary.id, permission, s.now), true);
      assert.equal(effort(s.q, project)?.recovery, undefined);
      s.advance(1);
      observe(
        s.q,
        target,
        fixed,
        [run(fixed, 4, failedAfterMerge ? "failure" : "success")],
        s.now,
      );
      send();
      s.restart();
      send();
      if (failedAfterMerge) {
        assert.equal(effort(s.q, project)?.recovery, undefined);
        assert.match(
          effort(s.q, project)!.reason,
          /Post-merge target still failing/,
        );
        assert.equal(
          blocked(s.q, project, ordinary.id, permission, s.now),
          true,
        );
        assert.equal(recoveryRoot(s.q, project), undefined);
        s.advance(1);
        const external = "f".repeat(40);
        observe(s.q, target, external, [run(external, 5, "success")], s.now);
        send();
      }
      assert.equal(
        effort(s.q, project)?.recovery?.kind,
        failedAfterMerge ? "external" : "automatic",
      );
      assert.equal(flow(s.q, task)?.stage, "merged");
      assert.equal(s.q.status().length, 2);
      assert.equal(
        s.q.db.prepare("SELECT count(*) n FROM refresh_budget").get()?.n,
        0,
      );
    },
  );
}

test("operator association is durable without a grant and cannot grant incident admission", (t) => {
  const s = scenario(t);
  confirmFailure(s);
  const task = {
    ...ordinary,
    id: "operator-fix",
    objective: `Repair https://github.com/${target.repo}/actions/runs/3/attempts/1`,
  };
  s.q.add(task);
  const send = () =>
    coordinate(
      s.q,
      project,
      { protect: true },
      s.now,
      () => undefined,
      () => false,
    );
  send();
  s.restart();
  assert.deepEqual(effort(s.q, project)?.operatorRoots, [task.id]);
  assert.equal(recoveryRoot(s.q, project), undefined);
  assert.equal(blocked(s.q, project, task.id, permission, s.now), true);
  onOutcome(s.q, task, "review", "operator patch", undefined, true);
  s.q.db
    .prepare("UPDATE deliveries SET stage='merged',head=?,pr=636 WHERE root=?")
    .run("1".repeat(40), task.id);
  const d = flow(s.q, task)!;
  recordIntegration(
    s.q,
    {
      project,
      root: task.id,
      job: task.id,
      head: d.head!,
      base: task.base,
      digest: d.digest!,
      pr: 636,
    },
    fixed,
  );
  s.advance(1);
  observe(s.q, target, fixed, [run(fixed, 4, "success")], s.now);
  send();
  assert.equal(effort(s.q, project)?.recovery?.kind, "operator-assisted");
  assert.equal(flow(s.q, task)?.stage, "merged");
  assert.equal(s.q.status().length, 1);
});

for (const barrier of ["infrastructure", "prerequisites", "flaky"] as const) {
  test(
    "a repeated source annotation cannot override " + barrier + " evidence",
    (t) => {
      const s = scenario(t);
      observe(s.q, target, good, [run(good, 1, "success")], s.now);
      observe(
        s.q,
        target,
        bad,
        [{ ...run(bad, 2), barriers: { test: barrier } }],
        s.now,
      );
      s.restart();
      const h = observe(s.q, target, next, [run(next, 3)], s.now);
      assert.equal(classify(h).kind, barrier);
      coordinate(
        s.q,
        project,
        permission,
        s.now,
        () => {
          throw Error("Unexpected inventory");
        },
        () => true,
      );
      assert.equal(s.q.status().length, 0);
      assert.equal(blocked(s.q, project, ordinary.id, permission, s.now), true);
    },
  );
}

test("a passing and failing attempt on unchanged code veto later speculative repair", (t) => {
  const s = scenario(t);
  observe(s.q, target, good, [run(good, 1, "success")], s.now);
  observe(s.q, target, good, [{ ...run(good, 1), attempt: 2 }], s.now);
  const h = observe(s.q, target, next, [run(next, 3)], s.now);
  assert.equal(classify(h).kind, "flaky");
  coordinate(
    s.q,
    project,
    permission,
    s.now,
    () => undefined,
    () => true,
  );
  assert.equal(s.q.status().length, 0);
});

test("missing source evidence leaves intent ambiguous", (t) => {
  const s = scenario(t);
  observe(s.q, target, good, [run(good, 1, "success")], s.now);
  const h = observe(s.q, target, bad, [{ ...run(bad, 2), signals: {} }], s.now);
  assert.equal(classify(h).kind, "ambiguous");
});

test("fixture proof requires an executed failure and an executed passing candidate", () => {
  const before = {
    status: 1,
    log: "AssertionError: expected a declared port output\nTests 1 failed",
  };
  const after = { status: 0, log: "Tests 1 passed" };
  assert.equal(regressionPair(before, after), true);
  assert.equal(regressionPair(after, after), false);
  assert.equal(regressionPair({ ...before, status: 124 }, after), false);
  assert.equal(
    regressionPair(
      { ...before, log: "Cannot find module\nTests 1 failed" },
      after,
    ),
    false,
  );
  assert.equal(
    regressionPair(before, { ...after, log: "Tests 1 skipped" }),
    false,
  );
  assert.equal(
    regressionPair(before, { ...after, log: "Tests 1 passed 1 skipped" }),
    false,
  );
  assert.equal(regressionPair(before, { ...after, status: 1 }), false);
});

for (const missingHistory of [false, true]) {
  test(`a green boundary between two regressions survives restart, missing history=${missingHistory}`, (t) => {
    const s = scenario(t);
    const { root, task, send } = repairInCI(s);
    const old = effort(s.q, project)!;
    for (const r of [
      run(fixed, 4, "success"),
      run("5".repeat(40), 5),
      run("6".repeat(40), 6),
    ]) {
      s.advance(1);
      observe(s.q, target, r.sha, [r], s.now);
    }
    if (missingHistory) s.q.db.exec("DELETE FROM incident_history");
    s.restart();
    send();
    send();
    assert.equal(blocked(s.q, project, ordinary.id, permission, s.now), true);
    assert.equal(blocked(s.q, project, root, permission, s.now), true);
    assert.equal(flow(s.q, ordinary)?.stage, "ci");
    if (missingHistory) {
      assert.equal(effort(s.q, project)?.incident, old.incident);
      assert.equal(flow(s.q, task)?.stage, "ci");
      assert.equal(s.q.status().length, 2);
      return;
    }
    const successor = recoveryRoot(s.q, project);
    assert.ok(successor && successor !== root);
    assert.equal(blocked(s.q, project, successor, permission, s.now), false);
    assert.equal(flow(s.q, task)?.stage, "held");
    const receipt = s.q.db
      .prepare("SELECT value FROM controls WHERE name=?")
      .get("main-recovery:" + project + ":" + old.incident);
    assert.equal(
      JSON.parse(String(receipt?.value)).recovery.evidence.sha,
      fixed,
    );
    assert.equal(s.q.status().length, 3);
    assert.equal(
      s.q.db.prepare("SELECT count(*) n FROM refresh_budget").get()?.n,
      0,
    );
  });
}

test("only a separately selected and eligible queued operator assignment gets repair precedence", (t) => {
  const s = scenario(t);
  const send = confirmFailure(s);
  const task: Task = {
    ...ordinary,
    id: "operator-fix",
    publish: true,
    paths: permission.repair!.paths,
    objective: `Repair https://github.com/${target.repo}/actions/runs/3/attempts/1`,
  };
  s.q.add(ordinary);
  s.q.add(task);
  send();
  assert.equal(recoveryRoot(s.q, project), undefined);
  const selected: Authority = {
    protect: true,
    repair: { ...permission.repair!, assignment: task.id },
  };
  const nominate = (eligible: boolean) =>
    coordinate(
      s.q,
      project,
      selected,
      s.now,
      () => undefined,
      (candidate) => eligible && candidate.id === task.id,
    );
  nominate(false);
  assert.equal(recoveryRoot(s.q, project), undefined);
  nominate(true);
  s.restart();
  nominate(true);
  assert.equal(recoveryRoot(s.q, project), task.id);
  assert.equal(blocked(s.q, project, task.id, permission, s.now), true);
  assert.equal(blocked(s.q, project, task.id, selected, s.now), false);
  // A selected goal keeps its ordinary ID. Removing its installation grant
  // must still fence dispatch after restart.
  assert.equal(
    s.q.preview(s.now, true).find((item) => item.task.id === task.id)
      ?.restriction,
    "Waiting for current incident authority",
  );
  assert.equal(blocked(s.q, project, ordinary.id, selected, s.now), true);
  assert.equal(s.q.status().length, 2);
  assert.deepEqual(
    JSON.parse(
      String(
        s.q.db.prepare("SELECT task FROM jobs WHERE id=?").get(task.id)?.task,
      ),
    ),
    task,
  );
  assert.throws(
    () => requireRepairProof(s.q, project, task.id, task.id, next, signal),
    /before\/after/,
  );
  assert.equal(
    s.q.db.prepare("SELECT count(*) n FROM refresh_budget").get()?.n,
    0,
  );
});

test("a selected assignment cannot fall back to a new writer or inherit publication permission", (t) => {
  const s = scenario(t);
  confirmFailure(s);
  const selected: Authority = {
    protect: true,
    repair: { ...permission.repair!, assignment: "operator-fix" },
  };
  const send = () =>
    coordinate(
      s.q,
      project,
      selected,
      s.now,
      () => undefined,
      () => true,
    );
  send();
  assert.equal(s.q.status().length, 0);
  s.q.add({
    ...ordinary,
    id: "operator-fix",
    paths: permission.repair!.paths,
    objective: `Repair https://github.com/${target.repo}/actions/runs/3`,
  });
  send();
  assert.equal(recoveryRoot(s.q, project), undefined);
  assert.equal(s.q.status().length, 1);
});

test("fixture headers permit an output correction while hunk coverage changes remain forbidden", () => {
  const paths = permission.repair!.paths,
    path = paths[0]!;
  const patch = `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -22,1 +22,1 @@\n-  ports: [port],\n+  ports: [port], outputs: [output],`;
  assert.equal(changesCoverage(paths, patch), false);
  for (const change of [
    "-  expect(result).toBe(true)",
    "+  it.skip('concurrent', run)",
    "+  return;",
    "+  if (true) return;",
    "+  if (false) {",
    "+  /*",
    "+  */",
    "+  false && runAssertions();",
    "-  if (shouldRun) {",
    `+++ b/${path}`,
  ])
    assert.equal(changesCoverage(paths, patch + "\n" + change), true);
  const source = "apps/api/src/draft.ts";
  const implementation = `diff --git a/${source} b/${source}\n--- a/${source}\n+++ b/${source}\n@@ -1 +1 @@\n-  return draft;\n+  return validatedDraft;`;
  assert.equal(changesCoverage([source], implementation), false);
  assert.equal(
    changesCoverage([...paths, source], patch + "\n" + implementation),
    false,
  );
  assert.equal(
    changesCoverage(
      [...paths, source],
      implementation + "\n" + patch + "\n+  return;",
    ),
    true,
  );
});

test("Vitest setup validation requires full suite recovery and excludes prerequisites", () => {
  const after = { status: 0, log: "Tests 2 passed (2)" };
  for (const error of [
    "AssertionError: expected output",
    "Error: declared port requires an output",
  ]) {
    const before = {
      status: 1,
      log: `${error}\nTests 1 failed | 1 passed (2)`,
    };
    assert.equal(regressionPair(before, after), true);
    assert.equal(
      regressionPair(before, { status: 0, log: "Tests 1 passed" }),
      false,
    );
    assert.equal(
      regressionPair(before, { status: 0, log: "Tests 2 passed | 1 skipped" }),
      false,
    );
    assert.equal(
      regressionPair(
        { ...before, log: "Cannot find module\n" + before.log },
        after,
      ),
      false,
    );
  }
  assert.equal(
    regressionPair(
      { status: 1, log: "Error: unexpected runner failure\nTests 2 failed" },
      after,
    ),
    false,
  );
});

test("tracked fixture proof retains the exact failing case through validation and concurrent assertions", async () => {
  const path = permission.repair!.paths[0]!;
  let completedAssertions = 0;
  const execute = async (
    output: boolean,
    name = "concurrent drafts",
    mode: "normal" | "runner" | "early" = "normal",
  ) => {
    const results = [
      {
        fullName: "unrelated case",
        status: "passed",
        failureMessages: [] as string[],
      },
    ];
    const exercise = async () => {
      if (mode === "early") return;
      if (mode === "runner") throw Error("unexpected runner failure");
      const fixture = { ports: ["draft"], outputs: output ? ["draft"] : [] };
      if (fixture.ports.some((port) => !fixture.outputs.includes(port)))
        throw Error("declared port requires an output");
      const drafts = await Promise.all([
        Promise.resolve("first"),
        Promise.resolve("second"),
      ]);
      assert.deepEqual(drafts, ["first", "second"]);
      completedAssertions++;
    };
    try {
      await exercise();
      results.push({ fullName: name, status: "passed", failureMessages: [] });
    } catch (error) {
      results.push({
        fullName: name,
        status: "failed",
        failureMessages: [String(error)],
      });
    }
    const failed = results.filter((r) => r.status === "failed").length;
    return {
      status: failed,
      log: JSON.stringify({
        success: failed === 0,
        numTotalTests: results.length,
        numFailedTests: failed,
        numPassedTests: results.length - failed,
        numPendingTests: 0,
        numTodoTests: 0,
        testResults: [{ name: "/source/" + path, assertionResults: results }],
      }),
    };
  };
  const before = await execute(false);
  assert.equal(before.status, 1);
  assert.equal(completedAssertions, 0);
  const after = await execute(true);
  assert.equal(after.status, 0);
  assert.equal(completedAssertions, 1);
  assert.equal(regressionPair(before, after, path), true);
  const runner = await execute(false, "concurrent drafts", "runner");
  assert.equal(runner.status, 1);
  assert.equal(regressionPair(runner, after, path), false);
  const early = await execute(false, "concurrent drafts", "early");
  assert.equal(early.status, 0);
  assert.equal(early.log, after.log);
  assert.equal(completedAssertions, 1);
  const bypass = `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -67,2 +67,3 @@\n it('concurrent drafts', async () => {\n+  return;\n   const fixture = setup();`;
  assert.equal(changesCoverage([path], bypass), true);
  assert.equal(
    regressionPair(before, await execute(true, "replacement case"), path),
    false,
  );
  assert.equal(
    regressionPair(before, await execute(true, "unrelated case"), path),
    false,
  );
  assert.equal(regressionPair(before, after, "other.test.ts"), false);
  assert.equal(
    regressionPair(before, { status: 0, log: "Tests 2 passed" }, path),
    false,
  );
});
