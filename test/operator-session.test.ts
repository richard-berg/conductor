import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  linkSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  client,
  environment,
  git as inspectGit,
  operator,
  options,
} from "../src/operator-session.ts";

const base = "a".repeat(40);
const next = "b".repeat(40);
const repo = "https://github.com/richard-berg/conductor.git";
const topic = "refs/heads/agent/";

function fixture(t: TestContext) {
  const root = mkdtempSync(join(process.cwd(), ".operator test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const tools = join(root, "conductor");
  mkdirSync(tools);
  const output: string[] = [];
  const reports: string[] = [];
  const launches: { cwd: string; command: string; args: string[] }[] = [];
  return {
    tools,
    sessions: join(root, "sessions"),
    output: (path: string) => output.push(path),
    report: (message: string) => reports.push(message),
    launch(cwd: string, command: string, args: string[]) {
      launches.push({ cwd, command, args });
      return 7;
    },
    outputPaths: output,
    reports,
    launches,
  };
}

// Closed synthetic Git model. Unit tests cannot spawn a client or reach a remote.
function fake(t: TestContext) {
  const host = fixture(t);
  const state = {
    raw: repo, fetch: repo, push: repo, main: base, fetched: base, head: base,
    pin: base, branch: "", published: "", status: "", extraRef: "", ancestor: true,
    common: "", remoteReads: 0, index: "H tracked\0",
  };
  function git(cwd: string, ...args: string[]) {
    const [verb, arg] = args;
    const dir = join(cwd, ".git");
    const id = basename(dirname(cwd));
    if (cwd === host.tools)
      assert.ok(["config", "remote", "rev-parse"].includes(verb!));
    else assert.equal(cwd, join(host.sessions, id, "conductor-" + id));
    switch (verb) {
      case "init":
        mkdirSync(dir, { mode: 0o700 });
        return "";
      case "config":
        return "remote.origin.url\n" + state.raw + "\0";
      case "remote":
        if (arg === "add") {
          assert.deepEqual(args.slice(2), ["origin", repo]);
          return "";
        }
        return (args.includes("--push") ? state.push : state.fetch) + "\n";
      case "ls-remote":
        if (arg === "--get-url") return repo + "\n";
        state.remoteReads++;
        assert.deepEqual(args.slice(-3), [repo, "refs/heads/main", topic + id]);
        return state.main + "\trefs/heads/main\n" +
          (state.published ? state.published + "\t" + topic + id + "\n" : "");
      case "fetch":
        assert.ok(args.includes("--no-write-fetch-head"));
        assert.deepEqual(args.slice(-2), ["origin", "refs/heads/main:refs/remotes/origin/main"]);
        return "";
      case "checkout":
        assert.deepEqual(args.slice(-3), ["-b", "agent/" + id, base]);
        state.branch = topic + id;
        return "";
      case "update-ref":
        assert.deepEqual(args.slice(1), ["refs/conductor/base", base]);
        return "";
      case "rev-parse":
        switch (args.at(-1)) {
          case "--show-toplevel": return cwd + "\n";
          case "--absolute-git-dir": return dir + "\n";
          case "--git-common-dir": return (state.common || dir) + "\n";
          case "refs/remotes/origin/main": return state.fetched + "\n";
          case "refs/conductor/base": return state.pin + "\n";
          case "HEAD": return state.head + "\n";
        }
        break;
      case "symbolic-ref": return state.branch + "\n";
      case "merge-base":
        assert.deepEqual(args.slice(1), ["--is-ancestor", base, state.head]);
        if (!state.ancestor) throw Error("Diverged");
        return "";
      case "status": return state.status;
      case "ls-files": return state.index;
      case "for-each-ref": return args.at(-1) === "refs/replace/" ? "" : state.branch + "\n" + state.extraRef;
    }
    throw Error("Unexpected Git call " + args.join(" "));
  }
  const run = (...args: string[]) => operator(args, { ...host, git });
  function prepare() {
    assert.equal(run("--prepare-only"), 0);
    const tree = host.outputPaths.at(-1)!;
    const session = dirname(tree);
    return { tree, session, id: basename(session) };
  }
  return { ...host, git, state, run, prepare };
}

test("only exact registered names, actions and session IDs are accepted", () => {
  assert.equal(options([]).mode, "shell");
  assert.equal(options(["--project", "monday-to-azure"]).folder, "MondaySync");
  assert.equal(options(["--project", "honest-onions"]).repository, "honest-onions/honest-onions");
  const id = "1".repeat(32);
  for (const args of [
    ["--project", "../conductor"], ["--project", "MondaySync"],
    ["--project", "conductor", "--project", "tactus"],
    ["--resume", "../" + id], ["--resume", ""], ["--mode", "/bin/sh"],
    ["--prepare-only", "--mode", "code"], ["--prepare-only", "--resume", id],
    ["--check-retirement", id, "--resume", id],
    ["--mode", "shell", "--check-retirement", id], ["--url", "file:///tmp"],
    ["--retire", id], ["--mode", "shell", "--", "-c", "ls"],
  ]) assert.throws(() => options(args));
});

test("clients use argv and the Eastern Fast cutoff for interactive Codex", () => {
  const cutoff = Date.parse("2027-01-01T05:00:00Z");
  const args = (at: number) => client("codex", "tree", "policy", at).args;
  assert.deepEqual(args(cutoff - 1), [
    "--sandbox", "workspace-write", "-c", 'service_tier="fast"', "policy",
  ]);
  assert.deepEqual(args(cutoff), ["--sandbox", "workspace-write", "policy"]);
  assert.deepEqual(client("claude", "tree", "policy").args, ["--append-system-prompt", "policy"]);
  assert.deepEqual(client("code", "a b", "policy").args, ["--new-window", "--wait", "a b"]);
  assert.equal(client("shell", "tree", "policy").command, "/bin/bash");
  const env = environment("workspace", { GH_REPO: "wrong/target", GH_HOST: "elsewhere.invalid", GIT_DIR: "outside" });
  assert.equal(env.GH_REPO, undefined);
  assert.equal(env.GH_HOST, undefined);
  assert.equal(env.PWD, "workspace");
  assert.equal(env.OLDPWD, undefined);
  assert.ok(!Object.keys(env).some((key) => key.startsWith("GIT_")));
});

test("preparation is unique and resume retains dirty descendant work", (t) => {
  const f = fake(t);
  f.state.push = "git@github.com:richard-berg/conductor";
  const first = f.prepare();
  const { id, tree, session } = f.prepare();
  assert.notEqual(first.tree, tree);
  assert.match(id, /^[a-f0-9]{32}$/);
  assert.equal(f.launches.length, 0);
  f.state.head = next;
  f.state.status = " M local.txt\n";
  assert.equal(f.run("--resume", id, "--mode", "codex"), 7);
  assert.equal(f.state.remoteReads, 2);
  const [launch] = f.launches;
  assert.equal(launch?.cwd, tree);
  assert.equal(launch?.command, "codex");
  assert.ok(launch?.args.at(-1)?.includes("agent/" + id + " from GitHub main " + base));
  assert.ok(!existsSync(join(session, "active")));
  assert.equal(f.outputPaths.length, 2);
});

test("reject raw, expanded and multiple wrong origins before remote access", (t) => {
  const f = fake(t);
  for (const field of ["raw", "fetch", "push"] as const) {
    for (const bad of [
      repo + "/", repo.toUpperCase(), repo.replace("github.com", "github.com.evil"),
      repo + "\nfile:///tmp", "git@github.com:richard-berg/tactus",
    ]) {
      f.state[field] = bad;
      assert.throws(() => f.run(), /origin/);
    }
    f.state[field] = repo;
  }
  assert.equal(f.state.remoteReads, 0);
  assert.equal(f.launches.length, 0);
});

test("stop on branch collision, malformed main, a moved main or dirty start", (t) => {
  const f = fake(t);
  f.state.published = next;
  assert.throws(() => f.run(), /already exists/);
  f.state.published = "";
  f.state.main = base + "\trefs/heads/main\n" + base;
  assert.throws(() => f.run(), /Unexpected GitHub refs/);
  f.state.main = base;
  f.state.fetched = next;
  assert.throws(() => f.run(), /moved/);
  f.state.fetched = base;
  f.state.status = "?? x";
  assert.throws(() => f.run(), /changes/);
  assert.equal(f.launches.length, 0);
});

test("resume rejects a changed pin, owner, branch, common directory or history", (t) => {
  const f = fake(t);
  const { session, id } = f.prepare();
  const resume = () => f.run("--resume", id);
  f.state.common = f.tools;
  assert.throws(resume, /Git directory/);
  f.state.common = "";
  f.state.branch = "refs/heads/main";
  assert.throws(resume, /branch/);
  f.state.branch = topic + id;
  f.state.pin = next;
  assert.throws(resume, /base/);
  f.state.pin = base;
  f.state.ancestor = false;
  assert.throws(resume, /Diverged/);
  f.state.ancestor = true;
  const file = join(session, "owner.json");
  const owner = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ ...owner, uid: -1 }));
  assert.throws(resume, /ownership/);
  assert.equal(f.launches.length, 0);
});

test("a replacement workspace and an existing owner lock are never adopted", (t) => {
  const f = fake(t);
  const { tree, session, id } = f.prepare();
  renameSync(tree, tree + ".old");
  mkdirSync(tree, { mode: 0o700 });
  mkdirSync(join(tree, ".git"), { mode: 0o700 });
  assert.throws(() => f.run("--resume", id), /ownership/);
  mkdirSync(join(session, "active"));
  for (const flag of ["--resume", "--check-retirement"])
    assert.throws(() => f.run(flag, id), /EEXIST/);
  assert.ok(existsSync(join(session, "active")));
  assert.equal(f.launches.length, 0);
});

test("an exiting client retains a replacement lock", (t) => {
  const f = fake(t);
  const { session, id } = f.prepare();
  const lock = join(session, "active");
  assert.throws(() => operator(["--resume", id], {
    ...f,
    launch() {
      renameSync(lock, lock + ".old");
      mkdirSync(lock, { mode: 0o700 });
      return 0;
    },
  }), /lock displaced/);
  assert.ok(existsSync(lock));
  assert.throws(() => f.run("--resume", id), /EEXIST/);
});

test("a failed client holds the lock through launch and preserves work for resume", (t) => {
  const f = fake(t);
  const { id, session } = f.prepare();
  const lock = join(session, "active");
  assert.throws(
    () => operator(["--resume", id, "--mode", "code"], {
      ...f,
      launch() {
        assert.ok(existsSync(lock));
        assert.throws(() => f.run("--resume", id), /EEXIST/);
        throw Error("Client unavailable");
      },
    }),
    /Client unavailable/,
  );
  assert.ok(!existsSync(lock));
  assert.equal(f.run("--resume", id), 7);
  assert.equal(f.launches[0]?.command, "/bin/bash");
});

test("retirement only reports on an inactive, clean, published workspace", (t) => {
  const f = fake(t);
  const { id, tree, session } = f.prepare();
  const check = () => f.run("--check-retirement", id);
  f.state.head = next;
  f.state.status = "!! private.txt";
  assert.throws(check, /ignored/);
  f.state.status = "";
  f.state.index = "160000 " + base + " 0\tdependency\0";
  assert.throws(check, /Submodule state/);
  f.state.index = "h hidden\0";
  assert.throws(check, /Index flags/);
  f.state.index = "H visible\0";
  f.state.extraRef = "refs/stash\n";
  assert.throws(check, /stash/);
  f.state.extraRef = "";
  assert.throws(check, /published/);
  f.state.main = next;
  f.state.published = base;
  assert.throws(check, /published/);
  f.state.published = next;
  assert.equal(check(), 0);
  assert.match(f.reports.at(-1)!, /Nothing removed/);
  assert.ok(existsSync(tree));
  assert.ok(existsSync(join(session, "owner.json")));
  assert.equal(f.launches.length, 0);
  writeFileSync(join(tree, ".git", "MERGE_HEAD"), base);
  assert.throws(check, /Unfinished/);
});

test("Linux private Git checkout with a file-only synthetic remote", {
  skip: process.platform !== "linux",
}, (t) => {
  const f = fixture(t);
  const project = "honest-onions";
  const source = join(dirname(f.tools), project);
  mkdirSync(source);
  const invoke = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        HOME: f.tools,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_ALLOW_PROTOCOL: "file",
        GIT_TERMINAL_PROMPT: "0",
      },
    });
  invoke(source, "init", "--quiet", "--template=", "--initial-branch=main");
  invoke(source, "remote", "add", "origin", "git@github.com:honest-onions/honest-onions.git");
  writeFileSync(join(source, "file"), "original");
  invoke(source, "add", "file");
  invoke(source, "-c", "user.name=test", "-c", "user.email=test@example.invalid",
    "commit", "-qm", "seed");
  const run = (...args: string[]) => operator(["--project", project, ...args], {
    ...f,
    git(cwd, ...argv) {
      // Only the test transport substitutes the local fixture after validation.
      if (argv[0] === "fetch" || (argv[0] === "ls-remote" && argv[1] !== "--get-url")) {
        const i = argv.indexOf(argv[0] === "fetch" ? "origin" : "https://github.com/honest-onions/honest-onions.git");
        assert.ok(i >= 0);
        argv[i] = source;
      }
      if (["status", "ls-files", "for-each-ref"].includes(argv[0]!))
        return inspectGit(cwd, ...argv);
      const result = invoke(cwd, ...argv);
      if (argv[0] === "init") chmodSync(join(cwd, ".git"), 0o700);
      return result;
    },
  });
  assert.equal(run("--prepare-only"), 0);
  const tree = f.outputPaths[0]!;
  const id = basename(dirname(tree));
  assert.equal(invoke(tree, "rev-parse", "HEAD"), invoke(source, "rev-parse", "HEAD"));
  assert.equal(invoke(tree, "branch", "--show-current"), "agent/" + id + "\n");
  assert.equal(invoke(tree, "rev-parse", "--absolute-git-dir"), join(tree, ".git") + "\n");
  assert.equal(run("--check-retirement", id), 0);
  invoke(tree, "remote", "set-url", "origin", "git@github.com:honest-onions/honest-onions.git");
  invoke(tree, "config", "url.https://wrong.invalid/.insteadOf", "https://github.com/");
  assert.throws(() => run("--check-retirement", id), /query destination/);
  invoke(tree, "config", "--unset", "url.https://wrong.invalid/.insteadOf");
  invoke(tree, "remote", "set-url", "origin", "https://github.com/honest-onions/honest-onions.git");
  const remoteHead = "refs/remotes/origin/HEAD";
  invoke(tree, "symbolic-ref", remoteHead, "refs/heads/agent/" + id);
  assert.throws(() => run("--check-retirement", id), /Additional refs/);
  invoke(tree, "symbolic-ref", remoteHead, "refs/remotes/origin/main");
  assert.equal(run("--check-retirement", id), 0);
  const broken = join(tree, ".git", "refs", "heads", "broken");
  writeFileSync(broken, "invalid ref");
  assert.throws(() => run("--check-retirement", id), /Incomplete Git inspection/);
  rmSync(broken);
  if (process.getuid!() !== 0) {
    const hidden = join(tree, "unreadable");
    mkdirSync(hidden);
    writeFileSync(join(hidden, "unpublished"), "retain");
    chmodSync(hidden, 0);
    try {
      assert.throws(() => run("--check-retirement", id), /Incomplete Git inspection/);
    } finally {
      chmodSync(hidden, 0o700);
      rmSync(hidden, { recursive: true });
    }
  }
  for (const path of ["logs", "refs/heads", "objects/info"]) {
    const here = join(tree, ".git", path);
    renameSync(here, here + "-saved");
    symlinkSync(here + "-saved", here);
    assert.throws(() => run("--resume", id), /Git symlink/);
    rmSync(here);
    renameSync(here + "-saved", here);
  }
  const replacement = "refs/replace/" + "d".repeat(40);
  invoke(tree, "update-ref", replacement, "HEAD");
  invoke(tree, "pack-refs", "--all", "--prune");
  assert(!existsSync(join(tree, ".git", replacement)));
  rmSync(join(tree, ".git", "refs", "replace"), { recursive: true, force: true });
  assert.throws(() => run("--resume", id), /replacement ref/);
  invoke(tree, "update-ref", "-d", replacement);
  rmSync(join(tree, ".git", "refs", "replace"), { recursive: true, force: true });
  const shared = join(dirname(tree), "second-log");
  linkSync(join(tree, ".git", "logs", "HEAD"), shared);
  assert.throws(() => run("--resume", id), /shared Git file/);
  rmSync(shared);
  assert.equal(f.launches.length, 0);
  writeFileSync(join(tree, "file"), "retained");
  assert.equal(run("--resume", id, "--mode", "claude"), 7);
  assert.ok(f.launches[0]?.args.at(-1)?.includes("Never deploy"));
  assert.equal(readFileSync(join(tree, "file"), "utf8"), "retained");
  assert.equal(readFileSync(join(source, "file"), "utf8"), "original");
  assert.throws(() => run("--check-retirement", id), /changes/);
  invoke(tree, "restore", "file");
  const nested = join(tree, "dependency");
  mkdirSync(nested);
  writeFileSync(join(nested, "file"), "original");
  invoke(tree, "add", "dependency/file");
  invoke(tree, "-c", "user.name=test", "-c", "user.email=test@example.invalid",
    "commit", "-qm", "ordinary tracked file");
  invoke(nested, "init", "--quiet", "--initial-branch=main");
  invoke(nested, "add", "file");
  const save = (dir: string, ...args: string[]) =>
    invoke(dir, "-c", "user.name=test", "-c", "user.email=test@example.invalid", ...args);
  save(nested, "commit", "-qm", "nested");
  writeFileSync(join(nested, "file"), "unpublished");
  save(nested, "stash", "push", "--quiet");

  assert.equal(invoke(tree, "status", "--porcelain"), "");
  assert.throws(() => run("--check-retirement", id), /Nested repository/);
  invoke(tree, "rm", "--cached", "dependency/file");
  invoke(tree, "update-index", "--add", "--cacheinfo", "160000", invoke(nested, "rev-parse", "HEAD").trim(), "dependency");
  save(tree, "commit", "-qm", "gitlink");
  assert.equal(invoke(tree, "status", "--porcelain"), "");
  assert.throws(() => run("--check-retirement", id), /Submodule state/);
  assert.match(invoke(nested, "stash", "list"), /stash/);
  invoke(tree, "config", "url.https://wrong.invalid/.insteadOf", "https://github.com/");
  assert.throws(() => run("--resume", id), /origin/);
  renameSync(join(tree, ".git"), join(tree, ".saved"));
  symlinkSync(join(source, ".git"), join(tree, ".git"));
  assert.throws(() => run("--resume", id), /private operator path/);
  assert.equal(f.launches.length, 1);
});
