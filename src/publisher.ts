import { checkTestRename } from "./test-rename.ts";
import { enqueueRefusal } from "./native-queue.ts";
import { ciExceptions } from "../adapters/review.ts";
export { rescanWarning } from "../adapters/review.ts";
import { assertFixture, checkPythonChanges } from "../adapters/historical.ts";
export { assertFixture, checkPythonChanges } from "../adapters/historical.ts";
import { author, operator, publisherEnvironment } from "./identity.ts";
import { branch, pythonProject, spec } from "./registry.ts";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { snapshots } from "./candidates.ts";
import { checkMigrationExport, checkReplayMigrations } from "./migrations.ts";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env, root } from "./host.ts";
import { checks, githubReport, type ProtectedProject } from "./github.ts";
import { checkTask, creates, type Task } from "./policy.ts";
import { work } from "./projects.ts";
import { publication, type Publication } from "./publication.ts";

export const digest = (s: string) =>
  createHash("sha256").update(s).digest("hex");
export function sealedPatch(t: Task, hash: string) {
  const patch = snapshots(t).read();
  if (!patch || patch.length > 80000 || digest(patch) !== hash)
    throw Error("Verified patch changed");
  return patch;
}
export type Candidate = {
  tree: string;
  additions: { path: string; contents: string }[];
  deletions?: { path: string }[];
};
// Reconstruct from the verified bytes in a private index. Never stage a worktree,
// trust current file contents, or send Git credentials to product code.
function reconstruct(t: Task, patch: string, cwd: string) {
  checkTask(t);
  if (t.kind !== "build" || !patch || patch.length > 80000)
    throw Error("Invalid publication");
  const variables = {
    ...env(),
    GIT_INDEX_FILE: join(
      mkdtempSync(join(tmpdir(), "conductor-index-")),
      "index",
    ),
  };
  const git = (args: string[], input?: string) =>
    execFileSync("git", args, {
      cwd,
      env: variables,
      windowsHide: true,
      stdio: "pipe",
      input,
      maxBuffer: 2000000,
    });
  git(["read-tree", t.base]);
  git(["apply", "--cached", "--whitespace=error", "-"], patch);
  if (!t.work && pythonProject(t.project)) {
    // Compare tracked files in the reconstructed index, independent of worker output.
    const stats = git([
      "diff-index",
      "--cached",
      "--no-renames",
      "--numstat",
      t.base,
      "--",
    ]).toString();
    if (
      t.fixture &&
      stats
        .split("\n")
        .some((line) => /^[0-9]+\t[1-9][0-9]*\ttest_end_to_end\.py$/.test(line))
    ) {
      const diff = git([
        "diff",
        "--cached",
        "--no-ext-diff",
        "--no-color",
        "--unified=0",
        t.base,
        "--",
        "test_end_to_end.py",
      ]).toString();
      assertFixture(t.fixture, diff);
    }
    checkPythonChanges(stats, t.fixture);
  }
  const changes = git([
    "diff-index",
    "--cached",
    "--no-renames",
    "--raw",
    "--no-abbrev",
    t.base,
    "--",
  ])
    .toString()
    .trimEnd()
    .split("\n");
  const deletions: { path: string }[] = [];
  const additions: Candidate["additions"] = [];
  for (const line of changes) {
    const removed = /^:100644 000000 ([a-f0-9]{40}) 0{40} D\t(.+)$/.exec(line);
    if (removed) {
      const path = removed[2]!;
      if (!t.remove?.includes(path)) throw Error("Unapproved deletion");
      const original = git(["cat-file", "blob", removed[1]!]);
      if (
        original.length > 1048576 ||
        original.includes(0) ||
        !Buffer.from(original.toString()).equals(original)
      )
        throw Error("Expected removable UTF-8 source");
      deletions.push({ path });
      continue;
    }
    const m =
      /^:(100644|000000) 100644 [a-f0-9]{40} ([a-f0-9]{40}) ([AM])\t(.+)$/.exec(
        line,
      );
    const path = m?.[4];
    if (
      !path ||
      !m ||
      !t.paths.includes(path) ||
      t.remove?.includes(path) ||
      (m[3] === "A") !== creates(t, path)
    )
      throw Error("Unapproved publication path or mode");
    const bytes = git(["cat-file", "blob", m[2]!]);
    if (
      !bytes.length ||
      bytes.includes(0) ||
      !Buffer.from(bytes.toString()).equals(bytes)
    )
      throw Error("Expected UTF-8 source");
    additions.push({ path, contents: bytes.toString("base64") });
  }
  if (deletions.length !== (t.remove?.length ?? 0))
    throw Error("Incomplete deletion inventory");
  const paths = [...additions, ...deletions].map((a) => a.path);
  const read = (path: string) =>
    Buffer.from(additions.find((a) => a.path === path)!.contents, "base64");
  checkTestRename(t, paths, read, cwd);
  return { git, additions, deletions, paths, read };
}

// A conflict seed can be checked but must never produce a candidate tree.
export function checkPartialReplay(
  t: Task,
  patch: string,
  cwd: string,
  conflicts: string[],
) {
  const { paths, read } = reconstruct(t, patch, cwd);
  checkReplayMigrations(t, paths, read, cwd, conflicts);
  return paths.filter((path) => creates(t, path));
}

export function candidate(t: Task, patch: string, cwd = work(t.id)): Candidate {
  const { git, additions, deletions, paths, read } = reconstruct(t, patch, cwd);
  if (deletions.length && t.create?.some((p) => !paths.includes(p)))
    throw Error("Missing new file paired with deletion");
  checkMigrationExport(t, paths, read, cwd);
  return {
    tree: git(["write-tree"]).toString().trim(),
    additions,
    ...(deletions.length ? { deletions } : {}),
  };
}
export type Check = {
  output?: {
    title: string;
    summary: string;
    annotations_count: number;
    text: string | null;
  };
  name: string;
  status: string;
  conclusion: string | null;
  app: { id: number };
  head_sha: string;
  id: number;
};
export type Pull = {
  number: number;
  node_id?: string;
  updated_at?: string;
  user: { login: string; id?: number; type?: string };
  title: string;
  body: string;
  state: string;
  draft: boolean;
  merged: boolean;
  base: {
    repo: { full_name: string; id?: number; node_id?: string };
    ref: string;
    sha: string;
  };
  head: {
    repo: { full_name: string; id?: number; node_id?: string };
    ref: string;
    sha: string;
  };
  labels: unknown[];
  assignees: unknown[];
  comments: number;
  review_comments: number;
  mergeable: boolean | null;
  mergeable_state: string;
};
export type Target = {
  project: Task["project"];
  base: string;
  branch: string;
  pr: number | null;
  head: string | null;
  tree: string | null;
  root: string;
  initialBase?: string;
  issue?: number;
  reference?: number;
  recordedBase?: string;
  copy?: Publication;
  legacyOwner?: true;
  draft?: boolean;
  discussion?: (p: Pull, api: Endpoint) => void;
  headline?: string;
};
export function description(t: Target) {
  const { title, summary, verification } = publication(t.copy);
  return {
    title,
    body:
      summary +
      "\n\n## Verification\n\n" +
      verification +
      (t.issue
        ? "\n\nCloses #" + t.issue
        : t.reference
          ? "\n\nRelated to #" + t.reference
          : ""),
  };
}
// A changed base alone may be reconciled before submission. Every other
// ownership and scope check must still pass on the same response.
export class BaseChanged extends Error {
  readonly expected: string;
  readonly observed: string;
  constructor(expected: string, observed: string) {
    super("Target base changed. Verify ownership against current main");
    this.expected = expected;
    this.observed = observed;
  }
}
function assertBase(expected: string, observed: string) {
  if (observed === expected) return;
  if (!/^[a-f0-9]{40}$/.test(observed)) throw Error("Invalid target base");
  throw new BaseChanged(expected, observed);
}
export function assertPull(t: Target, p: Pull, expectedAuthor?: string) {
  const repo = spec(t.project).repository;
  const { title, body } = description(t);
  if (
    !t.head ||
    !t.pr ||
    p.number !== t.pr ||
    (t.legacyOwner
      ? p.user.login !== "richard-berg" ||
        p.user.id !== operator ||
        p.user.type !== "User"
      : p.user.login !== (expectedAuthor ?? author())) ||
    p.head.repo.full_name !== repo ||
    p.base.repo.full_name !== repo ||
    p.base.ref !== branch(t.project) ||
    p.head.ref !== t.branch ||
    p.head.sha !== t.head ||
    p.title !== title ||
    p.body.replaceAll("\r\n", "\n") !== body ||
    p.state !== "open" ||
    p.draft !== (t.draft ?? false) ||
    p.merged !== false ||
    p.labels.length ||
    p.assignees.length ||
    (!t.discussion && (p.comments !== 0 || p.review_comments !== 0))
  )
    throw Error("PR ownership, scope or discussion changed");
  assertBase(t.base, p.base.sha);
}

export type Result = {
  kind: "wait" | "merge" | "operator" | "repair";
  reason: string;
  signature?: string;
  advisory?: boolean;
};
// Raised only on a read before submitting a GitHub mutation.
export class MergeConflict extends Error {
  constructor() {
    super("Merge conflict");
  }
}

export function conflicting(p: Pull) {
  return p.mergeable === false || p.mergeable_state === "dirty";
}
export function assessCI(
  project: ProtectedProject,
  head: string,
  p: Pull,
  runs: Check[],
): Result {
  const stop = (reason: string): Result => ({ kind: "operator", reason });
  const wait: Result = { kind: "wait", reason: "Waiting for green checks" };
  if (!head || p.head.sha !== head || runs.some((r) => r.head_sha !== head))
    return stop("Unexpected check revision");
  if (conflicting(p)) return stop("Merge conflict");
  for (const name of checks[project]!) {
    const matching = runs.filter((r) => r.name === name);
    if (!matching.length) return wait;
    if (matching.length !== 1 || matching[0]?.app.id !== 15368)
      return stop("Ambiguous required check provider");
  }
  if (runs.some((r) => r.status !== "completed")) return wait;
  const { advisory, red } = ciExceptions(project, p, runs);
  if (red.length) {
    if (
      red.every(
        (r) =>
          r.app.id === 15368 &&
          r.conclusion === "failure" &&
          /^(test|typecheck|lint|format|test-shard \([a-z-]+\))$/.test(r.name),
      )
    )
      return {
        kind: "repair",
        reason: "GitHub Actions failed: " + red.map((r) => r.name).join(", "),
      };
    const signature = red
      .map((r) => JSON.stringify([r.name, r.app.id, r.conclusion]))
      .sort()
      .join(",");
    return {
      ...stop("Inspect CI checks " + signature.slice(0, 220)),
      signature: digest(signature),
    };
  }
  if (p.mergeable !== true || p.mergeable_state !== "clean") return wait;
  return advisory
    ? {
        kind: "merge",
        reason: "Image passed. Scheduled rescan absent on PR.",
        advisory: true,
      }
    : { kind: "merge", reason: "All checks green" };
}
export function guards(project: ProtectedProject, beforeMerge = false) {
  const report = githubReport(project)[0];
  if (report?.failures.length !== 0) throw Error("GitHub protection drift");
  if (beforeMerge && report.manual)
    throw Error("Classic protection requires approval");
}
export type Endpoint = {
  <T>(path: string, method?: string, body?: unknown): T;
  // Only the live GitHub transport needs to acquire credentials.
  prepareWrite?: () => void;
  // Only a provider that atomically compares the PR head may implement this.
  // The live GitHub transport deliberately exposes no such operation.
  redraftAtHead?: (
    node: string,
    expectedHead: string,
  ) => { isDraft: boolean; headRefOid: string };
};
export function github(
  project: Task["project"],
  active: () => boolean,
  issuesOnly = false,
): Endpoint {
  let writes: NodeJS.ProcessEnv | undefined;
  const prepareWrite = () => {
    if (!active()) throw Error("Delivery paused");
    writes ??= publisherEnvironment(project, issuesOnly);
    if (!active()) throw Error("Delivery paused");
  };
  const send = <T>(path: string, method = "GET", body?: unknown): T => {
    if (!active()) throw Error("Delivery paused");
    if (
      issuesOnly &&
      method !== "GET" &&
      (path !== "issues" || method !== "POST")
    )
      throw Error("Expected issue creation");
    if (method !== "GET") prepareWrite();
    if (!active()) throw Error("Delivery paused");
    const url =
      path === "graphql" || path === "user"
        ? path
        : "repos/" + spec(project).repository + "/" + path;
    try {
      return JSON.parse(
        execFileSync(
          "gh",
          [
            "api",
            "--hostname",
            "github.com",
            "--method",
            method,
            url,
            ...(body ? ["--input", "-"] : []),
          ],
          {
            cwd: root,
            env: method === "GET" ? env() : writes!,
            encoding: "utf8",
            input: body ? JSON.stringify(body) : undefined,
            stdio: "pipe",
            windowsHide: true,
            timeout: 30000,
            maxBuffer: 4000000,
          },
        ),
      );
    } catch (error) {
      if (path === "graphql" && method === "POST") {
        const refusal = enqueueRefusal(body, error);
        if (refusal) return refusal as T;
      }
      throw Error(
        "GitHub " + method + " failed; inspect remote state before retrying",
      );
    }
  };
  return Object.assign(send, { prepareWrite });
}
export function inspect(
  t: Target,
  api: Endpoint,
  previousBase?: string,
  expectedAuthor?: string,
) {
  const p = api<Pull>("pulls/" + t.pr);
  return inspectResponse(t, api, p, previousBase, expectedAuthor);
}

// GitHub can acknowledge the new commit before pulls/{number} shows it.
// Retry only that GET and only for the exact previous draft. Never retry a
// write. A different head, changed scope or persistent lag still stops work.
export function inspectPublished(
  t: Target,
  api: Endpoint,
  previousHead: string | null,
  wait = (ms: number) => {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  },
  expectedAuthor?: string,
) {
  let p = api<Pull>("pulls/" + t.pr);
  for (const ms of [500, 1000, 2000]) {
    if (
      !t.draft ||
      !previousHead ||
      previousHead === t.head ||
      p.head.sha !== previousHead
    )
      break;
    assertPull({ ...t, head: previousHead }, p, expectedAuthor);
    wait(ms);
    p = api<Pull>("pulls/" + t.pr);
  }
  return inspectResponse(t, api, p, undefined, expectedAuthor);
}

function inspectResponse(
  t: Target,
  api: Endpoint,
  p: Pull,
  previousBase?: string,
  expectedAuthor?: string,
) {
  // While preparing an update, GitHub can report the previous base SHA
  // on a main-targeting PR. Require an independent current main read.
  // Never accept this for a synchronized head or a merge.
  if (
    previousBase &&
    previousBase !== t.base &&
    (p.base.sha === previousBase ||
      (t.recordedBase && p.base.sha === t.recordedBase)) &&
    t.initialBase
  ) {
    if (
      api<{ sha: string }>("commits/" + encodeURIComponent(branch(t.project)))
        .sha !== t.base
    )
      throw Error("Main advanced during reconciliation");
    assertPull({ ...t, base: p.base.sha }, p, expectedAuthor);
  } else assertPull(t, p, expectedAuthor);
  const commit = api<{ tree: { sha: string } }>("git/commits/" + t.head);
  if (
    !t.tree ||
    commit.tree.sha !== t.tree ||
    (!t.discussion && api<unknown[]>("pulls/" + t.pr + "/reviews").length)
  )
    throw Error("Changed tree or external review");
  t.discussion?.(p, api);
  return p;
}
export function ci(t: Target, api: Endpoint, previousBase?: string): Result {
  const p = inspect(t, api, previousBase);
  if (conflicting(p)) return { kind: "operator", reason: "Merge conflict" };
  const page = api<{ total_count: number; check_runs: Check[] }>(
    "commits/" + t.head + "/check-runs?per_page=100",
  );
  if (page.total_count !== page.check_runs.length)
    throw Error("Incomplete CI results");
  const result = assessCI(t.project, t.head!, p, page.check_runs);
  if (result.kind === "repair") {
    // Only structured, bounded annotations for the failed checks, never raw logs.
    for (const run of page.check_runs
      .filter((r) => r.conclusion === "failure")
      .slice(0, 3)) {
      const notes = api<
        {
          path: string;
          start_line: number;
          annotation_level: string;
          message: string;
        }[]
      >("check-runs/" + run.id + "/annotations?per_page=10");
      const failures = notes
        .filter(
          (n) =>
            n.annotation_level === "failure" &&
            /^[\w./-]+\.(ts|py)$/.test(n.path),
        )
        .slice(0, 3);
      for (const n of failures)
        result.reason +=
          "\n" + n.path + ":" + n.start_line + " " + n.message.slice(0, 400);
    }
  }
  return result;
}
export function publish(
  t: Target,
  change: Candidate,
  api: Endpoint,
  acknowledged?: (head: string) => void,
  expectedAuthor?: string,
) {
  if (!/^conductor\/[a-f0-9]{24}$/.test(t.branch) || !!t.pr !== !!t.head)
    throw Error("Invalid branch binding");
  const { title, body } = description(t);
  let deletions = change.deletions ?? [];
  if (t.pr) {
    if (conflicting(inspectPublished(t, api, null, undefined, expectedAuthor)))
      throw new MergeConflict();
    const files = api<
      { filename: string; status?: string; previous_filename?: string }[]
    >("pulls/" + t.pr + "/files?per_page=100");
    const covered = new Set(
      [...change.additions, ...deletions].map((f) => f.path),
    );
    const absent = new Set<string>();
    if (!files.length || files.length >= 100)
      throw Error("Repair drops a previously published path");
    for (const f of files) {
      if (!covered.has(f.filename))
        throw Error("Repair drops a previously published path");
      if (f.status === "removed") absent.add(f.filename);
      if (f.status === "renamed") {
        if (!f.previous_filename || !covered.has(f.previous_filename))
          throw Error("Repair drops a previously published path");
        absent.add(f.previous_filename);
      }
    }
    // GitHub applies fileChanges to the current PR head, while the reviewed
    // candidate describes the complete change relative to its pinned base.
    deletions = deletions.filter((d) => !absent.has(d.path));
    if (!change.additions.length && !deletions.length)
      throw Error("No remaining publication change");
  } else {
    // Creation must succeed. Never adopt an existing ref or overwrite a third party.
    api("git/refs", "POST", { ref: "refs/heads/" + t.branch, sha: t.base });
  }
  const result = api<{
    data: {
      createCommitOnBranch: { commit: { oid: string; tree: { oid: string } } };
    };
  }>("graphql", "POST", {
    query:
      "mutation($input:CreateCommitOnBranchInput!){createCommitOnBranch(input:$input){commit{oid tree{oid}}}}",
    variables: {
      input: {
        branch: {
          repositoryNameWithOwner: spec(t.project).repository,
          branchName: t.branch,
        },
        expectedHeadOid: t.head ?? t.base,
        message: { headline: t.headline ?? title },
        fileChanges: {
          ...(change.additions.length ? { additions: change.additions } : {}),
          ...(deletions.length ? { deletions } : {}),
        },
      },
    },
  });
  const commit = result.data.createCommitOnBranch.commit;
  if (!/^[a-f0-9]{40}$/.test(commit.oid) || commit.tree.oid !== change.tree)
    throw Error("Published tree mismatch");
  // Persist the acknowledged commit before the PR write can lose its reply.
  acknowledged?.(commit.oid);
  const pr =
    t.pr ??
    api<Pull>("pulls", "POST", {
      head: t.branch,
      base: branch(t.project),
      draft: true,
      title,
      body,
    }).number;
  if (!Number.isSafeInteger(pr) || pr <= 0) throw Error("Missing PR number");
  return { pr, head: commit.oid, tree: change.tree };
}
export function merge(t: Target, api: Endpoint) {
  if (t.draft) throw Error("Draft cannot merge");
  const p = inspect(t, api);
  if (conflicting(p)) throw new MergeConflict();
  if (p.mergeable !== true || p.mergeable_state !== "clean")
    throw Error("PR mergeability changed");
  const tip = api<{ sha: string }>(
    "commits/" + encodeURIComponent(branch(t.project)),
  ).sha;
  assertBase(t.base, tip);
  const result = api<{ merged: boolean; sha: string }>(
    "pulls/" + t.pr + "/merge",
    "PUT",
    { merge_method: "squash", sha: t.head },
  );
  if (!result.merged || !result.sha) throw Error("Merge not confirmed");
  const commit = api<{ tree: { sha: string }; parents: { sha: string }[] }>(
    "git/commits/" + result.sha,
  );
  if (
    commit.tree.sha !== t.tree ||
    commit.parents.length !== 1 ||
    commit.parents[0]?.sha !== t.base
  )
    throw Error("Merged revision needs immediate operator inspection");
  return result.sha;
}
export function syncBranch(
  t: Target,
  api: Endpoint,
  previousBase?: string,
  expectedAuthor?: string,
) {
  if (conflicting(inspect(t, api, previousBase, expectedAuthor)))
    throw new MergeConflict();
  api("pulls/" + t.pr + "/update-branch", "PUT", { expected_head_sha: t.head });
}
export function confirmSync(
  t: Target,
  expectedTree: string,
  api: Endpoint,
  expectedAuthor?: string,
  observedBase?: () => string,
) {
  const p = api<Pull>("pulls/" + t.pr);
  if (p.head.sha === t.head) return;
  const commit = api<{ tree: { sha: string }; parents: { sha: string }[] }>(
    "git/commits/" + p.head.sha,
  );
  if (
    commit.tree.sha !== expectedTree ||
    commit.parents.length !== 2 ||
    commit.parents[0]?.sha !== t.head ||
    commit.parents[1]?.sha !== t.base
  )
    throw Error("Updated branch does not match verified integration");
  // The merge parents prove the reserved effect against t.base. The PR's
  // moving base ref is independently checked against the current trusted tip.
  // Callers without a trusted read retain the original strict base check.
  const base = observedBase ? observedBase() : t.base;
  inspect(
    { ...t, base, head: p.head.sha, tree: expectedTree },
    api,
    undefined,
    expectedAuthor,
  );
  return p.head.sha;
}
