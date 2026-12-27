import { spec } from "./registry.ts";
import type { Endpoint } from "./publisher.ts";
import type { Entry } from "./integration.ts";

export type Route =
  { mode: "managed" } | { mode: "native"; groupChecks: string[] };
// Only change a route after draining both publishers and verifying merge_group.
const routes: Record<string, Route> = {
  "richard-berg/beancount-household:main": { mode: "managed" },
  "richard-berg/cantori-attendance:main": { mode: "managed" },
  "richard-berg/honest-onions:main": { mode: "managed" },
  "richard-berg/monday-to-azure:main": { mode: "managed" },
  "richard-berg/tactus:main": { mode: "managed" },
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

const query =
  "query($owner:String!,$name:String!,$pr:Int!){repository(owner:$owner,name:$name){databaseId nameWithOwner owner{__typename} pullRequest(number:$pr){id headRefOid baseRefName isMergeQueueEnabled isInMergeQueue mergeQueueEntry{id state} timelineItems(last:1,itemTypes:[REMOVED_FROM_MERGE_QUEUE_EVENT]){nodes{... on RemovedFromMergeQueueEvent{id reason beforeCommit{oid}}}}}}}";
type Node = {
  id: string;
  headRefOid: string;
  baseRefName: string;
  isMergeQueueEnabled: boolean;
  isInMergeQueue: boolean;
  mergeQueueEntry: null | { id: string; state: string };
  timelineItems: {
    nodes: { id: string; reason: string; beforeCommit?: { oid: string } }[];
  };
};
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
    p.isInMergeQueue !== !!p.mergeQueueEntry
  )
    throw Error("Native queue capability or reviewed revision changed");
  return p;
}
export function enqueue(api: Endpoint, e: Entry, id: string) {
  const result = api<{
    errors?: unknown[];
    data?: { enqueuePullRequest?: { mergeQueueEntry?: { id: string } } };
  }>("graphql", "POST", {
    query:
      "mutation($input:EnqueuePullRequestInput!){enqueuePullRequest(input:$input){mergeQueueEntry{id}}}",
    variables: {
      input: {
        pullRequestId: id,
        expectedHeadOid: e.head,
        clientMutationId: e.job,
        jump: false,
      },
    },
  });
  if (
    result.errors?.length ||
    !result.data?.enqueuePullRequest?.mergeQueueEntry?.id
  )
    throw Error("Unconfirmed queue submission. Inspect GitHub");
}
