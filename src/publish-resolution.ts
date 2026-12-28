import { ciExceptions } from "../adapters/review.ts";
import type { Candidate, Check, Endpoint, Target } from "./publisher.ts";
import { inspect } from "./publisher.ts";
import { branch } from "./registry.ts";
import { identities } from "./repository-identity.ts";

export function inspectResolution(
  t: Target,
  api: Endpoint,
  previousBase: string,
) {
  if (t.legacyOwner || !/^conductor\/[a-f0-9]{24}$/.test(t.branch))
    throw Error("Expected a Conductor branch");
  const reference = "heads/" + t.branch;

  const pull = inspect(t, api, previousBase);
  const repo = pull.base.repo;
  const id = identities[t.project]?.[0];
  if (
    !id ||
    repo.id !== id ||
    pull.head.repo.id !== id ||
    !repo.node_id ||
    pull.head.repo.node_id !== repo.node_id
  )
    throw Error("Conflict repository changed");
  // A conflict can prevent CI from starting. Existing failures must not
  // disappear behind a fresh revision.
  const page = api<{
    total_count: number;
    check_runs: Check[];
  }>("commits/" + t.head + "/check-runs?per_page=100");
  if (
    page.total_count !== page.check_runs.length ||
    page.check_runs.some(
      (run) => run.head_sha !== t.head || run.status !== "completed",
    ) ||
    ciExceptions(t.project, pull, page.check_runs).red.length
  )
    throw Error("Check failed or incomplete on the published head");
  // Commit statuses (including CLA) are separate from Actions checks.
  // GitHub returns pending with zero contexts when no status was posted.
  const combined = api<{
    sha: string;
    total_count: number;
    state: string;
    statuses: { state: string }[];
  }>("commits/" + t.head + "/status?per_page=100");
  if (
    combined.sha !== t.head ||
    combined.total_count !== combined.statuses.length ||
    (combined.state !== "success" &&
      !(combined.total_count === 0 && combined.state === "pending")) ||
    combined.statuses.some((s) => s.state !== "success")
  )
    throw Error("Commit status failed or incomplete on the published head");
  const tip = api<{ sha: string }>(
    "commits/" + encodeURIComponent(branch(t.project)),
  );
  const remote = api<{ ref: string; object: { sha: string; type: string } }>(
    "git/ref/" + reference,
  );
  if (
    tip.sha !== t.base ||
    remote.ref !== "refs/" + reference ||
    remote.object.type !== "commit" ||
    remote.object.sha !== t.head
  )
    throw Error("Conflict branch or base changed");
  return { repoId: repo.node_id, pull };
}

// update-branch cannot apply a conflict resolution. Materialize the verified
// tree against main, then advance just the existing branch with an atomic
// expected-head condition. Never retry any of the writes.
export function publishResolution(
  t: Target,
  change: Candidate,
  previousBase: string,
  api: Endpoint,
  board: () => void,
  check: () => void,
) {
  if (
    !t.pr ||
    !t.draft ||
    !t.head ||
    !t.tree ||
    t.legacyOwner ||
    !/^conductor\/[a-f0-9]{24}$/.test(t.branch) ||
    ![previousBase, t.base, t.head, t.tree, change.tree].every((v) =>
      /^[a-f0-9]{40}$/.test(v),
    ) ||
    previousBase === t.base ||
    t.tree === change.tree ||
    !change.additions.length ||
    change.deletions?.length
  )
    throw Error("Expected an owned draft and a verified integration");
  const preflight = () => {
    board();
    const { repoId } = inspectResolution(t, api, previousBase);
    check();
    return repoId;
  };
  type Commit = {
    sha: string;
    tree: { sha: string };
    parents: { sha: string }[];
  };
  const main = api<Commit>("git/commits/" + t.base);
  if (main.sha !== t.base || !/^[a-f0-9]{40}$/.test(main.tree.sha))
    throw Error("Invalid base tree");
  const updated = change.additions.map(({ path, contents }) => ({
    path,
    mode: "100644",
    type: "blob",
    content: Buffer.from(contents, "base64").toString("utf8"),
  }));
  preflight();
  const tree = api<{ sha: string }>("git/trees", "POST", {
    base_tree: main.tree.sha,
    tree: updated,
  });
  if (tree.sha !== change.tree) throw Error("Resolution tree mismatch");
  preflight();
  const commit = api<Commit>("git/commits", "POST", {
    message: "Merge " + branch(t.project) + " and resolve conflicts",
    tree: change.tree,
    parents: [t.head, t.base],
  });
  if (
    !/^[a-f0-9]{40}$/.test(commit.sha) ||
    commit.tree.sha !== change.tree ||
    commit.parents.length !== 2 ||
    commit.parents[0]?.sha !== t.head ||
    commit.parents[1]?.sha !== t.base
  )
    throw Error("Resolution commit mismatch");
  const repositoryId = preflight();
  const result = api<{
    errors?: unknown[];
    data?: { updateRefs?: { clientMutationId: string } };
  }>("graphql", "POST", {
    query:
      "mutation($input:UpdateRefsInput!){updateRefs(input:$input){clientMutationId}}",
    variables: {
      input: {
        repositoryId,
        clientMutationId: commit.sha,
        refUpdates: [
          {
            name: "refs/heads/" + t.branch,
            beforeOid: t.head,
            afterOid: commit.sha,
            force: false,
          },
        ],
      },
    },
  });
  if (
    result.errors?.length ||
    result.data?.updateRefs?.clientMutationId !== commit.sha
  )
    throw Error("Conflict branch update unconfirmed");
  return commit.sha;
}
