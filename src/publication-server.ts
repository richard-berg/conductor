// One systemd-accepted connection handles one preflight or one exact operation.
// This process runs from independently trusted code under the publisher UID.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  publisherApp,
  publisherPin,
  scopedToken,
  appRequest,
} from "./identity.ts";
import { privateFile, conductorHome } from "./host-paths.ts";
import { autonomy, spec } from "./registry.ts";
import {
  query,
  enqueueQuery,
  configuredRoute,
  enqueueRefusal,
} from "./native-queue.ts";
import {
  readyQuery,
  threadsQuery,
  resolveQuery,
  feedbackQuery,
  refsQuery,
  commitQuery,
} from "./publication-queries.ts";
import { messages } from "./publication-wire.ts";

export type Operation = { path: string; method: string; body: unknown };
export type Request = {
  project: string;
  commit: string;
  appId: number;
  slug: string;
  installation: number;
  issuesOnly: boolean;
  operation?: Operation;
};
const sha = (v: unknown) => typeof v === "string" && /^[0-9a-f]{40}$/.test(v);
const topic = (v: unknown) =>
  typeof v === "string" && /^conductor\/[a-f0-9]{24}$/.test(v);
const ref = (v: unknown) =>
  typeof v === "string" && v.startsWith("refs/heads/") && topic(v.slice(11));
const text = (v: unknown) => typeof v === "string" && v.length > 0;

export function checkOperation(
  project: string,
  issuesOnly: boolean,
  op: Operation,
) {
  const { repository, branch } = spec(project);
  const { path, method } = op;
  const b = op.body as Record<string, unknown>;
  if (
    !b ||
    typeof b !== "object" ||
    Array.isArray(b) ||
    typeof path !== "string" ||
    typeof method !== "string"
  )
    throw Error("Invalid publisher input");
  const fields = (...names: string[]) =>
    Object.keys(b).every((k) => names.includes(k));
  if (
    path === "issues" &&
    method === "POST" &&
    (issuesOnly || autonomy(project) === "autonomous") &&
    fields("title", "body") &&
    text(b.title) &&
    text(b.body)
  )
    return;
  if (issuesOnly) throw Error("Expected issue creation");
  if (method === "POST") {
    if (path === "git/refs" && fields("ref", "sha") && ref(b.ref) && sha(b.sha))
      return;
    if (
      path === "git/trees" &&
      fields("tree", "base_tree") &&
      sha(b.base_tree) &&
      Array.isArray(b.tree) &&
      b.tree.length &&
      b.tree.every(
        (e) =>
          e?.mode === "100644" &&
          e.type === "blob" &&
          typeof e.content === "string" &&
          text(e.path) &&
          Object.keys(e).length === 4,
      )
    )
      return;
    if (
      path === "git/commits" &&
      fields("tree", "message", "parents") &&
      sha(b.tree) &&
      text(b.message) &&
      Array.isArray(b.parents) &&
      b.parents.length === 2 &&
      b.parents.every(sha)
    )
      return;
    if (
      path === "pulls" &&
      fields("head", "base", "title", "body", "draft") &&
      topic(b.head) &&
      b.base === branch &&
      b.draft === true &&
      text(b.title) &&
      text(b.body)
    )
      return;
    if (
      /^pulls\/[1-9]\d*\/reviews$/.test(path) &&
      fields("commit_id", "event", "body", "comments") &&
      sha(b.commit_id) &&
      b.event === "COMMENT" &&
      typeof b.body === "string"
    )
      return;
    if (
      /^issues\/[1-9]\d*\/comments$/.test(path) &&
      fields("body") &&
      text(b.body)
    )
      return;
    if (path === "graphql" && fields("query", "variables")) {
      const gql = b.query;
      const v = b.variables as Record<string, unknown>;
      const input = v.input as Record<string, unknown> | undefined;
      if (gql === readyQuery || gql === resolveQuery || gql === threadsQuery) {
        if (text(v.id)) return;
      }
      if (
        (gql === query || gql === feedbackQuery) &&
        v.owner === repository.split("/")[0] &&
        v.name === repository.split("/")[1] &&
        Number.isSafeInteger(v.pr) &&
        Number(v.pr) > 0
      )
        return;
      if (
        gql === enqueueQuery &&
        configuredRoute(project)?.mode === "native" &&
        input?.jump === false &&
        sha(input.expectedHeadOid) &&
        text(input.pullRequestId) &&
        Object.keys(input).every((k) =>
          [
            "jump",
            "clientMutationId",
            "pullRequestId",
            "expectedHeadOid",
          ].includes(k),
        )
      )
        return;
      if (gql === commitQuery && input && sha(input.expectedHeadOid)) {
        const target = input.branch as Record<string, unknown>;
        if (
          target.repositoryNameWithOwner === repository &&
          topic(target.branchName) &&
          Object.keys(target).length === 2 &&
          Object.keys(input).every((k) =>
            ["branch", "expectedHeadOid", "message", "fileChanges"].includes(k),
          )
        )
          return;
      }
      if (
        gql === refsQuery &&
        input &&
        Array.isArray(input.refUpdates) &&
        input.refUpdates.length === 1
      ) {
        const u = input.refUpdates[0];
        if (
          text(input.repositoryId) &&
          ref(u.name) &&
          u.force === false &&
          sha(u.beforeOid) &&
          sha(u.afterOid) &&
          u.afterOid === input.clientMutationId &&
          Object.keys(u).length === 4
        )
          return;
      }
    }
  }
  if (
    method === "PATCH" &&
    /^issues\/comments\/[1-9]\d*$/.test(path) &&
    fields("body") &&
    text(b.body)
  )
    return;
  if (
    method === "PUT" &&
    /^pulls\/[1-9]\d*\/merge$/.test(path) &&
    configuredRoute(project)?.mode !== "native" &&
    fields("merge_method", "sha") &&
    b.merge_method === "squash" &&
    sha(b.sha)
  )
    return;
  if (
    method === "PUT" &&
    /^pulls\/[1-9]\d*\/update-branch$/.test(path) &&
    fields("expected_head_sha") &&
    sha(b.expected_head_sha)
  )
    return;
  throw Error("Unsupported publication");
}

export function authorized(
  r: Request,
  policy: {
    commit: string;
    expires: number;
    projects: Record<string, string[]>;
  },
  now: number,
) {
  if (
    !sha(r.commit) ||
    policy.commit !== r.commit ||
    !Number.isSafeInteger(policy.expires) ||
    policy.expires <= now ||
    typeof r.issuesOnly !== "boolean" ||
    typeof r.project !== "string" ||
    !Object.hasOwn(policy.projects, r.project) ||
    !Array.isArray(policy.projects[r.project]) ||
    !policy.projects[r.project]!.includes(r.issuesOnly ? "issues" : "delivery")
  )
    throw Error("Publication not authorized");
  if (r.operation !== undefined)
    checkOperation(r.project, r.issuesOnly, r.operation);
}

function permit(r: Request) {
  const app = publisherApp();
  if (
    !app ||
    app.appId !== r.appId ||
    app.slug !== r.slug ||
    publisherPin(r.project, app).id !== r.installation
  )
    throw Error("Publisher pins differ");
  const path = join(conductorHome()!, "publisher", "allow.json");
  if (!privateFile(path)) throw Error("No permission");
  authorized(r, JSON.parse(readFileSync(path, "utf8")), Date.now());
  return app;
}

async function publish() {
  const input = messages(process.stdin);
  const r: Request = JSON.parse((await input.next()).value!);
  const app = permit(r);
  const key = join(conductorHome()!, "publisher", "private-key.pem");
  if (!privateFile(key)) throw Error();
  const token = scopedToken(
    r.project,
    app,
    r.issuesOnly,
    appRequest(app.appId, readFileSync(key)),
  );
  process.stdout.write("ready\n");
  if ((await input.next()).value !== "confirm") throw Error();
  permit(r);
  const op = r.operation;
  if (!op) return true;
  const url =
    op.path === "graphql"
      ? "graphql"
      : "repos/" + spec(r.project).repository + "/" + op.path;
  const response = await fetch("https://api.github.com/" + url, {
    method: op.method,
    body: JSON.stringify(op.body),
    redirect: "error",
    signal: AbortSignal.timeout(30000),
    headers: {
      "User-Agent": "Conductor",
      "Content-Type": "application/json",
      Authorization: "Bearer " + token,
    },
  });
  if (!response.ok) throw Error();
  const raw = await response.text();
  if (raw.length > 4000000 || raw.includes(token)) throw Error();
  const result = JSON.parse(raw);
  if (op.path === "graphql" && result.errors?.length) {
    const denied = enqueueRefusal(op.body, {
      status: 1,
      signal: null,
      stdout: raw,
    });
    if (!denied) throw Error();
    return denied;
  }
  return result;
}
if (import.meta.main) {
  try {
    const value = await publish();
    process.stdout.write(JSON.stringify({ value }) + "\n", () =>
      process.exit(0),
    );
  } catch {
    // The client may still be waiting for ready or the final response.
    // Close both accepted descriptors immediately on denial.
    process.exit(1);
  }
}
