import assert from "node:assert/strict";
import child from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { enginePins, fixtureError, fixtures } from "../adapters/engine.ts";
import { fixtureChecksums } from "../adapters/fixture-archive.ts";
import { scenario } from "./scenario.ts";
import {
  approveImage,
  checkSavedImage,
  dispatchImageReady,
  engineImages,
  prepare,
} from "../src/intake.ts";
import { imageReady, inWorker, prewarm, UncertainGuest } from "../src/linux.ts";
import type { Task } from "../src/policy.ts";
import { verifyBuild, work } from "../src/projects.ts";
import { digest } from "../src/publisher.ts";
import { schedulePanel } from "../src/quality.ts";
import { Queue } from "../src/state.ts";
import { projects } from "../src/registry.ts";

const pins = enginePins();
const base = "a".repeat(40);
const tree = [
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  ...Object.values(fixtures),
]
  .map((path) => "100644 blob " + base + "\t" + path)
  .join("\0");
const setup = (path: string) =>
  path === fixtures.postgres
    ? 'new PostgreSqlContainer("' + pins.postgresRef + '")'
    : "const IMAGE =\n  '" + pins.garageRef + "';";

test("the combined tag binds both strict digest files in order", () => {
  assert.equal(
    pins.tag,
    "conductor-engine:pg-garage-stream-85c680ba615288db243200dc01f9d352262e18f5fc75558ab4fc4b9ce02993c2",
  );
  assert.notEqual(pins.tag, "conductor-engine:" + pins.postgres);
  for (const key of ["postgres", "garage"] as const) {
    const change = (value: string) =>
      enginePins((name) => {
        if (name === key + ".sha256") return value;
        return key === "postgres" ? pins.garage : pins.postgres;
      });
    assert.notEqual(change("b".repeat(64)).tag, pins.tag);
    for (const bad of [
      "",
      "G".repeat(64),
      pins[key] + "\nextra",
      pins[key] + "0",
    ])
      assert.throws(() => change(bad), /Invalid/);
  }
});

test("both fixture files need an unambiguous exact image reference", () => {
  assert.equal(fixtureError(tree, setup), undefined);
  for (const path of Object.values(fixtures)) {
    const good = setup(path);
    const ref = path === fixtures.postgres ? pins.postgresRef : pins.garageRef;
    for (const bad of [
      "/* " + good + " */",
      good.replace("@sha256:", "@sha256:f"),
      good.replace("@sha256:", "-other@sha256:"),
      good + "\n" + good.replace(/@sha256:\w+/, ""),
      good + '\nconst other = "postgres";',
      good + '\nconst other = "docker.io/library/postgres";',
      good + '\nconst other = "dxflrs/garage";',
      good + '\nconst other = "docker.io/dxflrs/garage";',
      good + '\nconst other = "docker.io/dxflrs/garage:latest";',
      good + '\nnew GenericContainer("postgres").withCommand(["postgres", "-c"]);',
      good + '\ncontainer.withCommand(["other", "postgres", "-c"]);',
      good + '\nconst other = "docker.io/library/postgres:latest";',
      good + "\n" + good.replace(/:[^@]+@/, "@"),
      good + '\nconst other = "dxflrs/garage@sha256:' + "f".repeat(64) + '";',
      good + "\nconst other = `postgres@sha256:${digest}`;",
      "`${prefix}" + ref + "`",
    ]) {
      const read = (p: string) => (p === path ? bad : setup(p));
      assert.match(fixtureError(tree, read)!, /pin review/);
    }
    assert.match(
      fixtureError(tree.replace(path, "missing"), setup)!,
      /pin review/,
    );
  }
});

test("quoted URLs and comment delimiters cannot hide conflicting image literals", () => {
  for (const path of Object.values(fixtures)) {
    const good = setup(path);
    const conflict = good.replace(/@sha256:\w+/, "").replace("\n", " ");
    const check = (source: string) =>
      fixtureError(tree, (p) => (p === path ? source : setup(p)));
    for (const prefix of [
      'const url = "http://localhost"; ',
      "const url = 'https://localhost'; ",
      'const url = `http://localhost`; ',
      'const url = `http://${host}:${port}`; ',
      String.raw`const url = "escaped \" http://localhost"; `,
      'const marker = "/*"; ',
      "const failed = /container runtime strategy/i.test(cause.message); ",
      "container.withCommand([\n  'postgres', '-c', 'fsync=off']); ",
      "const id = z.string().regex(/^[0-9a-f]{64}$/); ",
    ]) {
      assert.equal(check(prefix + good), undefined);
      assert.match(check(good + "; " + prefix + conflict)!, /pin review/);
    }
    assert.equal(
      check("/* " + conflict + " */ " + good + " // " + conflict),
      undefined,
    );
    assert.match(
      check(good + '; const value = `http://${get("postgres:latest")}`;')!,
      /pin review/,
    );
    // A quote inside a regexp can pair with the conflicting literal's
    // opening quote. A trailing comment then makes the scan look balanced.
    const other =
      path === fixtures.postgres ? "postgres:latest" : "dxflrs/garage:latest";
    for (const quote of ['"', "'", "`"]) {
      const regexp = `const re = /${quote}/;`;
      const literal = `const other = ${quote}${other}${quote}; // ${quote}`;
      assert.match(check(`${good}; ${regexp} ${literal}`)!, /pin review/);
    }
  }
});

test("real fixture archives preserve binary bytes or block admission", (ctx) => {
  const s = scenario(ctx);
  const { cwd, git } = s.repo();
  const env = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    HOME: s.root,
    USERPROFILE: s.root,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: join(s.root, "empty"),
    GIT_ALLOW_PROTOCOL: "",
  };
  git("config", "core.autocrlf", "false");
  const write = (path: string, content: Buffer | string) => {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), content);
  };
  const expected = Object.values(fixtures).map((path) => {
    const bytes = Buffer.concat([
      Buffer.from(setup(path) + "\r\n// $Format:%H$ "),
      Buffer.from([255, 0, 13, 10]),
    ]);
    write(path, bytes);
    return createHash("sha256").update(bytes).digest("hex") + "  " + path;
  });
  function check() {
    git("add", ".");
    git("commit", "-qm", "fixture");
    return fixtureChecksums(join(cwd, ".git"), git("rev-parse", "HEAD"), env);
  }
  assert.deepEqual(check(), expected);
  write("packages/object-store/src/other/.gitattributes", "* export-ignore\n");
  assert.deepEqual(check(), expected);
  for (const [dir, rule] of [
    ["packages/test-db/src", "global-setup.ts export-ignore"],
    ["packages/object-store/src", "fixtures export-ignore"],
    ["packages/object-store/src/fixtures", "garage.ts export-subst"],
  ] as const) {
    const path = dir + "/.gitattributes";
    write(path, rule + "\n");
    assert.equal(check(), "needs fixture archive review", rule);
    write(path, "");
  }
});

test("the guest packages both pinned repositories for local digest imports", () => {
  const dir = join(import.meta.dirname, "../validation/engine");
  const recipe = readFileSync(join(dir, "Dockerfile"), "utf8");
  const init = readFileSync(join(dir, "init.sh"), "utf8").split(/\r?\n/);
  for (const [name, repo, tag] of [
    ["postgres", "docker.io/library/postgres", "17-alpine"],
    ["garage", "docker.io/dxflrs/garage", "v2.6.0"],
  ] as const) {
    const arg = name.toUpperCase();
    assert.ok(recipe.includes("ARG " + arg + "=" + pins[name]));
    assert.ok(recipe.includes("docker://" + repo + "@sha256:$" + arg));
    assert.ok(recipe.includes(repo + ":" + tag));
    assert.ok(recipe.includes("/" + name + ".tar /guest/"));
    const line = init.find((s) => s.endsWith(" /" + name + ".tar"));
    assert.ok(line);
    assert.ok(line.startsWith("ctr -n moby images import --local "));
    assert.ok(line.includes("--digests --base-name " + repo + " "));
    assert.ok(line.includes("--platform linux/amd64"));
  }
});

test("worker admission checks the baseline, pins KVM launches and stops the VM even if logs fail", (ctx) => {
  const root = mkdtempSync(join(tmpdir(), "engine-admission-"));
  ctx.after(() => rmSync(root, { recursive: true, force: true }));
  const validation = join(root, "validation");
  const work = join(root, "data/work/synthetic");
  mkdirSync(work, { recursive: true });
  writeFileSync(join(work, "synthetic.ts"), "candidate");
  mkdirSync(join(validation, "engine"), { recursive: true });
  for (const file of ["start.ps1", "source.ps1", "engine/start.ps1", "save.ps1"])
    copyFileSync(
      join(import.meta.dirname, "../validation", file),
      join(validation, file),
    );
  const result = child.spawnSync(
    "pwsh",
    [
      "-NoProfile",
      "-NonInteractive",
      "-File",
      join(import.meta.dirname, "engine-admission.ps1"),
      "-Validation",
      validation,
    ],
    { encoding: "utf8", windowsHide: true, timeout: 30000 },
  );
  if (
    process.platform === "linux" &&
    (result.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT"
  )
    return ctx.skip("PowerShell is absent in the offline Linux worker");
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
});

test("ordinary build, warm baseline and verification all pass both approved IDs", async (ctx) => {
  let path = "packages/db/src/bootstrap.ts";
  const t: Task = {
    project: "tactus",
    id: "synthetic",
    kind: "build",
    base,
    priority: 1,
    objective: "Exercise pinned admission",
    work: "goal",
    paths: [path],
    create: [],
  };
  const images = {
    id: "sha256:" + "1".repeat(64),
    engine: "sha256:" + "2".repeat(64),
  };
  const launches: string[][] = [];
  const original = child.execFile;
  const launch = async (cmd: string, args: string[]) => {
    assert.equal(cmd, "pwsh");
    launches.push(args);
    throw Error("Stop at the launch boundary");
  };
  child.execFile = Object.assign(() => {}, {
    [promisify.custom]: launch,
  }) as unknown as typeof original;
  ctx.mock.method(child, "execFileSync", (cmd: string, args: string[]) => {
    assert.equal(cmd, "git");
    if (args[0] === "rev-parse") return base;
    if (args.includes("--name-status")) return "M\t" + path;
    if (args.includes("--no-renames")) return path;
    return "";
  });
  ctx.mock.method(child, "spawnSync", () => ({ status: 0, stdout: "patch" }));
  syncBuiltinESMExports();
  try {
    await assert.rejects(inWorker(t, async () => {}, [], images), UncertainGuest);
    await assert.rejects(prewarm(t, images).use(async () => {}), UncertainGuest);
    await assert.rejects(prewarm(t, images).dispose(), UncertainGuest);
    await assert.rejects(verifyBuild(t, images, "patch"), UncertainGuest);
    const candidate = launches[3]!;
    assert.equal(candidate[candidate.indexOf("-Candidate") + 1], path);
    // Only the production file changed, so the baseline rejects the missing
    // test. The parallel candidate's uncertain launch must take precedence.
    path = "packages/synthetic/src/validate.ts";
    const regression: Task = {
      id: t.id,
      project: t.project,
      kind: "build",
      base,
      priority: 1,
      objective: t.objective,
      paths: [path, "packages/synthetic/src/validate.test.ts"],
      regression: true,
    };
    await assert.rejects(
      verifyBuild(regression, images, "patch"),
      UncertainGuest,
    );
    assert.equal(launches.length, 5);
    for (const args of launches) {
      assert.equal(args[args.indexOf("-ImageId") + 1], images.id);
      assert.equal(args[args.indexOf("-EngineId") + 1], images.engine);
    }
  } finally {
    child.execFile = original;
    ctx.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

function overrideImports(parents: string[], overrides: Record<string, string>) {
  return registerHooks({
    resolve(name, context, next) {
      const real = next(name, context);
      if (
        !parents.includes(context.parentURL ?? "") ||
        !Object.hasOwn(overrides, name)
      )
        return real;
      const code = `export * from ${JSON.stringify(real.url)}; ${overrides[name]}`;
      return {
        url: "data:text/javascript," + encodeURIComponent(code),
        shortCircuit: true,
      };
    },
  });
}

test("managed Tactus challenge launches the clean specialist then the modified build with the same pins", async (ctx) => {
  const s = scenario(ctx);
  const { q, root } = s;
  const { cwd, git } = s.repo();
  const path = "packages/db/src/bootstrap.ts";
  mkdirSync(dirname(join(cwd, path)), { recursive: true });
  writeFileSync(join(cwd, path), "export const value = 0;\n");
  git("add", path);
  git("commit", "-qm", "baseline");
  const base = git("rev-parse", "HEAD");
  const baseline = git("diff", "--name-only", "HEAD");
  writeFileSync(join(cwd, path), "export const value = 1;\n");
  const candidate = git("diff", "--name-only", "HEAD");
  const tracked = git("diff", "--name-status", "--no-renames");
  assert.equal(tracked, "M\t" + path);
  const patch = git("diff");
  const build: Task = {
    id: "main-fix-synthetic",
    kind: "build",
    project: "tactus",
    work: "goal",
    base,
    paths: [path],
    create: [],
    priority: 1,
    objective: "Repair bootstrap",
  };
  q.add(build);
  q.db.exec("UPDATE jobs SET status='review'");
  q.db
    .prepare(
      "INSERT INTO deliveries(root,project,job,stage,attempt,branch,digest,updated) VALUES(?,?,?,'review',1,'branch',?,?)",
    )
    .run(build.id, build.project, build.id, digest(patch), Date.now());
  schedulePanel(q, build);
  const row = q.db
    .prepare(
      "SELECT task FROM jobs WHERE json_extract(task,'$.specialist')='challenge'",
    )
    .get()!;
  const specialist: Task = JSON.parse(String(row.task));
  writeFileSync(join(root, "result.md"), "```ts\nexpect(value).toBe(1);\n```");
  const images = {
    id: "sha256:" + "1".repeat(64),
    engine: "sha256:" + "2".repeat(64),
  };
  // This launch fixture has no installed incident policy. Keep its synthetic
  // permission limited to this build and the isolated challenge module.
  const url = new URL("../src/quality.ts?managed", import.meta.url).href;
  const hooks = overrideImports([url], {
    "./delivery.ts": "export const enabled = () => true;",
    "./main-repair.ts": `
      export function requireRepairAuthority(q, b, owner) {
        if (b.project !== "tactus" || owner !== "${build.id}" || b.base !== "${base}" ||
            b.paths.length !== 1 || b.paths[0] !== "${path}") throw Error("Wrong repair");
      }
      export const requireLiveRepair = requireRepairAuthority;`,
    "./projects.ts": `export const reports = () => ${JSON.stringify(root)}, reviewContext = () => {};`,
    "./candidates.ts": `export const snapshots = () => ({read: () => ${JSON.stringify(patch)}});`,
    "./intake.ts": `export function engineImages(q, t) {
      if (t.id !== "${build.id}") throw Error("Wrong approval subject");
      return ${JSON.stringify(images)};
    }`,
  });
  ctx.after(() => hooks.deregister());
  const { challenge }: typeof import("../src/quality.ts") = await import(url);
  const launches: string[][] = [];
  const original = child.execFile;
  const launch = async (cmd: string, args: string[]) => {
    assert.equal(cmd, "pwsh");
    launches.push(args.slice(4));
    const checkout = args[args.indexOf("-Worktree") + 1];
    const overlay = args.includes("-Candidate")
      ? args[args.indexOf("-Candidate") + 1]
      : "";
    if (overlay !== (checkout === build.id ? candidate : baseline))
      throw Error("Unexpected candidate files");
    return { stdout: String(launches.length).repeat(64) };
  };
  child.execFile = Object.assign(() => {}, {
    [promisify.custom]: launch,
  }) as unknown as typeof original;
  ctx.mock.method(
    child,
    "execFileSync",
    (cmd: string, args: string[], options: { cwd: string }) => {
      if (cmd === "git") {
        if (args[0] === "rev-parse") return base;
        if (args.includes("--name-status") && options.cwd === work(build.id))
          return tracked;
        return "";
      }
      assert.equal(cmd, "docker");
      if (args[0] === "ps") return "3".repeat(64);
      if (args[0] === "stop" || args.includes("challenge")) return "";
      assert.ok(args.includes("vitest"));
      if (launches.length === 1)
        throw Object.assign(Error("Failed assertion"), {
          status: 1,
          stdout: "AssertionError: expected output\nTests 1 failed",
        });
      return "Tests 1 passed";
    },
  );
  syncBuiltinESMExports();
  try {
    for (const mismatch of [
      { project: "honest-onions" },
      { base: "0".repeat(40) },
    ])
      await assert.rejects(
        challenge(q, { ...specialist, ...mismatch }),
        /Specialist scope mismatch/,
      );
    await challenge(q, specialist);
  } finally {
    child.execFile = original;
    ctx.mock.restoreAll();
    syncBuiltinESMExports();
  }
  const args = (id: string) => [
    "-Project",
    build.project,
    "-Worktree",
    id,
    "-Base",
    base,
    "-ImageId",
    images.id,
    "-EngineId",
    images.engine,
    "-Manual",
  ];
  assert.deepEqual(launches, [
    args(specialist.id),
    [...args(build.id), "-Candidate", path],
  ]);
  const proof = q.db
    .prepare("SELECT value FROM controls WHERE name=?")
    .get("main-proof:" + build.id);
  const receipt = JSON.parse(String(proof?.value));
  assert.equal(receipt.subject, build.id);
  assert.equal(receipt.job, specialist.id);
  assert.equal(receipt.patch, digest(patch));
});

// Isolate the board, mirror and intake flag. Both callers use the real
// prepare function with the same synthetic tree and image store as dispatch.
async function readinessCallers() {
  const source = (name: string) =>
    new URL("../src/" + name, import.meta.url).href;
  const onboarding = source("onboarding.ts?readiness");
  const reserve = source("reserve.ts?readiness");
  const hooks = overrideImports([onboarding, reserve], {
    "./projects.ts":
      "export const ensureMirror = () => {}, boardQueue = () => [];",
    "./github.ts": "export const githubReport = () => [{ failures: [] }];",
    "./intake.ts": `export const trustedTip = () => "${base}",
      intakeFlag = new URL(${JSON.stringify(import.meta.url)});`,
    "./host.ts": `export const data = ${JSON.stringify(import.meta.dirname)};`,
  });
  try {
    const { projectCheck }: typeof import("../src/onboarding.ts") =
      await import(onboarding);
    const { replenish }: typeof import("../src/reserve.ts") =
      await import(reserve);
    return { projectCheck, replenish };
  } finally {
    hooks.deregister();
  }
}

test("onboarding, reserve, dispatch and saved verification require the approved engine identity", async (ctx) => {
  const q = new Queue(":memory:");
  const { projectCheck, replenish } = await readinessCallers();
  const original = projects.tactus!;
  projects.tactus = { ...original, guidance: [] };
  ctx.after(() => {
    projects.tactus = original;
  });
  for (const project of Object.keys(projects))
    if (project !== "tactus")
      q.db.prepare("INSERT INTO paused_projects VALUES(?)").run(project);
  const task: Task = {
    project: "tactus",
    id: "offline",
    kind: "build",
    work: "goal",
    base,
    priority: 1,
    objective: "Exercise both fixtures",
    paths: [],
  };
  const id = "sha256:" + "1".repeat(64);
  const engine = "sha256:" + "2".repeat(64);
  const tag = "conductor-tactus:" + base;
  let tagResult: string | Error = "linux " + id;
  let tagged = id;
  let tags = 0;
  let current = engine;
  let garage = setup(fixtures.garage);
  let exported = garage;
  const archive = Buffer.alloc(2048);
  archive.write("pax_global_header");
  archive[156] = 103;
  archive.write("52 comment=" + base + "\n", 512);
  ctx.mock.method(child, "execFileSync", (cmd: string, args: string[]) => {
    if (cmd === "tar")
      return Buffer.from(
        args.at(-1) === fixtures.garage ? exported : setup(fixtures.postgres),
      );
    if (cmd === "git") {
      if (args[1] === "ls-tree") return tree;
      if (args[1] === "archive") return archive;
      assert.equal(args[1], "cat-file");
      return Buffer.from(
        args[3] === base + ":" + fixtures.garage
          ? garage
          : setup(fixtures.postgres),
      );
    }
    assert.equal(cmd, "docker");
    if (args[1] === "tag") {
      assert.deepEqual(args, ["image", "tag", id, tag]);
      tags++;
      tagResult = "linux " + tagged;
      return "";
    }
    assert.deepEqual(args.slice(0, 3), ["image", "inspect", "--format"]);
    const name = args.at(-1);
    if (name === pins.tag) {
      if (!current) throw Error("missing combined tag");
      return args[3] === "{{.Os}}" ? "linux" : "linux " + current;
    }
    assert.ok(name === id || name === tag);
    const result = name === tag ? tagResult : "linux " + id;
    if (result instanceof Error) throw result;
    return args[3] === "{{.Os}}" ? result.split(" ")[0] : result;
  });
  syncBuiltinESMExports();
  try {
    const approve = () => approveImage(q, task.project, base);
    assert.throws(() => engineImages(q, task), /needs reviewed/);
    assert.equal(
      projectCheck(q, task.project).image,
      "needs reviewed validation image",
    );
    replenish(q);
    assert.equal(q.status().length, 0);
    await assert.rejects(inWorker(task, async () => {}), /Missing approved/);
    const key = approve();
    current = "sha256:" + "3".repeat(64);
    assert.equal(
      projectCheck(q, task.project).image,
      "reviewed image identity changed",
    );
    replenish(q);
    assert.equal(q.status().length, 0);
    current = engine;
    const check = projectCheck(q, task.project);
    assert.deepEqual(check.failures, []);
    assert.equal(check.image, "eligible");
    assert.equal(q.status().length, 0);
    replenish(q);
    assert.equal(q.status().length, 1);
    assert.match(String(q.status()[0]!.id), /^reserve-tactus-/);
    const probe: Task = { ...task, kind: "audit" };
    delete probe.work;
    assert.throws(() => prepare(q, { ...probe, id: "" }, true), /Invalid task/);
    assert.equal(dispatchImageReady(q, probe), false);
    assert.throws(() => engineImages(q, probe), /Expected a build/);
    assert.throws(() => checkSavedImage(probe, new Map()), /Expected a build/);
    await assert.rejects(inWorker(probe, async () => {}), /Expected a build/);
    const receipt = String(
      q.db.prepare("SELECT value FROM controls WHERE name=?").get(key)?.value,
    );
    const saved = () => checkSavedImage(task, new Map([[key, receipt]]));
    assert.deepEqual(JSON.parse(receipt), { id, engine, base });
    assert.deepEqual(saved(), { id, engine });
    assert.equal(dispatchImageReady(q, task), true);
    // Even an existing approval for this exact commit cannot bypass export checks.
    for (exported of ["", garage + "\n"]) {
      assert.throws(approve, /fixture archive review/);
      assert.throws(saved, /fixture archive review/);
      assert.equal(prepare(q, task, false), "needs fixture archive review");
      assert.equal(dispatchImageReady(q, task), false);
      assert.equal(tags, 0);
    }
    exported = garage;
    const admitted = engineImages(q, task);
    current = "sha256:" + "3".repeat(64);
    assert.deepEqual(admitted, { id, engine });
    assert.throws(() => engineImages(q, task), /identity changed/);
    assert.throws(saved, /identity changed/);
    assert.equal(dispatchImageReady(q, task), false);
    current = "";
    assert.equal(imageReady(task), false);
    current = engine;
    const missing = "Error response from daemon: No such image: " + tag;
    const failure = (stderr: string, status: number | null = 1) =>
      Object.assign(Error("inspect failed"), {
        stderr: stderr + "\r\n",
        stdout: "",
        status,
        signal: null,
      });
    for (const result of [
      failure("access denied"),
      failure(missing + "-other"),
      failure(missing, null),
      failure(missing + "\nconnection lost"),
      "windows " + id,
      "linux invalid",
      "linux " + engine,
    ]) {
      tagResult = result;
      assert.equal(dispatchImageReady(q, task), false);
      assert.equal(tags, 0);
    }
    tagResult = failure(missing);
    assert.throws(saved, /approved validation tag unavailable/);
    assert.equal(
      prepare(q, task, false),
      "eligible with matching local dependencies",
    );
    assert.equal(tags, 0);
    assert.deepEqual(engineImages(q, task), { id, engine });
    assert.equal(tags, 1);
    tagResult = failure("Error: No such image: " + tag);
    tagged = engine;
    assert.throws(() => engineImages(q, task), /differs from approved image/);
    assert.equal(tags, 2);
    garage = "const IMAGE = 'dxflrs/garage:latest';";
    assert.throws(approve, /Garage pin review/);
    assert.throws(saved, /Garage pin review/);
    assert.equal(dispatchImageReady(q, task), false);
  } finally {
    ctx.mock.restoreAll();
    syncBuiltinESMExports();
    q.db.close();
  }
});
