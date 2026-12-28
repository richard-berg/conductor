import { feedbackProtection } from "../src/feedback-protection.ts";
import { configuredRoute } from "../src/native-queue.ts";
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Queue } from "../src/state.ts";
import {
  operator,
  activity,
  discussionDigest,
  record,
  refreshDiscussion,
  type Activity,
} from "../src/discussion.ts";
import {
  feedbackBoundary,
  acknowledgeFeedback,
  feedbackPreview,
  productFeedback,
  reconcileFeedback,
} from "../src/product-feedback.ts";
import {
  flow,
  ingestFeedback,
  routeCorrection,
  repair,
  revision,
  feedbackContext,
  save,
  control,
} from "../src/delivery.ts";
import {
  description,
  digest,
  type Endpoint,
  type Pull,
  type Target,
} from "../src/publisher.ts";
import {
  integrate,
  reserveIntegration,
  entry,
  reconcileEntry,
  mergeFeedback,
} from "../src/integration.ts";
import { decision } from "../src/decision.ts";
import { inbox } from "../src/inbox.ts";
import { spec } from "../src/registry.ts";
import { personalTactus } from "./scenario.ts";
import type { Task } from "../src/policy.ts";

const head = "a".repeat(40),
  base = "b".repeat(40),
  tree = "c".repeat(40),
  fixed = "d".repeat(40);
const project = "tactus",
  root = "fixture",
  path = "packages/synthetic/src/generate.ts";
const user = { id: operator, login: "richard-berg", type: "User" };
const actor = { __typename: "User", login: user.login, databaseId: operator };
const repo = {
  id: 1413816771,
  get full_name() {
    return spec(project).repository;
  },
};
const origin = Date.parse("2026-01-01T00:00:00Z");
const at = (s: number) => new Date(origin + s * 1000).toISOString();
const task: Task = {
  id: root,
  project,
  kind: "build",
  base,
  paths: [path],
  objective: "Check generated API",
  publish: true,
  priority: 1,
};
type Comment = Activity["c"];
function fixture(t: TestContext) {
  const url = "https://api.github.com/repos/" + repo.full_name;
  const dir = mkdtempSync(join(tmpdir(), "feedback-test-"));
  const open = () => new Queue(join(dir, "queue.db"));
  let q = open();
  t.after(() => {
    q.db.close();
    rmSync(dir, { recursive: true });
  });
  q.add(task);
  q.db.prepare("UPDATE jobs SET status='ready'").run();
  const d: Target = {
    root,
    project,
    pr: 11,
    head,
    tree,
    base,
    branch: "conductor/" + "1".repeat(24),
    draft: false,
    copy: {
      title: "Check generated API",
      summary:
        "Validate every generated API call against the registered contract.",
      verification: "The generated API fixtures passed.",
    },
  };
  const p: Pull = {
    number: 11,
    node_id: "node",
    head: { ref: d.branch, repo, sha: head },
    base: { ref: "main", repo, sha: base },
    ...description(d),
    draft: false,
    state: "open",
    merged: false,
    user,
    labels: [],
    assignees: [],
    comments: 0,
    review_comments: 0,
    mergeable: true,
    mergeable_state: "clean",
  };
  q.db
    .prepare(
      "INSERT INTO deliveries(root,project,job,stage,branch,pr,head,tree,digest,updated) VALUES(?,?,?,'ci',?,11,?,?,?,?)",
    )
    .run(root, project, root, d.branch, head, tree, digest("patch"), origin);
  q.db
    .prepare("INSERT INTO revisions VALUES(?,?,?,?,?,?,?)")
    .run(root, root, head, base, tree, 11, origin);
  save(q, "draft:" + root, "no");
  feedbackBoundary(q, root, origin);
  const issues: Comment[] = [],
    reviews: Comment[] = [],
    lines: Comment[] = [];
  const threads = new Map<
    number,
    { id: string; isResolved: boolean; resolvedBy: typeof actor | null }
  >();
  const edits = new Map<number, string>();
  const group = <T>(nodes: T[]) => ({ nodes, totalCount: nodes.length });
  const issue = (id: number, s = id) => {
    issues.push({
      id,
      user,
      body: "Question " + id,
      created_at: at(s),
      updated_at: at(s),
      issue_url: url + "/issues/11",
    });
    p.comments++;
  };
  const review = (
    id: number,
    state: string,
    s = id,
    commit_id = p.head.sha,
  ) => {
    reviews.push({
      id,
      user,
      state,
      commit_id,
      body: "Review " + id,
      submitted_at: at(s),
      created_at: at(s),
      pull_request_url: url + "/pulls/11",
    });
  };
  const line = (id: number, review: number, n: number, thread = id) => {
    lines.push({
      id,
      user,
      body: n === 100 ? "Use API X" : "Extract shared logic",
      created_at: at(1),
      updated_at: at(1),
      path,
      line: n,
      original_line: n,
      start_line: n === 350 ? 300 : n,
      side: "RIGHT",
      diff_hunk: "@@ -96 +96 @@\n+Y()",
      original_commit_id: p.head.sha,
      pull_request_review_id: review,
      pull_request_url: url + "/pulls/11",
    });
    p.review_comments++;
    threads.set(id, { id: "T" + thread, isResolved: false, resolvedBy: null });
  };
  const graph = () => ({
    data: {
      repository: {
        databaseId: repo.id,
        nameWithOwner: repo.full_name,
        pullRequest: {
          number: 11,
          headRefOid: p.head.sha,
          reviews: group(
            reviews.map((r) => ({
              databaseId: r.id,
              author: actor,
              submittedAt: r.submitted_at,
              lastEditedAt: edits.get(r.id) ?? null,
              state: r.state,
              commit: { oid: r.commit_id },
              comments: group(
                lines
                  .filter((c) => c.pull_request_review_id === r.id)
                  .map((c) => ({ databaseId: c.id })),
              ),
            })),
          ),
          reviewThreads: group(
            [...new Set([...threads.values()].map((t) => t.id))].map((id) => ({
              ...[...threads.values()].find((t) => t.id === id),
              comments: group(
                lines
                  .filter((l) => threads.get(l.id)?.id === id)
                  .map((l) => ({ databaseId: l.id })),
              ),
            })),
          ),
        },
      },
    },
  });
  const api: Endpoint = <T>(route: string, method?: string, body?: any) => {
    if (route === "graphql") {
      assert.match(body.query, /^query/);
      return graph() as T;
    }
    assert.equal(method, undefined);
    if (route === "issues/11/comments?per_page=100") return issues as T;
    if (route === "pulls/11/comments?per_page=100") return lines as T;
    if (route === "pulls/11/reviews?per_page=100") return reviews as T;
    throw Error(route);
  };
  const read = () => refreshDiscussion(q, d, p, api);
  const view = () => productFeedback(q, root, d.head!);
  const route = () =>
    routeCorrection(q, task, flow(q, task)!, d, base, () => true);
  const restart = () => {
    q.db.close();
    q = open();
  };
  return {
    get q() {
      return q;
    },
    d,
    p,
    issues,
    reviews,
    lines,
    threads,
    edits,
    issue,
    line,
    review,
    read,
    view,
    route,
    restart,
    api,
  };
}

test("pending review and its private lines disappear without a gate, command or writer", (t) => {
  const s = fixture(t);
  s.review(5, "PENDING");
  s.line(4, 5, 100);
  assert.deepEqual(s.read(), []);
  s.lines.length = s.reviews.length = s.p.review_comments = 0;
  assert.deepEqual(s.read(), []);
  assert.equal(s.view().blocked, false);
  assert.equal(flow(s.q, task)?.stage, "ci");
});
test("three comments, two threads, authenticated version clearance, reopen and edit", (t) => {
  const s = fixture(t);
  s.review(5, "COMMENTED");
  s.line(10, 5, 100);
  s.line(11, 5, 110, 10);
  s.line(12, 5, 350);
  s.read();
  assert.equal(s.view().comments.length, 4);
  const first = feedbackPreview(s.q, root);
  const thread = s.threads.get(10)!;
  thread.isResolved = true;
  thread.resolvedBy = { ...actor, databaseId: 99 };
  s.read();
  assert.equal(s.view().comments.length, 4);
  thread.isResolved = false;
  s.read();
  thread.isResolved = true;
  thread.resolvedBy = actor;
  s.read();
  s.restart();
  const current = feedbackPreview(s.q, root);
  assert.deepEqual(
    current.comments.map((v) => v.id),
    [12, 5],
  );
  const versions = current.comments.map((v) => v.version);
  assert.throws(() =>
    acknowledgeFeedback(s.q, root, first.selection, versions, () => true),
  );
  assert.throws(() =>
    acknowledgeFeedback(s.q, root, current.selection, versions, () => false),
  );
  assert.throws(() =>
    acknowledgeFeedback(
      s.q,
      root,
      current.selection,
      [versions[0]!, 999],
      () => true,
    ),
  );
  const remaining = acknowledgeFeedback(
    s.q,
    root,
    current.selection,
    [versions[0]!],
    () => true,
  );
  assert.equal(remaining.blocked, true);
  assert.deepEqual(
    remaining.comments.map((v) => v.id),
    [5],
  );
  acknowledgeFeedback(
    s.q,
    root,
    remaining.selection,
    [versions[1]!],
    () => true,
  );
  assert.equal(s.view().blocked, false);
  thread.isResolved = false;
  s.read();
  assert.deepEqual(
    s.view().comments.map((v) => v.id),
    [10, 11],
  );
  s.lines[2]!.body = "Different concern";
  s.lines[2]!.updated_at = at(9);
  s.read();
  s.read();
  assert.deepEqual(
    s.view().comments.map((v) => v.id),
    [10, 11, 12],
  );
  s.lines.pop();
  s.p.review_comments--;
  assert.throws(s.read, /missing/);
  assert.equal(s.view().incomplete, true);
  assert.equal(flow(s.q, task)?.attempt, 0);
});
test("approval excludes concurrent, accompanying, edited and later comments, even across a restart", (t) => {
  const s = fixture(t);
  for (let n = 1; n <= 15; n++) s.issue(n);
  s.read();
  assert.match(feedbackContext(s.q, task), /Question 1"/);
  assert.equal(s.view().comments.length, 15);
  s.review(23, "APPROVED", 14, base);
  s.read();
  assert.equal(s.view().comments.length, 15);
  s.review(24, "APPROVED", 14);
  s.line(20, 24, 100);
  s.read();
  assert.deepEqual(
    s.view().comments.map((v) => v.id),
    [14, 15, 20],
  );
  s.issues[0]!.body = "Changed";
  s.issues[0]!.updated_at = at(16);
  s.restart();
  s.read();
  assert.deepEqual(
    s.view().comments.map((v) => v.id),
    [14, 15, 20, 1],
  );
  s.reviews[1]!.state = "DISMISSED";
  s.read();
  assert.equal(s.view().comments.length, 17);
  assert.equal(s.q.db.prepare("SELECT count(*) n FROM jobs").get()?.n, 1);
  assert.equal(mergeFeedback(s.q, root, fixed), true);
});
test("one submitted correction across CI, pause, restart, draft update and mandatory exact re-review", (t) => {
  const s = fixture(t);
  s.review(7, "CHANGES_REQUESTED");
  s.line(9, 7, 350);
  s.line(8, 7, 100);
  save(s.q, "freeze:" + root, head);
  save(s.q, "human:" + root, "required");
  s.read();
  s.route();
  assert.equal(flow(s.q, task)?.stage, "ci");
  assert.equal(s.view().stopped, true);
  s.q.db.prepare("DELETE FROM controls WHERE name=?").run("freeze:" + root);
  s.lines.reverse();
  s.restart();
  s.read();
  s.route();
  assert.equal(flow(s.q, task)?.stage, "redraft-repair");
  const context = feedbackContext(s.q, task);
  for (const part of [
    "Review 7",
    "Use API X",
    "Extract shared logic",
    "discussion_r8",
    "pullrequestreview-7",
    '"start":300',
    '"line":350',
  ])
    assert.ok(context.includes(part));
  s.q.db.exec("UPDATE deliveries SET stage='repair'");
  save(s.q, "draft:" + root, "yes");
  const f = flow(s.q, task)!;
  repair(s.q, task, f, f.feedback!, "patch");
  assert.throws(() => repair(s.q, task, f, f.feedback!, "patch"));
  s.restart();
  s.read();
  const request = s.view().changes[0]!;
  assert.equal(request.phase, "writing");
  assert.equal(s.q.db.prepare("SELECT count(*) n FROM jobs").get()?.n, 2);
  assert.equal(
    s.q.db.prepare("SELECT attempt FROM deliveries").get()?.attempt,
    1,
  );
  assert.equal(control(s.q, "pr-action:" + root), undefined);
  const a = feedbackPreview(s.q, root);
  acknowledgeFeedback(
    s.q,
    root,
    a.selection,
    a.comments.map((c) => c.version),
    () => true,
  );
  s.review(21, "APPROVED");
  s.read();
  assert.equal(s.view().rereview, true);
  const writer = { ...task, id: request.writer! };
  const next = flow(s.q, writer)!;
  s.d.head = s.p.head.sha = fixed;
  s.q.db.prepare("UPDATE deliveries SET head=?").run(fixed);
  revision(s.q, writer, { ...next, head: fixed });
  s.q.db
    .prepare("UPDATE revisions SET created=? WHERE head=?")
    .run(origin + 22000, fixed);
  s.restart();
  s.read();
  assert.equal(mergeFeedback(s.q, root, fixed), true);
  assert.equal(s.view().changes[0]?.corrected, fixed);
  s.review(24, "APPROVED");
  s.read();
  assert.equal(s.view().blocked, false);
  assert.equal(mergeFeedback(s.q, root, head), true);
  assert.equal(control(s.q, "human:" + root), "required");
  s.edits.set(24, at(26));
  s.read();
  assert.equal(s.view().rereview, true);
});
for (const reason of [
  "stale",
  "edited",
  "scope",
  "veto",
  "exhausted",
  "active",
  "ambiguous",
  "historical",
  "missing permission",
]) {
  test("request held without a writer for " + reason, (t) => {
    const s = fixture(t);
    s.review(
      7,
      "CHANGES_REQUESTED",
      reason === "historical" ? 0 : 7,
      reason === "stale" ? fixed : head,
    );
    s.line(8, 7, 100);
    if (reason === "historical")
      s.lines[0]!.created_at = s.lines[0]!.updated_at = at(0);
    if (reason === "edited") s.edits.set(7, at(8));
    if (reason === "scope") s.lines[0]!.path = "unapproved.ts";
    if (reason === "veto") save(s.q, "review-hold:" + root, "veto");
    if (reason === "exhausted") s.q.db.exec("UPDATE deliveries SET attempt=2");
    if (reason === "active") s.q.db.exec("UPDATE jobs SET status='running'");
    if (reason === "ambiguous")
      s.q.db.exec(
        "INSERT INTO deliveries(root,project,branch,job,stage,pr,updated) VALUES('other','tactus','other','other','held',11,1)",
      );
    if (reason === "missing permission") save(s.q, "local:" + root, "yes");
    s.read();
    s.route();
    assert.equal(flow(s.q, task)?.stage, "ci");
    assert.equal(s.view().stopped, true);
    assert.ok(s.view().changes[0]?.reason);
    assert.equal(control(s.q, "requested-repair:" + root), undefined);
  });
}

test("incomplete or mixed evidence cannot trigger a correction or clear the stop", (t) => {
  const s = fixture(t);
  s.review(7, "CHANGES_REQUESTED");
  s.line(8, 7, 100);
  const mismatch: Endpoint = <T>(
    path: string,
    method?: string,
    body?: unknown,
  ) => {
    if (path === "graphql") {
      const response = s.api<any>(path, method, body);
      response.data.repository.pullRequest.reviews.nodes[0].comments
        .totalCount++;
      return response as T;
    }
    return s.api<T>(path, method, body);
  };
  assert.throws(() => refreshDiscussion(s.q, s.d, s.p, mismatch), /Incomplete/);
  assert.equal(s.view().incomplete, true);
  s.read();
  s.route();
  assert.equal(s.view().changes[0]?.phase, "routed");
  s.lines[0]!.body = "New scope";
  s.lines[0]!.updated_at = at(22);
  s.read();
  assert.equal(s.view().stopped, true);
  assert.equal(s.view().changes[0]?.phase, "inspect");
  s.p.head.sha = fixed;
  assert.throws(s.read, /target/);
  assert.equal(s.view().blocked, true);
});
test("external user and App review remain external evidence, a forged operator fails closed", (t) => {
  const s = fixture(t);
  s.review(10, "CHANGES_REQUESTED");
  s.reviews[0]!.user = { ...user, login: "someone", id: 123 };
  assert.equal(s.read().length, 1);
  s.reviews[0]!.user = { id: 4242, login: "publisher[bot]", type: "Bot" };
  assert.equal(s.read().length, 1);
  assert.equal(s.view().changes.length, 0);
  s.reviews[0]!.user = { ...user, type: "Bot" };
  assert.throws(s.read, /Unverified/);
  assert.equal(s.view().incomplete, true);
});

for (const mode of ["native", "managed"] as const) {
  test(
    mode +
      " requires enforced protection and checks for feedback at the last read",
    async (t) => {
      personalTactus(t);
      const s = fixture(t);
      const checks = spec(project).checks;
      const route =
        mode === "managed"
          ? ({ mode } as const)
          : { mode, groupChecks: checks };
      const writes: string[] = [];
      let queued = false,
        late = false,
        failed = false;
      s.d.legacyOwner = true;
      s.d.discussion = () => {};
      const api: Endpoint = <T>(path: string, method?: string, body?: any) => {
        if (method === "PUT" || body?.query.startsWith("mutation")) {
          writes.push(path);
          queued = true;
          throw Error("unconfirmed");
        }
        if (path === "pulls/11") return s.p as T;
        if (path === "graphql")
          return {
            data: {
              repository: {
                databaseId: repo.id,
                nameWithOwner: repo.full_name,
                owner: { __typename: "Organization" },
                pullRequest: {
                  id: "node",
                  headRefOid: head,
                  baseRefName: "main",
                  isMergeQueueEnabled: true,
                  isInMergeQueue: queued,
                  mergeQueueEntry: queued
                    ? { id: "queued", state: "AWAITING_CHECKS" }
                    : null,
                  timelineItems: { nodes: [] },
                },
              },
            },
          } as T;
        if (path === "rules/branches/main")
          return [
            ...(mode === "native" ? [{ type: "merge_queue" }] : []),
            {
              type: "required_status_checks",
              parameters: {
                strict_required_status_checks_policy: true,
                required_status_checks: checks.map((context) => ({
                  context,
                  integration_id: 15368,
                })),
              },
            },
          ] as T;
        if (path.startsWith("compare/"))
          return { merge_base_commit: { sha: base } } as T;
        if (path.startsWith("git/commits/"))
          return { tree: { sha: tree } } as T;
        if (path === "commits/main") return { sha: base } as T;
        if (path.includes("check-runs"))
          return {
            total_count: checks.length,
            check_runs: checks.map((name) => ({
              name,
              head_sha: head,
              app: { id: 15368 },
              status: "completed",
              conclusion: "success",
            })),
          } as T;
        if (failed) throw Error("unavailable");
        return s.api<T>(path, method, body);
      };
      api.prepareWrite = () => {
        if (late) s.issue(9);
      };
      let moved = false;
      const submit = (protectedRemote = false) =>
        integrate(
          s.q,
          s.d,
          api,
          root,
          digest("patch"),
          () => true,
          Date.now(),
          route,
          () => {
            if (moved) s.q.db.exec("UPDATE deliveries SET updated=updated+1");
            return protectedRemote;
          },
        );
      moved = true;
      assert.throws(() => submit(), /preflight changed/);
      assert.equal(flow(s.q, task)?.stage, "ci");
      assert.equal(control(s.q, "integration-protection:" + root), undefined);
      moved = false;
      assert.throws(() => submit(), /merge-time/);
      assert.equal(flow(s.q, task)?.stage, "held");
      assert.equal(entry(s.q, project), undefined);
      assert.deepEqual(writes, []);
      s.restart();
      const context = { release: "test", paused: false, delivery: true };
      const view = () => decision(s.q, root, context)!;
      assert.equal(view().protectionHold, mode);
      assert.equal(view().scheduled, false);
      assert.equal(
        view().blockers.find((b) => b.id === "integration-protection")?.owner,
        "operator",
      );
      const row = (await inbox(s.q, context, Date.now())).find(
        (r) => r.id === root,
      )!;
      assert.ok(row.blockers.some((b) => b.includes(mode + " queue")));
      assert.equal(row.category, "Needs my decision");
      s.q.db.prepare("UPDATE deliveries SET head=?").run(fixed);
      assert.equal(view().protectionHold, undefined);
      // Simulate an authorized fresh CI observation with an enforcing provider.
      s.q.db
        .prepare("UPDATE deliveries SET head=?,stage='ci',updated=updated+1")
        .run(head);
      assert.equal(view().protectionHold, undefined);
      failed = true;
      assert.throws(() => submit(true), /unavailable/);
      failed = false;
      late = true;
      assert.throws(() => submit(true), /feedback/);
      assert.equal(entry(s.q, project), undefined);
      assert.deepEqual(writes, []);
      const a = feedbackPreview(s.q, root);
      acknowledgeFeedback(
        s.q,
        root,
        a.selection,
        [a.comments[0]!.version],
        () => true,
      );
      late = false;
      assert.throws(() => submit(true), /unconfirmed/);
      assert.equal(
        entry(s.q, project)?.discussionDigest,
        discussionDigest(activity(s.p, s.api, true)),
      );
      save(s.q, "approved:" + root, head);
      s.issue(10);
      s.restart();
      reconcileEntry(s.q, project, api);
      assert.ok(!control(s.q, "approved:" + root));
      assert.equal(s.view().blocked, true);
      assert.equal(entry(s.q, project)?.head, head);
      assert.ok(control(s.q, "feedback-investigate:" + root));
      assert.throws(() => submit(true), /pending/);
      assert.equal(writes.length, 1);
    },
  );
}

for (const mode of ["native", "managed"] as const) {
  for (const event of [
    "added",
    "edited",
    "deleted",
    "unavailable",
    "reordered",
  ] as const) {
    test(
      mode +
        " confirms a landed PR once when discussion was " +
        event +
        " between polls",
      (t) => {
        const s = fixture(t);
        s.issue(1);
        s.issue(2);
        const before = discussionDigest(activity(s.p, s.api, true));
        reserveIntegration(
          s.q,
          {
            project,
            repository: repo.id,
            mode,
            root,
            job: root,
            branch: "main",
            pr: 11,
            head,
            base,
            tree,
            digest: digest("patch"),
            at: origin,
            feedbackEnforced: true,
            discussionDigest: before,
          },
          () => true,
        );
        assert.ok(!JSON.stringify(entry(s.q, project)).includes("Question"));
        save(s.q, "approved:" + root, head);
        if (event === "added") s.issue(3);
        if (event === "edited") s.issues[0]!.body = "/conductor repair";
        if (event === "deleted") {
          s.issues.pop();
          s.p.comments--;
        }
        if (event === "reordered") s.issues.reverse();
        const sha = "e".repeat(40);
        const writes: string[] = [];
        const api: Endpoint = <T>(route: string, method?: string) => {
          if (method && method !== "GET") writes.push(route);
          if (route === "pulls/11")
            return {
              ...s.p,
              merged: true,
              state: "closed",
              merge_commit_sha: sha,
            } as T;
          if (route === "git/commits/" + sha)
            return { tree: { sha: tree }, parents: [{ sha: base }] } as T;
          if (route === "compare/" + sha + "...main")
            return { merge_base_commit: { sha } } as T;
          if (event === "unavailable") throw Error("offline");
          return s.api<T>(route, method);
        };
        s.restart();
        assert.equal(reconcileEntry(s.q, project, api), sha);
        assert.equal(flow(s.q, task)?.stage, "merged");
        assert.equal(entry(s.q, project), undefined);
        s.restart();
        assert.equal(reconcileEntry(s.q, project, api), undefined);
        assert.deepEqual(writes, []);
        const alerts = s.q.db
          .prepare(
            "SELECT detail FROM notices WHERE job=? AND detail LIKE '%merged. Discussion%'",
          )
          .all(root);
        assert.equal(alerts.length, event === "reordered" ? 0 : 1);
        if (event !== "reordered") {
          assert.ok(!control(s.q, "approved:" + root));
          assert.match(
            String(alerts[0]!.detail),
            event === "unavailable"
              ? /could not be verified/
              : /changed since admission/,
          );
        }
      },
    );
  }
}

test("historical reviews retain integrity without hiding a new correction after restart", (t) => {
  const s = fixture(t);
  s.review(3, "COMMENTED");
  s.line(4, 3, 100);
  record(s.q, s.d, { kind: "review", c: s.reviews[0]! }, "feedback");
  record(s.q, s.d, { kind: "inline", c: s.lines[0]! }, "feedback");
  s.restart();
  s.review(7, "CHANGES_REQUESTED");
  s.line(8, 7, 350);
  assert.deepEqual(s.read(), []);
  s.restart();
  s.read();
  s.route();
  assert.deepEqual(
    s.view().changes.map((r) => [r.review, r.phase]),
    [[7, "routed"]],
  );
  assert.deepEqual(
    s.view().comments.map((v) => v.id),
    [8],
  );
  assert.equal(s.q.db.prepare("SELECT count(*) n FROM discussion").get()?.n, 2);
  s.reviews[0]!.body = "Changed historical review";
  assert.throws(s.read, /discussion edited/);
  assert.equal(s.view().incomplete, true);
});

test("historical exclusions cannot hide an additional GraphQL review", (t) => {
  const s = fixture(t);
  s.review(3, "COMMENTED");
  record(s.q, s.d, { kind: "review", c: s.reviews[0]! }, "feedback");
  s.review(7, "CHANGES_REQUESTED");
  const mismatch: Endpoint = <T>(
    path: string,
    method?: string,
    body?: unknown,
  ) => {
    if (path !== "graphql") return s.api<T>(path, method, body);
    const result = s.api<any>(path, method, body);
    const page = result.data.repository.pullRequest.reviews;
    page.nodes.push({ ...page.nodes[1], databaseId: 99 });
    page.totalCount++;
    return result as T;
  };
  assert.throws(
    () => refreshDiscussion(s.q, s.d, s.p, mismatch),
    /Incomplete operator reviews/,
  );
  assert.equal(s.view().incomplete, true);
  assert.equal(s.view().changes.length, 0);
});

for (const stage of ["repair", "redraft-repair", "refresh"]) {
  test(
    "overlapping corrections share the unstarted " +
      stage +
      " route across restart",
    (t) => {
      const s = fixture(t);
      if (stage !== "redraft-repair") {
        s.d.draft = s.p.draft = true;
        save(s.q, "draft:" + root, "yes");
      }
      const route = () =>
        routeCorrection(
          s.q,
          task,
          flow(s.q, task)!,
          s.d,
          stage === "refresh" ? fixed : base,
          () => true,
        );
      s.review(7, "CHANGES_REQUESTED");
      s.read();
      route();
      const original = flow(s.q, task)!;
      assert.equal(original.stage, stage);
      s.review(10, "CHANGES_REQUESTED");
      s.line(11, 10, 100);
      s.read();
      s.restart();
      save(s.q, "freeze:" + root, head);
      route();
      assert.equal(s.view().stopped, true);
      assert.deepEqual(
        s.view().changes.map((r) => r.phase),
        ["routed", "pending"],
      );
      s.q.db.prepare("DELETE FROM controls WHERE name=?").run("freeze:" + root);
      s.read();
      route();
      s.restart();
      s.read();
      route();
      assert.deepEqual(flow(s.q, task), original);
      assert.deepEqual(
        s.view().changes.map((r) => r.phase),
        ["routed", "routed"],
      );
      assert.equal(s.view().stopped, false);
      assert.equal(s.view().rereview, true);
      assert.equal(s.q.db.prepare("SELECT count(*) n FROM jobs").get()?.n, 1);
      assert.match(feedbackContext(s.q, task), /Review 10/);
      if (stage !== "repair") return;
      repair(s.q, task, original, original.feedback!, "patch");
      assert.throws(() =>
        repair(s.q, task, original, original.feedback!, "patch"),
      );
      s.restart();
      s.read();
      const changes = s.view().changes;
      assert.deepEqual(
        changes.map((r) => r.phase),
        ["writing", "writing"],
      );
      assert.ok(changes[0]!.writer);
      assert.equal(changes[0]!.writer, changes[1]!.writer);
      assert.equal(
        s.q.db.prepare("SELECT attempt FROM deliveries").get()?.attempt,
        1,
      );
      assert.equal(s.q.db.prepare("SELECT count(*) n FROM jobs").get()?.n, 2);
    },
  );
}

test("joining a route repeats scope and ownership checks", (t) => {
  const s = fixture(t);
  s.review(7, "CHANGES_REQUESTED");
  s.read();
  s.route();
  s.review(10, "CHANGES_REQUESTED");
  s.line(11, 10, 100);
  s.lines[0]!.path = "unapproved.ts";
  s.read();
  s.restart();
  s.route();
  assert.deepEqual(
    s.view().changes.map((r) => r.phase),
    ["routed", "pending"],
  );
  assert.equal(s.view().stopped, true);
  assert.equal(flow(s.q, task)?.attempt, 0);
  assert.equal(s.q.db.prepare("SELECT count(*) n FROM jobs").get()?.n, 1);
});

test("edited request requires explicit authenticated reconciliation of current evidence and approval", (t) => {
  const s = fixture(t);
  s.review(7, "CHANGES_REQUESTED");
  s.read();
  s.reviews[0]!.body = "Revised concern";
  s.edits.set(7, at(8));
  s.read();
  const before = feedbackPreview(s.q, root);
  assert.throws(() =>
    reconcileFeedback(s.q, root, before.selection, 7, () => true),
  );
  s.review(9, "APPROVED");
  s.read();
  s.restart();
  const stale = feedbackPreview(s.q, root);
  assert.equal(stale.stopped, true);
  assert.equal(stale.inspections[0]?.approval?.id, 9);
  s.reviews[0]!.body = "Another revision";
  s.edits.set(7, at(10));
  s.read();
  assert.throws(() =>
    reconcileFeedback(s.q, root, stale.selection, 7, () => true),
  );
  assert.equal(feedbackPreview(s.q, root).inspections[0]?.approval, null);
  s.review(12, "APPROVED");
  s.issue(13);
  s.read();
  save(s.q, "freeze:" + root, head);
  save(s.q, "human:" + root, "required");
  const current = feedbackPreview(s.q, root);
  assert.throws(() =>
    reconcileFeedback(s.q, root, current.selection, 7, () => false),
  );
  assert.throws(() =>
    reconcileFeedback(s.q, root, current.selection, 99, () => true),
  );
  assert.throws(() =>
    acknowledgeFeedback(
      s.q,
      root,
      current.selection,
      [current.inspections[0]!.evidence[0]!.version],
      () => true,
    ),
  );
  const result = reconcileFeedback(s.q, root, current.selection, 7, () => true);
  assert.equal(result.stopped, false);
  assert.equal(result.rereview, false);
  assert.deepEqual(
    result.comments.map((c) => c.id),
    [13],
  );
  assert.equal(result.blocked, true);
  assert.throws(() =>
    reconcileFeedback(s.q, root, current.selection, 7, () => true),
  );
  s.restart();
  s.read();
  assert.equal(s.view().changes[0]?.phase, "resolved");
  assert.equal(productFeedback(s.q, root, fixed).rereview, true);
  assert.equal(control(s.q, "freeze:" + root), head);
  assert.equal(control(s.q, "human:" + root), "required");
  assert.equal(control(s.q, "approved:" + root), undefined);
  assert.equal(flow(s.q, task)?.attempt, 0);
  s.edits.set(12, at(14));
  s.read();
  assert.equal(s.view().changes[0]?.phase, "inspect");
  assert.equal(s.view().stopped, true);
});

test("superseding an edited routed request retires its unstarted repair without releasing other stops", (t) => {
  const s = fixture(t);
  s.review(7, "CHANGES_REQUESTED");
  s.read();
  s.route();
  s.edits.set(7, at(8));
  s.read();
  s.review(10, "APPROVED");
  s.review(11, "CHANGES_REQUESTED");
  s.read();
  s.restart();
  const preview = feedbackPreview(s.q, root);
  reconcileFeedback(s.q, root, preview.selection, 7, () => true);
  s.restart();
  s.read();
  assert.deepEqual(
    s.view().changes.map((r) => r.phase),
    ["resolved", "pending"],
  );
  assert.equal(s.view().stopped, true);
  assert.equal(flow(s.q, task)?.stage, "held");
  assert.equal(flow(s.q, task)?.attempt, 0);
  assert.equal(control(s.q, "requested-repair:" + root), undefined);
  assert.equal(s.q.db.prepare("SELECT count(*) n FROM jobs").get()?.n, 1);
});

test("a retired conversation command is audited once across a restart", (t) => {
  const s = fixture(t);
  s.issue(1);
  s.issues[0]!.body = "> **/conductor repair +1**";
  const fresh = s.read();
  assert.equal(fresh.length, 1);
  ingestFeedback(
    s.q,
    task,
    flow(s.q, task)!,
    s.d,
    base,
    origin,
    fresh,
    () => true,
  );
  s.restart();
  assert.deepEqual(s.read(), []);
  assert.equal(s.view().blocked, false);
  assert.equal(
    s.q.db
      .prepare(
        "SELECT count(*) n FROM discussion WHERE outcome='retired command'",
      )
      .get()?.n,
    1,
  );
  assert.equal(s.q.db.prepare("SELECT count(*) n FROM jobs").get()?.n, 1);
  assert.equal(flow(s.q, task)?.attempt, 0);
  assert.equal(control(s.q, "grant:" + root), undefined);
  assert.equal(control(s.q, "requested-repair:" + root), undefined);
  assert.doesNotMatch(feedbackContext(s.q, task), /conductor repair/);
});

test("wrapped retired input never clears feedback or starts a repair", (t) => {
  const s = fixture(t);
  s.issue(1);
  s.issues[0]!.body = "The worker / conductor handshake drops retry events.";
  s.read();
  for (const [i, text] of [
    "_/conductor approve_",
    "~~/conductor approve~~",
    "> /conductor approve.",
  ].entries()) {
    s.review(3 + i, "APPROVED");
    s.reviews.at(-1)!.body = text;
    s.read();
    assert.equal(s.view().comments.length, 1);
  }
  s.review(7, "CHANGES_REQUESTED");
  s.reviews.at(-1)!.body = "/conductor repair +1";
  s.read();
  assert.equal(s.view().changes[0]?.phase, "inspect");
  assert.equal(s.view().stopped, true);
  s.restart();
  s.read();
  assert.doesNotMatch(feedbackContext(s.q, task), /\/conductor repair/);
  assert.match(feedbackContext(s.q, task), /handshake drops retry/);
  assert.equal(mergeFeedback(s.q, root, head), true);
  assert.equal(flow(s.q, task)?.attempt, 0);
});

test("a real finding alongside retired input retains the feedback gate", (t) => {
  const s = fixture(t);
  s.issue(1);
  s.issues[0]!.body = "Check the header. /conductor hold";
  s.read();
  assert.equal(s.view().comments.length, 1);
  assert.match(feedbackContext(s.q, task), /Check the header/);
  assert.doesNotMatch(feedbackContext(s.q, task), /\/conductor hold/);
  assert.equal(mergeFeedback(s.q, root, head), true);
});

function rulesFixture(mode: "managed" | "native") {
  const thread = {
    type: "pull_request",
    ruleset_id: 92,
    ruleset_source: repo.full_name,
    ruleset_source_type: "Repository",
    parameters: { required_review_thread_resolution: true },
  };
  const rule = {
    id: 92,
    source: repo.full_name,
    source_type: "Repository",
    enforcement: "active",
    target: "branch",
    current_user_can_bypass: "never",
    bypass_actors: [] as unknown[],
    rules: [structuredClone(thread)],
  };
  const checks = spec(project).checks;
  const rules = [
    thread,
    {
      type: "required_status_checks",
      parameters: {
        strict_required_status_checks_policy: true,
        required_status_checks: checks.map((context) => ({
          context,
          integration_id: 15368,
        })),
      },
    },
    ...(mode === "native" ? [{ type: "merge_queue" }] : []),
  ];
  const api: Endpoint = <T>(path: string) => {
    if (path === "rules/branches/main") return rules as T;
    if (path === "rulesets/92") return rule as T;
    throw Error("Unexpected read");
  };
  return { rule, thread, api };
}

test("review resolution must be effective on this branch and enforced without bypass", (t) => {
  personalTactus(t);
  const target = {
    project,
    branch: "main",
    repository: repo.id,
    mode: "managed" as const,
  };
  const allowed = (s: ReturnType<typeof rulesFixture>) =>
    feedbackProtection(target, s.api);
  assert.equal(allowed(rulesFixture("managed")), true);
  assert.equal(allowed(rulesFixture("native")), false);
  assert.equal(
    feedbackProtection(target, () => {
      throw Error("Offline");
    }),
    false,
  );
  for (const change of [
    ({ thread }) =>
      (thread.parameters.required_review_thread_resolution = false),
    ({ thread }) => (thread.ruleset_source = "other/tactus"),
    ({ thread }) => (thread.ruleset_source_type = "Organization"),
    ({ rule }) => rule.bypass_actors.push({ actor_type: "Integration" }),
    ({ rule }) => Reflect.deleteProperty(rule, "bypass_actors"),
    ({ rule }) => (rule.current_user_can_bypass = "always"),
    ({ rule }) => (rule.source = "other/tactus"),
    ({ rule }) => rule.id++,
    ({ rule }) => (rule.enforcement = "evaluate"),
    ({ rule }) =>
      (rule.rules[0]!.parameters.required_review_thread_resolution = false),
  ] as ((s: ReturnType<typeof rulesFixture>) => unknown)[]) {
    const s = rulesFixture("managed");
    change(s);
    assert.equal(allowed(s), false, String(change));
  }
});

for (const mode of ["managed", "native"] as const) {
  test(
    mode +
      " uses the final read for ordinary comments and keeps reviews blocking",
    (t) => {
      personalTactus(t);
      const s = fixture(t);
      const current = configuredRoute(project)!;
      const original = structuredClone(current);
      const checks = spec(project).checks;
      if (mode === "native") {
        Object.assign(current, { mode, groupChecks: checks });
        t.after(() => {
          Reflect.deleteProperty(current, "groupChecks");
          Object.assign(current, original);
        });
      }
      const policy = rulesFixture(mode);
      const writes: string[] = [];
      s.d.legacyOwner = true;
      s.d.discussion = () => {};
      let merged = false;
      const sha = "e".repeat(40);
      const api: Endpoint = <T>(path: string, method?: string, body?: any) => {
        if (method === "PUT" || body?.query.startsWith("mutation")) {
          writes.push(path);
          throw Error("lost reply");
        }
        if (path === "pulls/11")
          return (
            merged
              ? { ...s.p, merged: true, state: "closed", merge_commit_sha: sha }
              : s.p
          ) as T;
        if (path === "graphql")
          return {
            data: {
              repository: {
                databaseId: repo.id,
                nameWithOwner: repo.full_name,
                owner: { __typename: "Organization" },
                pullRequest: {
                  id: "node",
                  headRefOid: head,
                  baseRefName: "main",
                  isMergeQueueEnabled: true,
                  isInMergeQueue: writes.length > 0,
                  mergeQueueEntry: writes.length
                    ? { id: "entry", state: "AWAITING_CHECKS" }
                    : null,
                  timelineItems: {
                    nodes: [],
                    pageInfo: { hasPreviousPage: false },
                  },
                },
              },
            },
          } as T;
        if (path.startsWith("rules")) return policy.api<T>(path);
        if (path.startsWith("compare/"))
          return { merge_base_commit: { sha: merged ? sha : base } } as T;
        if (path.startsWith("git/commits/"))
          return { tree: { sha: tree }, parents: [{ sha: base }] } as T;
        if (path === "commits/main") return { sha: base } as T;
        if (path.includes("check-runs"))
          return {
            total_count: checks.length,
            check_runs: checks.map((name) => ({
              name,
              head_sha: head,
              app: { id: 15368 },
              status: "completed",
              conclusion: "success",
            })),
          } as T;
        return s.api<T>(path, method, body);
      };
      const submit = () =>
        integrate(s.q, s.d, api, root, digest("patch"), () => true, Date.now());
      api.prepareWrite = () => s.issue(6);
      assert.throws(submit, /feedback/);
      assert.equal(writes.length, 0);
      const a = feedbackPreview(s.q, root);
      acknowledgeFeedback(
        s.q,
        root,
        a.selection,
        [a.comments[0]!.version],
        () => true,
      );
      delete api.prepareWrite;
      assert.throws(submit, /lost reply/);
      assert.ok(entry(s.q, project)?.reviewDigest);
      s.issue(7);
      s.restart();
      reconcileEntry(s.q, project, api);
      s.restart();
      reconcileEntry(s.q, project, api);
      assert.ok(!control(s.q, "feedback-investigate:" + root));
      const alerts = () =>
        s.q.db
          .prepare(
            "SELECT id FROM notices WHERE detail LIKE '%comments after admission%'",
          )
          .all();
      assert.equal(alerts().length, 1);
      if (mode === "native") {
        s.review(8, "CHANGES_REQUESTED");
        reconcileEntry(s.q, project, api);
        assert.ok(control(s.q, "feedback-investigate:" + root));
        assert.ok(entry(s.q, project));
      } else {
        merged = true;
        assert.equal(reconcileEntry(s.q, project, api), sha);
        assert.equal(
          s.q.db
            .prepare(
              "SELECT id FROM notices WHERE detail LIKE '%merged. Discussion%'",
            )
            .all().length,
          0,
        );
      }
      assert.equal(alerts().length, 1);
      assert.equal(writes.length, 1);
    },
  );
}
