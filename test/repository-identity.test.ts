import test from "node:test";
import { Queue } from "../src/state.ts";
import assert from "node:assert/strict";
import { scopedToken, checkedApp } from "../src/identity.ts";
import { spec, validateConfig, projects } from "../src/registry.ts";
import { configuredRoute } from "../src/native-queue.ts";
import { targetFor } from "../src/watch-main.ts";
import { observedRows } from "../src/projects.ts";

const personal = { appId: 55, slug: "example", installationId: 10 };
const app = {
  ...personal,
  organizations: { "honest-onions": 11, "tactus-project": 12 },
};
const project = "honest-onions";
const orgRepo = "honest-onions/honest-onions";
const permissions = { contents: "write", pull_requests: "write" };

test("a transferred PR retires notices for its old and current links only", (t) => {
  const q = new Queue(":memory:");
  const previous = spec(project);
  t.after(() => {
    projects[project] = previous;
    q.db.close();
  });
  projects[project] = validateConfig(project, {
    ...previous,
    repository: orgRepo,
  });
  q.db
    .prepare(
      "INSERT INTO deliveries(root,project,job,stage,pr,updated,branch) VALUES(?,?,?,'held',12,0,'conductor/test')",
    )
    .run("root", project, "job");
  for (const repo of [previous.repository, orgRepo, "another/honest-onions"])
    q.notice(
      "job",
      "Green PR requires operator approval and merge https://github.com/" +
        repo +
        "/pull/12",
    );
  const pending = q.db.prepare("SELECT detail FROM pending_notices");
  assert.equal(pending.all().length, 3);
  q.db.exec("UPDATE deliveries SET stage='merged'");
  assert.deepEqual(
    pending.all().map((r) => r.detail),
    [
      "Green PR requires operator approval and merge https://github.com/another/honest-onions/pull/12",
    ],
  );
});

test("only approved names and distinct installations are valid", () => {
  for (const repository of [
    "random/honest-onions",
    "tactus-project/honest-onions",
    "honest-onions/tactus",
    "honest-onions/honest-onions/extra",
  ]) {
    assert.throws(() =>
      validateConfig(project, { ...spec(project), repository }),
    );
  }
  for (const organizations of [
    { someone: 13 },
    { "honest-onions": 10 },
    { "tactus-project": 0 },
    { "tactus-project": 11, "honest-onions": 11 },
  ])
    assert.throws(() => checkedApp({ ...personal, organizations }));
});

test("the registered owner selects exactly one installation, repository and board scope", (t) => {
  const original = spec(project);
  const other = spec("tactus");
  t.after(() => {
    projects[project] = original;
    projects.tactus = other;
  });
  const cases = [
    [project, "richard-berg", 23229242, 10, 1414638260, 433243141],
    [project, "honest-onions", 374111023, 11, 1414638260, 433243141],
    ["tactus", "tactus-project", 374112408, 12, 1413816771, 381683338],
    ["monday-to-azure", "richard-berg", 23229242, 10, 681437098, 466621631],
  ] as const;
  for (const [name, login, ownerId, id, repoId, workflow] of cases) {
    const repository = login + "/" + name;
    if (login !== "richard-berg") {
      projects[name] = validateConfig(name, { ...spec(name), repository });
      assert.equal(configuredRoute(name), undefined);
      assert.throws(
        () => scopedToken(name, personal, false, () => assert.fail()),
        /Missing publisher installation/,
      );
    }
    assert.equal(targetFor(name)?.workflow, workflow);
    assert.equal(targetFor(name)?.repo, repository);
    for (const issuesOnly of [true, false]) {
      const expected = issuesOnly ? { issues: "write" } : permissions;
      const calls: string[] = [];
      assert.equal(
        scopedToken(
          name,
          name === project && id === 10 ? personal : app,
          issuesOnly,
          (path, body) => {
            calls.push(path);
            if (!body)
              return {
                id,
                account: { login, id: ownerId },
                app_id: 55,
                app_slug: "example",
              };
            assert.deepEqual(body, {
              repository_ids: [repoId],
              permissions: expected,
            });
            return {
              token: "mock",
              repositories: [{ full_name: repository, id: repoId }],
              permissions: expected,
            };
          },
        ),
        "mock",
      );
      assert.deepEqual(calls, [
        "app/installations/" + id,
        "app/installations/" + id + "/access_tokens",
      ]);
    }
  }
  const items = [original.repository, orgRepo].map((nameWithOwner, number) => ({
    isArchived: false,
    content: {
      state: "OPEN",
      number,
      title: "title",
      repository: { nameWithOwner },
      blockedBy: { totalCount: 0, nodes: [] },
    },
  }));
  assert.deepEqual(
    observedRows(project, items).map((row) => row.Issue),
    [1],
  );
});

test("a wrong account, App, installation, repository or permission never yields a credential", (t) => {
  const previous = spec(project);
  t.after(() => {
    projects[project] = previous;
  });
  projects[project] = validateConfig(project, {
    ...previous,
    repository: orgRepo,
  });
  const account = { login: project, id: 374111023 };
  const installation = { id: 11, account, app_id: 55, app_slug: "example" };
  const repo = { id: 1414638260, full_name: orgRepo };
  for (const change of [
    { account: { ...account, id: 1 } },
    { account: { ...account, login: "another" } },
    { id: 10 },
    { app_id: 54 },
    { app_slug: "another" },
    { suspended_at: "today" },
  ]) {
    assert.throws(
      () =>
        scopedToken(project, app, false, (_path, body) => {
          assert.equal(body, undefined);
          return { ...installation, ...change };
        }),
      /Unexpected publisher installation/,
    );
  }
  for (const change of [
    { repositories: [{ ...repo, id: 23 }] },
    { repositories: [{ ...repo, full_name: previous.repository }] },
    { repositories: [repo, repo] },
    { permissions: { contents: "write" } },
    { permissions: { ...permissions, actions: "write" } },
    { token: "" },
  ])
    assert.throws(
      () =>
        scopedToken(project, app, false, (_path, body) =>
          body
            ? { token: "mock", repositories: [repo], permissions, ...change }
            : installation,
        ),
      /Unexpected repository token/,
    );
});
