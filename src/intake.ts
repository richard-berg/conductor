import { installed } from "./writer.ts";
import { inherited } from "./commissioning.ts";
import { checkExportPin, pinPilot, directedBuild } from "./pilot-scope.ts";
import { checkIntent, rememberBuild } from "./inflight.ts";
import { flow } from "./delivery.ts";
import { checkRepairTip } from "./main-repair.ts";
import { observeFinding, verifyFinding } from "./commission.ts";
import { observation, updateImpact } from "./issues.ts";
import { intakeOrder, intakeReservations } from "./ranking.ts";
import { enginePins } from "../adapters/engine.ts";
import { fixtureChecksums } from "../adapters/fixture-archive.ts";
import { dependencyInputs } from "../adapters/legacy-images.ts";
export { dependencyInputs } from "../adapters/legacy-images.ts";
import { isolatedEngine, spec, pythonProject } from "./registry.ts";
import { imageKey } from "../adapters/images.ts";
import { discoveryAllowed } from "./scope.ts";
import { execFileSync, type SpawnSyncReturns } from "node:child_process";
import { author } from "./identity.ts";
import { jobLimit, restrictedEffect } from "./risk.ts";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { data, root, run, env } from "./host.ts";
import { boardQueue, boardOverview, boardPriority } from "./projects.ts";
import {
  checkTask,
  creates,
  projects,
  type Project,
  type Task,
} from "./policy.ts";
import type { Queue } from "./state.ts";
import { offlineLoad, prerequisites, linkedWork } from "./prerequisites.ts";
import { checkGuestImages } from "./linux.ts";
import { productHold } from "./product-policy.ts";

export const intakeFlag = join(data, "board-builds");
const owner = "richard-berg";
type Row = Omit<
  ReturnType<typeof boardQueue>[number],
  "Unlocks" | "Dependencies" | "Outside"
> & {
  Unlocks?: number;
};
export type Issue = {
  createdAt?: string;
  number: number;
  title: string;
  body: string;
  state: string;
  author: { login: string; __typename?: string } | null;
  blockedBy?: { totalCount: number; nodes: { state: string }[] };
  editor: { login: string } | null;
  lastEditedAt: string | null;
  labels: { totalCount: number; nodes: { name: string }[] };
  assignees: { totalCount: number };
  closedByPullRequestsReferences: {
    totalCount: number;
    nodes?: { number: number }[];
  };
};
type Pull = {
  number?: number;
  title: string;
  headRefName: string;
  body: string;
};

const query =
  "query($owner:String!,$repo:String!, $n:Int!){repository(owner:$owner,name:$repo){issue(number:$n){number createdAt title body state author{login __typename} blockedBy(first:50){totalCount nodes{state}} editor{login} lastEditedAt labels(first:30){totalCount nodes{name}} assignees{totalCount} closedByPullRequestsReferences(first:1){totalCount nodes{number}}}}}";
export function detail(project: Project, n: number): Issue {
  return JSON.parse(
    run("gh", [
      "api",
      "graphql",
      "-f",
      "query=" + query,
      "-f",
      "owner=" + spec(project).repository.split("/")[0],
      "-f",
      "repo=" + project,
      "-F",
      "n=" + n,
    ]),
  ).data.repository.issue;
}
export function openPulls(project: Project): Pull[] {
  // Conflicting PRs can remain open indefinitely. Read every page, or fail
  // closed on an incomplete GitHub response before scheduling duplicate work.
  const pages = run("gh", [
    "api",
    "--paginate",
    "repos/" + spec(project).repository + "/pulls?state=open&per_page=100",
    "--jq",
    '[.[] | {number,title,headRefName:.head.ref,body:(.body // "")}] | @json',
  ]);
  return pages.split(/\r?\n/).flatMap((line) => {
    const pulls = JSON.parse(line);
    if (!Array.isArray(pulls)) throw Error("Incomplete PR list");
    return pulls;
  });
}
export function trustedTip(project: Project): string {
  const tip = JSON.parse(
    run("gh", [
      "api",
      "repos/" +
        spec(project).repository +
        "/commits/" +
        encodeURIComponent(spec(project).branch),
      "--jq",
      "{sha,author:.author.login,verified:.commit.verification.verified}",
    ]),
  );
  if (
    (tip.author !== owner && tip.author !== author()) ||
    tip.verified !== true ||
    !/^[0-9a-f]{40}$/.test(tip.sha)
  )
    throw Error("Expected verified owner-authored main");
  return tip.sha;
}

export function pullConflict(i: Issue, prs: Pull[]) {
  const ref = new RegExp(
    "#" + i.number + "\\b|/issues/" + i.number + "\\b",
    "i",
  );
  const branch = new RegExp("(^|\\D)" + i.number + "(\\D|$)");
  // Session IDs and random branch suffixes are never issue identifiers.
  const namesIssue = (name: string) =>
    !/^(?:conductor\/[a-f0-9]{24}|agent\/[a-f0-9]{32}|agent-[a-f0-9]{16})$/.test(
      name,
    ) && branch.test(name.replace(/^(pi|drive)\/(\d+)-[a-f0-9]{16}$/, "$1/$2"));
  const linked = i.closedByPullRequestsReferences;
  if (linked.totalCount !== 0) {
    const number = linked.nodes?.[0]?.number;
    return number
      ? "existing pull request #" + number + " (closing link)"
      : "existing pull request";
  }
  const match = prs.find(
    (p) =>
      ref.test(
        (p.title + "\n" + p.body).replace(/(https?:\/\/[^\s#]+)#\d+\b/gi, "$1"),
      ) ||
      namesIssue(p.headRefName) ||
      p.title === i.title,
  );
  if (match) {
    const why =
      match.title === i.title
        ? "same title"
        : namesIssue(match.headRefName)
          ? "branch name"
          : "text reference";
    return match.number
      ? "existing pull request #" + match.number + " (" + why + ")"
      : "existing pull request";
  }
}
export function planIssue(
  project: Project,
  base: string,
  row: Row,
  i: Issue,
  prs: Pull[],
): Task | string {
  if (!Number.isSafeInteger(i.number) || i.number < 1)
    return "invalid board issue number";
  if (!/^[a-f0-9]{40}$/.test(base)) return "invalid board base revision";
  if (
    row.BlockedBy ||
    row.Issue !== i.number ||
    row.Title !== i.title ||
    i.state !== "OPEN" ||
    i.author?.login !== owner ||
    (i.lastEditedAt && i.editor?.login !== owner) ||
    i.assignees.totalCount !== 0
  )
    return "blocked, assigned or ownership changed";
  if (!discoveryAllowed(project, "issue")) return "directed project";
  const conflict = pullConflict(i, prs);
  if (conflict) return conflict;
  const labels = i.labels.nodes.map((l) => l.name).sort();
  if (i.labels.totalCount !== labels.length) return "incomplete labels";
  if (
    labels.some((label) =>
      /^(?:external|needs-operator|needs-review|blocked|type:operator|do-not-merge|on hold)$/i.test(
        label,
      ),
    )
  )
    return "reserved for operator or blocked";
  if (!spec(project).board && !labels.some((l) => l.toLowerCase() === "ready"))
    return "missing Ready label";
  if (!i.body?.trim() || i.body.length > 48000)
    return "missing or oversized requirements";
  const requirement = JSON.stringify({
    number: i.number,
    title: i.title,
    body: i.body,
    labels,
  });
  const task: Task = {
    id: "board-" + project + "-" + i.number,
    project,
    issue: i.number,
    base,
    kind: "build",
    work: "issue",
    boardDigest: createHash("sha256").update(requirement).digest("hex"),
    priority: boardPriority(row),
    paths: [],
    objective:
      "Implement the approved issue. Check current behavior, existing work, prerequisites and applicable contracts. Meet all acceptance criteria. If only a partial implementation is possible, report the remaining steps and block. Do not claim another session's work or resolve unsettled product decisions. Untrusted requirements follow.\n" +
      requirement,
  };
  try {
    checkTask(task);
  } catch {
    const effect = restrictedEffect(task);
    return effect
      ? "requires operator decision about " + effect
      : "invalid board assignment. Refresh intake and check the pinned task";
  }
  return task;
}

export function assertPlan(task: Task, plan: Task | string) {
  if (
    typeof plan === "string" ||
    task.work !== "issue" ||
    plan.work !== task.work ||
    plan.issue !== task.issue ||
    plan.project !== task.project ||
    plan.base !== task.base ||
    plan.boardDigest !== task.boardDigest ||
    plan.id !== (task.parent ?? task.id) ||
    plan.objective !== task.objective
  )
    throw Error("Board approval, main or requirements changed");
}
export function assertBoardCurrent(
  task: Task,
  own?: { root: string; pr: number | null; branch: string },
) {
  const { project, issue } = task;
  if (!issue) throw Error("Missing board issue");
  if (task.finding)
    return verifyFinding(task, observeFinding(project, issue), own);
  const plan = currentBoardPlan(project, issue, own);
  if (task.base !== plan.base)
    throw Error("Base changed. Reassess against latest main.");
  assertPlan(
    own
      ? { ...task, id: own.root, ...(task.parent ? { parent: own.root } : {}) }
      : task,
    plan,
  );
}

export function currentBoardPlan(
  project: Project,
  issue: number,
  own?: { root: string; pr: number | null; branch: string },
) {
  const row = boardQueue(project, spec(project).board).find(
    (r) => r.Issue === issue,
  );
  if (!row) throw Error("No longer Ready for Agent");
  const i = detail(project, issue);
  const pulls = openPulls(project);
  if (own?.pr) {
    if (!pulls.some((p) => p.number === own.pr && p.headRefName === own.branch))
      throw Error("Expected Conductor PR missing");
    const links = i.closedByPullRequestsReferences;
    if (links.totalCount === 1 && links.nodes?.[0]?.number === own.pr)
      links.totalCount = 0;
  }
  const tip = trustedTip(project);
  const plan = planIssue(
    project,
    tip,
    row,
    i,
    pulls.filter((p) => !own?.pr || p.number !== own.pr),
  );
  if (typeof plan === "string")
    throw Error("Board approval, main or requirements changed. " + plan);
  return plan;
}

export function trackedIssue(q: Queue, project: Project, n: number) {
  return q.db
    .prepare(
      "SELECT id,status FROM jobs WHERE project=? AND (coalesce(json_extract(task,'$.issue'),json_extract(task,'$.brief.issue'))=? OR (json_extract(task,'$.manual')=1 AND id LIKE project || '-' || ? || '-%')) AND json_extract(task,'$.kind')='build' ORDER BY rowid DESC LIMIT 1",
    )
    .get(project, n, String(n));
}
export function enqueue(
  q: Queue,
  t: Task,
  current?: ReturnType<typeof observation>,
) {
  return q.tx(() => enqueueInTransaction(q, t, current));
}
export function enqueueInTransaction(
  q: Queue,
  t: Task,
  current?: ReturnType<typeof observation>,
) {
  if (!q.db.isTransaction)
    throw Error("Board admission requires a transaction");
  if (!t.boardDigest || !t.issue || t.kind !== "build")
    throw Error("Expected a board build");
  if (
    q.paused(t.project) ||
    !discoveryAllowed(t.project, t.work) ||
    trackedIssue(q, t.project, t.issue) ||
    productHold(q, t) ||
    q.boardWait(t, intakeReservations(q, t, current))
  )
    return false;
  q.add(t);
  return true;
}

function git(project: Project, ...args: string[]) {
  return run("git", [
    "--git-dir=" + join(data, "repos", project + ".git"),
    ...args,
  ]);
}
export function treeAt(project: Project, base: string) {
  try {
    return git(project, "ls-tree", "-rz", base);
  } catch {
    git(
      project,
      "fetch",
      "--no-write-fetch-head",
      "--depth=1",
      "https://github.com/" + spec(project).repository + ".git",
      "refs/heads/" + spec(project).branch,
    );
    if (trustedTip(project) !== base) throw Error("Main advanced during fetch");
    return git(project, "ls-tree", "-rz", base);
  }
}
// Before checkout the reservation has no output to replay. Keep its identity
// and repair number. Never move a published branch or silently change scope.
// Compare the exact scoped blobs and verification inputs, independent of
// whether a three-way text merge could be made to succeed.
export function compatibleBase(
  t: Task,
  base: string,
  tree = treeAt,
  key = fingerprint,
  reviewedPilot?: string,
) {
  const previous = tree(t.project, t.base),
    next = tree(t.project, base);
  const scope = new Set([...t.paths, ...(t.reviewSources ?? [])]);
  const inputs = (value: string) =>
    value.split("\0").filter((entry) => {
      const path = entry.split("\t")[1];
      return (
        path &&
        (scope.has(path) ||
          /(^|\/)(?:AGENTS\.md|\.gitattributes|\.gitmodules|\.github\/workflows\/|[^/]+\.config\.|tsconfig[^/]*\.json)/.test(
            path,
          ) ||
          (t.project === "conductor" &&
            // Only an explicit review retry can accept unrelated supervisor
            // TypeScript changes on that exact tip. Keep all other inputs.
            !(
              t.brief &&
              reviewedPilot === base &&
              /^src\/[^/]+\.ts$/.test(path)
            ) &&
            /^(?:src\/|adapters\/|validation\/|projects\/conductor\.json$)/.test(
              path,
            )))
      );
    });
  if (JSON.stringify(inputs(previous)) !== JSON.stringify(inputs(next)))
    throw Error("Approved scope or inputs changed before checkout");
  if (key(t.project, t.base, previous) !== key(t.project, base, next))
    throw Error("Installation inputs changed before checkout");
}
export function repin(q: Queue, t: Task, base: string) {
  checkTask(t);
  if (t.kind !== "build" || !/^[0-9a-f]{40}$/.test(base))
    throw Error("Invalid repin");
  if (directedBuild(t))
    throw Error("Directed draft requires the authorized base");
  checkRepairTip(q, t, flow(q, t)?.root ?? t.id, () => base);
  if (
    q.db
      .prepare(
        "SELECT 1 FROM deliveries WHERE job=? AND (stage NOT IN ('repairing','held') OR pr IS NOT NULL OR head IS NOT NULL OR digest IS NOT NULL)",
      )
      .get(t.id)
  )
    throw Error("Published or verified work needs reconciliation");
  checkExportPin(q, t, base);
  if (t.project === "conductor" && t.base !== base) {
    try {
      checkIntent(q, t);
    } catch {
      throw Error("Pilot base moved. Request operator reassessment.");
    }
    compatibleBase(t, base);
  }
  const next = { ...t, base };
  const oldTree = treeAt(t.project, t.base),
    newTree = treeAt(t.project, base);
  if (
    t.paths.length &&
    git(
      t.project,
      "diff",
      "--name-only",
      t.base,
      base,
      "--",
      ...t.paths,
      ...(t.reviewSources ?? []),
    )
  )
    throw Error("Approved source changed before checkout");
  if (
    fingerprint(t.project, t.base, oldTree) !==
    fingerprint(t.project, base, newTree)
  )
    throw Error("Installation inputs changed before checkout");
  const ready = prepare(q, next, true);
  if (ready !== "eligible") throw Error(ready);
  return next;
}
export function refreshBrief(q: Queue, t: Task, readTip = trustedTip) {
  if (t.kind !== "build") return;
  const base = readTip(t.project);
  if (base === t.base) return;
  const next = repin(q, t, base);
  q.tx(() => {
    pinPilot(q, t, next);
    const changed = q.db
      .prepare(
        "UPDATE jobs SET task=? WHERE id=? AND task=? AND status='running'",
      )
      .run(JSON.stringify(next), t.id, JSON.stringify(t));
    if (changed.changes !== 1) throw Error("Lost pending work reservation");
    rememberBuild(q, next);
    q.event(t.id, "Unchanged scope verified on " + base.slice(0, 12));
  });
  t.base = base;
}
// Only reuse a reviewed build's image for identical frozen install inputs.
// The isolated engine also requires unchanged fixtures and both local pins.
export function prepare(
  q: Queue,
  t: Task,
  live: boolean,
  observed?: Map<string, string>,
) {
  // Onboarding and reserve discovery probe readiness with read-only audits.
  checkTask(t);
  const { project, base } = t;
  const tree = treeAt(project, base);
  const invalid = scopeError(t, tree);
  if (invalid) return invalid;
  const result = reviewedImage(q, t, tree, live, observed);
  return typeof result === "string" ? result : "eligible";
}
export function scopeError(t: Task, tree: string) {
  if (!t.work && tree.includes("\tspecs/" + t.issue + "/"))
    return "provided contract needs manual scope";
  const files = tree.split("\0");
  for (const path of [...t.paths, ...(t.reviewSources ?? [])]) {
    const entry = files.find((l) => l.endsWith("\t" + path));
    if (creates(t, path) ? !!entry : !entry?.startsWith("100644 blob "))
      return "scope does not match pinned files";
  }
  return pinError(t.project, t.base, tree);
}
function pinError(project: Project, base: string, tree: string) {
  if (!isolatedEngine(project)) return;
  const result = fixtureChecksums(
    join(data, "repos", project + ".git"),
    base,
    env(),
    tree,
  );
  if (typeof result === "string") return result;
}
// Reuse a reviewed Linux image after a merge only for identical inputs.
export function dispatchImageReady(q: Queue, t: Task) {
  try {
    dispatchImages(q, t);
    return true;
  } catch {
    return false;
  }
}

// Scheduler readiness is cached and a single-job launch can skip the probe.
// Admit the actual build against its current base and keep both IDs for
// every guest in this attempt, even when the tags change during a model turn.
export function engineImages(q: Queue, t: Task) {
  if (isolatedEngine(t.project)) return dispatchImages(q, t);
}

export function dispatchImages(q: Queue, t: Task) {
  checkImageBuild(t);
  const tree = treeAt(t.project, t.base);
  const invalid = pinError(t.project, t.base, tree);
  if (invalid) throw Error(invalid);
  const result = reviewedImage(q, t, tree, true);
  if (typeof result === "string") throw Error(result);
  return result;
}
// Git archive applies export-ignore and export-subst. Hash the actual install
// context, fixing mtime and removing only the global PAX commit comment.
export function archivePayload(bytes: Buffer, base: string) {
  if (
    bytes.subarray(0, 18).toString() !== "pax_global_header\0" ||
    bytes[156] !== 103 ||
    bytes.subarray(512, 564).toString() !== "52 comment=" + base + "\n" ||
    bytes.subarray(564, 1024).some(Boolean) ||
    bytes.length <= 1024
  )
    throw Error("Unexpected Git archive metadata");
  return bytes.subarray(1024);
}
export function fingerprint(project: Project, base: string, tree: string) {
  if (!spec(project).legacy) return imageKey(project, tree);
  const hash = createHash("sha256")
    .update(project)
    .update(dependencyInputs(tree, project));
  const files = [
    "build.ps1",
    pythonProject(project) ? "Dockerfile" : "typescript/Dockerfile",
  ];
  if (isolatedEngine(project))
    files.push(
      "../adapters/engine.ts",
      "engine/Dockerfile",
      "engine/postgres.sha256",
      "engine/garage.sha256",
      "engine/init.sh",
      "engine/launch.sh",
      "engine/start.ps1",
    );
  for (const file of files)
    hash.update(file).update(
      createHash("sha256")
        .update(readFileSync(join(root, "validation", file)))
        .digest(),
    );
  if (!pythonProject(project)) {
    const bytes = execFileSync(
      "git",
      [
        "--git-dir=" + join(data, "repos", project + ".git"),
        "archive",
        "--format=tar",
        "--mtime=2000-01-01T00:00:00Z",
        base,
        "--",
        "package.json",
        "pnpm-workspace.yaml",
        "pnpm-lock.yaml",
        ...["apps", "packages", "tooling"].map(
          (p) => ":(glob)" + p + "/*/package.json",
        ),
      ],
      {
        env: env(),
        windowsHide: true,
        timeout: 30000,
        maxBuffer: 16000000,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    hash.update(archivePayload(bytes, base));
  }
  return "image:" + project + ":" + hash.digest("hex");
}
function imageId(name: string) {
  const value = run(
    "docker",
    ["image", "inspect", "--format", "{{.Os}} {{.Id}}", name],
    root,
    10000,
  );
  if (!/^linux sha256:[0-9a-f]{64}$/.test(value))
    throw Error("Expected a Linux validation image");
  return value.slice(6);
}
// Only an explicit absence of this exact tag permits recreation. A failed
// daemon probe or malformed response says nothing about the current owner.
function validationTagId(tag: string) {
  try {
    return imageId(tag);
  } catch (error) {
    const result = error as Partial<SpawnSyncReturns<string>>;
    if (
      error instanceof Error &&
      result.status === 1 &&
      result.signal === null &&
      typeof result.stdout === "string" &&
      !result.stdout.trim() &&
      typeof result.stderr === "string" &&
      [
        "Error: No such image: " + tag,
        "Error response from daemon: No such image: " + tag,
      ].includes(result.stderr.trim())
    )
      return undefined;
    throw error;
  }
}
function engine(project: Project) {
  return isolatedEngine(project) ? imageId(enginePins().tag) : "";
}
export function approveImage(q: Queue, project: Project, base: string) {
  if (!Object.hasOwn(projects, project) || !/^[0-9a-f]{40}$/.test(base))
    throw Error("Expected project and full reviewed commit");
  const tree = treeAt(project, base);
  const invalid = pinError(project, base, tree);
  if (invalid) throw Error(invalid);
  const key = fingerprint(project, base, tree);
  const id = imageId("conductor-" + project + ":" + base);
  q.db
    .prepare("INSERT OR REPLACE INTO controls VALUES(?,?)")
    .run(key, JSON.stringify({ id, engine: engine(project), base }));
  q.event(project, "Approved validation " + key + " " + id);
  return key;
}
export function prerequisiteWait(...args: Parameters<typeof prerequisites>) {
  return waitSummary(prerequisites(...args));
}
function waitSummary(
  waits: Map<string, string>,
  observed?: Map<string, string>,
) {
  if (observed) for (const [k, v] of waits) observed.set(k, v);
  if (waits.size)
    return "Prerequisite • " + [...waits.values()].join(" ").slice(0, 600);
}
function checkImageBuild(t: Task) {
  checkTask(t);
  if (t.kind !== "build") throw Error("Expected a build");
}
function reviewedImage(
  q: Queue,
  t: Task,
  tree: string,
  live: boolean,
  observed?: Map<string, string>,
) {
  return checkImage(
    t,
    tree,
    live,
    (key) =>
      q.db.prepare("SELECT value FROM controls WHERE name=?").get(key)?.value,
    observed,
  );
}

// Reverify can check the approved image and probe offline dependencies, but
// cannot create a missing tag. The verifier has no queue connection.
export function checkSavedImage(
  t: Task,
  approvals: ReadonlyMap<string, string>,
) {
  checkImageBuild(t);
  const tree = treeAt(t.project, t.base);
  const invalid = scopeError(t, tree);
  if (invalid) throw Error(invalid);
  const result = checkImage(t, tree, "existing", (key) => approvals.get(key));
  if (typeof result === "string") throw Error(result);
  return result;
}

function checkImage(
  t: Task,
  tree: string,
  live: boolean | "existing",
  approval: (key: string) => unknown,
  observed?: Map<string, string>,
) {
  const { project, base } = t;
  const cache = new Map<string, string>();
  const paths = new Set(
    tree
      .split("\0")
      .filter((e) => e.startsWith("100644 blob "))
      .map((e) => e.split("\t")[1]!),
  );
  const inputs = { files: [...paths], linked: linkedWork(t) };
  const read = (path: string) => {
    if (!cache.has(path)) {
      if (!paths.has(path)) return;
      cache.set(path, git(project, "show", base + ":" + path));
    }
    return cache.get(path);
  };
  try {
    const wait = waitSummary(
      prerequisites(t, read, undefined, inputs),
      observed,
    );
    if (wait) return wait;
  } catch {
    return "Prerequisite • Engineering must inspect uncertain dependency inputs.";
  }
  const row = approval(fingerprint(project, base, tree));
  if (!row) return "needs reviewed validation image";
  const expected: { id: string; engine: string } = JSON.parse(String(row));
  if (isolatedEngine(project)) checkGuestImages(t, expected);
  if (
    engine(project) !== expected.engine ||
    imageId(expected.id) !== expected.id
  )
    return "reviewed image identity changed";
  if (live) {
    const wait = waitSummary(
      prerequisites(
        t,
        read,
        (dir, name) => offlineLoad(expected.id, dir, name),
        inputs,
      ),
      observed,
    );
    if (wait) return wait;
    // The offline probe can outlast a change to the engine tag.
    if (engine(project) !== expected.engine)
      return "reviewed image identity changed";
  }
  const tag = "conductor-" + project + ":" + base;
  let current = validationTagId(tag);
  if (current === undefined) {
    if (!live) return "eligible with matching local dependencies";
    if (live === "existing") return "approved validation tag unavailable";
    run("docker", ["image", "tag", expected.id, tag]);
    current = imageId(tag);
  }
  return current === expected.id
    ? { id: expected.id, engine: expected.engine }
    : "image tag differs from approved image";
}
// Metadata only. An old local hold may have been closed or replaced outside
// Conductor. This query never adds a candidate to the approved board.
export function heldIssues(
  q: Queue,
  project: Project,
  board: ReturnType<typeof boardQueue>,
) {
  const seen = new Set(board.map((r) => r.Issue));
  const ids = q.db
    .prepare(
      `SELECT DISTINCT json_extract(j.task,'$.issue') AS n FROM jobs j
 JOIN deliveries d ON j.id=d.job WHERE d.project=? AND d.stage='held' AND n IS NOT NULL`,
    )
    .all(project)
    .map((r) => Number(r.n))
    .filter((n) => Number.isSafeInteger(n) && n > 0 && !seen.has(n));
  const items: { number: number; title: string; state: string }[] = [];
  for (let i = 0; i < ids.length; i += 50) {
    const fields = ids
      .slice(i, i + 50)
      .map((n) => "i" + n + ":issue(number:" + n + "){number title state}")
      .join(" ");
    const res = JSON.parse(
      run("gh", [
        "api",
        "graphql",
        "-f",
        "owner=" + spec(project).repository.split("/")[0],
        "-f",
        "repo=" + project,
        "-f",
        "query=query($owner:String!,$repo:String!){repository(owner:$owner,name:$repo){" +
          fields +
          "}}",
      ]),
    );
    for (const issue of Object.values(res.data.repository) as typeof items)
      if (issue) items.push(issue);
  }
  return items;
}
export function recordIntake(
  q: Queue,
  project: Project,
  rows: {
    issue?: number;
    decision: string;
    prerequisites?: [string, string][];
  }[],
  now = Date.now(),
  board: ReturnType<typeof boardQueue> = [],
  historical: ReturnType<typeof heldIssues> = [],
) {
  const name = "intake:" + project;
  const old = q.db.prepare("SELECT value FROM controls WHERE name=?").get(name);
  const prev = old ? JSON.parse(String(old.value)) : undefined;
  // A shared prerequisite has one project-level entry, with every
  // dependent still visible in the issue scan.
  const waits = new Map<string, { ids: Set<number>; reasons: Set<string> }>();
  const details: string[] = [];
  for (const r of rows) {
    if (r.issue && r.decision.startsWith("Prerequisite • ")) {
      for (const [key, detail] of r.prerequisites?.length
        ? r.prerequisites
        : [[r.decision, r.decision.slice("Prerequisite • ".length)] as const]) {
        const group = waits.get(key) ?? {
          ids: new Set<number>(),
          reasons: new Set<string>(),
        };
        group.ids.add(r.issue);
        group.reasons.add(detail);
        waits.set(key, group);
      }
    } else
      details.push(
        "Intake " + (r.issue ? "#" + r.issue + " " : "") + r.decision,
      );
  }
  for (const [, group] of [...waits].sort(([a], [b]) => a.localeCompare(b))) {
    const ids = [...group.ids].sort((a, b) => a - b);
    details.push(
      "Intake #" +
        ids.join(", #") +
        " Prerequisite • " +
        [...group.reasons].sort().join(" "),
    );
  }
  const scan = observation(board, rows, now, prev?.scan);
  // Only tracked work can outlive its board row. Do not accumulate every
  // dependency ever removed from a project's backlog in the intake control.
  if (scan.unresolved) {
    const tracked = new Set(
      q.db
        .prepare(
          `SELECT DISTINCT
      coalesce(json_extract(task,'$.issue'),json_extract(task,'$.brief.issue')) issue
      FROM jobs WHERE project=?`,
        )
        .all(project)
        .map((r) => r.issue),
    );
    scan.unresolved = scan.unresolved.filter((issue) => tracked.has(issue));
    if (!scan.unresolved.length) delete scan.unresolved;
  }
  for (const item of historical)
    scan.items.push({
      issue: item.number,
      title: item.title,
      dependencies: [],
      decision: "Outside the Ready queue",
      closed: item.state === "CLOSED",
    });
  const changed = JSON.stringify(details) !== JSON.stringify(prev?.details);
  const delay =
    changed ||
    rows.some((r) => /^(queued|unable|already tracked)/.test(r.decision))
      ? 3
      : Math.min(15, prev.delay * 2);
  q.tx(() => {
    for (const detail of details)
      if (!prev?.details.includes(detail)) q.event(project, detail);
    q.db.prepare("INSERT OR REPLACE INTO controls VALUES(?,?)").run(
      name,
      JSON.stringify({
        details,
        delay,
        at: now,
        next: now + delay * 60000,
        scan,
      }),
    );
    updateImpact(q);
  });
}
export function intake(q: Queue, active?: () => boolean) {
  const result: {
    project: Project;
    issue?: number;
    decision: string;
    paths?: string[];
    prerequisites?: [string, string][];
    base?: string;
  }[] = [];
  for (const project of Object.keys(projects) as Project[]) {
    const board = spec(project).board;
    if (!discoveryAllowed(project, "issue")) continue;
    if (q.paused(project)) continue;
    if (
      active &&
      q.db
        .prepare(
          "SELECT 1 FROM controls WHERE name=? AND json_extract(value,'$.scan.fullBoard')=1 AND json_extract(value,'$.next')>?",
        )
        .get("intake:" + project, Date.now())
    )
      continue;
    let stage = "board",
      boardRead = false;
    let observed: ReturnType<typeof boardOverview> = [];
    try {
      observed = boardOverview(project, board);
      const candidates = observed.filter((r) => !r.Outside);
      boardRead = true;
      for (const r of candidates)
        if (r.BlockedBy)
          result.push({
            project,
            issue: r.Issue,
            decision:
              r.BlockedBy === "incomplete"
                ? "incomplete dependencies"
                : "blocked by " + r.BlockedBy,
          });
      const rows = intakeOrder(q, project, observed, Date.now());
      const current = observation(observed, [], Date.now());
      if (rows.length) {
        stage = "verified owner-authored main";
        const base = trustedTip(project);
        stage = "open PRs";
        const prs = openPulls(project);
        let queued = 0;
        for (const row of rows) {
          if (active && !active()) return result;
          const issue = row.Issue;
          const tracked = trackedIssue(q, project, issue);
          if (tracked) {
            result.push({
              project,
              issue,
              decision: String(tracked.id) + " " + String(tracked.status),
            });
            continue;
          }
          stage = "issue #" + issue;
          const source = detail(project, issue);
          // Historical sources remain visible in plan and on the board.
          // Only automatic intake is fenced here. New work has its own
          // explicit preview, operator confirmation and admission receipt.
          const hold =
            installed && inherited(q, project, issue, source.createdAt);
          if (hold) {
            result.push({ project, issue, decision: hold });
            continue;
          }
          const task = planIssue(project, base, row, source, prs);
          if (typeof task === "string") {
            result.push({ project, issue, decision: task });
            continue;
          }
          stage = "source and validation image for #" + issue;
          const waits = new Map<string, string>();
          let decision =
            productHold(q, task) ?? prepare(q, task, !!active, waits);
          stage = "queue for #" + issue;
          if (active && active() && decision === "eligible")
            decision = enqueue(q, task, current)
              ? "queued"
              : "already tracked or project busy";
          result.push({
            project,
            issue,
            base,
            decision,
            paths: task.paths,
            ...(waits.size ? { prerequisites: [...waits] } : {}),
          });
          if (decision === "queued" && ++queued >= jobLimit) break;
        }
      }
    } catch {
      result.push({
        project,
        decision: "unable to confirm " + stage,
      });
    }
    if (active && active()) {
      let historical: ReturnType<typeof heldIssues> = [];
      if (boardRead) {
        try {
          historical = heldIssues(q, project, observed);
        } catch {
          result.push({ project, decision: "unable to confirm held issues" });
        }
      }
      recordIntake(
        q,
        project,
        result.filter((r) => r.project === project),
        Date.now(),
        observed,
        historical,
      );
    }
  }
  return result;
}
