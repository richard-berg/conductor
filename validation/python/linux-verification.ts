// Opt-in trial for a native Linux supervisor. Only disposable synthetic
// repositories and existing immutable validation images are used.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sanitizedEnv, type Task } from "../../src/policy.ts";
import { observedFailure } from "../../src/projects.ts";
import { runTests } from "../../src/python-verification.ts";

assert.equal(process.platform, "linux", "Run on native Linux");
const ids = process.argv.slice(2);
assert.equal(ids.length, 2, "Supply Monday and Cantori image IDs");
for (const id of ids) assert.match(id, /^sha256:[a-f0-9]{64}$/);

const suite = `
import os, sys, unittest
from pathlib import Path
import app

class Trial(unittest.TestCase):
    def test_private_input(self):
        self.assertEqual((os.getuid(), os.getgid()), (65534, 65534))
        self.assertEqual(os.getcwd(), "/source")
        self.assertEqual(Path(".").stat().st_uid, 65534)
        self.assertFalse(os.access("app.py", os.W_OK))
        self.assertTrue(os.statvfs("/").f_flag & os.ST_RDONLY)
        self.assertIn(" /source tmpfs ", Path("/proc/mounts").read_text())
        self.assertEqual(sys.stdin.buffer.read(), b"")
        for path in [".git", ".env", "untracked", "/var/run/docker.sock"]:
            self.assertFalse(os.path.lexists(path))
        self.assertEqual(Path("fixtures/sample data").read_bytes(), bytes([0, 255]))
        if app.value == 2:
            self.assertEqual(Path("added.txt").read_bytes(), b"x" * 1100000)
            print("x" * 1100000)
        print("stdout trial", flush=True)
        print("stderr trial", file=sys.stderr)
        self.assertEqual(app.value, 2, "synthetic regression")
`;

function trial(project: string, id: string) {
  const root = mkdtempSync(join(tmpdir(), "verification-"));
  try {
    const checkout = join(root, "candidate");
    const baseline = join(root, "baseline");
    mkdirSync(checkout);
    mkdirSync(baseline);
    const git = (...args: string[]) =>
      execFileSync("git", args, {
        cwd: checkout,
        env: { ...sanitizedEnv(), HOME: root, GIT_CONFIG_NOSYSTEM: "1" },
        stdio: "pipe",
      });
    git("init", "--quiet", "--template=");
    mkdirSync(join(checkout, "fixtures"));
    writeFileSync(join(checkout, "fixtures/sample data"), Buffer.from([0, 255]));
    writeFileSync(join(checkout, "app.py"), "value = 1\n");
    writeFileSync(join(checkout, "test_app.py"), "# original\n");
    writeFileSync(join(checkout, ".gitignore"), ".env\n");
    git("add", ".");
    git("checkout-index", "--all", "--prefix=" + baseline + "/");
    writeFileSync(join(checkout, "app.py"), "value = 2\n");
    writeFileSync(join(checkout, "test_app.py"), suite);
    copyFileSync(join(checkout, "test_app.py"), join(baseline, "test_app.py"));
    writeFileSync(join(checkout, ".env"), "ignored");
    writeFileSync(join(checkout, "untracked"), "untracked");
    const task: Task = {
      id: "synthetic-trial",
      project,
      kind: "build",
      paths: ["app.py", "test_app.py"],
      objective: "Check private Linux verification",
      priority: 1,
      base: "a".repeat(40),
    };
    const images = { id, engine: "" };
    const privateModes = () => {
      for (const dir of [checkout, baseline]) {
        assert.equal(lstatSync(dir).mode & 0o777, 0o700);
        assert.equal(lstatSync(join(dir, "app.py")).mode & 0o777, 0o600);
      }
    };
    privateModes();
    const before = runTests(task, checkout, images, baseline);
    assert.equal(before.status, 1, before.log);
    assert.ok(observedFailure(before.log), before.log);
    assert.match(before.log, /AssertionError: 1 != 2 : synthetic regression/);
    // Exercise intent-to-add and more than one pipe buffer in both directions.
    writeFileSync(join(checkout, "added.txt"), "x".repeat(1100000));
    git("add", "-N", "--", "added.txt");
    const candidate = {
      ...task,
      paths: [...task.paths, "added.txt"],
      create: ["added.txt"],
    };
    const after = runTests(candidate, checkout, images);
    assert.equal(after.status, 0, after.log.slice(-2000));
    assert.ok(after.log.startsWith("x".repeat(1100000) + "\nstdout trial\n"));
    assert.match(after.log.slice(-2000), /Ran 1 test in [^\n]+\n\nOK\n$/);
    for (const { log } of [before, after]) {
      assert.match(log, /stdout trial/);
      assert.match(log, /stderr trial/);
    }
    privateModes();
    assert.equal(readFileSync(join(checkout, "app.py"), "utf8"), "value = 2\n");
    assert.equal(readFileSync(join(baseline, "app.py"), "utf8"), "value = 1\n");
    console.log(project + " passed the synthetic baseline and candidate trial");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const previous = process.umask(0o077);
try {
  trial("monday-to-azure", ids[0]!);
  trial("cantori-attendance", ids[1]!);
} finally {
  process.umask(previous);
}
