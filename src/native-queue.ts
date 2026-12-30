import { spec } from "./registry.ts";
import type { Endpoint } from "./publisher.ts";
import type { Entry } from "./integration.ts";
import type { Queue } from "./state.ts";

export type Route =
  { mode: "managed" } | { mode: "native"; groupChecks: string[] };
// Only change a route after draining both publishers and verifying merge_group.
const routes: Record<string, Route> = {
  "richard-berg/beancount-household:main": { mode: "managed" },
  "richard-berg/cantori-attendance:main": { mode: "managed" },
  "richard-berg/honest-onions:main": { mode: "managed" },
  "honest-onions/honest-onions:main": {
    mode: "native",
    groupChecks: [
      "typecheck",
      "lint",
      "test",
      "fixtures",
      "format",
      "action-pins",
      "docker",
    ],
  },
  "richard-berg/monday-to-azure:main": { mode: "managed" },
  "richard-berg/tactus:main": { mode: "managed" },
  "tactus-project/tactus:main": {
    mode: "native",
    groupChecks: [
      "typecheck",
      "lint",
      "test",
      "format",
      "action-pins",
      "migrations",
      "e2e",
      "codeql (javascript-typescript)",
      "codeql (actions)",
      "dependency-review",
    ],
  },
};
export function configuredRoute(project: string) {
  const p = spec(project);
  return routes[p.repository + ":" + p.branch];
}
export function route(project: string): Route {
  const policy = configuredRoute(project);
  if (!policy)
    throw Error("Configure a verified queue for this repository and target");
  return policy;
}

const receiptFields = "id enqueuedAt enqueuer{... on Node{id}} mergeQueue{id}";
export const query = `query($owner:String!,$name:String!,$pr:Int!){
  repository(owner:$owner,name:$name){
    databaseId nameWithOwner owner{__typename}
    pullRequest(number:$pr){
      id headRefOid baseRefName isMergeQueueEnabled isInMergeQueue
      mergeQueueEntry{state ${receiptFields}}
      timelineItems(last:3,itemTypes:[ADDED_TO_MERGE_QUEUE_EVENT,REMOVED_FROM_MERGE_QUEUE_EVENT]){
        pageInfo{hasPreviousPage}
        nodes{
          __typename
          ... on AddedToMergeQueueEvent{id createdAt enqueuer{id login} mergeQueue{id}}
          ... on RemovedFromMergeQueueEvent{id createdAt reason beforeCommit{oid} mergeQueue{id}}
        }
      }
    }
  }
}`;
type QueueEntry = {
  id: string;
  enqueuedAt: string;
  enqueuer: { id: string };
  mergeQueue: { id: string } | null;
};
type Event = {
  id: string;
  createdAt: string;
  mergeQueue: { id: string } | null;
} & (
  | {
      __typename: "AddedToMergeQueueEvent";
      enqueuer: { id: string; login: string } | null;
    }
  | {
      __typename: "RemovedFromMergeQueueEvent";
      reason: string | null;
      beforeCommit: { oid: string } | null;
    }
);
type Node = {
  id: string;
  headRefOid: string;
  baseRefName: string;
  isMergeQueueEnabled: boolean;
  isInMergeQueue: boolean;
  mergeQueueEntry: null | (QueueEntry & { state: string });
  timelineItems: {
    pageInfo: { hasPreviousPage: boolean };
    nodes: Event[];
  };
};
export type NativeReceipt = {
  pr: string;
  entry: string;
  actor: string;
  queue: string;
  enqueuedAt: string;
};
function receipt(pr: string, entry: QueueEntry): NativeReceipt | undefined {
  if (
    !entry.id ||
    !entry.enqueuer?.id ||
    !entry.mergeQueue?.id ||
    !Number.isFinite(Date.parse(entry.enqueuedAt))
  )
    return;
  return {
    pr,
    entry: entry.id,
    actor: entry.enqueuer.id,
    queue: entry.mergeQueue.id,
    enqueuedAt: entry.enqueuedAt,
  };
}

// GitHub reports the merge-group commit (or null) on removal. It exposes no
// entry ID there. Match the server's admission to the first add after the
// preflight watermark. A second attempt must not stand in for this one.
function matchingAdd(node: Node, prior: string | undefined, r: NativeReceipt) {
  const { nodes, pageInfo } = node.timelineItems;
  const i = nodes.length - (node.mergeQueueEntry ? 1 : 2);
  const added = nodes[i];
  const previous = nodes[i - 1];
  if (
    prior
      ? previous?.__typename !== "RemovedFromMergeQueueEvent" ||
        previous.id !== prior
      : i !== 0 || pageInfo?.hasPreviousPage !== false
  )
    return;
  if (
    added?.__typename === "AddedToMergeQueueEvent" &&
    added.id &&
    r.pr === node.id &&
    r.queue &&
    r.actor &&
    r.entry &&
    added.mergeQueue?.id === r.queue &&
    added.enqueuer?.id === r.actor &&
    Date.parse(added.createdAt) === Date.parse(r.enqueuedAt)
  )
    return added;
}

// A lost mutation response can be recovered by observing the still-live
// entry for this exact reviewed head. Never infer admission after it vanished.
export function observeReceipt(node: Node, e: Entry, publisher: string) {
  if (!node.mergeQueueEntry) return;
  const r = receipt(node.id, node.mergeQueueEntry);
  if (
    r &&
    Date.parse(r.enqueuedAt) >= Math.floor(e.at / 1000) * 1000 &&
    matchingAdd(node, e.priorRemoval, r)?.enqueuer?.login === publisher
  )
    return r;
}

// A group SHA different from this PR head does not prove the PR changed.
// Only a locally attributed removal of another revision does. Check the
// current head separately in case the remote history hasn't caught up.
export function clearRemovalHistory(
  q: Queue,
  node: Node,
  repository: number,
  pr: number,
) {
  const prefix = "native-ejected:" + repository + ":" + pr + ":";
  if (
    q.db
      .prepare("SELECT 1 FROM controls WHERE name=?")
      .get(prefix + node.headRefOid)
  )
    return false;
  const prior = node.timelineItems.nodes.at(-1);
  if (!prior) return !node.timelineItems.pageInfo?.hasPreviousPage;
  return (
    prior.__typename === "RemovedFromMergeQueueEvent" &&
    prior.beforeCommit?.oid !== node.headRefOid &&
    !!q.db
      .prepare("SELECT 1 FROM controls WHERE name GLOB ? AND value=?")
      .get(prefix + "*", prior.id)
  );
}

export function confirmedRemoval(node: Node, e: Entry) {
  const removed = node.timelineItems.nodes.at(-1);
  if (
    node.mergeQueueEntry ||
    !removed?.id ||
    removed.id === e.priorRemoval ||
    removed.__typename !== "RemovedFromMergeQueueEvent" ||
    !removed.reason ||
    removed.reason.toLowerCase() === "merged"
  )
    return;
  // A replacement head alone cannot prove which revision left the queue.
  // Legacy reservations still require an exact SHA. When a receipt exists
  // even an exact SHA must not override a different admission.
  const exact = removed.beforeCommit?.oid === e.head;
  const r = e.receipt;
  if (!r) return exact ? removed : undefined;
  if (!exact && node.headRefOid !== e.head) return;
  if (
    removed.beforeCommit === null
      ? removed.reason !== "branch_protection_failure"
      : !/^[0-9a-f]{40}$/.test(removed.beforeCommit?.oid ?? "")
  )
    return;
  if (
    removed.mergeQueue?.id === r.queue &&
    Date.parse(removed.createdAt) >= Date.parse(r.enqueuedAt) &&
    matchingAdd(node, e.priorRemoval, r)
  )
    return removed;
}
type Response = {
  errors?: unknown[];
  data: {
    repository: {
      databaseId: number;
      nameWithOwner: string;
      owner: { __typename: string };
      pullRequest: Node;
    };
  };
};
export function nativeState(
  api: Endpoint,
  e: Pick<Entry, "project" | "pr" | "branch" | "head" | "repository">,
) {
  const slug = spec(e.project).repository;
  const [owner, name] = slug.split("/");
  // Use the repository-scoped App even for the GraphQL capability probe.
  const response = api<Response>("graphql", "POST", {
    query,
    variables: { owner, name, pr: e.pr },
  });
  const repo = response.data?.repository;
  if (
    response.errors?.length ||
    !repo ||
    repo.databaseId !== e.repository ||
    repo.nameWithOwner !== slug ||
    repo.owner.__typename !== "Organization"
  )
    throw Error(
      "Verify organization ownership, repository identity and App access",
    );
  const p = repo.pullRequest;
  if (
    !p?.id ||
    p.baseRefName !== e.branch ||
    p.headRefOid !== e.head ||
    !p.isMergeQueueEnabled ||
    !Array.isArray(p.timelineItems?.nodes) ||
    p.timelineItems.nodes.some((event) => !event?.id) ||
    (p.mergeQueueEntry !== null && !p.mergeQueueEntry?.id) ||
    p.isInMergeQueue !== !!p.mergeQueueEntry
  )
    throw Error("Native queue capability or reviewed revision changed");
  return p;
}
export const enqueueQuery =
  "mutation($input:EnqueuePullRequestInput!){enqueuePullRequest(input:$input){mergeQueueEntry{" +
  receiptFields +
  "}}}";
type EnqueueResponse = {
  errors?: { type?: string; path?: string[]; message?: string }[];
  data?: { enqueuePullRequest?: { mergeQueueEntry?: QueueEntry } | null };
};

// Only recognize the protected-ref denial on the mutation itself. A nested
// field can fail after a successful enqueue. Do not infer refusal from prose,
// status codes, or an empty queue.
function denied(result: EnqueueResponse) {
  const error = result?.errors?.[0];
  return (
    result?.data?.enqueuePullRequest === null &&
    Object.keys(result.data).length === 1 &&
    Array.isArray(result.errors) &&
    result.errors.length === 1 &&
    error?.type === "UNPROCESSABLE" &&
    Array.isArray(error.path) &&
    error.path.length === 1 &&
    error.path[0] === "enqueuePullRequest" &&
    error.message === "Pull request Cannot update this protected ref."
  );
}

// gh api exits 1 even for a complete GraphQL refusal. Preserve just that
// response for enqueue(), never stderr or an arbitrary failed request.
export function enqueueRefusal(body: unknown, failure: unknown) {
  const err = failure as {
    status?: number;
    code?: string;
    signal?: string | null;
    stdout?: string;
  };
  if (
    (body as { query?: string })?.query !== enqueueQuery ||
    err?.status !== 1 ||
    err.code !== undefined ||
    err.signal !== null ||
    typeof err.stdout !== "string"
  )
    return;
  try {
    const response: EnqueueResponse = JSON.parse(err.stdout);
    if (denied(response)) return response;
  } catch {
    // A partial response remains ambiguous.
  }
}

export function rejectionKey(repository: number, pr: number, head: string) {
  return "native-rejected:" + repository + ":" + pr + ":" + head;
}

export function enqueue(api: Endpoint, e: Entry, id: string) {
  const result = api<EnqueueResponse>("graphql", "POST", {
    query: enqueueQuery,
    variables: {
      input: {
        pullRequestId: id,
        expectedHeadOid: e.head,
        clientMutationId: e.job,
        jump: false,
      },
    },
  });
  if (denied(result)) return "protected-ref" as const;
  if (
    result.errors?.length ||
    !result.data?.enqueuePullRequest?.mergeQueueEntry?.id
  )
    throw Error("Unconfirmed queue submission. Inspect GitHub");
  const accepted = receipt(id, result.data.enqueuePullRequest.mergeQueueEntry);
  if (!accepted) throw Error("Incomplete queue receipt. Inspect GitHub");
  return accepted;
}
