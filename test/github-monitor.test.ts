import test from "node:test";
import assert from "node:assert/strict";
import {
  observeProject,
  readerToken,
  githubInventory,
} from "../src/github-monitor.ts";
import { Queue } from "../src/state.ts";
import { spec } from "../src/registry.ts";
import { identities, accountFor } from "../src/repository-identity.ts";

const project = "tactus",
  repository = spec(project).repository;
const id = identities[project]![0],
  account = accountFor(project, repository)!;
const app = {
  appId: 42,
  slug: "monitor",
  installationId: 11,
  organizations: { [account.login]: 12 },
};
test("dedicated reader refuses publisher, write permissions and extra repositories", () => {
  const installation = {
    id: 12,
    account,
    app_id: 42,
    app_slug: "monitor",
    permissions: { metadata: "read" },
  };
  const grant = {
    token: "test",
    permissions: {
      issues: "read",
      contents: "read",
      pull_requests: "read",
      checks: "read",
      statuses: "read",
      merge_queues: "read",
    },
    repositories: [{ id, full_name: repository }],
  };
  const read = (permissions = installation.permissions, result = grant) =>
    readerToken(project, app, (path, body) => {
      if (!body) return { ...installation, permissions };
      assert.equal(path, "app/installations/12/access_tokens");
      assert.deepEqual(body, {
        repository_ids: [id],
        permissions: grant.permissions,
      });
      return result;
    });
  assert.equal(read(), "test");
  assert.throws(() => read({ metadata: "write" }));
  assert.throws(() =>
    read(undefined, {
      ...grant,
      permissions: { ...grant.permissions, issues: "write" },
    }),
  );
  assert.throws(() => read(undefined, { ...grant, repositories: [] }));
  assert.throws(() =>
    readerToken(project, { ...app, appId: 6359373 }, () => assert.fail()),
  );
});
const page = (nodes: unknown[]) => ({
  nodes,
  totalCount: nodes.length,
  pageInfo: { hasNextPage: false, endCursor: null },
});
const head = "a".repeat(40);
function fixture() {
  const commit = { oid: head, statusCheckRollup: { state: "PENDING" } };
  return {
    databaseId: id,
    nameWithOwner: repository,
    isArchived: false,
    isDisabled: false,
    owner: { databaseId: account.id, login: account.login },
    defaultBranchRef: {
      name: "main",
      target: { oid: "b".repeat(40), statusCheckRollup: null },
    },
    issues: page([{ number: 1, title: "<external>", body: "secret" }]),
    pullRequests: page([
      {
        number: 2,
        title: "External",
        isDraft: true,
        headRefOid: head,
        baseRefName: "main",
        mergeable: "UNKNOWN",
        commits: { nodes: [{ commit }] },
      },
    ]),
    mergeQueue: {
      entries: page([
        {
          state: "QUEUED",
          position: 1,
          pullRequest: { number: 2, headRefOid: head },
        },
      ]),
    },
  };
}
test("paginated observations show external drafts and queue positions without any assignments", async () => {
  const q = new Queue(":memory:");
  const read = async (query: string, v: Record<string, string | null>) => {
    assert.match(query, /^query\(/);
    assert.doesNotMatch(query, /body|mutation/i);
    const r = fixture();
    r.issues.totalCount = 2;
    if (v.cursor) r.issues.nodes = [{ number: 3, title: "other" }];
    else
      Object.assign(r.issues.pageInfo, {
        hasNextPage: true,
        endCursor: "more",
      });
    return { data: { repository: r } };
  };
  const view = await observeProject(project, () => true, read);
  assert.equal(view.issues.length, 2);
  assert.equal(view.pulls[0]?.ci, "PENDING");
  assert.equal(view.ci, "unknown");
  assert.equal(view.queue[0]?.position, 1);
  assert(!JSON.stringify(view).includes("secret"));
  assert.deepEqual(
    githubInventory(q)
      .map((r) => r.route)
      .sort(),
    ["directed", "managed", "managed", "managed", "native", "native"],
  );
  assert.deepEqual(q.status(), []);
  q.db.close();
});
test("partial results, drift, cancellation and changed queue heads fail closed", async () => {
  for (const change of [
    (r: ReturnType<typeof fixture>) => r.databaseId++,
    (r: ReturnType<typeof fixture>) => r.issues.totalCount++,
    (r: ReturnType<typeof fixture>) =>
      (r.mergeQueue.entries.nodes = [
        {
          state: "WAITING",
          position: 1,
          pullRequest: { number: 2, headRefOid: "c".repeat(40) },
        },
      ]),
  ]) {
    const r = fixture();
    change(r);
    await assert.rejects(
      observeProject(
        project,
        () => true,
        async () => ({ data: { repository: r } }),
      ),
    );
  }
  let calls = 0;
  await assert.rejects(
    observeProject(
      project,
      () => !calls,
      async () => {
        calls++;
        return { data: { repository: fixture() } };
      },
    ),
  );
  assert.equal(calls, 1);
});
