// Operator entry point. Keep it independent of the supervisor and its data.
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  lstatSync,
  readdirSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { spec } from "./registry.ts";

const usage = [
  "bash Start-Agent.sh [--project NAME] [--resume ID] [--mode shell|codex|claude|code]",
  "bash Start-Agent.sh [--project NAME] --prepare-only",
  "bash Start-Agent.sh [--project NAME] --check-retirement ID",
].join("\n");

export function options(args: string[]) {
  const { values, tokens } = parseArgs({
    args,
    tokens: true,
    options: {
      project: { type: "string", default: "conductor" },
      mode: { type: "string" },
      "prepare-only": { type: "boolean" },
      resume: { type: "string" },
      "check-retirement": { type: "string" },
    },
  });
  const names = tokens.flatMap((t) => (t.kind === "option" ? [t.name] : []));
  const { project = "conductor", mode, resume } = values;
  const prepare = values["prepare-only"];
  const check = values["check-retirement"];
  const id = resume ?? check;
  if (
    new Set(names).size !== names.length ||
    (prepare && (id !== undefined || mode !== undefined)) ||
    (check !== undefined && (resume !== undefined || mode !== undefined)) ||
    (id !== undefined && !/^[a-f0-9]{32}$/.test(id)) ||
    (mode !== undefined && !["shell", "codex", "claude", "code"].includes(mode))
  )
    throw Error(usage);
  // spec validates the exact registered owner, including approved transfers.
  const { folder, repository, branch } = spec(project);
  if (branch !== "main" || !/^[A-Za-z0-9-]+$/.test(folder))
    throw Error("Unexpected project configuration");
  return {
    project,
    repository,
    folder,
    id,
    mode: prepare ? "prepare" : check ? "check" : (mode ?? "shell"),
  };
}

type Git = (cwd: string, ...args: string[]) => string;
type Host = {
  tools: string;
  sessions: string;
  git: Git;
  launch: (cwd: string, command: string, args: string[]) => number;
  report: (message: string) => void;
  output: (path: string) => void;
};

export function environment(cwd: string, source = process.env) {
  const env: NodeJS.ProcessEnv = { ...source, PWD: cwd };
  for (const key of Object.keys(env))
    if (key.startsWith("GIT_") || ["OLDPWD", "GH_REPO", "GH_HOST", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"].includes(key)) delete env[key];
  return env;
}

export function git(cwd: string, ...args: string[]) {
  // Git can exit zero with an incomplete inventory and warnings on stderr.
  const inspect = ["status", "ls-files", "for-each-ref"].includes(args[0]!);
  const result = spawnSync(
    "git",
    [
      "--no-optional-locks",
      "--no-replace-objects",
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "core.fsmonitor=false",
      "-c",
      "http.followRedirects=false",
      "-c",
      "protocol.allow=never",
      "-c",
      "protocol.https.allow=always",
      ...args,
    ],
    {
      cwd,
      env: environment(cwd),
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
      stdio: ["ignore", "pipe", inspect ? "pipe" : "inherit"],
    },
  );
  if (result.error) throw result.error;
  if (result.status !== 0 || (inspect && result.stderr))
    throw Error("Incomplete Git inspection or command failure");
  return result.stdout;
}

function verifyOrigin(run: Git, cwd: string, repository: string) {
  if (run(cwd, "rev-parse", "--show-toplevel") !== cwd + "\n")
    throw Error("Unexpected checkout root");
  const allowed = [
    "https://github.com/" + repository,
    "git@github.com:" + repository,
  ].flatMap((s) => [s, s + ".git"]);
  // Check both stored and expanded values. An insteadOf or pushInsteadOf
  // rewrite can otherwise change the destination after registration.
  const raw = run(
    cwd,
    "config",
    "--null",
    "--get-regexp",
    "^remote\\.origin\\.(url|pushurl)$",
  ).split("\0");
  if (
    raw.pop() !== "" ||
    !raw.some((r) => r.startsWith("remote.origin.url\n")) ||
    raw.some((r) => !allowed.includes(r.slice(r.indexOf("\n") + 1)))
  )
    throw Error("Unexpected GitHub origin configuration");
  for (const push of [[], ["--push"]]) {
    const urls = run(cwd, "remote", "get-url", ...push, "--all", "origin");
    const expanded = urls.split("\n");
    if (expanded.pop() !== "" || !expanded.length || expanded.some((s) => !allowed.includes(s)))
      throw Error("Unexpected GitHub origin");
  }
}

const main = "refs/heads/main";
const pin = "refs/conductor/base";
const sha = /^[0-9a-f]{40}$/;

function published(run: Git, cwd: string, branch: string, repository: string) {
  const topic = "refs/heads/" + branch;
  const url = "https://github.com/" + repository + ".git";
  if (run(cwd, "ls-remote", "--get-url", url) !== url + "\n")
    throw Error("Unexpected GitHub query destination");
  const output = run(
    cwd, "ls-remote", "--exit-code", "--refs", url, main, topic,
  );
  const refs = new Map<string, string>();
  for (const line of output.split("\n").slice(0, -1)) {
    const [hash, ref, ...other] = line.split("\t");
    if (
      !hash || !sha.test(hash) || !ref || ![main, topic].includes(ref) ||
      other.length || refs.has(ref)
    )
      throw Error("Unexpected GitHub refs");
    refs.set(ref, hash);
  }
  const base = refs.get(main);
  if (!base || !output.endsWith("\n")) throw Error("Expected GitHub main");
  return { main: base, topic: refs.get(topic) };
}

function prepare(run: Git, tree: string, repository: string, branch: string) {
  mkdirSync(tree, { mode: 0o700 });
  run(tree, "init", "--quiet", "--template=", "--initial-branch=main");
  run(tree, "remote", "add", "origin", "https://github.com/" + repository + ".git");
  verifyOrigin(run, tree, repository);
  const remote = published(run, tree, branch, repository);
  if (remote.topic) throw Error("Topic branch already exists on GitHub");
  run(
    tree,
    "fetch",
    "--quiet",
    "--no-tags",
    "--no-write-fetch-head",
    "--no-recurse-submodules",
    "origin",
    main + ":refs/remotes/origin/main",
  );
  if (run(tree, "rev-parse", "refs/remotes/origin/main") !== remote.main + "\n")
    throw Error("GitHub main moved during preparation");
  run(tree, "update-ref", pin, remote.main);
  run(tree, "checkout", "--quiet", "--no-track", "-b", branch, remote.main);
  return remote.main;
}

function owned(path: string, file = false) {
  const stat = lstatSync(path, { bigint: true });
  if (
    (file ? !stat.isFile() || stat.nlink !== 1n : !stat.isDirectory()) ||
    (process.getuid && (Number(stat.uid) !== process.getuid() || (stat.mode & 0o077n) !== 0n))
  )
    throw Error("Expected private operator path " + path);
  return String(stat.dev) + ":" + stat.ino;
}

function verifyTree(
  run: Git,
  tree: string,
  repository: string,
  branch: string,
  base: string,
) {
  const dir = join(tree, ".git");
  // A redirected log or nested ref can write into another workspace even
  // when HEAD, the worktree and the common Git directory all look correct.
  const pending = [dir];
  while (pending.length) {
    const folder = pending.pop()!;
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      if (entry.isDirectory()) pending.push(join(folder, entry.name));
      else if (!entry.isFile()) throw Error("Unexpected Git symlink or special file");
      else if (lstatSync(join(folder, entry.name)).nlink !== 1)
        throw Error("Unexpected shared Git file");
    }
  }
  for (const path of [
    "commondir", "worktrees", "objects/info/alternates", "info/grafts", "refs/replace",
  ])
    if (lstatSync(join(dir, path), { throwIfNoEntry: false }))
      throw Error("Unexpected shared or redirected Git state");
  verifyOrigin(run, tree, repository);
  if (run(tree, "for-each-ref", "--format=%(refname)", "refs/replace/"))
    throw Error("Unexpected Git replacement ref");
  if (
    run(tree, "rev-parse", "--absolute-git-dir") !== dir + "\n" ||
    run(tree, "rev-parse", "--path-format=absolute", "--git-common-dir") !== dir + "\n" ||
    run(tree, "symbolic-ref", "HEAD") !== "refs/heads/" + branch + "\n" ||
    run(tree, "rev-parse", pin) !== base + "\n"
  )
    throw Error("Unexpected Git directory, branch or base");
  const head = run(tree, "rev-parse", "--verify", "HEAD").trimEnd();
  if (!sha.test(head)) throw Error("Expected a commit");
  run(tree, "merge-base", "--is-ancestor", base, head);
  return head;
}

function clean(run: Git, tree: string) {
  const status = run(
    tree,
    "status",
    "--porcelain=v1",
    "--untracked-files=all",
    "--ignored",
    "--ignore-submodules=none",
  );
  if (status)
    throw Error("Workspace has changes, untracked or ignored files");
}

function retirement(run: Git, tree: string, branch: string, head: string, repository: string) {
  // A clean superproject can hide private submodule refs and stashes.
  // Check before status can ask a nested repository about its worktree.
  if (lstatSync(join(tree, ".git", "modules"), { throwIfNoEntry: false }) ||
      run(tree, "ls-files", "--stage", "-z").split("\0").some(e => e.startsWith("160000 ")))
    throw Error("Submodule state needs separate inspection");
  // Status can also miss a standalone repository in a tracked directory.
  const pending = [tree];
  while (pending.length) {
    const dir = pending.pop()!;
    const entries = (() => {
      try {
        return readdirSync(dir, { withFileTypes: true });
      } catch (cause) {
        throw Error("Incomplete Git inspection", { cause });
      }
    })();
    for (const entry of entries) {
      if (entry.name === ".git") {
        if (dir !== tree) throw Error("Nested repository needs separate inspection");
      } else if (entry.isDirectory()) {
        pending.push(join(dir, entry.name));
      }
    }
  }
  clean(run, tree);
  // Status can hide changes to assume-unchanged and skip-worktree entries.
  const entries = run(tree, "ls-files", "-v", "-z").split("\0");
  if (entries.some((entry) => entry && !entry.startsWith("H ")))
    throw Error("Index flags need operator review");
  for (const name of [
    "index.lock", "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD",
    "BISECT_LOG", "rebase-apply", "rebase-merge", "sequencer",
  ])
    if (lstatSync(join(tree, ".git", name), { throwIfNoEntry: false }))
      throw Error("Unfinished Git operation");
  const expected = new Set([
    pin,
    "refs/heads/" + branch,
    "refs/remotes/origin/main",
    "refs/remotes/origin/" + branch,
  ]);
  for (const ref of run(tree, "for-each-ref", "--format=%(refname)").split("\n")) {
    if (ref === "refs/remotes/origin/HEAD" &&
        run(tree, "symbolic-ref", "--no-recurse", ref) === "refs/remotes/origin/main\n")
      continue;
    if (ref && !expected.has(ref))
      throw Error("Additional refs or stash need operator review");
  }
  const remote = published(run, tree, branch, repository);
  if ((remote.topic ?? remote.main) !== head)
    throw Error("HEAD does not match the published topic or main");
}

export function client(mode: string, tree: string, policy: string, now = Date.now()) {
  switch (mode) {
    case "shell":
      return { command: "/bin/bash", args: ["-i"] };
    case "code":
      return { command: "code", args: ["--new-window", "--wait", tree] };
    case "claude":
      return { command: "claude", args: ["--append-system-prompt", policy] };
    case "codex":
      // Interactive CLI equivalent of exec --service-tier fast (Start-Agent.ps1).
      return {
        command: "codex",
        args: [
          "--sandbox", "workspace-write",
          ...(now < Date.parse("2027-01-01T00:00:00-05:00")
            ? ["-c", 'service_tier="fast"']
            : []),
          policy,
        ],
      };
    default:
      throw Error(usage);
  }
}

export function operator(args: string[], host: Host) {
  const { project, repository, folder, id, mode } = options(args);
  const { sessions, tools, git: run, report } = host;
  const source = project === "conductor" ? tools : join(dirname(tools), folder);
  if (!lstatSync(source).isDirectory()) throw Error("Expected local checkout");
  verifyOrigin(run, source, repository);

  const key = id ?? randomUUID().replaceAll("-", "");
  const branch = "agent/" + key;
  const session = join(sessions, key);
  const tree = join(session, project + "-" + key);
  const record = join(session, "owner.json");
  const lock = join(session, "active");
  if (!id) mkdirSync(sessions, { recursive: true, mode: 0o700 });
  owned(sessions);
  if (!id) mkdirSync(session, { mode: 0o700 });
  owned(session);
  // Exclusive across all clients, including retirement checks. Never reclaim
  // an existing lock on the basis of process age or a reusable PID.
  mkdirSync(lock, { mode: 0o700 });
  const acquisition = owned(lock);
  const token = join(lock, randomUUID());
  mkdirSync(token, { mode: 0o700 });
  try {
    let base: string;
    let saved;
    if (id) {
      owned(record, true);
      saved = JSON.parse(readFileSync(record, "utf8"));
      base = saved.base;
      if (typeof base !== "string" || !sha.test(base)) throw Error("Invalid base");
    } else {
      report("Preparing session " + key + " in " + session);
      base = prepare(run, tree, repository, branch);
    }
    const identity = {
      uid: process.getuid?.() ?? null,
      project,
      repository,
      tree,
      branch,
      base,
      workspace: owned(tree),
      gitdir: owned(join(tree, ".git")),
    };
    if (id && !isDeepStrictEqual(saved, identity))
      throw Error("Session ownership or registration changed");
    const head = verifyTree(run, tree, repository, branch, base);
    if (!id) {
      if (head !== base) throw Error("Unexpected initial HEAD");
      clean(run, tree);
      writeFileSync(record, JSON.stringify(identity) + "\n", {
        flag: "wx",
        mode: 0o600,
      });
    }
    report([project, key, tree, branch, "base", base, "HEAD", head].join(" "));
    if (mode === "check") {
      retirement(run, tree, branch, head, repository);
      report("Retirement checks passed. Confirm inactivity and backups manually. Nothing removed.");
      return 0;
    }
    if (mode === "prepare") {
      host.output(tree);
      return 0;
    }
    const policy = [
      "This session owns only " + tree + " on " + branch + " from GitHub main " + base + ".",
      "Keep edits, dependencies, tests and temporary resources private to this workspace.",
      "Never touch other checkouts, stashes, running apps or shared services.",
      "Synchronize only via GitHub. Publish only when authorized.",
      "Leave conflicts on the PR and continue unrelated work.",
      project === "conductor"
        ? "For an explicit dashboard pilot use node src/main.ts pilot ISSUE from the active release as documented in docs/operations.md. Report its job and status. Leave editing to the assigned worker and publication separate."
        : "Never deploy. Publish through a reviewed PR with required checks.",
      "Wait for the operator's task.",
    ].join(" ");
    report(policy);
    const { command, args: launchArgs } = client(mode, tree, policy);
    return host.launch(tree, command, launchArgs);
  } finally {
    // A manually displaced owner must never release the replacement lock.
    if (owned(lock) !== acquisition) throw Error("Session lock displaced");
    rmdirSync(token);
    if (owned(lock) !== acquisition) throw Error("Session lock displaced");
    rmdirSync(lock);
  }
}

if (import.meta.main) {
  try {
    if (process.argv.length === 3 && process.argv[2] === "--help") {
      console.log(usage);
    } else {
      if (process.platform !== "linux") throw Error("Linux required");
      process.umask(0o077);
      process.exitCode = operator(process.argv.slice(2), {
        tools: dirname(import.meta.dirname),
        sessions: join(realpathSync(homedir()), ".conductor-sessions"),
        git,
        report: (message) => console.error(message),
        output: (path) => console.log(path),
        launch(cwd, command, args) {
          const child = spawnSync(command, args, {
            cwd,
            env: environment(cwd),
            stdio: "inherit",
          });
          if (child.error) throw child.error;
          return child.status ?? 1;
        },
      });
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
