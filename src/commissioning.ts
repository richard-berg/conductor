import { createHash } from "node:crypto";
import { projectNames, spec } from "./registry.ts";
import { accountFor, identities } from "./repository-identity.ts";
import { configuredRoute } from "./native-queue.ts";
import type { Queue } from "./state.ts";

type Field = "issues" | "pullRequests" | "entries";
type Node = {
  number: number;
  updatedAt: string;
  createdAt: string;
  headRefOid?: string;
  baseRefName?: string;
  isDraft?: boolean;
};
type Page<T> = {
  nodes: T[];
  totalCount: number;
  pageInfo: { hasNextPage: boolean; endCursor: string | null };
};
type Read = (args: string[]) => string;
type Row = { Issue: number; Outside: string; BlockedBy: string };
const sha = /^[a-f0-9]{40}$/;
const digest = (data: unknown) =>
  createHash("sha256").update(JSON.stringify(data)).digest("hex");
const positive = (x: number) => Number.isSafeInteger(x) && x > 0;
const instant = (x: unknown): x is string =>
  typeof x === "string" &&
  /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(x) &&
  Number.isFinite(Date.parse(x)) &&
  new Date(x).toISOString().replace(".000Z", "Z") === x;

export function collectPages<T>(pages: Page<T>[]) {
  const total = pages[0]?.totalCount;
  const cursors = new Set<string>();
  if (!Number.isSafeInteger(total) || total! < 0)
    throw Error("Missing page count");
  const rows = pages.flatMap((p, i) => {
    const more = i + 1 < pages.length;
    const cursor = p.pageInfo?.endCursor;
    if (
      p.totalCount !== total ||
      !Array.isArray(p.nodes) ||
      p.pageInfo?.hasNextPage !== more ||
      (more && (!cursor || cursors.has(cursor) || !p.nodes.length))
    )
      throw Error("Incomplete or changed GitHub pages");
    if (cursor) cursors.add(cursor);
    return p.nodes;
  });
  if (rows.length !== total) throw Error("Incomplete GitHub inventory");
  return rows;
}

export function inventoryProject(
  project: string,
  read: Read,
  board: (project: string, number: number) => Row[],
) {
  const p = spec(project),
    [repositoryId, workflowId] = identities[project]!;
  const [owner, repo] = p.repository.split("/");
  const route = configuredRoute(project)?.mode ?? "directed";
  const rest = (path: string) =>
    JSON.parse(read(["api", "repos/" + p.repository + path]));
  const metadata = () => {
    const info = rest("");
    const tip = rest("/commits/" + p.branch);
    const workflow = rest("/actions/workflows/" + workflowId);
    if (
      info.id !== repositoryId ||
      info.full_name !== p.repository ||
      info.owner.id !== accountFor(project, p.repository)?.id ||
      info.default_branch !== p.branch ||
      info.archived !== false ||
      info.disabled !== false ||
      workflow.id !== workflowId ||
      workflow.state !== "active" ||
      !sha.test(tip.sha) ||
      tip.commit.verification.verified !== true
    )
      throw Error("Unverified target for " + project);
    return tip.sha as string;
  };
  const tip = metadata();
  const rules = rest("/rules/branches/" + p.branch);
  if (
    !Array.isArray(rules) ||
    rules.some((r) => !r.type || !positive(r.ruleset_id)) ||
    rules.some((r) => r.type === "merge_queue") !== (route === "native")
  )
    throw Error("Check target protections for " + project);
  function connection<T>(field: Field, fields: string) {
    const queue = field === "entries";
    const query =
      "query($owner:String!,$repo:String!,$endCursor:String){repository(owner:$owner,name:$repo){databaseId nameWithOwner " +
      (queue ? 'mergeQueue(branch:"main"){' : "") +
      field +
      "(first:100,after:$endCursor" +
      (queue ? "" : ",states:OPEN") +
      "){totalCount pageInfo{hasNextPage endCursor} nodes{" +
      fields +
      "}}" +
      (queue ? "}" : "") +
      "}}";
    const pages = read([
      "api",
      "graphql",
      "--paginate",
      "--jq",
      "@json",
      "-f",
      "owner=" + owner,
      "-f",
      "repo=" + repo,
      "-f",
      "query=" + query,
    ])
      .trim()
      .split(/\r?\n/)
      .map((line) => {
        const page = JSON.parse(line);
        const r = page.data?.repository;
        if (
          page.errors ||
          r?.databaseId !== repositoryId ||
          r?.nameWithOwner !== p.repository
        )
          throw Error("Unexpected inventory identity");
        return (queue ? r.mergeQueue : r)[field] as Page<T>;
      });
    return collectPages(pages);
  }
  const issues = connection<Node>("issues", "number updatedAt createdAt");
  const pulls = connection<Node>(
    "pullRequests",
    "number updatedAt createdAt headRefOid baseRefName isDraft",
  );
  const all = [...issues, ...pulls];
  if (
    new Set(all.map((i) => i.number)).size !== all.length ||
    all.some(
      (i) =>
        !positive(i.number) || !instant(i.updatedAt) || !instant(i.createdAt),
    ) ||
    pulls.some(
      (pr) =>
        !sha.test(pr.headRefOid ?? "") ||
        !pr.baseRefName ||
        typeof pr.isDraft !== "boolean",
    )
  )
    throw Error("Duplicate or incomplete source");
  const entries =
    route !== "native"
      ? []
      : connection<{
          state: string;
          pullRequest: { number: number; headRefOid: string };
        }>("entries", "state pullRequest{number headRefOid}");
  if (
    new Set(entries.map((e) => e.pullRequest.number)).size !== entries.length ||
    entries.some(
      (e) =>
        !e.state ||
        !pulls.some(
          (pr) =>
            pr.number === e.pullRequest.number &&
            pr.headRefOid === e.pullRequest.headRefOid &&
            pr.baseRefName === p.branch,
        ),
    )
  )
    throw Error("Recheck live queue for " + project);
  const rows = board(project, p.board);
  if (
    new Set(rows.map((r) => r.Issue)).size !== rows.length ||
    rows.some((r) => !issues.some((i) => i.number === r.Issue)) ||
    (!p.board && rows.length !== issues.length)
  )
    throw Error("Incomplete board for " + project);
  const ready = rows
    .filter((r) => !r.Outside && !r.BlockedBy)
    .map((r) => r.Issue)
    .sort((a, b) => a - b);
  if (tip !== metadata()) throw Error("Target moved during inventory");
  return {
    project,
    repo: p.repository,
    repositoryId,
    workflowId,
    branch: p.branch,
    tip,
    route,
    rules: rules.map((r) => ({
      id: r.ruleset_id,
      type: r.type,
      settings: digest(r.parameters ?? null),
    })),
    issues,
    pulls,
    entries,
    ready,
    boardDigest: digest(rows),
  };
}

export function inventory(
  read: Read,
  board: (project: string, number: number) => Row[],
) {
  const targets = projectNames.map((project) =>
    inventoryProject(project, read, board),
  );
  return { targets, sha256: digest(targets) };
}

const key = "commissioning:v1";
type Inventory = ReturnType<typeof inventory>;
export function seal(
  q: Queue,
  report: Inventory,
  expected: string,
  paused: () => boolean,
  now = Date.now(),
) {
  if (
    report.sha256 !== expected ||
    digest(report.targets) !== expected ||
    report.targets.length !== projectNames.length ||
    report.targets.some(
      (r, i) =>
        r.project !== projectNames[i] ||
        r.repo !== spec(r.project).repository ||
        r.repositoryId !== identities[r.project]![0] ||
        r.entries.length,
    )
  )
    throw Error("Review a fresh inventory with drained queues");
  q.tx(() => {
    if (
      !paused() ||
      q.db.prepare("SELECT 1 FROM jobs LIMIT 1").get() ||
      q.db.prepare("SELECT 1 FROM deliveries LIMIT 1").get() ||
      q.db.prepare("SELECT 1 FROM merge_entries LIMIT 1").get() ||
      q.db.prepare("SELECT 1 FROM controls WHERE name=?").get(key)
    )
      throw Error("Expected an uncommissioned empty, paused installation");
    const record = JSON.stringify({ at: now, ...report });
    q.db.prepare("INSERT INTO controls VALUES(?,?)").run(key, record);
    q.event("commissioning", "Recorded read-only GitHub baseline " + expected);
    if (!paused()) throw Error("Pause changed during commissioning");
  });
}

export function inherited(
  q: Queue,
  project: string,
  issue: number,
  createdAt: string | undefined,
) {
  const value = q.db
    .prepare("SELECT value FROM controls WHERE name=?")
    .get(key)?.value;
  if (!value) return "Awaiting reviewed GitHub baseline";
  const record = JSON.parse(String(value)) as Inventory & { at: number };
  const r = record.targets.find((t) => t.project === project);
  if (
    !r ||
    r.repo !== spec(project).repository ||
    r.repositoryId !== identities[project]![0] ||
    r.branch !== spec(project).branch ||
    !positive(record.at) ||
    record.at > Date.now() ||
    record.sha256 !== digest(record.targets)
  )
    throw Error("Inspect commissioning evidence");
  if (
    !instant(createdAt) ||
    Date.parse(createdAt) <= record.at ||
    Date.parse(createdAt) > Date.now() ||
    r.issues.some((i) => i.number === issue)
  )
    return "Inherited issue. Review prior restrictions and use New work for explicit adoption.";
}
