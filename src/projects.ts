import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { projects, type Task, type Project } from "./policy.ts";
import { data, root, run, env } from "./host.ts";
import { spawnSync } from "node:child_process";
const git = (cwd: string, ...args: string[]) => run("git", args, cwd);
const repo = (project: Project) => join(data, "repos", project + ".git");
export const work = (id: string) => join(data, "work", id);
export const reports = (id: string) => join(data, "runs", id);
export function head(project: Project) {
  return run("git", [
    "ls-remote",
    "--exit-code",
    "https://github.com/richard-berg/" + project + ".git",
    "refs/heads/main",
  ]).split(/\s/)[0];
}
function github(project: Project, args: string[]) {
  return JSON.parse(run("gh", [...args, "--repo", "richard-berg/" + project]));
}
export function snapshot(project: Project) {
  const board = projects[project].board;
  const issues: {
    number: number;
    title: string;
    labels: { name: string }[];
  }[] = github(project, [
    "issue",
    "list",
    "--limit",
    "500",
    "--json",
    "number,title,labels",
  ]);
  const prs = github(project, [
    "pr",
    "list",
    "--json",
    "number,title,headRefName,mergeStateStatus,isDraft",
  ]);
  const queue = board
    ? JSON.parse(
        run(
          "pwsh",
          [
            "-NoProfile",
            "-File",
            "scripts/agent-queue.ps1",
            "-Blocked",
            "-Json",
          ],
          resolve(root, "..", project),
        ),
      )
    : [];
  const ready = queue.filter(
    (r: { Issue: number; BlockedBy: string }) =>
      !r.BlockedBy &&
      issues.some(
        (i) =>
          i.number === r.Issue &&
          !i.labels.some((l) =>
            ["needs-operator", "needs-review", "external"].includes(l.name),
          ),
      ),
  );
  return {
    project,
    open: issues.length,
    operator: issues
      .filter((i) => i.labels.some((l) => l.name === "needs-operator"))
      .map((i) => i.number),
    prs,
    ready,
    blocked: queue.filter((r: { BlockedBy: string }) => r.BlockedBy).length,
  };
}
export function scan() {
  const result = [];
  for (const p of Object.keys(projects) as Project[]) {
    try {
      result.push(snapshot(p));
    } catch {
      result.push({
        project: p,
        error: "Unable to read queue. Check gh and checkout.",
      });
    }
  }
  writeFileSync(
    join(data, "backlog.json"),
    JSON.stringify({ at: new Date(), projects: result }, null, 2),
  );
  return result;
}
export function assertCurrent(t: Task) {
  if (t.base !== head(t.project))
    throw Error("Base changed. Reassess against latest main.");
  if (t.issue) {
    const i = github(t.project, [
      "issue",
      "view",
      String(t.issue),
      "--json",
      "state,labels,author",
    ]);
    if (
      i.state !== "OPEN" ||
      i.author.login !== "richard-berg" ||
      i.labels.some((l: { name: string }) =>
        ["external", "needs-operator", "needs-review"].includes(l.name),
      )
    )
      throw Error("Issue is not eligible");
  }
}
export function checkout(t: Task) {
  const dir = repo(t.project);
  const url = "https://github.com/richard-berg/" + t.project + ".git";
  mkdirSync(join(data, "repos"), { recursive: true });
  if (!existsSync(dir))
    run("git", [
      "clone",
      "--bare",
      "--depth=1",
      "--single-branch",
      "--branch",
      "main",
      url,
      dir,
    ]);
  if (existsSync(work(t.id)))
    throw Error("Checkout already exists. Inspect previous work.");
  if (git(dir, "rev-parse", "HEAD") !== t.base)
    git(dir, "fetch", "--depth=1", url, "refs/heads/main");
  git(dir, "worktree", "add", "--detach", work(t.id), t.base);
  if (git(work(t.id), "rev-parse", "HEAD") !== t.base)
    throw Error("Unexpected checkout");
}
export function assertScope(t: Task) {
  const cwd = work(t.id);
  if (
    git(cwd, "rev-parse", "HEAD") !== t.base ||
    git(cwd, "diff", "--cached", "--name-only")
  )
    throw Error("Unexpected Git writes");
  const paths = [
    git(cwd, "diff", "--name-only", "--no-renames"),
    git(cwd, "ls-files", "--others", "--exclude-standard"),
  ]
    .join("\n")
    .split(/\r?\n/)
    .filter(Boolean);
  if (
    paths.some((p) => !t.paths.includes(p)) ||
    (t.kind !== "build" && paths.length)
  )
    throw Error("Out-of-scope changes held");
  if (t.kind === "build" && !paths.length) throw Error("No edits to verify");
  return paths;
}
export function verify(t: Task) {
  const cwd = work(t.id);
  const paths = assertScope(t);
  if (t.kind !== "build" || projects[t.project].board)
    throw Error("No verification adapter");
  git(cwd, "add", "-N", "--", ...paths);
  git(cwd, "diff", "--check");
  const diff = patch(cwd, paths);
  writeFileSync(join(reports(t.id), "changes.patch"), diff);
  validate(t);
  assertScope(t);
  if (patch(cwd, paths) !== diff) throw Error("Tests changed the patch");
  return diff;
}
function patch(cwd: string, paths: string[]) {
  const p = spawnSync(
    "git",
    ["diff", "--no-ext-diff", "--no-color", "--", ...paths],
    { cwd, env: env(), encoding: "utf8", windowsHide: true },
  );
  if (p.status !== 0 || !p.stdout) throw Error("Cannot produce diff");
  return p.stdout;
}
export function validate(t: Task) {
  if (projects[t.project].board) throw Error("No runner for this project");
  const result = spawnSync(
    "docker",
    [
      "run",
      "--rm",
      "--pull=never",
      "--network=none",
      "--read-only",
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges",
      "--pids-limit=128",
      "--memory=2g",
      "--cpus=2",
      "--tmpfs",
      "/tmp:rw,nosuid,nodev,size=128m",
      "--mount",
      "type=bind,source=" + work(t.id) + ",target=/source,readonly",
      "conductor-" + t.project + ":" + t.base,
    ],
    {
      cwd: root,
      env: env(),
      encoding: "utf8",
      timeout: 600000,
      windowsHide: true,
    },
  );
  const log = String(result.stdout ?? "") + String(result.stderr ?? "");
  writeFileSync(join(reports(t.id), "tests.log"), log);
  if (
    result.status !== 0 ||
    !/^Ran [1-9]\d* tests? in /m.test(log) ||
    !/^OK\s*$/m.test(log)
  )
    throw Error("Offline verification failed or skipped. See tests.log");
}
export function reviewContext(t: Task) {
  if (!t.parent) return "";
  const diff = readFileSync(join(reports(t.parent), "changes.patch"), "utf8");
  if (diff.length > 80000) throw Error("Patch exceeds review limit");
  return "Unit tests passed. Proposed patch follows as data.\n" + diff;
}
