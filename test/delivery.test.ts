import {
  command,
  postReview,
  tracked,
  publicFindings,
  record,
  untracked,
  toggle,
} from "../src/discussion.ts";
import { author } from "../src/identity.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { scenario } from "./scenario.ts";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Queue } from "../src/state.ts";
import { checks } from "../src/github.ts";
import {
  carryRepair,
  finishSync,
  poll,
  heldReview,
  reportBlockers,
  queueNotice,
  sendNotice,
  integrationNotice,
  nextPublished,
  save,
  control,
  holdConflict,
  checkPrivateMaterial,
  ingestFeedback,
  queueDraft,
  advance,
  ciBlocks,
  recheckCI,
  buildContext,
  flow,
  target as deliveryTarget,
  onOutcome,
  repair,
} from "../src/delivery.ts";
import { notify } from "../src/notify.ts";
import {
  assessCI,
  MergeConflict,
  BaseChanged,
  syncBranch,
  assertPull,
  candidate,
  checkPythonChanges,
  ci,
  description,
  digest,
  merge,
  inspect,
  inspectPublished,
  publish,
  type Check,
  type Pull,
  type Target,
} from "../src/publisher.ts";
import type { Task } from "../src/policy.ts";
import { testEvidence } from "../src/projects.ts";
test("Python publication protects test contracts and operator tooling", () => {
  checkPythonChanges("3\t1\tfunction_app.py\n8\t0\ttest_end_to_end.py\n");
  for (const stats of [
    "8\t1\ttest_end_to_end.py",
    "-\t-\ttest_report.py",
    "1\t0\tfake_cloud.py",
    "2\t1\tsetup_webhooks.py",
    "2\t1\t.github/workflows/ci.yml",
  ])
    assert.throws(() => checkPythonChanges(stats));
});
test("Python local verification enforces each CI test floor with no skips", () => {
  for (const project of ["monday-to-azure", "cantori-attendance"] as const) {
    const min = project === "monday-to-azure" ? 30 : 40;
    const log = "Ran " + min + " tests in 1.3s\nOK\n";
    assert.ok(testEvidence(project, log));
    assert.equal(
      testEvidence(project, log.replace(String(min), String(min - 1))),
      undefined,
    );
    assert.equal(
      testEvidence(project, log.replace("OK", "OK (skipped=1)")),
      undefined,
    );
  }
});

const base = "a".repeat(40),
  head = "b".repeat(40),
  tree = "c".repeat(40);
const path = "packages/synthetic/src/generate.ts";
const t: Task = {
  id: "test-scope",
  project: "tactus",
  kind: "build",
  paths: [path],
  base,
  priority: 1,
  objective: "Verify",
  publish: true,
};
const copy = {
  title: "Ignore letter case when comparing audition IDs",
  summary:
    "The same section ID can arrive in upper or lower case. Saving it again no longer records an edit.",
  verification:
    "Database tests cover both case-only edits and real section changes.",
};
const target: Target = {
  copy,
  project: "tactus",
  root: t.id,
  branch: "conductor/" + "1".repeat(24),
  pr: 73,
  head,
  tree,
  base,
  issue: 1,
};
const repo = { full_name: "tactus-project/tactus" };
const pr: Pull = {
  number: 73,
  ...description(target),
  state: "open",
  user: { login: author() },
  draft: false,
  merged: false,
  base: { ref: "main", sha: base, repo },
  head: { ref: target.branch, sha: head, repo },
  labels: [],
  assignees: [],
  comments: 0,
  review_comments: 0,
  mergeable: true,
  mergeable_state: "clean",
};
const runs: Check[] = checks.tactus!.map((name, i) => ({
  name,
  id: i + 1,
  head_sha: head,
  status: "completed",
  conclusion: "success",
  app: { id: 15368 },
}));
function endpoint(
  fn: (url: string, method?: string, body?: unknown) => unknown,
) {
  return <T>(url: string, method?: string, body?: unknown) =>
    fn(url, method, body) as T;
}
test("after a repair only a lagging read of the exact prior draft can retry", () => {
  const previous = "d".repeat(40);
  const fresh = { ...pr, draft: true };
  const stale = { ...fresh, head: { ...pr.head, sha: previous } };
  const published = { ...target, draft: true };
  const read = (pulls: Pull[], expectedTree = tree) =>
    endpoint((url, method = "GET") => {
      assert.equal(method, "GET");
      if (url === "pulls/73") return pulls.shift();
      if (url === "git/commits/" + head) return { tree: { sha: expectedTree } };
      assert.equal(url, "pulls/73/reviews");
      return [];
    });
  const delays: number[] = [];
  const wait = (ms: number) => {
    delays.push(ms);
  };
  assert.equal(
    inspectPublished(published, read([stale, stale, fresh]), previous, wait),
    fresh,
  );
  assert.deepEqual(delays, [500, 1000]);
  for (const changed of [
    { ...stale, title: "edited" },
    { ...stale, draft: false },
    { ...stale, head: { ...pr.head, sha: base } },
  ]) {
    assert.throws(
      () => inspectPublished(published, read([changed, fresh]), previous, wait),
      /ownership/,
    );
  }
  assert.deepEqual(delays, [500, 1000]);
  assert.throws(
    () =>
      inspectPublished(published, read([stale, fresh], base), previous, wait),
    /tree/,
  );
  assert.throws(
    () =>
      inspectPublished(
        published,
        read([stale, stale, stale, stale, fresh]),
        previous,
        wait,
      ),
    /ownership/,
  );
  assert.throws(
    () =>
      inspectPublished(
        {
          ...published,
          discussion: () => {
            throw Error("New feedback");
          },
        },
        read([stale, fresh]),
        previous,
        wait,
      ),
    /New feedback/,
  );
});
test("a late merge conflict stops every branch write before submission", () => {
  for (const state of [{ mergeable: false }, { mergeable_state: "dirty" }]) {
    const api = endpoint((url, method) => {
      assert.equal(method, undefined);
      if (url === "pulls/73") return { ...pr, ...state };
      if (url === "git/commits/" + head) return { tree: { sha: tree } };
      if (url === "pulls/73/reviews") return [];
      throw Error("unexpected request " + url);
    });
    assert.throws(() => merge(target, api), MergeConflict);
    assert.throws(
      () => publish(target, { tree, additions: [] }, api),
      MergeConflict,
    );
    assert.throws(() => syncBranch(target, api), MergeConflict);
    assert.deepEqual(ci(target, api), {
      kind: "operator",
      reason: "Merge conflict",
    });
  }
});
test("a conflicting published revision releases its queue slot without writing or consuming repairs", () => {
  for (const stage of ["review", "publish", "ci", "repair"]) {
    const q = new Queue(":memory:");
    q.add(t);
    q.add(reviewer(t));
    q.db.prepare("UPDATE jobs SET status='review' WHERE id=?").run(t.id);
    onOutcome(q, t, "review", "patch", undefined, true);
    q.db
      .prepare("UPDATE deliveries SET branch=?,stage=?,pr=73,head=?,tree=?")
      .run(target.branch, stage, head, tree);
    q.db.exec(
      "INSERT INTO deliveries(root,project,job,stage,branch,updated,pr) VALUES('other','tactus','other','ci','other',1,74)",
    );
    save(q, "publication:" + t.id, JSON.stringify(copy));
    save(q, "draft:" + t.id, "no");
    save(q, "approved:" + t.id, head);
    const f = flow(q, t)!;
    const dirty = {
      ...pr,
      ...description(deliveryTarget(q, t, f)),
      mergeable: null,
      mergeable_state: "dirty",
      base: { ...pr.base, sha: "e".repeat(40) },
    };
    const api = endpoint((url, method) => {
      assert.equal(url, "pulls/73");
      assert.equal(method, undefined);
      return dirty;
    });
    poll(q, t, f, () => true, api);
    holdConflict(q, f);
    assert.equal(flow(q, t)?.stage, "held");
    assert.equal(flow(q, t)?.attempt, 0);
    assert.equal(nextPublished(q, t.project), "other");
    assert.equal(
      q.db.prepare("SELECT count(*) n FROM jobs WHERE status!='held'").get()?.n,
      0,
    );
    assert.equal(q.db.prepare("SELECT count(*) n FROM notices").get()?.n, 1);
    assert.equal(control(q, "approved:" + t.id), undefined);
    assert.equal(
      JSON.parse(control(q, "pr-action:" + t.id)!).action,
      "conflict",
    );
    assert.deepEqual(ciBlocks(q), []);
    q.db.close();
  }
});
test("waiting or operator-paused work cannot monopolize CI", () => {
  const q = new Queue(":memory:");
  for (const stage of [
    "refresh",
    "replaying",
    "review",
    "repair",
    "repairing",
    "publish",
    "ci",
  ]) {
    q.db
      .prepare(
        "INSERT INTO deliveries(root,project,job,stage,branch,updated,pr) VALUES(?,'tactus',?,?,?,1,1)",
      )
      .run(stage, stage, stage, stage);
  }
  save(q, "freeze:ci", head);
  q.db.exec(
    "INSERT INTO deliveries(root,project,job,stage,branch,updated,pr) VALUES('other','tactus','other','ci','other',1,74)",
  );
  assert.equal(nextPublished(q, "tactus"), "other");
  q.db.close();
});
test("eligible builds wait for a draft before review, while local work stays private", () => {
  const local = { ...t };
  delete local.publish;
  for (const task of [t, local]) {
    const q = new Queue(":memory:");
    onOutcome(q, task, "review", "patch", undefined, true);
    queueDraft(q, task);
    assert.equal(flow(q, task)?.stage, task.publish ? "draft" : "review");
  }
});
test("only an original operator comment can grant a repair and tracked feedback cannot disappear", () => {
  const q = new Queue(":memory:");
  const user = { login: "richard-berg", type: "User", id: 23229242 };
  const c = {
    id: 78,
    body: "/conductor repair +1",
    created_at: "2026-11-01",
    updated_at: "2026-11-01",
    user,
  };
  const item = { kind: "issue", c };
  assert.equal(command(item), "repair +1");
  for (const changed of [
    { updated_at: "2026-11-02" },
    { user: { ...user, id: 1 } },
    { user: { ...user, type: "Bot" } },
    { body: "Please /conductor repair +1" },
  ])
    assert.equal(command({ ...item, c: { ...c, ...changed } }), undefined);
  assert.equal(command({ ...item, kind: "inline" }), undefined);
  assert.deepEqual(untracked(q, target, [item]), [item]);
  record(q, target, item, "approved");
  assert.deepEqual(untracked(q, target, [item]), []);
  assert.throws(() => untracked(q, target, []), /missing/);
  assert.throws(
    () =>
      untracked(q, target, [
        { ...item, c: { ...c, body: "/conductor approve" } },
      ]),
    /edited/,
  );
  assert.throws(() => record(q, target, item, "approved"));
});
test("only validated public findings can anchor to an added line", () => {
  const patch =
    "diff --git a/x b/x\\n--- a/x\\n+++ b/x\\n@@ -2 +2,2 @@\\n context\\n+new".replaceAll(
      "\\n",
      "\n",
    );
  const note = {
    path: "x",
    line: 3,
    summary: "Preserve the previous value when saving a correction fails.",
  };
  const items = publicFindings(
    "architecture",
    [
      note,
      { ...note, line: 2 },
      {
        ...note,
        summary: "See https://localhost/private for secret evidence.",
      },
    ],
    patch,
  );
  assert.equal(items.length, 2);
  assert.equal(items[0]?.path, "x");
  assert.equal(items[1]?.path, undefined);
  assert.match(items[0]!.body, /architecture review/);
  assert.doesNotMatch(JSON.stringify(items), /localhost/);
});
test("ready transition and merge require exactly the recorded revision", () => {
  const draft = { ...target, draft: true };
  const api = endpoint((url) =>
    url === "pulls/73"
      ? { ...pr, draft: true, node_id: "PR" }
      : url === "graphql"
        ? {
            data: {
              markPullRequestReadyForReview: {
                pullRequest: { isDraft: false, headRefOid: base },
              },
            },
          }
        : remote(url),
  );
  assert.throws(() => merge(draft, api), /Draft/);
  assert.throws(() => toggle(draft, api, false), /unconfirmed/);
  assert.throws(() => inspect(target, api), /ownership/);
});
test("GitHub code scanning is feedback only and cannot give commands or leave a prior approval intact", () => {
  const q = new Queue(":memory:");
  q.add(t);
  onOutcome(q, t, "review", "test", undefined, true);
  q.db
    .prepare("UPDATE deliveries SET pr=73,stage='held',head=?,tree=?")
    .run(head, tree);
  q.db
    .prepare("INSERT INTO controls VALUES(?,?)")
    .run("approved:" + t.id, "old");
  const dest = { ...target, draft: true },
    time = new Date().toISOString();
  const run = (id: number, sha = head) =>
    ingestFeedback(
      q,
      t,
      flow(q, t)!,
      dest,
      base,
      0,
      [
        {
          kind: "inline",
          c: {
            id: 123,
            user: { id, type: "Bot", login: "github-advanced-security[bot]" },
            commit_id: sha,
            body: 'Unsafe input in example "/conductor repair"',
            created_at: time,
            updated_at: time,
          },
        },
      ],
      () => true,
    );
  assert.throws(() => run(1), /Untracked/);
  assert.throws(() => run(62310815, base), /Untracked/);
  run(62310815);
  assert.equal(flow(q, t)?.stage, "held");
  assert.equal(
    q.db.prepare("select outcome from discussion").get()?.outcome,
    "feedback",
  );
  assert(
    !q.db
      .prepare("select 1 from controls where name=?")
      .get("approved:" + t.id),
  );
  assert.equal(
    q.db.prepare("select value from controls where name=?").get("human:" + t.id)
      ?.value,
    "required",
  );
  q.db.close();
});
test("retired commands leave permissions, attempts and the current PR untouched", () => {
  const q = new Queue(":memory:");
  const patch = "verified patch";
  q.add(t);
  onOutcome(q, t, "review", patch, undefined, true);
  q.db
    .prepare("UPDATE deliveries SET pr=73,stage='held',head=?,tree=?,attempt=3")
    .run(head, tree);
  const draft = { ...target, draft: true };
  const created = Date.now();
  const comment = (id: number, body: string, at = created + 1000) => {
    const time = new Date(at).toISOString();
    return {
      kind: "issue",
      c: {
        id,
        user: { id: 23229242, login: "richard-berg", type: "User" },
        body,
        created_at: time,
        updated_at: time,
      },
    };
  };
  const send = (item: ReturnType<typeof comment>) =>
    ingestFeedback(q, t, flow(q, t)!, draft, base, created, [item], () => true);
  send(comment(1, "/conductor repair +1", created - 1000));
  send(comment(2, "/conductor repair"));
  assert.equal(flow(q, t)?.stage, "held");
  send(comment(3, "/conductor hold"));
  send(comment(4, "/conductor repair +1"));
  assert.equal(flow(q, t)?.stage, "held");
  send(comment(5, "/conductor resume"));
  send(comment(6, "/conductor repair +1"));
  assert.throws(() => send(comment(6, "/conductor repair +1")));
  send(comment(7, "/conductor approve"));
  send(comment(8, "/conductor review"));
  send(comment(9, "/conductor retry"));
  assert.equal(flow(q, t)?.stage, "held");
  assert.equal(flow(q, t)?.attempt, 3);
  for (const key of [
    "approved:",
    "freeze:",
    "grant:",
    "pr-action:",
    "feedback:",
  ])
    assert.equal(control(q, key + t.id), undefined);
  assert.equal(
    q.db
      .prepare(
        "SELECT count(*) n FROM discussion WHERE outcome='retired command'",
      )
      .get()?.n,
    9,
  );
  assert.equal(q.db.prepare("SELECT count(*) n FROM jobs").get()?.n, 1);
  q.db.close();
});
test("a submitted review and its inline findings are tracked by exact GitHub IDs", () => {
  const q = new Queue(":memory:");
  const draft = { ...target, draft: true };
  const user = { login: author(), type: "Bot", id: 1234 };
  const review = {
    user,
    id: 100,
    commit_id: head,
    state: "COMMENTED",
    body: "A change is required.",
  };
  const note = {
    user,
    id: 101,
    commit_id: head,
    original_commit_id: head,
    pull_request_review_id: 100,
    path: "x",
    line: 8,
    body: "A missing check allows duplicate attendance.",
  };
  let posted = false;
  const api = endpoint((url, method, body) => {
    if (url === "pulls/73")
      return { ...pr, draft: true, review_comments: Number(posted) };
    if (url === "pulls/73/reviews" && method === "POST") {
      assert.deepEqual(body, {
        event: "COMMENT",
        commit_id: head,
        body: review.body,
        comments: [{ path: "x", line: 8, side: "RIGHT", body: note.body }],
      });
      posted = true;
      return review;
    }
    if (url === "pulls/73/reviews?per_page=100") return posted ? [review] : [];
    if (url === "pulls/73/comments?per_page=100") return [note];
    return remote(url);
  });
  const dest = { ...draft, discussion: tracked(q, draft) };
  postReview(q, dest, api, review.body, [
    { body: note.body, line: 8, path: "x", side: "RIGHT" },
  ]);
  inspect(dest, api);
  assert.equal(q.db.prepare("SELECT count(*) n FROM discussion").get()?.n, 2);
  note.commit_id = base;
  inspect(dest, api);
  note.body = "Edited comment";
  assert.throws(() => inspect(dest, api), /edited/);
});
function remote(url: string): unknown {
  if (url === "pulls/73") return pr;
  if (url === "pulls/73/reviews") return [];
  if (url === "git/commits/" + head) return { tree: { sha: tree } };
  if (url === "commits/main") return { sha: base };
  throw Error("Unexpected endpoint " + url);
}
test("only validated public copy and the assigned issue link reach GitHub", () => {
  assert.deepEqual(description(target), {
    title: copy.title,
    body:
      copy.summary +
      "\n\n## Verification\n\n" +
      copy.verification +
      "\n\nCloses #1",
  });
  const { copy: omitted, ...fresh } = { ...target, pr: null, head: null };
  let writes = 0;
  for (const invalid of [
    fresh,
    ...[
      "Closes #9",
      "@user",
      "https://example.com",
      "a".repeat(30),
      "\n/merge",
      "<img>",
    ].map((extra) => ({
      ...fresh,
      copy: { ...copy, summary: copy.summary + " " + extra },
    })),
  ]) {
    assert.throws(
      () =>
        publish(
          invalid,
          { tree, additions: [] },
          endpoint(() => writes++),
        ),
      /public/,
    );
  }
  assert.equal(writes, 0);
});
test("a later approval cannot change the expected text on a published PR", () => {
  const q = new Queue(":memory:");
  q.add(t);
  onOutcome(q, t, "review", "patch", undefined, true);
  const approve = (title: string) =>
    onOutcome(q, reviewer(t), "ready", "", {
      verdict: "approve",
      disposition: "low-risk",
      report: "Private details",
      publication: { ...copy, title },
    });
  approve(copy.title);
  q.db.exec("UPDATE deliveries SET stage='review',pr=73");
  approve("A different proposed title");
  const dest = deliveryTarget(q, t, flow(q, t)!);
  assert.deepEqual(dest.copy, copy);
  assert.doesNotMatch(description(dest).body, /Private|Closes|Conductor/);
  q.db.close();
});
test("publication creates a fresh branch from the pin, compares the exact tree and opens one PR", () => {
  let calls = 0;
  const files = { tree, additions: [{ path, contents: "eA==" }] };
  const api = endpoint((url, method, body) => {
    assert.equal(method, "POST");
    calls++;
    if (url === "git/refs") {
      assert.deepEqual(body, { ref: "refs/heads/" + target.branch, sha: base });
      return {};
    }
    if (url === "graphql") {
      const {
        variables: { input },
      } = body as {
        variables: { input: { expectedHeadOid: string; fileChanges: unknown } };
      };
      assert.equal(input.expectedHeadOid, base);
      assert.deepEqual(input.fileChanges, { additions: files.additions });
      return {
        data: {
          createCommitOnBranch: { commit: { oid: head, tree: { oid: tree } } },
        },
      };
    }
    assert.equal(url, "pulls");
    assert.deepEqual(body, {
      head: target.branch,
      draft: true,
      base: "main",
      ...description(target),
    });
    return pr;
  });
  const fresh = { ...target, pr: null, head: null, tree: null };
  assert.deepEqual(publish(fresh, files, api), { head, tree, pr: 73 });
  assert.equal(calls, 3);
  assert.throws(
    () => publish(fresh, { ...files, tree: base }, api),
    /tree mismatch/,
  );
  assert.throws(
    () => publish({ ...fresh, branch: "main" }, files, api),
    /branch binding/,
  );
});
test("CI fix appends to the owned PR with exact prior head and never silently drops paths", () => {
  let writes = 0;
  const api = endpoint((url, method, body) => {
    if (url === "pulls/73/files?per_page=100") return [{ filename: path }];
    if (url === "graphql") {
      writes++;
      assert.equal(method, "POST");
      assert.match(
        JSON.stringify(body),
        new RegExp('"expectedHeadOid":"' + head + '"'),
      );
      return {
        data: {
          createCommitOnBranch: { commit: { oid: base, tree: { oid: head } } },
        },
      };
    }
    return remote(url);
  });
  assert.throws(
    () => publish(target, { tree: head, additions: [] }, api),
    /drops/,
  );
  assert.equal(
    publish(
      target,
      { tree: head, additions: [{ path, contents: "eA==" }] },
      api,
    ).pr,
    73,
  );
  assert.equal(writes, 1);
});
test("publication removes only reviewed old paths and accounts for prior renames on the owned head", () => {
  const old = "packages/synthetic/src/old.ts",
    deleted = "packages/synthetic/src/unused.ts";
  const additions = [{ path, contents: "eA==" }],
    deletions = [{ path: old }, { path: deleted }];
  const change = { tree: head, additions, deletions };
  const payload: unknown[] = [];
  const api = endpoint((url, method, body) => {
    if (url === "git/refs") return {};
    if (url === "pulls") return pr;
    if (url === "pulls/73/files?per_page=100")
      return [
        { filename: path, status: "renamed", previous_filename: old },
        { filename: deleted, status: "removed" },
      ];
    if (url === "graphql") {
      const {
        variables: { input },
      } = body as {
        variables: { input: { expectedHeadOid: string; fileChanges: unknown } };
      };
      payload.push([input.expectedHeadOid, input.fileChanges]);
      return {
        data: {
          createCommitOnBranch: { commit: { oid: base, tree: { oid: head } } },
        },
      };
    }
    return remote(url);
  });
  const fresh = { ...target, pr: null, head: null, tree: null };
  publish(fresh, change, api);
  publish(fresh, { ...change, additions: [] }, api);
  publish(target, change, api);
  assert.throws(
    () => publish(target, { ...change, deletions: [{ path: deleted }] }, api),
    /drops/,
  );
  assert.deepEqual(payload, [
    [base, { additions, deletions }],
    [base, { deletions }],
    [head, { additions }],
  ]);
});
test("Graph fixture routes do not hide other private material", () => {
  const task = { ...t, project: "monday-to-azure" as const };
  const patch =
    'diff --git a/test_end_to_end.py b/test_end_to_end.py\n+  self.route("POST", f"{GRAPH}/v1.0/users/id-new/extensions", None)';
  checkPrivateMaterial(task, patch);
  checkPrivateMaterial(
    task,
    patch + '\n+    ("POST", "/v1.0/users/id-new/extensions"),',
  );
  assert.throws(() =>
    checkPrivateMaterial(
      task,
      patch +
        '\n+    ("POST", "/v1.0/users/id-new/extensions"), /Users/name/file',
    ),
  );
  for (const bad of [
    patch + " /Users/name/file",
    patch + " github_pat_",
    patch.replace("id-new", "person"),
    patch.replaceAll("test_end_to_end.py", "api.py"),
  ])
    assert.throws(() => checkPrivateMaterial(task, bad));
});
test("only an explicitly imported PR can retain the original operator as author", () => {
  const legacy = {
    ...pr,
    user: { login: "richard-berg", type: "User", id: 23229242 },
  };
  const imported = { ...target, legacyOwner: true as const };
  assertPull(imported, legacy);
  for (const user of [
    { ...legacy.user, id: 1 },
    { ...legacy.user, type: "Bot" },
    { ...legacy.user, login: "someone" },
  ])
    assert.throws(() => assertPull(imported, { ...legacy, user }));
});
test("external changes, reviews, drafts, labels, comments and forks block writes", () => {
  for (const p of [
    { ...pr, body: "changed" },
    { ...pr, title: "changed" },
    { ...pr, draft: true },
    { ...pr, labels: [{}] },
    { ...pr, comments: 1 },
    { ...pr, head: { ...pr.head, sha: base } },
    { ...pr, head: { ...pr.head, repo: { full_name: "fork" } } },
    { ...pr, base: { ...pr.base, sha: head } },
    { ...pr, user: { login: "renovate" } },
  ]) {
    assert.throws(() => assertPull(target, p));
  }
  assert.throws(
    () =>
      merge(
        target,
        endpoint((url) => (url.endsWith("reviews") ? [{}] : remote(url))),
      ),
    /external review/,
  );
  assert.throws(
    () =>
      merge(
        target,
        endpoint((url) =>
          url === "commits/main" ? { sha: head } : remote(url),
        ),
      ),
    /changed/,
  );
});
test("only complete, genuine and successful CI can merge", () => {
  const check = (r: Check[]) => assessCI("tactus", head, pr, r).kind;
  const changed = (delta: Partial<Check>) =>
    check([{ ...runs[0]!, ...delta }, ...runs.slice(1)]);
  assert.equal(check(runs), "merge");
  assert.equal(check([]), "wait");
  assert.equal(changed({ status: "queued", conclusion: null }), "wait");
  assert.equal(changed({ conclusion: "failure" }), "repair");
  for (const delta of [
    { conclusion: "skipped" },
    { conclusion: "cancelled" },
    { app: { id: 9 } },
    { head_sha: base },
  ])
    assert.equal(changed(delta), "operator");
  assert.equal(check([...runs, runs[0]!]), "operator");
  assert.equal(
    check([...runs, { ...runs[0]!, name: "CodeQL", conclusion: "failure" }]),
    "operator",
  );
  assert.equal(
    assessCI("tactus", head, { ...pr, mergeable_state: "blocked" }, runs).kind,
    "wait",
  );
});
test("only Tactus's exact scheduled rescan gap with a successful Actions image is advisory", () => {
  const image = { ...runs[0]!, name: "image" };
  const output = {
    title: "1 configuration not found",
    annotations_count: 0,
    text: null,
    summary:
      "**Warning**: Code scanning cannot determine the alerts introduced by this pull request, because 1 configuration present on `refs/heads/main` was not found:\n\n### Actions workflow (`image-rescan.yml`)\n\n* :question:&nbsp;&nbsp;`image-rescan`\n\n\n[View all branch alerts](/tactus-project/tactus/security/code-scanning?query=pr%3A73+tool%3Agrype+is%3Aopen).",
  };
  const scan = {
    ...image,
    name: "grype",
    conclusion: "neutral",
    app: { id: 57789 },
    output,
  };
  const check = (extra: Check[]) =>
    assessCI("tactus", head, pr, [...runs, ...extra]);
  assert.equal(check([image, scan]).advisory, true);
  for (const r of [
    [scan],
    [scan, image, image],
    [scan, scan, image],
    [scan, { ...image, conclusion: "failure" }],
    [scan, { ...image, app: { id: 1 } }],
    [image, { ...scan, conclusion: "failure" }],
    [image, { ...scan, app: { id: 15368 } }],
    [image, { ...scan, output: { ...output, annotations_count: 1 } }],
    [
      image,
      {
        ...scan,
        output: { ...output, summary: output.summary + "unexpected" },
      },
    ],
    [image, scan, { ...scan, name: "other" }],
  ])
    assert.equal(check(r).kind, "operator");
});
test("two matching CI holds stop new publication until a hold clears", () => {
  const q = new Queue(":memory:");
  for (const n of [1, 2]) {
    const task = { ...t, id: "ci-" + n };
    q.add(task);
    onOutcome(q, task, "review", "bytes", undefined, true);
    q.db
      .prepare("UPDATE deliveries SET pr=?,stage='held',head=? WHERE job=?")
      .run(n, head, task.id);
    q.db
      .prepare("INSERT INTO controls VALUES(?,?)")
      .run(
        "ci-stop:" + task.id,
        JSON.stringify({ head, signature: "same", reason: "checks" }),
      );
    assert.equal(ciBlocks(q).length, n - 1);
    assert.throws(
      () => recheckCI(q, "tactus", n, () => true),
      /reviewed CI hold/,
    );
  }
  q.db.exec("UPDATE deliveries SET stage='closed' WHERE pr=1");
  assert.equal(ciBlocks(q).length, 0);
  q.db.close();
});
test("only pre-sync inspection may use the previous recorded PR pin, with an independent current main check", () => {
  const next = { ...target, initialBase: base, base: "d".repeat(40) };
  const api = endpoint((url) =>
    url === "commits/main" ? { sha: next.base } : remote(url),
  );
  assert.equal(inspect(next, api, base).head.sha, head);
  assert.throws(() => inspect(next, api));
  assert.throws(() => inspect(next, api, head));
  const imported = { ...next, recordedBase: base };
  assert.equal(inspect(imported, api, head).head.sha, head);
  assert.throws(() => inspect(imported, api));
  assert.throws(() => inspect(imported, endpoint(remote), head));
  assert.throws(() => merge(imported, api));
  assert.throws(() => inspect(next, endpoint(remote), base));
  assert.throws(() => inspect({ ...next, head: base }, api, base));
  assert.throws(() => merge(next, api));
});
test("bounded check annotations are passed to repairs without full logs", () => {
  const red = [{ ...runs[0]!, conclusion: "failure" }, ...runs.slice(1)];
  const result = ci(
    target,
    endpoint((url) => {
      if (url.includes("check-runs?"))
        return { check_runs: red, total_count: red.length };
      if (url.includes("annotations"))
        return [
          {
            path,
            start_line: 19,
            annotation_level: "failure",
            message: "diagnostic",
          },
          {
            path: ".env",
            start_line: 1,
            message: "omit",
            annotation_level: "failure",
          },
        ];
      return remote(url);
    }),
  );
  assert.equal(result.kind, "repair");
  assert.match(result.reason, /diagnostic/);
  assert.doesNotMatch(result.reason, /omit/);
});
test("normal squash is bound to the reviewed head and resulting tree and parent", () => {
  let writes = 0;
  const api = endpoint((url, method, body) => {
    if (url === "pulls/73/merge") {
      writes++;
      assert.equal(method, "PUT");
      assert.deepEqual(body, { sha: head, merge_method: "squash" });
      return { merged: true, sha: "landed" };
    }
    if (url === "git/commits/landed")
      return { tree: { sha: tree }, parents: [{ sha: base }] };
    return remote(url);
  });
  assert.equal(merge(target, api), "landed");
  assert.throws(() => merge({ ...target, project: "cantori-attendance" }, api));
  assert.equal(writes, 1);
});
test("both Python projects can repair annotated failures and land approved green PRs", () => {
  for (const project of ["cantori-attendance", "monday-to-azure"] as const) {
    const dest = { ...target, project };
    const repo = { full_name: "richard-berg/" + project };
    const pull = {
      ...pr,
      base: { ...pr.base, repo },
      head: { ...pr.head, repo },
    };
    const checksForRepo = ["test", "lint", "typecheck"].map((name) => ({
      ...runs[0]!,
      name,
    }));
    let red = true;
    const api = endpoint((url, method, body) => {
      if (url === "pulls/73") return pull;
      if (url.endsWith("/check-runs?per_page=100"))
        return {
          total_count: 3,
          check_runs: checksForRepo.map((r) =>
            red && r.name === "lint" ? { ...r, conclusion: "failure" } : r,
          ),
        };
      if (url.includes("/annotations?"))
        return [
          {
            path: "function_app.py",
            start_line: 12,
            annotation_level: "failure",
            message: "undefined name",
          },
        ];
      if (url === "pulls/73/merge") {
        assert.equal(method, "PUT");
        assert.deepEqual(body, { sha: head, merge_method: "squash" });
        return { merged: true, sha: "merged" };
      }
      if (url === "git/commits/merged")
        return { tree: { sha: tree }, parents: [{ sha: base }] };
      return remote(url);
    });
    const failure = ci(dest, api);
    assert.equal(failure.kind, "repair");
    assert.match(failure.reason, /function_app\.py:12/);
    red = false;
    assert.equal(ci(dest, api).kind, "merge");
    assert.equal(merge(dest, api), "merged");
  }
});
const reviewer = (build: Task): Task => ({
  ...build,
  id: build.id + "-review",
  kind: "review",
  parent: build.id,
});
test("repair retains the original scope, needs fresh verification and review and stops after two attempts", () => {
  const q = new Queue(":memory:");
  let task = t;
  q.add(t);
  for (let n = 0; n <= 2; n++) {
    const patch = "verified " + n;
    onOutcome(q, task, "review", patch, undefined, true);
    onOutcome(q, reviewer(task), "held", "", {
      verdict: "changes",
      report: "fix regression",
      disposition: "repair",
    });
    const f = flow(q, task)!;
    assert.equal(f.stage, "repair");
    assert.equal(f.attempt, n);
    assert.throws(() => repair(q, task, f, f.feedback!, "other"));
    repair(q, task, f, f.feedback!, patch);
    if (n === 2) {
      assert.equal(flow(q, task)?.stage, "held");
      break;
    }
    task = JSON.parse(
      String(
        q.db.prepare("SELECT task FROM jobs ORDER BY rowid DESC LIMIT 1").get()!
          .task,
      ),
    );
    assert.deepEqual({ ...task, id: t.id, priority: t.priority }, t);
    assert.match(buildContext(q, task), /fix regression/);
    assert.equal(flow(q, task)?.digest, null);
  }
  assert.equal(q.db.prepare("SELECT count(*) AS n FROM notices").get()?.n, 1);
  q.db.close();
});
test("no historical promotion, no publication for ordinary local approvals or operator decisions", () => {
  for (const [active, local, disposition, expected] of [
    [false, false, "low-risk", undefined],
    [true, true, "low-risk", "local"],
    [true, false, "operator", "held"],
    [true, false, "low-risk", "publish"],
  ] as const) {
    const q = new Queue(":memory:");
    const task = { ...t };
    if (local) delete task.publish;
    q.add(task);
    onOutcome(q, task, "review", "patch", undefined, active);
    onOutcome(q, reviewer(task), "ready", "", {
      verdict: "approve",
      report: "reviewed",
      publication: copy,
      disposition,
    });
    assert.equal(flow(q, task)?.stage, expected);
    if (active) assert.equal(flow(q, task)?.digest, digest("patch"));
    q.db.close();
  }
});
test("pause blocks delivery and interrupted remote writes are held, never replayed", async () => {
  const q = new Queue(":memory:");
  q.add(t);
  onOutcome(q, t, "review", "patch", undefined, true);
  q.db.exec("UPDATE deliveries SET stage='publishing',updated=0");
  advance(q, () => false);
  assert.equal(flow(q, t)?.stage, "publishing");
  advance(q, () => true);
  assert.equal(flow(q, t)?.stage, "held");
  advance(q, () => true);
  // Reconciliation is supervisor work. It must not page the operator.
  let count = 0;
  await notify(
    q,
    { release: "fixture", paused: false, delivery: true },
    {
      send: () => {
        count++;
        return true;
      },
      policy: {
        windows: "urgent",
        showProject: true,
        link: false,
        reminderHours: 0,
        summaryHour: null,
      },
    },
  );
  assert.equal(count, 0);
  q.db.close();
});
test("reconstruct only reviewed files without staging unreviewed worktree bytes", () => {
  const cwd = mkdtempSync(join(tmpdir(), "publication-"));
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd,
      stdio: "pipe",
      windowsHide: true,
      encoding: "utf8",
    }).trim();
  git("init", "-q");
  git("config", "core.autocrlf", "false");
  writeFileSync(join(cwd, "app.py"), "original\n");
  git("add", "app.py");
  git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "-qm",
    "base",
  );
  const task: Task = {
    ...t,
    project: "cantori-attendance",
    base: git("rev-parse", "HEAD"),
    paths: ["app.py"],
  };
  writeFileSync(join(cwd, "app.py"), "reviewed\n");
  const patch = git("diff") + "\n";
  writeFileSync(join(cwd, "app.py"), "different\n");
  const c = candidate(task, patch, cwd);
  assert.equal(
    Buffer.from(c.additions[0]!.contents, "base64").toString(),
    "reviewed\n",
  );
  assert.equal(git("diff", "--cached"), "");
  assert.throws(
    () => candidate({ ...task, paths: ["wrong.py"] }, patch, cwd),
    /Unapproved/,
  );
});

test("stale draft repair waits for a verified sync and spends one attempt on the same edits", () => {
  const q = new Queue(":memory:");
  const patch = "original edits",
    tip = "d".repeat(40),
    now = Date.now();
  q.add(t);
  onOutcome(q, t, "review", patch, undefined, true);
  q.db
    .prepare(
      "UPDATE deliveries SET stage='held',pr=73,head=?,tree=?,attempt=2,feedback='fix the failing assertion'",
    )
    .run(head, tree);
  q.db.exec("UPDATE jobs SET status='held'");
  save(q, "draft:" + t.id, "yes");
  const at = new Date(now + 1000).toISOString();
  const request = {
    kind: "issue",
    c: {
      id: 1,
      user: { id: 23229242, type: "User", login: "richard-berg" },
      body: "/conductor repair +1",
      created_at: at,
      updated_at: at,
    },
  };
  const send = (dirty = false) =>
    ingestFeedback(
      q,
      t,
      flow(q, t)!,
      { ...target, draft: true },
      tip,
      now,
      [request],
      () => true,
      dirty,
    );
  send(true);
  assert.equal(flow(q, t)?.stage, "held");
  request.c.id++;
  send();
  assert.equal(flow(q, t)?.stage, "held");
  // A correction recorded before migration retains exactly its original grant.
  save(q, "requested-repair:" + t.id, head);
  save(q, "grant:" + t.id, head + ":" + flow(q, t)!.digest);
  q.db.exec("UPDATE deliveries SET stage='refresh'");
  const prior = flow(q, t)!;
  assert.equal(prior.stage, "refresh");
  assert.equal(prior.attempt, 2);
  assert.throws(() => send());
  assert.equal(q.db.prepare("SELECT count(*) n FROM jobs").get()?.n, 1);
  const next = { ...t, id: "refreshed", base: tip };
  assert.throws(
    () => carryRepair(q, prior, next, "different edits"),
    /inputs changed/,
  );
  save(q, "freeze:" + t.id, head);
  assert.throws(() => carryRepair(q, prior, next, patch), /inputs changed/);
  q.db.prepare("DELETE FROM controls WHERE name=?").run("freeze:" + t.id);
  carryRepair(q, prior, next, patch);
  q.add(next);
  q.db.prepare("UPDATE jobs SET status='review' WHERE id=?").run(next.id);
  q.db
    .prepare("UPDATE deliveries SET job=?,stage='sync',feedback=NULL")
    .run(next.id);
  const syncing = flow(q, next)!;
  const synced = "e".repeat(40);
  finishSync(q, next, syncing, synced, "f".repeat(40));
  assert.throws(() => finishSync(q, next, syncing, synced, "f".repeat(40)));
  const waiting = flow(q, next)!;
  assert.equal(waiting.head, synced);
  assert.equal(waiting.stage, "repair");
  assert.equal(waiting.feedback, "fix the failing assertion");
  assert.equal(control(q, "approved:" + t.id), undefined);
  repair(q, next, waiting, waiting.feedback!, patch);
  assert.equal(
    q.db.prepare("SELECT attempt FROM deliveries").get()?.attempt,
    3,
  );
  assert.equal(
    q.db.prepare("SELECT count(*) n FROM jobs WHERE status='queued'").get()?.n,
    1,
  );
  q.db.close();
});

test("empty, private and generic findings stay quiet even during repeated review", () => {
  const q = new Queue(":memory:");
  const patch = "diff --git a/x b/x\n+++ b/x\n@@ -1 +1 @@\n+line";
  const note = {
    path: "x",
    line: 1,
    summary: "Review is on hold. Two automatic repair attempts remain.",
  };
  for (const findings of [
    [],
    [note],
    [{ ...note, summary: "Inspect /tmp/private/log before continuing." }],
    [{ ...note, summary: "Read https://example.com/private for the details." }],
  ]) {
    assert.deepEqual(publicFindings("review", findings, patch), []);
  }
  postReview(
    q,
    target,
    endpoint(() => assert.fail("unexpected GitHub call")),
    "Review on hold",
    [],
  );
  q.db.close();
});
for (const mode of ["native", "managed"] as const) {
  test(
    mode +
      " queue keeps notices private across restart without consuming feedback",
    (ctx) => {
      const s = scenario(ctx);
      let q = s.q;
      q.add(t);
      onOutcome(q, t, "review", "patch", undefined, true);
      q.db
        .prepare("UPDATE deliveries SET pr=73,head=?,tree=?,stage='held'")
        .run(head, tree);
      const writes: string[] = [];
      const comments: {
        id: number;
        user: { login: string; type: string; id: number };
        body: string;
        created_at: string;
        updated_at: string;
      }[] = [];
      const time = "2026-02-01T00:00:00Z";
      const api = endpoint((url, method, data) => {
        if (url === "pulls/73") return { ...pr, comments: comments.length };
        if (url === "pulls/73/reviews?per_page=100") return [];
        if (url === "issues/73/comments?per_page=100") return comments;
        if (method) {
          writes.push(method + " " + url);
          const body = (data as { body: string }).body;
          if (method === "POST")
            comments.push({
              id: 8,
              user: { login: author(), type: "Bot", id: 47 },
              body,
              created_at: time,
              updated_at: time,
            });
          else comments[0]!.body = body;
          return comments[0];
        }
        return remote(url);
      });
      const send = () =>
        sendNotice(q, { ...target, discussion: tracked(q, target) }, api);
      for (const kind of [
        "position",
        "refresh",
        "retest",
        "retry",
        "resolved",
      ] as const) {
        integrationNotice(q, t.id, head, { mode, kind });
        integrationNotice(q, t.id, base, { mode, kind: "ejected" });
        send();
      }
      assert.deepEqual(writes, []);
      integrationNotice(q, t.id, head, { mode, kind: "ejected" });
      send();
      assert.equal(comments.length, 0);
      assert.ok(control(q, "local-status:" + t.id));
      s.restart();
      q = s.q;
      integrationNotice(q, t.id, head, { mode, kind: "ejected" });
      send();
      assert.deepEqual(writes, []);
      const user = { login: "richard-berg", type: "User", id: 23229242 };
      const reply = {
        id: 9,
        user,
        body: "Keep this human reply.",
        created_at: time,
        updated_at: time,
      };
      const command = { ...reply, id: 10, body: "/conductor hold" };
      comments.push(reply, command);
      const fresh = untracked(
        q,
        target,
        comments.map((c) => ({ kind: "issue", c })),
      );
      assert.deepEqual(
        fresh.map((x) => x.c.id),
        [9, 10],
      );
      ingestFeedback(q, t, flow(q, t)!, target, base, 0, fresh, () => true);
      send();
      assert.equal(control(q, "freeze:" + t.id), undefined);
      assert.deepEqual(writes, []);
      assert.equal(reply.body, "Keep this human reply.");
      assert.deepEqual(
        untracked(
          q,
          target,
          comments.map((c) => ({ kind: "issue", c })),
        ),
        [],
      );
      integrationNotice(q, t.id, head, { mode, kind: "resolved" });
      send();
      send();
      assert.deepEqual(writes, []);
      queueNotice(q, t.id, "approve");
      sendNotice(
        q,
        { ...target, head: base, discussion: tracked(q, target) },
        api,
      );
      assert.ok(control(q, "pr-action:" + t.id));
      comments[0]!.body = "Edited elsewhere";
      assert.throws(
        () =>
          untracked(
            q,
            target,
            comments.map((c) => ({ kind: "issue", c })),
          ),
        /edited/,
      );
      assert.deepEqual(writes, []);
    },
  );

  test(
    mode +
      " review publication skips empty findings, rejects stale findings and groups duplicate corrections",
    () => {
      const q = new Queue(":memory:");
      const patch = "diff --git a/x b/x\n+++ b/x\n@@ -1 +1 @@\n+line";
      q.add(t);
      onOutcome(q, t, "review", patch, undefined, true);
      q.db.prepare("UPDATE deliveries SET pr=73,head=?,tree=?").run(head, tree);
      const f = flow(q, t)!;
      const never = endpoint(() => assert.fail("unexpected GitHub call"));
      reportBlockers(q, t, f, target, never, patch);
      assert.equal(control(q, "reported:" + t.id), head);
      assert.throws(
        () => reportBlockers(q, t, f, { ...target, head: base }, never, patch),
        /Stale/,
      );
      save(q, "reported:" + t.id, base);
      const note = {
        path: "x",
        line: 1,
        summary: "Preserve the value when saving a correction fails.",
      };
      const notes = publicFindings("architecture", [note, note], patch);
      const user = { login: author(), type: "Bot", id: 78 };
      const review = {
        id: 1,
        user,
        body: "Please address the following findings.",
        state: "COMMENTED",
        commit_id: head,
      };
      const inline = {
        id: 2,
        user,
        ...notes[0],
        commit_id: head,
        pull_request_review_id: 1,
      };
      let posted = 0;
      const api = endpoint((url, method, data) => {
        if (url === "pulls/73") return { ...pr, review_comments: posted };
        if (url === "pulls/73/reviews" && method === "POST") {
          assert.deepEqual(data, {
            event: "COMMENT",
            commit_id: head,
            body: review.body,
            comments: [notes[0]],
          });
          posted++;
          return review;
        }
        if (url === "pulls/73/reviews?per_page=100")
          return posted ? [review] : [];
        if (url === "pulls/73/comments?per_page=100") return [inline];
        return remote(url);
      });
      const dest = { ...target, discussion: tracked(q, target) };
      for (let i = 0; i < 2; i++)
        reportBlockers(q, t, f, dest, api, patch, notes);
      assert.equal(posted, 1);
      assert.equal(
        q.db.prepare("SELECT count(*) n FROM discussion").get()?.n,
        2,
      );
      q.db.close();
    },
  );
}
for (const race of [
  "clean",
  "unconfirmed",
  "edited",
  "conflict",
  "lost reply",
  "unsupported",
  "moved at conversion",
] as const)
  test(
    "a late target push before admission survives restart · " + race,
    (ctx) => {
      const s = scenario(ctx);
      const task: Task = {
        ...t,
        issue: 1,
        boardDigest: "a".repeat(64),
        regression: true,
        paths: [path, "packages/synthetic/src/generate.test.ts"],
      };
      delete task.publish;
      s.q.add(task);
      s.q.db.exec("UPDATE jobs SET status='ready'");
      s.q.db
        .prepare(
          "INSERT INTO deliveries(root,job,project,branch,pr,head,tree,digest,stage,updated,attempt) VALUES(?,?,?,?,73,?,?,?,'ci',?,1)",
        )
        .run(
          task.id,
          task.id,
          task.project,
          target.branch,
          head,
          tree,
          digest("patch"),
          s.now,
        );
      save(s.q, "draft:" + task.id, "no");
      save(s.q, "publication:" + task.id, JSON.stringify(copy));
      save(s.q, "approved:" + task.id, head);
      const tip = "d".repeat(40);
      const live = { ...pr, node_id: "PR", base: { ...pr.base, sha: tip } };
      let trusted = base;
      const api = endpoint((url, method = "GET", body) => {
        assert.equal(method, "GET");
        if (url === "pulls/73") {
          if (race !== "unconfirmed") trusted = tip;
          return live;
        }
        if (url === "pulls/73/reviews?per_page=100") return [];
        return remote(url);
      });
      if (race !== "unsupported")
        Object.assign(api, {
          redraftAtHead: (id: string, expected: string) => {
            assert.equal(id, "PR");
            assert.equal(expected, head);
            if (race === "moved at conversion")
              live.head = { ...live.head, sha: base };
            if (expected !== live.head.sha) throw Error("Head changed");
            s.effect("redraft", expected);
            if (race === "lost reply") throw Error("Lost redraft response");
            return { isDraft: true, headRefOid: expected };
          },
        });
      const unexpected = () => assert.fail("Unexpected delivery operation");
      const run = () =>
        advance(s.q, () => true, Infinity, false, {
          poll() {},
          discussion: unexpected,
          trustedTip: () => trusted,
          assertBoardCurrent() {},
          sealedPatch: () => "patch",
          prepare: unexpected,
          inspect,
          github: () => api,
          confirmSync: unexpected,
          tree: unexpected,
          authenticate() {},
          change: unexpected,
          sync: unexpected,
        });
      run();
      const stage = () => flow(s.q, task)?.stage;
      if (race === "unconfirmed") {
        assert.equal(stage(), "held");
        assert.equal(s.effects.length, 0);
        assert.equal(control(s.q, "ambiguous:" + task.id), undefined);
        return;
      }
      assert.equal(
        stage(),
        "ci",
        JSON.stringify(s.q.db.prepare("SELECT detail FROM notices").all()),
      );
      assert.equal(s.effects.length, 0);
      s.restart();
      save(s.q, "freeze:" + task.id, head);
      run();
      assert.equal(stage(), "ci");
      assert.equal(s.effects.length, 0);
      s.q.db
        .prepare("DELETE FROM controls WHERE name=?")
        .run("freeze:" + task.id);
      if (race === "edited") live.head = { ...live.head, sha: base };
      if (race === "conflict") live.mergeable = false;
      run();
      s.restart();
      if (race !== "clean") {
        assert.equal(stage(), "held");
        assert.equal(
          control(s.q, "ambiguous:" + task.id),
          race === "lost reply" || race === "moved at conversion"
            ? "yes"
            : undefined,
        );
        run();
        assert.equal(s.effects.length, race === "lost reply" ? 1 : 0);
        return;
      }
      assert.equal(
        stage(),
        "refresh",
        JSON.stringify(s.q.db.prepare("SELECT detail FROM notices").all()),
      );
      assert.equal(control(s.q, "approved:" + task.id), undefined);
      assert.equal(control(s.q, "draft:" + task.id), "yes");
      assert.equal(flow(s.q, task)?.attempt, 1);
      assert.equal(flow(s.q, task)?.pr, 73);
      assert.equal(flow(s.q, task)?.head, head);
      assert.equal(s.effects.length, 1);
      assert.equal(s.effects[0]?.value, head);
    },
  );
test("the last managed tip check distinguishes advancement from edits and conflicts", () => {
  const tip = "d".repeat(40);
  const verify = (pull: Pull) =>
    merge(
      target,
      endpoint((path, method = "GET") => {
        assert.equal(method, "GET");
        if (path === "pulls/73") return pull;
        if (path === "commits/main") return { sha: tip };
        return remote(path);
      }),
    );
  assert.throws(() => verify(pr), BaseChanged);
  const moved = { ...pr, base: { ...pr.base, sha: tip } };
  assert.throws(() => verify(moved), BaseChanged);
  assert.throws(
    () => verify({ ...moved, head: { ...pr.head, sha: base } }),
    /PR ownership/,
  );
  assert.throws(() => verify({ ...moved, body: "edited" }), /PR ownership/);
  assert.throws(() => verify({ ...pr, mergeable: false }), MergeConflict);
});

for (const fault of [
  "root",
  "job",
  "predecessor",
  "withdrew",
  "late",
  "duplicate",
  "healthy",
  "lost",
]) {
  test(
    "a held draft review respects lineage and live authority across restart · " +
      fault,
    (ctx) => {
      const s = scenario(ctx);
      const root = t.id + "-root",
        prev = t.id + "-prior";
      for (const id of [t.id, root, prev]) s.q.add({ ...t, id });
      s.q.db.exec("UPDATE jobs SET status='held'");
      s.q.db
        .prepare("INSERT INTO integrations(job,previous) VALUES(?,?)")
        .run(t.id, prev);
      s.q.db
        .prepare(
          "INSERT INTO deliveries(root,job,project,branch,pr,head,tree,digest,stage,updated,attempt) VALUES(?,?,?,?,73,?,?,?,'held',?,1)",
        )
        .run(
          root,
          t.id,
          t.project,
          target.branch,
          head,
          tree,
          digest("patch"),
          s.now,
        );
      save(s.q, "draft:" + root, "yes");
      const id = { root, job: t.id, predecessor: prev }[fault];
      if (id) {
        save(s.q, "ambiguous:" + id, "yes");
        save(s.q, "publication:" + root, JSON.stringify(copy));
        const mock = endpoint((url, method = "GET") => {
          assert.equal(method, "GET");
          if (url === "pulls/73")
            return {
              ...pr,
              draft: true,
              comments: 0,
              review_comments: 0,
              base: { ...pr.base, sha: t.base },
            };
          if (url.endsWith("?per_page=100")) return [];
          throw Error("unexpected call " + url);
        });
        for (let i = 0; i < 2; i++) {
          poll(s.q, t, flow(s.q, t)!, () => true, mock);
          assert.equal(flow(s.q, t)?.stage, "held");
          s.restart();
        }
      }
      let active = true;
      const api = endpoint((url, method, body) => {
        assert.equal(url, "pulls/73/reviews");
        assert.equal(method, "POST");
        s.effect("review", body);
        if (fault === "lost") throw Error("Lost reply");
      });
      const run = () =>
        heldReview(
          s.q,
          flow(s.q, t)!,
          () => active,
          api,
          (guarded) => {
            if (fault === "late") save(s.q, "veto:" + prev, "yes");
            if (fault === "withdrew") active = false;
            if (fault === "duplicate") assert.throws(() => run());
            guarded("pulls/73/reviews", "POST", {
              commit_id: head,
              event: "COMMENT",
            });
            save(s.q, "reported:" + t.id, head);
          },
        );
      if (fault === "healthy" || fault === "duplicate") run();
      else assert.throws(run);
      s.restart();
      for (let i = 0; i < 2; i++) assert.throws(run);
      assert.equal(
        s.effects.length,
        ["duplicate", "healthy", "lost"].includes(fault) ? 1 : 0,
      );
    },
  );
}
