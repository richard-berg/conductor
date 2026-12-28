import test from "node:test";
import { once } from "node:events";
import { decisionLink } from "../src/decision-cli.ts";
import { dashboard } from "../src/dashboard.ts";
import { reportPull } from "../src/report.ts";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { queueNotice, sendNotice } from "../src/delivery.ts";
import { Queue } from "../src/state.ts";
import assert from "node:assert/strict";
import { scopedToken, checkedApp, publisherPin } from "../src/identity.ts";
import { spec, validateConfig, projects } from "../src/registry.ts";
import { configuredRoute } from "../src/native-queue.ts";
import { admissionChecks } from "../src/queue-policy.ts";
import { targetFor } from "../src/watch-main.ts";
import { observedRows } from "../src/projects.ts";

const personal = { appId: 55, slug: "example", installationId: 10 };
const app = {
  ...personal,
  organizations: { "honest-onions": 11, "tactus-project": 12 },
};
const personalRepo = "richard-berg/honest-onions";
const project = "honest-onions";
const orgRepo = "honest-onions/honest-onions";
const permissions = { contents: "write", pull_requests: "write" };
const nativePermissions = { ...permissions, merge_queues: "write" };

test("Only the two qualified organization targets select the native queue", () => {
  assert.deepEqual(
    Object.keys(projects)
      .filter((name) => configuredRoute(name)?.mode === "native")
      .sort(),
    ["honest-onions", "tactus"],
  );
});

test("Honest Onions pins all seven group checks", () => {
  assert.equal(spec(project).repository, orgRepo);
  assert.equal(spec(project).board, 2);
  assert.equal(spec(project).branch, "main");
  assert.deepEqual(configuredRoute(project), {
    mode: "native",
    groupChecks: spec(project).checks,
  });
  assert.equal(spec(project).checks.length, 7);
  assert.throws(() => publisherPin(project, personal), /Missing/);
  assert.equal(publisherPin(project, app).id, 11);
});

test("Tactus pins the native queue to organization main and keeps the personal board", (t) => {
  const original = spec("tactus");
  assert.equal(original.repository, "tactus-project/tactus");
  assert.equal(original.board, 1);
  assert.equal(original.branch, "main");
  assert.deepEqual(configuredRoute("tactus"), {
    mode: "native",
    groupChecks: admissionChecks("tactus"),
  });
  assert.equal(admissionChecks("tactus").length, 10);
  assert.throws(() => publisherPin("tactus", personal), /Missing/);
  assert.equal(publisherPin("tactus", app).id, 12);

  t.after(() => {
    projects.tactus = original;
  });
  projects.tactus = validateConfig("tactus", {
    ...original,
    branch: "release",
  });
  assert.equal(configuredRoute("tactus"), undefined);
});

test("decision URLs preserve the owner and reject malformed selectors", () => {
  for (const repo of [personalRepo, orgRepo, "tactus-project/tactus"]) {
    for (const kind of ["issues", "pull"]) {
      const link = decisionLink(
        "https://github.com/" + repo + "/" + kind + "/71/",
      );
      assert.deepEqual(link, {
        kind,
        path: repo + "/" + kind + "/71",
        selector: repo.split("/")[1] + "/" + kind + "/71",
      });
    }
  }
  for (const raw of [
    "http://github.com/o/r/issues/1",
    "https://github.com.evil/o/r/issues/1",
    "https://github.com/o/r/pulls/2",
    "https://github.com/o/r/issues/0",
    "https://github.com/o/r/issues/01",
    "https://github.com/o/r/issues/2?x",
    "https://github.com/o/r%2Fp/issues/2",
    "https://github.com/o/r/pull/1\n",
  ])
    assert.equal(decisionLink(raw), undefined);
});

test("the serving dashboard rejects stale owners before lookup in both directions", async (t) => {
  const previous = spec(project);
  const q = new Queue(":memory:");
  const server = dashboard(q, 0);
  t.after(() => {
    projects[project] = previous;
    server.close();
    q.db.close();
  });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const origin = "http://127.0.0.1:" + address.port;
  const html = await (await fetch(origin)).text();
  const headers = {
    origin,
    "x-control": html.match(/nonce="([a-f0-9]{48})"/)![1]!,
  };
  for (const repository of [orgRepo, personalRepo]) {
    projects[project] = validateConfig(project, { ...previous, repository });
    for (const repo of [personalRepo, orgRepo, "other/honest-onions"]) {
      const link = decisionLink("https://github.com/" + repo + "/issues/71")!;
      const response = await fetch(origin + "/api/v1/decisions/" + link.path, {
        headers,
      });
      assert.equal(response.status, repo === repository ? 404 : 403);
      if (repo !== repository)
        assert.equal(
          (
            await fetch(origin + "/api/v1/reverify/" + link.path, {
              headers,
              method: "POST",
            })
          ).status,
          403,
        );
    }
  }
});

test("a transferred PR retires notices for its old and current links only", (t) => {
  const previous = spec(project);
  const dir = mkdtempSync(join(tmpdir(), "conductor-notices-"));
  const file = join(dir, "queue.sqlite");
  t.after(() => {
    projects[project] = previous;
  });
  projects[project] = validateConfig(project, {
    ...previous,
    repository: personalRepo,
  });
  const old = new Queue(file);
  old.db.close();
  projects[project] = validateConfig(project, {
    ...previous,
    repository: orgRepo,
  });
  const q = new Queue(file);
  const reader = new DatabaseSync(file, { readOnly: true });
  t.after(() => {
    reader.close();
    q.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  q.db
    .prepare(
      "INSERT INTO deliveries(root,project,job,stage,pr,updated,branch) VALUES(?,?,?,'held',12,0,'conductor/test')",
    )
    .run("root", project, "job");
  for (const repo of [personalRepo, orgRepo, "another/honest-onions"])
    q.notice(
      "job",
      "Green PR requires operator approval and merge https://github.com/" +
        repo +
        "/pull/12",
    );
  const pending = reader.prepare(
    "SELECT detail FROM pending_notices ORDER BY id",
  );
  assert.equal(pending.all().length, 3);
  assert.match(
    String(pending.get()?.detail),
    /honest-onions\/honest-onions\/pull\/12$/,
  );
  assert.match(
    String(
      reader.prepare("SELECT detail FROM events ORDER BY rowid").get()?.detail,
    ),
    /richard-berg\/honest-onions\/pull\/12$/,
  );
  q.db.exec("UPDATE deliveries SET stage='merged'");
  assert.deepEqual(
    pending.all().map((r) => r.detail),
    [
      "Green PR requires operator approval and merge https://github.com/another/honest-onions/pull/12",
    ],
  );
});

test("unrelated registrations remain usable when organization pins collide", (t) => {
  const original = spec(project),
    other = spec("tactus");
  t.after(() => {
    projects[project] = original;
    projects.tactus = other;
  });
  projects[project] = validateConfig(project, {
    ...original,
    repository: orgRepo,
  });
  projects.tactus = validateConfig("tactus", {
    ...other,
    repository: "tactus-project/tactus",
  });
  const collision = {
    ...personal,
    organizations: { "honest-onions": 11, "tactus-project": 11 },
  };
  assert.equal(publisherPin("conductor", collision).id, 10);
  const invalid = {
    ...personal,
    organizations: { "honest-onions": 11, "tactus-project": 0 },
  };
  assert.equal(publisherPin("conductor", invalid).id, 10);
  assert.equal(publisherPin(project, invalid).id, 11);
  assert.throws(() => publisherPin("tactus", invalid), /Missing/);
  for (const name of [project, "tactus"]) {
    assert.throws(() => publisherPin(name, collision), /Duplicate/);
    assert.throws(() => publisherPin(name, personal), /Missing/);
  }
  assert.throws(
    () =>
      publisherPin(project, {
        ...personal,
        organizations: { "honest-onions": 10 },
      }),
    /Duplicate/,
  );
  assert.equal(
    reportPull(project, 7),
    "[PR 7](https://github.com/honest-onions/honest-onions/pull/7)",
  );
  assert.equal(reportPull("retired", 7), "PR 7");
});

test("local notices require no publisher installation and never reserve a write", (t) => {
  const q = new Queue(":memory:");
  const original = spec(project);
  t.after(() => {
    projects[project] = original;
    q.db.close();
  });
  projects[project] = validateConfig(project, {
    ...original,
    repository: orgRepo,
  });
  const head = "b".repeat(40);
  const dest = {
    project,
    root: "root",
    head,
    pr: 12,
    branch: "topic",
    tree: "a".repeat(40),
    base: "c".repeat(40),
  };
  q.db
    .prepare(
      "INSERT INTO deliveries(root,project,job,stage,pr,updated,branch,head) VALUES(?,?,?,'held',12,0,'topic',?)",
    )
    .run("root", project, "job", head);
  queueNotice(q, "root", "conflict");
  for (const config of [
    personal,
    { ...personal, organizations: { "honest-onions": 10 } },
  ]) {
    const api = Object.assign(() => assert.fail("No request expected"), {
      prepareWrite: () => {
        publisherPin(project, config);
      },
    });
    sendNotice(q, dest, api);
    assert.deepEqual(
      q.db
        .prepare("SELECT name FROM controls")
        .all()
        .map((row) => row.name),
      ["local-status:root"],
    );
  }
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
  for (const organizations of [{ someone: 13 }])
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
    ["tactus", "richard-berg", 23229242, 10, 1413816771, 381683338],
    ["tactus", "tactus-project", 374112408, 12, 1413816771, 381683338],
    ["monday-to-azure", "richard-berg", 23229242, 10, 681437098, 466621631],
  ] as const;
  for (const [name, login, ownerId, id, repoId, workflow] of cases) {
    const repository = login + "/" + name;
    projects[name] = validateConfig(name, { ...spec(name), repository });
    if (login !== "richard-berg") {
      assert.equal(configuredRoute(name)?.mode, "native");
      assert.throws(
        () => scopedToken(name, personal, false, () => assert.fail()),
        /Missing publisher installation/,
      );
    }
    assert.equal(targetFor(name)?.workflow, workflow);
    assert.equal(targetFor(name)?.repo, repository);
    for (const issuesOnly of [true, false]) {
      const expected = issuesOnly
        ? { issues: "write" }
        : login !== "richard-berg"
          ? nativePermissions
          : permissions;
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
  const items = [personalRepo, orgRepo].map((nameWithOwner, number) => ({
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
    { repositories: [{ ...repo, full_name: personalRepo }] },
    { repositories: [repo, repo] },
    { permissions: { contents: "write" } },
    { permissions },
    { permissions: { ...nativePermissions, actions: "write" } },
    { token: "" },
  ])
    assert.throws(
      () =>
        scopedToken(project, app, false, (_path, body) =>
          body
            ? {
                token: "mock",
                repositories: [repo],
                permissions: nativePermissions,
                ...change,
              }
            : installation,
        ),
      /Unexpected repository token/,
    );
});
