import assert from "node:assert/strict";
import child from "node:child_process";
import {
  appendFileSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { codexArgs, InterruptedTurn, root } from "../src/host.ts";
import {
  guestUnavailable,
  inWorker,
  prewarm,
  UncertainGuest,
} from "../src/linux.ts";
import { captureBlocked, inspectPartial } from "../src/partial.ts";
import type { Task } from "../src/policy.ts";
import {
  deferInfrastructure,
  settleFailedTurn,
  wakeRetries,
} from "../src/preflight.ts";
import { WorkerBlocker } from "../src/response.ts";
import { Queue } from "../src/state.ts";

const task: Task = {
  project: "tactus",
  id: "board-tactus-71",
  issue: 71,
  work: "issue",
  kind: "build",
  objective: "Check a synthetic worker",
  priority: 1,
  base: "a".repeat(40),
  boardDigest: "b".repeat(64),
  paths: [],
};
const id = "1".repeat(64);
const images = {
  id: "sha256:" + "3".repeat(64),
  engine: "sha256:" + "4".repeat(64),
};
const tag = "conductor-tactus:" + task.base;

test("mandatory MCP initializes an ID-launched worker only with its bound project, image and isolation", () => {
  const config = codexArgs("build", "out", id, Date.now(), undefined, {
    project: task.project,
    base: task.base,
    imageId: images.id,
  }).find((arg) => arg.startsWith("mcp_servers.worker="))!;
  const args: string[] = JSON.parse(
    /,args=(\[.*?\]),required=true/.exec(config)![1]!,
  );
  assert.deepEqual(args, [join(root, "src/linux-tool.ts"), id, tag, images.id]);
  const worker = {
    Id: id,
    Image: images.id,
    Config: {
      Labels: { "conductor.session": "a".repeat(32) },
      Image: images.id,
      User: "nobody",
    },
    HostConfig: {
      CapDrop: ["ALL"],
      SecurityOpt: ["no-new-privileges"],
      Privileged: false,
      ReadonlyRootfs: true,
      NetworkMode: "none",
    },
    Mounts: [{ Type: "tmpfs" }],
  };
  function start(info: object, argv = args, current = images.id) {
    // Install the fake before loading the actual stdio entry point. No tool
    // call is issued and no Docker executable or worker log is touched.
    const mock = `
      import child from "node:child_process";
      import { syncBuiltinESMExports } from "node:module";
      child.spawnSync = (cmd, args) => {
        if (cmd === "docker" && args.join(" ") === "inspect ${id}")
          return { status: 0, stdout: JSON.stringify([${JSON.stringify(info)}]) };
        if (cmd === "docker" && args.join(" ") === "image inspect --format {{.Id}} ${tag}")
          return { status: 0, stdout: "${current}" };
        throw Error("Unexpected command");
      };
      syncBuiltinESMExports();
    `;
    return child.spawnSync(
      process.execPath,
      ["--import", "data:text/javascript," + encodeURIComponent(mock), ...argv],
      {
        input: '{"id":1,"method":"initialize"}\n{"id":2,"method":"tools/list"}\n',
        windowsHide: true,
        encoding: "utf8",
        timeout: 10000,
      },
    );
  }
  const result = start(worker);
  assert.equal(result.status, 0, result.stderr);
  const [hello, list] = result.stdout
    .trim()
    .split("\n")
    .map((s) => JSON.parse(s));
  assert.equal(hello.result.serverInfo.name, "conductor-linux");
  assert.equal(list.result.tools[0].name, "linux_shell");
  assert.match(list.result.tools[0].description, /1080 seconds/);
  const tagged = (project: string) => ({
    ...worker,
    Config: { ...worker.Config, Image: "conductor-" + project + ":" + task.base },
  });
  const unpinned = args.slice(0, 2);
  const legacy = start(tagged("honest-onions"), unpinned);
  assert.equal(legacy.status, 0, legacy.stderr);
  assert.match(legacy.stdout, /360 seconds/);
  for (const rejected of [
    start({ ...worker, Id: "b".repeat(64) }),
    start({ ...worker, Image: images.engine }),
    start({ ...worker, Config: { ...worker.Config, Image: tag } }),
    start({ ...worker, HostConfig: { ...worker.HostConfig, Privileged: true } }),
    start(worker, args, images.engine),
    start(worker, [...unpinned, "conductor-conductor:" + task.base, images.id]),
    start(tagged(task.project), unpinned),
  ]) {
    assert.equal(rejected.status, 1);
    assert.match(rejected.stderr, /Expected an isolated worker/);
    assert.equal(rejected.stdout, "");
  }
});

function validation(ctx: test.TestContext, simulation: string) {
  const dir = mkdtempSync(join(tmpdir(), "engine-worker-"));
  ctx.after(() => rmSync(dir, { recursive: true, force: true }));
  const scripts = join(dir, "validation");
  mkdirSync(scripts);
  for (const file of ["start.ps1", "save.ps1", "source.ps1"])
    copyFileSync(join(root, "validation", file), join(scripts, file));
  copyFileSync(
    join(import.meta.dirname, "engine-admission.ps1"),
    join(dir, "mock.ps1"),
  );
  appendFileSync(
    join(scripts, "source.ps1"),
    '\n. "$PSScriptRoot/../mock.ps1" -Validation $PSScriptRoot -Simulation ' +
      simulation + "\n",
  );
  return dir;
}

function hasPowerShell() {
  if (process.platform !== "linux") return true;
  const result = child.spawnSync("pwsh", ["-NoProfile", "-Version"]);
  return (result.error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT";
}

test("a blocked engine build exports through save.ps1 with the admitted pins and saves only a draft", (ctx) => {
  if (!hasPowerShell())
    return ctx.skip("PowerShell is absent in the offline Linux worker");
  const dir = validation(ctx, "export");
  const q = new Queue(":memory:");
  ctx.after(() => q.db.close());
  q.add(task);
  q.db.exec("UPDATE jobs SET status='running'");
  const file = "synthetic.ts";
  const patch = "diff --git a/synthetic.ts b/synthetic.ts\n+synthetic content\n";
  const exec = child.execFileSync;
  const refs: string[] = [];
  ctx.mock.method(child, "execFileSync", (cmd: string, args: string[]) => {
    if (cmd === "pwsh") {
      assert.equal(args[2], join(root, "validation/save.ps1"));
      assert.ok(args.includes("-Manual"));
      const local = [...args];
      local[2] = join(dir, "validation/save.ps1");
      return exec(cmd, local, {
        cwd: dir,
        encoding: "utf8",
        windowsHide: true,
        timeout: 15000,
      });
    }
    assert.equal(cmd, "git");
    if (args[0] === "update-ref") refs.push(args[1]!);
    if (args[0] === "rev-parse")
      return args.includes("--verify") ? "commit" : task.base;
    if (args[0] === "commit-tree") return "commit";
    if (args[0] === "diff" && args.includes("--no-ext-diff")) return patch;
    if (args[0] === "ls-files") return file;
    return "";
  });
  ctx.mock.method(child, "spawnSync", (cmd: string) => {
    assert.equal(cmd, "git");
    return { status: 0, stdout: patch };
  });
  syncBuiltinESMExports();
  try {
    const error = new WorkerBlocker([{ path: file, before: "", after: "" }]);
    captureBlocked(q, task, id, error, { images }, dir);
    assert.deepEqual(inspectPartial(q, task, dir), {
      state: "partial",
      paths: [file],
      patch,
    });
    assert.equal(
      readFileSync(join(dir, file), "utf8").trim(),
      "synthetic content",
    );
    assert.deepEqual(refs, ["refs/conductor/partial/" + task.id]);
  } finally {
    ctx.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

type Launch = (cmd: string, args: string[]) => Promise<{ stdout: string }>;
function launcher(ctx: test.TestContext, simulation: string): Launch {
  const dir = validation(ctx, simulation);
  const execute = promisify(child.execFile);
  return (cmd, args) => {
    assert.equal(cmd, "pwsh");
    assert.equal(args[3], join(root, "validation/start.ps1"));
    const local = [...args];
    local[3] = join(dir, "validation/start.ps1");
    return execute(cmd, local, {
      cwd: dir,
      encoding: "utf8",
      windowsHide: true,
      timeout: 15000,
    });
  };
}

function repair(ctx: test.TestContext) {
  const q = new Queue(":memory:");
  ctx.after(() => q.db.close());
  q.add(task);
  q.db
    .prepare(
      "INSERT INTO deliveries(root,project,job,stage,attempt,branch,updated) VALUES(?,?,?,'repairing',1,'branch',?)",
    )
    .run(task.id, task.project, task.id, Date.now());
  return q;
}

async function attempt(q: Queue, job: Task, invoke: Launch) {
  q.db.exec(
    "UPDATE jobs SET status='running',lane='standard-1' WHERE status='queued'",
  );
  const original = child.execFile;
  const sync = child.execFileSync;
  child.execFile = Object.assign(() => {}, {
    [promisify.custom]: invoke,
  }) as unknown as typeof original;
  // Also fence teardown for the successful launch / lost cleanup case.
  child.execFileSync = () => {
    throw Error("Command failed: docker stop");
  };
  syncBuiltinESMExports();
  let error: Error;
  try {
    await inWorker(job, async () => {}, [], images);
    assert.fail("Expected provisioning or cleanup to fail");
  } catch (e) {
    assert.ok(e instanceof Error);
    error = e;
  } finally {
    child.execFile = original;
    child.execFileSync = sync;
    syncBuiltinESMExports();
  }
  let deferred = false;
  const meter = { at: 0, owner: "test", windows: [] };
  q.finish(
    job,
    "standard-1",
    "held",
    error.message,
    0,
    meter,
    meter,
    Date.now(),
    () => {
      deferred = deferInfrastructure(q, job, error.message);
    },
  );
  return { error, deferred };
}

const busy: Launch = async () => {
  throw Object.assign(Error("Host busy"), {
    syscall: "spawn pwsh",
    code: "EAGAIN",
  });
};

test("assignment restrictions during launch prevent an initial goal from escaping on a retry ID", async (ctx) => {
  const goal: Task = {
    id: "initial-goal",
    project: task.project,
    kind: "build",
    work: "goal",
    objective: task.objective,
    base: task.base,
    priority: 1,
    paths: [],
  };
  for (const restriction of ["cancel", "pause", "pending", undefined]) {
    const q = new Queue(":memory:");
    ctx.after(() => q.db.close());
    q.add(goal);
    const { error, deferred } = await attempt(q, goal, async (cmd, args) => {
      if (restriction)
        q.db
          .prepare("INSERT INTO controls VALUES(?,?)")
          .run("assignment-" + restriction + ":" + goal.id, "request");
      return busy(cmd, args);
    });
    assert.equal(error.message, guestUnavailable);
    assert.equal(deferred, !restriction, restriction ?? "unrestricted");
    wakeRetries(q, Date.now() + 600000);
    assert.deepEqual(
      q.status().map((row) => row.status),
      restriction ? ["held"] : ["queued", "held"],
    );
  }
});

test("scheduler retries a confirmed pre-launch failure twice on fresh jobs without charging a repair", async (ctx) => {
  const q = repair(ctx);
  const probe = hasPowerShell() ? launcher(ctx, "probe-error") : busy;
  let job = task;
  for (const invoke of [probe, busy]) {
    const { error, deferred } = await attempt(q, job, invoke);
    assert.equal(error.message, guestUnavailable);
    assert.equal(deferred, true);
    const next = q.db
      .prepare("SELECT task FROM jobs WHERE status='waiting'")
      .get();
    assert.equal(
      q.db.prepare("SELECT attempt FROM deliveries").get()!.attempt,
      1,
    );
    const prior = job.id;
    job = JSON.parse(String(next!.task));
    assert.notEqual(job.id, prior);
    wakeRetries(q, Date.now() + 600000);
  }
  const last = await attempt(q, job, busy);
  assert.equal(last.error.message, guestUnavailable);
  assert.equal(last.deferred, false);
  assert.deepEqual(
    q.status().map((row) => row.status),
    ["held", "held", "held"],
  );
});

test("scheduler holds uncertain launch and cleanup even on the first repair", async (ctx) => {
  const message = "Command failed: pwsh -File validation/start.ps1";
  assert.equal(deferInfrastructure(repair(ctx), task, message), false);
  const uncertain: Launch[] = [
    async () => ({ stdout: "invalid worker id" }),
    async () => ({ stdout: id }),
    async () => {
      throw Object.assign(Error(message), {
        code: 75,
        killed: true,
        signal: "SIGTERM",
        stdout: "conductor-image-probe-failed",
      });
    },
  ];
  if (hasPowerShell()) uncertain.push(launcher(ctx, "launch-error"));
  for (const invoke of uncertain) {
    const q = repair(ctx);
    const { error, deferred } = await attempt(q, task, invoke);
    assert.ok(error instanceof UncertainGuest);
    assert.equal(deferred, false);
    assert.deepEqual(q.status().map((row) => row.status), ["held"]);
  }
});

test("an interrupted turn can retry on quota only after both guests stop", async (ctx) => {
  const pinned: Task = {
    id: "interrupted-regression",
    project: task.project,
    kind: "build",
    base: task.base,
    priority: 1,
    objective: task.objective,
    regression: true,
    paths: [
      "packages/synthetic/src/validate.ts",
      "packages/synthetic/src/validate.test.ts",
    ],
  };
  const onions: Task = {
    ...pinned,
    project: "honest-onions",
    paths: [
      "packages/engines/src/core/expand.ts",
      "packages/engines/test/contract-core-expand.test.ts",
    ],
  };
  const baseline = "2".repeat(64);
  const engine = "5".repeat(64);
  const now = Date.UTC(2026, 11, 27);
  const lane = "premium-1";
  const before = {
    owner: lane,
    at: now,
    windows: [
      { windowDurationMins: 10080, usedPercent: 5, resetsAt: now / 1000 + 600 },
    ],
  };
  const original = child.execFile;
  for (const [failed, limited, unpinned] of [
    [baseline, true],
    [id, true],
    [undefined, true],
    [undefined, false],
    [undefined, true, "timeout"],
    [undefined, true, "unissued probe"],
    [undefined, true, "busy"],
  ] as const) {
    const job = unpinned ? onions : pinned;
    const pins = unpinned ? undefined : images;
    const q = new Queue(":memory:");
    ctx.after(() => q.db.close());
    q.connect(lane, before, now);
    q.add(job);
    assert.deepEqual(q.claim(lane, before, now), job);
    let launches = 0;
    const launch: Launch = async (cmd, args) => {
      if (++launches === 1) return { stdout: id };
      if (unpinned === "busy") return busy(cmd, args);
      if (unpinned === "timeout")
        throw Object.assign(
          Error("Command failed: pwsh -File validation/start.ps1"),
          { killed: true, signal: "SIGTERM" },
        );
      // start.ps1 only issues this receipt for a pinned image.
      if (unpinned === "unissued probe")
        throw Object.assign(Error("Probe failed"), {
          code: 75,
          killed: false,
          signal: null,
          stdout: "conductor-image-probe-failed",
        });
      return { stdout: baseline };
    };
    const stops: string[] = [];
    child.execFile = Object.assign(() => {}, {
      [promisify.custom]: launch,
    }) as unknown as typeof original;
    ctx.mock.method(child, "execFileSync", (cmd: string, args: string[]) => {
      assert.equal(cmd, "docker");
      if (args[0] === "ps") return engine;
      assert.equal(args[0], "stop");
      const guest = args.at(-1)!;
      stops.push(guest);
      if (guest === failed) throw Error("Command failed: docker stop");
      return "";
    });
    syncBuiltinESMExports();
    const uncertain = !!failed || (!!unpinned && unpinned !== "busy");
    let probed = false;
    let archived = false;
    let warm: ReturnType<typeof prewarm> | undefined;
    try {
      await inWorker(
        job,
        async () => {
          warm = prewarm(job, pins);
          throw new InterruptedTurn("Quota exhausted");
        },
        [],
        pins,
      );
      assert.fail("Expected interruption");
    } catch (error) {
      const result = await settleFailedTurn(q, job.id, error, warm, async () => {
        probed = true;
        const reading = limited ? { ...before, limited: true as const } : before;
        return q.retryExhausted(job, lane, reading, now, () => {
          archived = true;
          return "archive";
        });
      });
      if (!result.requeued) {
        const expected = uncertain ? UncertainGuest : InterruptedTurn;
        assert.ok(result.error instanceof expected);
        if (unpinned)
          assert.equal(result.error.message, "Guest launch unconfirmed");
        q.finish(job, lane, "held", result.error.message, 0, before);
      }
    } finally {
      child.execFile = original;
      ctx.mock.restoreAll();
      syncBuiltinESMExports();
    }
    assert.equal(launches, 2);
    assert.deepEqual(stops, unpinned ? [id] : [engine, id, engine, baseline]);
    assert.equal(probed, !uncertain, unpinned ?? "pinned");
    assert.equal(archived, !uncertain && limited, unpinned ?? "pinned");
    assert.equal(
      q.status()[0]?.status,
      !uncertain && limited ? "queued" : "held",
    );
  }
});
