import assert from "node:assert/strict";
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { UncertainGuest } from "../src/linux.ts";
import type { Task } from "../src/policy.ts";
import { runTests } from "../src/python-verification.ts";

const task: Task = {
  project: "monday-to-azure",
  id: "private-trial",
  base: "a".repeat(40),
  kind: "build",
  priority: 1,
  paths: ["app.py", "test_app.py"],
  objective: "Synthetic verification",
};
const images = { id: "sha256:" + "f".repeat(64), engine: "" };
const row = (path: string, mode = "100644", stage = 0) =>
  mode + " " + "a".repeat(40) + " " + stage + "\t" + path + "\0";
const pass = {
  status: 0,
  stdout: "output\n",
  stderr: "Ran 42 tests in 1s\nOK\n",
};

function fixture(t: test.TestContext) {
  const root = mkdtempSync(join(tmpdir(), "python verification-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const checkout = join(root, "checkout");
  const baseline = join(root, "baseline");
  for (const dir of [checkout, baseline]) {
    mkdirSync(join(dir, "fixtures"), { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, "app.py"), dir === checkout ? "fixed" : "old");
    writeFileSync(join(dir, "test_app.py"), "edited\r\n");
    writeFileSync(join(dir, "fixtures/a b"), Buffer.from([0, 255]));
    for (const file of [".git", ".env", "test_untracked.py"])
      writeFileSync(join(dir, file), "private");
  }
  return { checkout, baseline };
}

for (const project of ["monday-to-azure", "cantori-attendance"]) {
  test(project + " sends only the selected tracked bytes for each run", (t) => {
    const { checkout, baseline } = fixture(t);
    for (const before of [true, false]) {
      const app = before ? "old" : "fixed";
      const result = runTests(
        { ...task, project },
        checkout,
        before ? undefined : images,
        before ? baseline : undefined,
        {
          platform: "linux",
          tracked(dir) {
            assert.equal(dir, checkout);
            return Buffer.from(
              row("app.py", "100755") +
                row("fixtures/a b") +
                row("test_app.py"),
            );
          },
          docker(args, input) {
            assert.deepEqual(
              input,
              Buffer.concat([
                Buffer.from(
                  JSON.stringify([
                    ["app.py", app.length, true],
                    ["fixtures/a b", 2, false],
                    ["test_app.py", 8, false],
                  ]) + "\n",
                ),
                Buffer.from(app),
                Buffer.from([0, 255]),
                Buffer.from("edited\r\n"),
              ]),
            );
            for (const dir of [checkout, baseline])
              assert.ok(!args.some((arg) => arg.includes(dir)));
            assert.doesNotMatch(
              args.join(" "),
              /--mount|--volume|docker\.sock|--privileged/,
            );
            for (const flag of [
              "-i",
              "--rm",
              "--pull=never",
              "--read-only",
              "--network=none",
              "--cap-drop=ALL",
              "--security-opt=no-new-privileges",
              "--pids-limit=128",
              "--memory=2g",
              "--cpus=2",
              "--user=65534:65534",
              "--workdir=/source",
              "--env=HTTPS_PROXY=",
              "/tmp:rw,nosuid,nodev,size=128m",
              "/source:rw,nosuid,nodev,noexec,size=256m,uid=65534,gid=65534,mode=0700",
            ])
              assert.ok(args.includes(flag), flag);
            const tag = "conductor-" + project + ":" + task.base;
            assert.equal(
              args[args.indexOf("--entrypoint=python") + 1],
              before ? tag : images.id,
            );
            if (!before) assert.ok(!args.includes(tag));
            assert.match(args.at(-1)!, /os\.execv.*"-m", "unittest"/);
            return { ...pass, status: before ? 1 : 0 };
          },
        },
      );
      assert.deepEqual(result, {
        status: before ? 1 : 0,
        log: pass.stdout + pass.stderr,
      });
    }
  });
}

for (const platform of ["linux", "win32"] as const) {
  test(platform + " checks authority at Python launch and completion", (t) => {
    const { checkout, baseline } = fixture(t);
    for (const source of [checkout, baseline]) {
      for (const duringRun of [false, true]) {
        let allowed = duringRun || platform === "linux";
        let launches = 0;
        const host = {
          platform,
          tracked() {
            allowed = duringRun;
            return Buffer.from(row("app.py"));
          },
          docker() {
            launches++;
            allowed = false;
            return pass;
          },
        };
        assert.throws(
          () => runTests(task, checkout, images, source, host, () => {
            if (!allowed) throw Error("Withdrawn");
          }),
          /Withdrawn/,
        );
        assert.equal(launches, Number(duringRun));
      }
    }
  });
}

test("unsafe index entries never reach Docker", (t) => {
  const { checkout, baseline } = fixture(t);
  linkSync(join(checkout, "app.py"), join(checkout, "alias"));
  symlinkSync(baseline, join(checkout, "linked"), "junction");
  let launched = false;
  const reject = (index: Buffer, source = checkout) => {
    assert.throws(() =>
      runTests(task, checkout, images, source, {
        platform: "linux",
        tracked: () => index,
        docker() {
          launched = true;
          return pass;
        },
      }),
    );
    assert.equal(launched, false);
  };
  for (const entry of [
    "",
    row("test_app.py").slice(0, -1),
    row("test_app.py") + row("test_app.py"),
    row("test_app.py", "120000"),
    row("test_app.py", "160000"),
    row("test_app.py", "100644", 1),
    ...[
      ".git",
      "../baseline/app.py",
      "/test_app.py",
      "C:/test_app.py",
      "fixtures\\a b",
      "./test_app.py",
      "fixtures//a b",
      "fixtures/../test_app.py",
      "absent",
      "fixtures",
      "alias",
      "linked/app.py",
    ].map((name) => row(name)),
  ])
    reject(Buffer.from(entry));
  reject(Buffer.from([0xff, 0]));
  reject(Buffer.from(row("app.py")), join(checkout, "linked"));
  if (process.platform === "linux") {
    symlinkSync("test_app.py", join(checkout, "link.py"));
    reject(Buffer.from(row("link.py")));
  }
});

test("replay distinguishes uncertain completion from test failures", (t) => {
  const { checkout } = fixture(t);
  const host = {
    platform: "linux" as const,
    tracked: () => Buffer.from(row("app.py")),
    docker: () => ({ ...pass, status: 1 }),
  };
  assert.equal(runTests(task, checkout, images, undefined, host).status, 1);
  assert.throws(
    () => runTests(task, checkout, { ...images, id: "latest" }, undefined, host),
    /exact validation image/,
  );
  for (const result of [
    { ...pass, status: null },
    { ...pass, status: 125 },
    { ...pass, status: 137 },
    { ...pass, error: Error("ENOBUFS") },
    { ...pass, status: 1, error: Error("ETIMEDOUT") },
  ]) {
    const interrupted = { ...host, docker: () => result };
    assert.throws(
      () => runTests(task, checkout, images, undefined, interrupted),
      UncertainGuest,
    );
    const normal = runTests(task, checkout, undefined, undefined, interrupted);
    assert.ok(normal.status !== 0 && normal.status !== 1);
  }
});

test("Windows retains the read-only bind and original image entrypoint", () => {
  const source = "C:\\private checkout";
  runTests(task, source, images, undefined, {
    platform: "win32",
    tracked: () => assert.fail("unexpected Linux input"),
    docker(args, input) {
      assert.equal(input, undefined);
      assert.deepEqual(args.slice(-3), [
        "--mount",
        "type=bind,source=" + source + ",target=/source,readonly",
        images.id,
      ]);
      assert.ok(!args.includes("-i"));
      return pass;
    },
  });
});
