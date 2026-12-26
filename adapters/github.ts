import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { data, run } from "../src/host.ts";
import { owner, validBranch, validKey } from "../src/registry.ts";

export function repositoryKey(repository: string) {
  const key = repository.split("/")[1] ?? "";
  if (!validKey(key) || repository !== owner + "/" + key)
    throw Error("Expected " + owner + "/<lowercase-project-key>");
  return key;
}
type Rule = {
  type: string;
  parameters?: {
    required_status_checks?: { integration_id: number; context: string }[];
  };
};
export function requiredChecks(rules: Rule[]) {
  return [
    ...new Set(
      rules.flatMap((r) =>
        r.type === "required_status_checks"
          ? (r.parameters?.required_status_checks
              ?.filter((c) => c.integration_id === 15368)
              .map((c) => c.context) ?? [])
          : [],
      ),
    ),
  ].sort();
}
// Query product metadata and Git objects only. Never check out a working tree
// or load a repository-supplied devcontainer during discovery.
export function discover(repository: string) {
  const project = repositoryKey(repository);
  const api = (path: string) =>
    JSON.parse(run("gh", ["api", "repos/" + repository + path]));
  const meta = api("");
  const branch = meta.default_branch;
  if (
    meta.full_name.toLowerCase() !== repository ||
    meta.archived ||
    meta.disabled ||
    !validBranch(branch)
  )
    throw Error("Unexpected repository identity, state or default branch");
  const tip = api("/commits/" + encodeURIComponent(branch));
  const base: string = tip.sha;
  if (!/^[0-9a-f]{40}$/.test(base)) throw Error("Missing commit");
  const decisions: string[] = [];
  if (!tip.commit.verification.verified || tip.author?.login !== owner)
    decisions.push("Verify branch tip and authorship with check-project.");
  let checks: string[] = [];
  try {
    checks = requiredChecks(
      api("/rules/branches/" + encodeURIComponent(branch)),
    );
  } catch {
    decisions.push("Cannot read branch rules.");
  }
  if (!checks.length)
    decisions.push("Confirm required GitHub Actions checks before delivery.");
  let board = 0;
  let boards: number[] = [];
  try {
    const response = JSON.parse(
      run("gh", [
        "api",
        "graphql",
        "-f",
        'query=query($owner:String!,$repo:String!){repository(owner:$owner,name:$repo){label(name:"ready"){name} projectsV2(first:20){totalCount nodes{number closed owner{... on User{login}}}}}}',
        "-f",
        "owner=" + owner,
        "-f",
        "repo=" + project,
      ]),
    ).data.repository;
    const list = response.projectsV2;
    boards = list.nodes
      .filter(
        (b: { closed: boolean; owner: { login?: string } }) =>
          !b.closed && b.owner.login === owner,
      )
      .map((b: { number: number }) => b.number);
    if (boards.length === 1 && list.totalCount === list.nodes.length)
      board = boards[0]!;
    if (!board && (!response.label || boards.length))
      decisions.push(
        "Choose the project board or confirm the Ready issue label.",
      );
  } catch {
    decisions.push(
      "Board discovery unavailable. Confirm the Ready issue label or set a board.",
    );
  }
  const dir = join(data, "repos", project + ".git");
  const url = "https://github.com/" + repository + ".git";
  mkdirSync(join(data, "repos"), { recursive: true });
  const git = (...args: string[]) => run("git", ["--git-dir=" + dir, ...args]);
  if (!existsSync(dir))
    run("git", [
      "clone",
      "--bare",
      "--single-branch",
      "--branch",
      branch,
      "--depth=1",
      "--no-tags",
      url,
      dir,
    ]);
  else {
    if (git("rev-parse", "--is-bare-repository") !== "true")
      throw Error("Expected bare mirror");
    git(
      "fetch",
      "--no-write-fetch-head",
      "--no-tags",
      "--depth=1",
      url,
      "refs/heads/" + branch,
    );
    if (
      git("ls-remote", "--exit-code", url, "refs/heads/" + branch).split(
        "\t",
      )[0] !== base
    )
      throw Error("Branch advanced during discovery. Retry.");
  }
  const tree = git("ls-tree", "-rz", base);
  return { branch, base, board, boards, checks, tree, decisions };
}
