import assert from "node:assert/strict";
import processes from "node:child_process";
import { EventEmitter } from "node:events";
import {
  chmodSync,
  lstatSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import test, { type TestContext } from "node:test";
import { codex, env, nativeEnv, node, probe } from "../src/host.ts";
import { conductorHome, linuxCredentialDirectory } from "../src/host-paths.ts";
import { publisherApp, publisherEnvironment } from "../src/identity.ts";
import { collectWorkspace, readWorkspace } from "../src/openrouter.ts";
import { lanes, sanitizedEnv } from "../src/policy.ts";
import { sessionReport } from "../src/sessions.ts";

const unsafe = {
  PATH: ".::bin:/untrusted:/usr/bin:",
  Path: "private",
  LOCALAPPDATA: "private",
  CODEX_HOME: "private",
  XDG_CONFIG_HOME: "private",
  NODE_OPTIONS: "private",
  GH_TOKEN: "private",
  GITHUB_TOKEN: "private",
  OPENAI_API_KEY: "private",
  OPENROUTER_API_KEY: "private",
  LD_PRELOAD: "private",
  DOCKER_HOST: "private",
  GIT_ASKPASS: "private",
};
test("Linux tool lookup excludes inherited search paths, home overrides and tokens", () => {
  assert.deepEqual(
    sanitizedEnv(
      { ...unsafe, HOME: "/home/service/", TMPDIR: "/run/private-tmp" },
      "linux",
    ),
    {
      HOME: "/home/service",
      TMPDIR: "/run/private-tmp",
      PATH: "/usr/local/bin:/usr/bin:/bin",
      GIT_TERMINAL_PROMPT: "0",
      GH_PROMPT_DISABLED: "1",
      PYTHONDONTWRITEBYTECODE: "1",
    },
  );
  for (const HOME of ["", "/", ".", "../home", "/tmp/../home", "C:\\Users"])
    assert.equal(sanitizedEnv({ HOME }, "linux").HOME, undefined);
  assert.equal(sanitizedEnv({ Path: "C:\\tools" }, "win32").Path, "C:\\tools");
});

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "service-"));
  const original = process.env;
  process.env = { ...unsafe, HOME: home };
  t.after(() => {
    process.env = original;
    rmSync(home, { recursive: true, force: true });
  });
  return home;
}

test("meter uses only the selected login and keeps account and failure details private", async (t) => {
  const home = fixture(t);
  process.env.LOCALAPPDATA = home;
  const linux = process.platform === "linux";
  const lane = nativeEnv("premium-1").CODEX_HOME!;
  const quota = { windowDurationMins: 10080, usedPercent: 3, resetsAt: 10000 };
  const account = {
    type: "chatgpt",
    planType: "business",
    email: "private@example.invalid",
    workspaceName: "private",
  };
  const limits = { primary: { ...quota, ...(linux && { extra: "private" }) } };
  let response = [
    { id: 1, result: {} },
    { id: 2, result: { account } },
    { id: 3, result: { rateLimitsByLimitId: { codex: limits } } },
  ]
    .map((m) => JSON.stringify(m))
    .join("\n");
  const stub = t.mock.method(
    processes,
    "spawn",
    (file: string, args: string[], options: { env: NodeJS.ProcessEnv }) => {
      assert.equal(file, codex);
      assert.deepEqual(args, ["app-server", "--forced-login-method", "chatgpt"]);
      assert.equal(options.env.CODEX_HOME, lane);
      assert.equal(options.env.GH_TOKEN, undefined);
      assert.equal(options.env.OPENAI_API_KEY, undefined);
      const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        kill() {},
      });
      setImmediate(() => {
        child.stdout.end(response + "\n");
        child.emit("close", 0);
      });
      return child;
    },
  );
  syncBuiltinESMExports();
  t.after(() => {
    stub.mock.restore();
    syncBuiltinESMExports();
  });
  if (linux) {
    assert.equal(codex, "codex");
    assert.equal(env().PATH!.split(":")[0], dirname(node));
    assert(!Object.values(env()).includes("private"));
    assert.equal(env().CODEX_HOME, undefined);
    for (const name of lanes)
      assert.equal(
        nativeEnv(name).CODEX_HOME,
        join(home, ".local/share/Conductor/codex", name),
      );
    linuxCredentialDirectory(lane, true);
    assert.equal(lstatSync(lane).mode & 0o777, 0o700);
    await assert.rejects(probe(), /Sign-in required/);
    await assert.rejects(probe("premium-1"), /Sign-in required/);
    writeFileSync(join(lane, "auth.json"), "", { mode: 0o600 });
    await assert.rejects(probe("premium-1"), /Sign-in required/);
    assert.equal(stub.mock.callCount(), 0);
    writeFileSync(join(lane, "auth.json"), "{}", { mode: 0o600 });
  }
  const meter = await probe("premium-1");
  assert.deepEqual(meter.windows, [quota]);
  assert.doesNotMatch(JSON.stringify(meter), /private/);
  response = JSON.stringify({ id: 2, error: { message: "private 401" } });
  await assert.rejects(probe("premium-1"), {
    message: "App Server account check failed (sign-in required)",
  });
  if (linux) {
    response = "private malformed response";
    await assert.rejects(probe("premium-1"), { message: "Usage read failed" });
    response = JSON.stringify({ id: 3, result: { rateLimits: "private" } });
    await assert.rejects(probe("premium-1"), { message: "Usage read failed" });
    chmodSync(join(lane, "auth.json"), 0o644);
    await assert.rejects(probe("premium-1"), /Sign-in required/);
    assert.equal(stub.mock.callCount(), 4);
  }
});

if (process.platform === "linux") {
  test("publisher refuses missing, malformed, linked and nonprivate credentials", (t) => {
    const home = fixture(t);
    const folder = join(home, ".local/share/Conductor/publisher");
    const file = join(folder, "app.json");
    const publish = () => publisherEnvironment("conductor");
    delete process.env.HOME;
    assert.equal(conductorHome(), undefined);
    assert.equal(publisherApp(), undefined);
    assert.throws(publish, /App required/);
    assert.throws(() => nativeEnv("premium-1"), /service home/);
    process.env.HOME = home;
    assert.throws(publish, /App required/);
    linuxCredentialDirectory(folder, true);
    writeFileSync(file, "private malformed settings", { mode: 0o600 });
    assert.throws(publisherApp, { message: "Invalid publisher settings" });
    const pins = { appId: 7, installationId: 8, slug: "test-bot" };
    writeFileSync(file, JSON.stringify({ ...pins, key: "private" }));
    assert.deepEqual(publisherApp(), pins);
    assert.throws(publish, /No credential fallback/);
    symlinkSync(file, join(folder, "private-key.pem"));
    assert.throws(publish, /No credential fallback/);
    chmodSync(folder, 0o755);
    assert.throws(publisherApp, /Invalid publisher settings/);
    symlinkSync(folder, join(dirname(folder), "codex"));
    assert.throws(
      () => linuxCredentialDirectory(nativeEnv("premium-1").CODEX_HOME!, true),
      /Unsafe credential directory/,
    );
  });

  test("local session metering uses Linux and never consults Windows DPAPI", (t) => {
    fixture(t);
    assert.equal(readWorkspace(), undefined);
    assert.deepEqual(collectWorkspace(), {
      configured: false,
      disabled: "Windows DPAPI unavailable",
    });
    const names = sessionReport({}).checks.map((c) => c.name);
    assert(names.includes("Linux · Local Codex"));
    assert(!names.some((name) => name.startsWith("Windows · ")));
  });
}
