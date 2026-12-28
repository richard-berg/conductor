// Run explicitly on a trusted Linux host with the pinned, preloaded pytest image.
// No live queue, credentials, provider, product checkout or GitHub connection is needed.
import assert from "node:assert/strict";
import cp, { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { syncBuiltinESMExports } from "node:module";

assert.equal(process.platform, "linux");
const image = process.argv[2];
assert.match(
  image ?? "",
  /^sha256:[0-9a-f]{64}$/,
  "Pass a reviewed beancount-household worker image ID",
);
const source = resolve(import.meta.dirname, "..");
const dir = mkdtempSync(join(tmpdir(), "conductor-smoke-"));
const data = join(dir, "state");
const version = "20261227-120000-abcdef12";
const root = join(dir, "releases", version);
const stop = join(data, "STOP");
const file = join(data, "conductor.sqlite");
const read = (file) => readFileSync(file, "utf8");
const sha = (value) => createHash("sha256").update(value).digest("hex");
const start = performance.now();
const mark = (event) =>
  console.log(Math.round(performance.now() - start), "ms", event);
const run = (exe, ...args) =>
  execFileSync(exe, args, {
    cwd: dir,
    encoding: "utf8",
    timeout: 30000,
  }).trim();
const docker = (...args) => run("docker", ...args);
const git = (cwd, ...args) => run("git", "-C", cwd, ...args);
const load = (name) =>
  import(pathToFileURL(join(root, "src", name + ".ts")).href);

// The test copy requests port zero. No production flag can change the listener.
// Start via a test entry point so scheduler lifetime is exactly the child lifetime.
async function paused(crash) {
  const child = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import { Server } from "node:http";
    import { writeFileSync } from "node:fs";
    import cp from "node:child_process";
    import { syncBuiltinESMExports } from "node:module";
    cp.spawn = () => { writeFileSync("unexpected-child", "spawn"); throw Error("unexpected child"); };
    syncBuiltinESMExports();
    Date.now = () => Date.UTC(2026,11,27,12);
    const listen = Server.prototype.listen;
    Server.prototype.listen = function(port, host) {
      if (port !== 0 || host !== "127.0.0.1") throw Error("unexpected listener");
      process.once("disconnect", () => process.exit(1));
      process.channel.unref();
      this.once("listening", () => process.send(this.address().port));
      return listen.call(this, port, host);
    };
    await import("./src/supervisor.ts");

  `,
    ],
    { cwd: root, stdio: ["ignore", "ignore", "inherit", "ipc"] },
  );
  const exited = once(child, "exit");
  try {
    const [port] = await Promise.race([
      once(child, "message", { signal: AbortSignal.timeout(15000) }),
      exited.then(() => {
        throw Error("supervisor exited before listening");
      }),
    ]);
    assert(Number.isInteger(port) && port > 0);
    const result = await fetch("http://127.0.0.1:" + port + "/state", {
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(result.status, 200);
    const state = await result.json();
    assert.equal(state.version, version);
    assert.equal(state.service, "paused");
    assert.equal(state.active, 0);
    assert.equal(read(stop), "paused");
  } finally {
    if (child.exitCode === null && child.signalCode === null)
      child.kill(crash ? "SIGKILL" : "SIGTERM");
    const timer = setTimeout(() => child.kill("SIGKILL"), 12000);
    const [code, signal] = await exited.finally(() => clearTimeout(timer));
    assert.deepEqual([code, signal], crash ? [null, "SIGKILL"] : [0, null]);
    assert(!existsSync(join(root, "unexpected-child")));
  }
  mark(crash ? "interrupted paused scheduler" : "paused scheduler drained");
}

async function proof() {
  const project = "beancount-household";
  const id = "linux-smoke";
  const repo = join(data, "repos", project + ".git");
  const work = join(data, "work", id);
  const home = join(dir, "home");

  const paths = process.env.PATH.split(":").filter(
    (p) => p.startsWith("/") && !p.startsWith("/mnt/"),
  );
  for (const path of [home, root, repo, join(data, "runs", id)])
    mkdirSync(path, { recursive: true, mode: 0o700 });
  // Isolate Docker, Git and Dev Container CLI configuration even when invoked
  // from an enrolled operator shell. Only the local default engine is supported.
  for (const key of Object.keys(process.env)) delete process.env[key];
  Object.assign(process.env, {
    HOME: home,
    PATH: paths.join(":"),
    TMPDIR: home,
    LANG: "C.UTF-8",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_ALLOW_PROTOCOL: "file",
    POWERSHELL_TELEMETRY_OPTOUT: "1",
    POWERSHELL_UPDATECHECK: "Off",
  });
  assert.equal(docker("image", "inspect", image, "--format", "{{.Id}}"), image);
  for (const entry of [
    "src",
    "projects",
    "adapters",
    "validation",
    "package.json",
    "result.schema.json",
  ])
    cpSync(join(source, entry), join(root, entry), { recursive: true });
  const dashboard = join(root, "src/dashboard.ts");
  const original = read(dashboard);
  assert.equal(original.split("port = 43127").length, 2);
  writeFileSync(dashboard, original.replace("port = 43127", "port = 0"));
  const manifest = JSON.stringify({
    version,
    data,
    source: { commit: "a".repeat(40), dirty: false },
  });
  writeFileSync(join(root, "release.json"), manifest);
  writeFileSync(
    join(root, "inventory.json"),
    JSON.stringify({ "release.json": sha(manifest) }),
  );
  writeFileSync(join(dir, "current.txt"), version);
  writeFileSync(join(data, "supervisor-home.txt"), dir);
  writeFileSync(stop, "paused");
  const { Queue } = await load("state");
  new Queue(file).db.close();
  const { dispatch } = await load("dispatch");
  const { inWorker, exportWorker, imageReady } = await load("linux");
  const { verify } = await load("projects");
  const { snapshots } = await load("candidates");
  const { selectedRelease } = await load("writer");
  assert.equal(selectedRelease(), version);
  // Verify what a real subprocess receives, before creating any resources on
  // the engine. The host must keep these restrictive settings for this run.
  const { run: hostRun } = await load("host");
  const childEnv = JSON.parse(
    hostRun(process.execPath, [
      "-e",
      "process.stdout.write(JSON.stringify(process.env))",
    ]),
  );
  for (const key of [
    "HOME",
    "TMPDIR",
    "GIT_CONFIG_NOSYSTEM",
    "GIT_ALLOW_PROTOCOL",
    "POWERSHELL_TELEMETRY_OPTOUT",
    "POWERSHELL_UPDATECHECK",
  ])
    assert.equal(childEnv[key], process.env[key], key);
  assert.equal(childEnv.PATH.split(":")[0], dirname(process.execPath));
  await paused(false);

  const seed = join(dir, "seed");
  mkdirSync(seed);
  git(seed, "init", "-b", "main");
  writeFileSync(join(seed, "example.py"), "def successor(i):\n    return i\n");
  writeFileSync(
    join(seed, "test_example.py"),
    "import pytest\nfrom example import successor\n@pytest.mark.parametrize('i', range(150))\ndef test_next(i):\n    assert successor(i) == i + 1\n",
  );
  git(seed, "add", "example.py", "test_example.py");
  git(
    seed,
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=test@localhost",
    "commit",
    "-qm",
    randomUUID(),
  );
  git(seed, "clone", "--quiet", "--bare", seed, repo);
  const base = git(repo, "rev-parse", "HEAD");
  git(repo, "worktree", "add", "--quiet", "--detach", work, base);
  const task = {
    id,
    project,
    base,
    kind: "build",
    work: "goal",
    paths: ["example.py"],
    create: [],
    priority: 1,
    objective: "Correct the successor function in the generated Python fixture",
  };
  const tag = "conductor-" + project + ":" + base;
  const lookup = () =>
    docker("image", "ls", "--no-trunc", "--format", "{{.ID}}", tag);
  assert.equal(lookup(), "");
  const guests = [];
  function observe(guest) {
    assert.match(guest, /^[0-9a-f]{64}$/);
    assert.equal(docker("inspect", "--format", "{{.Image}}", guest), image);
    guests.push(guest);
  }
  // Observe the verifier at its actual docker exec call, without replacing it.
  const originalExec = cp.execFile;
  cp.execFile = new Proxy(originalExec, {
    apply(target, self, params) {
      const [exe, args] = params;
      if (exe === "docker" && args[0] === "exec" && args.includes("pytest"))
        observe(args[3]);
      return Reflect.apply(target, self, params);
    },
  });
  syncBuiltinESMExports();
  const requireExistingTag = () => {
    const tags = JSON.parse(
      docker("image", "inspect", image, "--format", "{{json .RepoTags}}"),
    );
    assert(
      Array.isArray(tags) &&
        tags.some(
          (name) =>
            name !== tag &&
            /^conductor-beancount-household:[a-f0-9]{40}$/.test(name),
        ),
      "Expected an independently tagged Beancount worker image",
    );
  };
  requireExistingTag();
  try {
    docker("image", "tag", image, tag);
    const q = new Queue(file);
    const now = Date.UTC(2026, 11, 27, 12);
    const meter = {
      owner: "synthetic",
      at: now,
      windows: [
        {
          windowDurationMins: 10080,
          usedPercent: 1,
          resetsAt: now / 1000 + 86400,
        },
      ],
    };
    let evidence;
    let claims = 0;
    const options = {
      stopped: () => existsSync(stop),
      read: async () => meter,
      imageReady,
      limit: 1,
      clock: () => now,
      deadline: now + 60000,
      async execute(t, lane, before) {
        try {
          assert.equal(++claims, 1);
          assert.equal(t.id, id);
          writeFileSync(stop, "paused", { flag: "wx" });
          assert.equal(q.claim(lane, meter, now), undefined);
          await inWorker(t, async (guest) => {
            observe(guest);
            const inside = (...args) =>
              docker("exec", "-w", "/source", guest, ...args);
            inside(
              "sh",
              "-ec",
              "test ! -e /var/run/docker.sock && test ! -e /dev/kvm && test ! -e .git",
            );
            const bad = inside(
              "sh",
              "-c",
              "python -m pytest -q 2>&1 || test $? = 1",
            );
            assert.match(bad, /150 failed/);
            inside(
              "sh",
              "-ec",
              "printf 'def successor(i):\\n    return i + 1\\n' > example.py",
            );
            assert.throws(
              () => exportWorker(t, work, guest, ["outside.py"]),
              /Expected a build worker/,
            );
            exportWorker(t, work, guest);
          });
          mark("builder exported after failing control");
          assert.equal(
            read(join(work, "example.py")),
            "def successor(i):\n    return i + 1\n",
          );
          const patch = await verify(t);
          evidence = snapshots(t).inspect();
          assert.equal(evidence.patch, patch);
          assert.match(read(join(data, "runs", id, "tests.log")), /150 passed/);
          q.finish(t, lane, "review", sha(patch), 0, before, meter, now);
          mark("fresh guest passed");
          return id;
        } catch (error) {
          console.error(error);
          throw error;
        }
      },
    };
    try {
      q.connect("premium-1", meter, now);
      q.add(task);
      assert.equal(await dispatch(q, options), "paused");
      rmSync(stop);
      assert.equal(await dispatch(q, options), id);
      assert.equal(claims, 1);
    } finally {
      q.db.close();
    }
    await paused(true);
    await paused(false);
    const restored = new Queue(file);
    try {
      assert.equal(
        restored.db.prepare("PRAGMA integrity_check").get().integrity_check,
        "ok",
      );
      assert.deepEqual(
        restored.status().map((r) => [r.id, r.status]),
        [
          [id + "-review", "queued"],
          [id, "review"],
        ],
      );
      assert.equal(restored.status()[1].reason, sha(evidence.patch));
      assert.deepEqual(snapshots(task).inspect(), evidence);
      assert.equal(await dispatch(restored, options), "paused");
    } finally {
      restored.db.close();
    }
    assert.equal(guests.length, 2);
    assert.notEqual(guests[0], guests[1]);
    for (const guest of guests)
      assert.equal(docker("ps", "-aq", "--filter", "id=" + guest), "");
    console.log(
      JSON.stringify({
        base,
        image,
        guests,
        tree: evidence.tree,
        commit: evidence.commit,
        patch: sha(evidence.patch),
      }),
    );
  } finally {
    cp.execFile = originalExec;
    syncBuiltinESMExports();
    // A lost launch response can leave a container even without a returned ID.
    // Match our random synthetic commit tag and pinned image, never the shared
    // image ID alone. Leave unfamiliar resources untouched.
    try {
      for (const id of docker(
        "ps",
        "-q",
        "--no-trunc",
        "--filter",
        "label=conductor.session",
      )
        .split("\n")
        .filter(Boolean)) {
        let ref;
        try {
          ref = docker("inspect", "--format", "{{.Config.Image}} {{.Image}}", id);
        } catch (error) {
          // An unrelated auto-removed guest can exit during inspection.
          if (!docker("ps", "-aq", "--no-trunc", "--filter", "id=" + id))
            continue;
          throw error;
        }
        if (ref === tag + " " + image) docker("stop", "--timeout", "2", id);
      }
    } finally {
      const current = lookup();
      if (current) {
        assert.equal(
          current,
          image,
          "fixture image tag moved, inspect before cleanup",
        );
        requireExistingTag();
        docker("image", "rm", tag);
      }
    }
  }
}
try {
  await proof();
} finally {
  rmSync(dir, { force: true, recursive: true });
}
mark("completed and cleaned up");
