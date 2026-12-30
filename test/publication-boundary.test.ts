import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { messages } from "../src/publication-wire.ts";
import {
  authorized,
  checkOperation,
  type Request,
} from "../src/publication-server.ts";
import { refsQuery, commitQuery } from "../src/publication-queries.ts";
import { enqueueQuery } from "../src/native-queue.ts";

const sha = "a".repeat(40),
  project = "tactus",
  topic = "conductor/" + "a".repeat(24);
const request: Request = {
  project,
  commit: sha,
  issuesOnly: false,
  installation: 11,
  appId: 12,
  slug: "test",
};
const policy = {
  projects: { tactus: ["delivery"] },
  commit: sha,
  expires: 500,
};
test("publication needs live exact project, lane and commit permission for every operation", () => {
  authorized(request, policy, 499);
  assert.throws(() => authorized(request, policy, 500));
  for (const patch of [
    { project: "honest-onions" },
    { commit: "b".repeat(40) },
    { issuesOnly: true },
  ])
    assert.throws(() => authorized({ ...request, ...patch }, policy, 1));
  const op = (path: string, body: unknown, method = "POST") =>
    authorized({ ...request, operation: { method, path, body } }, policy, 1);
  op("git/refs", { ref: "refs/heads/" + topic, sha });
  op("pulls", {
    head: topic,
    base: "main",
    title: "example",
    body: "test",
    draft: true,
  });
  assert.throws(() => op("git/refs", { ref: "refs/heads/main", sha }));
  assert.throws(() =>
    op("git/refs", { ref: "refs/heads/" + topic, sha, force: true }),
  );
  assert.throws(() =>
    op("pulls", {
      head: topic,
      base: "main",
      title: "test",
      body: "test",
      draft: false,
    }),
  );
  assert.throws(() =>
    op("pulls/12/merge", { merge_method: "squash", sha }, "PUT"),
  );
  assert.throws(() => op("../actions/workflows/42/dispatches", {}));
  assert.throws(() => op("git/refs/heads/main", {}, "DELETE"));
  assert.throws(() =>
    checkOperation(project, true, {
      path: "issues",
      method: "POST",
      body: { title: "test", body: "test", assignees: ["agent"] },
    }),
  );
  checkOperation(project, true, {
    path: "issues",
    method: "POST",
    body: { title: "test", body: "test" },
  });
});
test("publisher restricts GraphQL documents, repository, queue and non-force ref updates", () => {
  const gql = (query: string, input: unknown) =>
    checkOperation(project, false, {
      path: "graphql",
      method: "POST",
      body: { query, variables: { input } },
    });
  const branch = {
    branchName: topic,
    repositoryNameWithOwner: "tactus-project/tactus",
  };
  const commit = { expectedHeadOid: sha, branch };
  gql(commitQuery, commit);
  assert.throws(() => gql(commitQuery + " mutation Unexpected { x }", commit));
  assert.throws(() =>
    gql(commitQuery, {
      ...commit,
      branch: { ...branch, repositoryNameWithOwner: "other/project" },
    }),
  );
  const update = {
    name: "refs/heads/" + topic,
    beforeOid: sha,
    afterOid: "b".repeat(40),
    force: false,
  };
  const refs = {
    repositoryId: "node",
    clientMutationId: update.afterOid,
    refUpdates: [update],
  };
  gql(refsQuery, refs);
  for (const patch of [
    { force: true },
    { name: "refs/heads/main" },
    { beforeOid: "" },
  ])
    assert.throws(() =>
      gql(refsQuery, { ...refs, refUpdates: [{ ...update, ...patch }] }),
    );
  gql(enqueueQuery, { jump: false, expectedHeadOid: sha, pullRequestId: "id" });
  assert.throws(() =>
    gql(enqueueQuery, {
      jump: true,
      expectedHeadOid: sha,
      pullRequestId: "id",
    }),
  );
});
test("publisher framing permits split records and rejects unbounded input", async () => {
  const lines = messages(Readable.from(["rea", "dy\nok\n"]));
  assert.equal((await lines.next()).value, "ready");
  assert.equal((await lines.next()).value, "ok");
  await assert.rejects(
    messages(Readable.from(["x".repeat(4100001)])).next(),
    /Oversize/,
  );
});

test("denial closes a publisher connection without waiting for caller EOF", async () => {
  const child = spawn(
    process.execPath,
    [fileURLToPath(new URL("../src/publication-server.ts", import.meta.url))],
    { env: {}, stdio: "pipe", timeout: 5000 },
  );
  const result = once(child, "close");
  let out = "";
  child.stdout.on("data", (chunk) => (out += chunk));
  child.stdin.write(JSON.stringify(request) + "\n");
  assert.deepEqual(await result, [1, null]);
  assert.equal(out, "");
});
