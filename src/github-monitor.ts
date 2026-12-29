import { readFileSync } from "node:fs";
import { join } from "node:path";
import { projectNames, spec } from "./registry.ts";
import { configuredRoute } from "./native-queue.ts";
import { identities, accountFor } from "./repository-identity.ts";
import {
  verifiedInstallation,
  checkedApp,
  appRequest,
  type AppResponse,
} from "./identity.ts";
import {
  conductorHome,
  linuxCredentialDirectory,
  privateFile,
} from "./host-paths.ts";
import { collectPages } from "./commissioning.ts";
import { data } from "./writer.ts";
import { savePrivate } from "./monitoring.ts";
import { entries } from "./integration.ts";
import type { Queue } from "./state.ts";

export function readerToken(
  project: string,
  app: Parameters<typeof checkedApp>[0],
  request: (path: string, body?: unknown) => AppResponse,
) {
  if (app.appId === 6359373 || app.slug === "devcontainer-agent")
    throw Error("Separate reader required");
  const permissions: Record<string, string> = {
    contents: "read",
    issues: "read",
    pull_requests: "read",
    checks: "read",
    statuses: "read",
    ...(configuredRoute(project)?.mode === "native"
      ? { merge_queues: "read" }
      : {}),
  };
  const { path, repository, repoId } = verifiedInstallation(
    project,
    app,
    (path) => {
      const installation = request(path);
      if (
        !installation.permissions ||
        Object.values(installation.permissions).some(
          (level) => level !== "read",
        )
      )
        throw Error("Read-only installation required");
      return installation;
    },
  );
  const result = request(path + "/access_tokens", {
    repository_ids: [repoId],
    permissions,
  });
  if (
    !result.token ||
    result.repositories?.length !== 1 ||
    result.repositories[0]?.id !== repoId ||
    result.repositories[0]?.full_name !== repository ||
    Object.keys(permissions).some(
      (key) => result.permissions?.[key] !== "read",
    ) ||
    Object.entries(result.permissions ?? {}).some(
      ([key, value]) =>
        value !== "read" ||
        !(Object.hasOwn(permissions, key) || key === "metadata"),
    )
  )
    throw Error("Unexpected monitor scope");
  return result.token;
}

type Read = (
  query: string,
  variables: Record<string, string | null>,
) => Promise<unknown>;
function reader(project: string, active: () => boolean): Read {
  const folder = join(conductorHome()!, "monitor");
  linuxCredentialDirectory(folder);
  const config = join(folder, "app.json"),
    key = join(folder, "reader.pem");
  if (!privateFile(config) || !privateFile(key)) throw Error();
  const app = checkedApp(JSON.parse(readFileSync(config, "utf8")));
  const request = appRequest(app.appId, readFileSync(key));
  const token = readerToken(project, app, (path, body) => {
    if (!active()) throw Error();
    return request(path, body);
  });
  return async (query, variables) => {
    const response = await fetch("https://api.github.com/graphql", {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(18000),
      headers: {
        "User-Agent": "Conductor",
        "Content-Type": "application/json",
        Authorization: "Bearer " + token,
      },
      body: JSON.stringify({ query, variables }),
    });
    if (!response.ok) throw Error();
    return response.json();
  };
}

type Commit = { oid: string; statusCheckRollup: { state: string } | null };
type Issue = { number: number; title: string };
type Pull = Issue & {
  headRefOid: string;
  baseRefName: string;
  isDraft: boolean;
  mergeable: string;
  commits: { nodes: { commit: Commit }[] };
};
type Queued = {
  state: string;
  position: number;
  pullRequest: { number: number; headRefOid: string };
};
type Page<T> = Parameters<typeof collectPages<T>>[0][number];
type Repository<T> = {
  databaseId: number;
  nameWithOwner: string;
  owner: { login: string; databaseId: number };
  isArchived: boolean;
  isDisabled: boolean;
  defaultBranchRef: { name: string; target: Commit };
  issues: Page<T>;
  pullRequests: Page<T>;
  mergeQueue: { entries: Page<T> };
};
function ci(commit: Commit) {
  if (!/^[a-f0-9]{40}$/.test(commit.oid)) throw Error();
  if (commit.statusCheckRollup === null) return "unknown";
  const state = commit.statusCheckRollup.state;
  if (!["ERROR", "EXPECTED", "FAILURE", "PENDING", "SUCCESS"].includes(state))
    throw Error();
  return state;
}
const commitFields = "oid statusCheckRollup{state}";
const selections = {
  issues:
    "issues(first:100,after:$cursor,states:OPEN){totalCount pageInfo{hasNextPage endCursor} nodes{number title}}",
  pullRequests:
    "pullRequests(first:50,after:$cursor,states:OPEN){totalCount pageInfo{hasNextPage endCursor} nodes{number title headRefOid baseRefName isDraft mergeable commits(last:1){nodes{commit{" +
    commitFields +
    "}}}}}",
  entries:
    "mergeQueue(branch:$branch){entries(first:100,after:$cursor){totalCount pageInfo{hasNextPage endCursor} nodes{position state pullRequest{number headRefOid}}}}",
};

// This projection never enters intake, commissioning, CI repair or delivery.
export async function observeProject(
  project: string,
  active: () => boolean,
  read: Read = reader(project, active),
) {
  const { repository, branch } = spec(project);
  const [owner, name] = repository.split("/");
  const route = configuredRoute(project)?.mode ?? "directed";
  let tip: Commit | undefined;
  async function list<T>(field: keyof typeof selections) {
    const queue = field === "entries";
    const query =
      "query($owner:String!,$name:String!,$cursor:String" +
      (queue ? ",$branch:String!" : "") +
      "){repository(owner:$owner,name:$name){databaseId nameWithOwner isArchived isDisabled owner{login ... on Organization{databaseId} ... on User{databaseId}} defaultBranchRef{name target{... on Commit{" +
      commitFields +
      "}}} " +
      selections[field] +
      "}}";
    const pages: Page<T>[] = [];
    let cursor: string | null = null;
    for (;;) {
      if (!active() || pages.length >= 100) throw Error();
      const page = (await read(query, {
        owner: owner!,
        name: name!,
        cursor,
        ...(queue ? { branch } : {}),
      })) as { errors?: unknown; data: { repository: Repository<T> } };
      const r = page.data.repository;
      if (
        page.errors ||
        r.nameWithOwner !== repository ||
        r.databaseId !== identities[project]![0] ||
        r.owner.login !== owner ||
        r.owner.databaseId !== accountFor(project, repository)?.id ||
        r.isArchived !== false ||
        r.isDisabled !== false ||
        r.defaultBranchRef.name !== branch ||
        (tip && r.defaultBranchRef.target.oid !== tip.oid)
      )
        throw Error();
      tip = r.defaultBranchRef.target;
      ci(tip);
      const part: Page<T> =
        field === "entries" ? r.mergeQueue.entries : r[field];
      pages.push(part);
      if (!part.pageInfo.hasNextPage) break;
      cursor = part.pageInfo.endCursor;
      if (
        !cursor ||
        pages.slice(0, -1).some((p) => p.pageInfo.endCursor === cursor)
      )
        throw Error();
    }
    return collectPages(pages);
  }
  const seen = new Set<number>();
  function item({ number, title }: Issue) {
    if (
      !Number.isSafeInteger(number) ||
      number < 1 ||
      seen.has(number) ||
      typeof title !== "string" ||
      !title
    )
      throw Error();
    seen.add(number);
    return { number, title };
  }
  const issues = (await list<Issue>("issues")).map(item);
  const pulls = (await list<Pull>("pullRequests")).map((p) => {
    const commit = p.commits.nodes[0]!.commit;
    if (
      commit.oid !== p.headRefOid ||
      typeof p.isDraft !== "boolean" ||
      typeof p.baseRefName !== "string" ||
      !["UNKNOWN", "MERGEABLE", "CONFLICTING"].includes(p.mergeable)
    )
      throw Error();
    return {
      ...item(p),
      head: p.headRefOid,
      base: p.baseRefName,
      draft: p.isDraft,
      mergeable: p.mergeable,
      ci: ci(commit),
    };
  });
  const queued = new Set<number>();
  const queue =
    route === "native"
      ? (await list<Queued>("entries")).map((e) => {
          const { number, headRefOid } = e.pullRequest;
          if (
            queued.has(number) ||
            !pulls.some(
              (p) =>
                p.number === number &&
                p.base === branch &&
                p.head === headRefOid,
            ) ||
            !Number.isSafeInteger(e.position) ||
            typeof e.state !== "string" ||
            !e.state
          )
            throw Error();
          queued.add(number);
          return { number, position: e.position, state: e.state };
        })
      : [];
  return {
    repository,
    branch,
    route,
    tip: tip!.oid,
    ci: ci(tip!),
    issues,
    pulls,
    queue,
  };
}

type Reading = {
  at: number;
  failed: boolean;
  problem?: string;
  view?: Awaited<ReturnType<typeof observeProject>>;
};
const path = (project: string) => join(data, "github-" + project + ".json");
function cached(project: string): Reading {
  try {
    const row = JSON.parse(readFileSync(path(project), "utf8")) as Reading;
    if (
      !row.view &&
      row.failed === true &&
      row.at === 0 &&
      typeof row.problem === "string"
    )
      return { at: 0, failed: true, problem: row.problem };
    if (
      row.view?.repository === spec(project).repository &&
      row.view.branch === spec(project).branch &&
      row.view.route === (configuredRoute(project)?.mode ?? "directed") &&
      Array.isArray(row.view.issues) &&
      Array.isArray(row.view.pulls) &&
      Array.isArray(row.view.queue)
    )
      return row;
  } catch {}
  return { at: 0, failed: true };
}
export async function observeGithub(active: () => boolean) {
  for (const project of projectNames) {
    if (!active()) return;
    let row: Reading;
    let problem = "Check App enrollment and permissions";
    try {
      const read = reader(project, active);
      problem = "Check GitHub access, identity and pagination";
      row = {
        view: await observeProject(project, active, read),
        at: Date.now(),
        failed: false,
      };
    } catch {
      row = { ...cached(project), failed: true, problem };
    }
    if (active()) savePrivate(path(project), row);
  }
}
export function githubInventory(q: Queue, now = Date.now()) {
  return projectNames.map((project) => {
    const row = cached(project);
    const route = configuredRoute(project)?.mode ?? "directed";
    return {
      project,
      route,
      ...row,
      stale: row.failed || row.at > now || now - row.at > 600000,
      reservations: entries(q, project).map((e) => ({
        number: e.pr,
        mode: e.mode,
        head: e.head,
      })),
    };
  });
}
