import { test } from "node:test";
import assert from "node:assert/strict";
import { reviewPin, saveReview } from "../src/review-history.ts";
import { Queue } from "../src/state.ts";
import {
  flow,
  onOutcome,
  poll,
  revision,
  save,
  target,
  advance,
  current,
  control,
  registerBuildReview,
} from "../src/delivery.ts";
import { reconcile, refreshed } from "../src/reconcile.ts";
import { conflictFiles, retryConflict } from "../src/replay.ts";
import {
  description,
  digest,
  inspect,
  confirmSync,
  type Pull,
  type Endpoint,
} from "../src/publisher.ts";
import { author } from "../src/identity.ts";
import type { Task } from "../src/policy.ts";

const base = "a".repeat(40),
  main = "b".repeat(40),
  head = "c".repeat(40),
  tree = "d".repeat(40);
const branch = "conductor/" + "a".repeat(24),
  path = "src/commands.py";
const repo = {
  id: 1510616676,
  full_name: "richard-berg/beancount-household",
  node_id: "repo",
};
const task: Task = {
  id: "board-beancount-household-36",
  project: "beancount-household",
  issue: 36,
  work: "issue",
  kind: "build",
  boardDigest: "b".repeat(64),
  objective: "Add business command",
  base,
  priority: 1,
  paths: [path],
  create: [],
};
const copy = {
  title: "Add business command for local users",
  summary:
    "Business accounts now support local bookkeeping commands for the next quarter.",
  verification:
    "Tests cover personal and business accounts and a combined report.",
};
function setup() {
  const q = new Queue(":memory:");
  q.add(task);
  q.add({ ...task, id: task.id + "-review", kind: "review", parent: task.id });
  q.db.exec("UPDATE jobs SET status='ready'");
  onOutcome(q, task, "review", "original", undefined, true);
  q.db
    .prepare(
      "UPDATE deliveries SET branch=?,stage='publish',pr=73,head=?,tree=?",
    )
    .run(branch, head, tree);
  save(q, "publication:" + task.id, JSON.stringify(copy));
  save(
    q,
    "review-snapshot:" + task.id,
    JSON.stringify({ base, tree, patch: digest("original"), commit: head }),
  );
  revision(q, task, flow(q, task)!);
  q.db.exec("UPDATE deliveries SET stage='review'");
  const pin = reviewPin(q, task);
  saveReview(
    q,
    pin,
    "review",
    [
      {
        job: task.id + "-review",
        role: "review",
        verdict: "approve",
        disposition: "low-risk",
        findings: [],
        resolved: [],
      },
    ],
    {
      revision: pin.revision,
      action: "final-review",
      reason: "approved",
      blockers: [],
      followUps: [],
      advice: [],
      dismissed: [],
    },
  );
  q.db.exec("UPDATE deliveries SET stage='publish'");
  const pull: Pull = {
    ...description(target(q, task, flow(q, task)!)),
    number: 73,
    node_id: "PR",
    state: "open",
    user: { login: author() },
    draft: true,
    merged: false,
    base: { ref: "main", sha: main, repo },
    head: { ref: branch, sha: head, repo },
    labels: [],
    assignees: [],
    comments: 0,
    review_comments: 0,
    mergeable: false,
    mergeable_state: "dirty",
  };
  const api: Endpoint = <T>(url: string, method = "GET") => {
    assert.equal(method, "GET");
    if (url === "pulls/73") return pull as T;
    if (url === "git/commits/" + head) return { tree: { sha: tree } } as T;
    if (url === "commits/" + head + "/check-runs?per_page=100")
      return { total_count: 0, check_runs: [] } as T;
    if (url === "commits/" + head + "/status?per_page=100")
      return { sha: head, state: "pending", total_count: 0, statuses: [] } as T;
    if (url.endsWith("?per_page=100")) return [] as T;
    throw Error("unexpected " + url);
  };
  const io = {
    trustedTip: () => main,
    assertBoardCurrent: () => {},
    inspect,
    github: () => api,
    sealedPatch: () => "original",
    prepare: () => "eligible",
    replayPatch: () => ({ patch: "original", files: [path] }),
    verify: async () => {
      throw Error("unexpected clean replay");
    },
    snapshot: () => ({ commit: head, tree, patch: "original" }),
  };
  return { q, pull, api, io };
}
test("a reviewed board draft with a moved base uses the bounded conflict worker on the same PR", async () => {
  const { q, api, io } = setup();
  const old = flow(q, task)!;
  poll(q, task, old, () => true, api);
  assert.equal(flow(q, task)?.stage, "refresh");
  await reconcile(q, () => true, io);
  const next = refreshed(task, main);
  assert.deepEqual(conflictFiles(q, next.id), [path]);
  assert.equal(flow(q, next)?.pr, 73);
  assert.equal(flow(q, next)?.stage, "repairing");
  current(q, next, io);
  await reconcile(q, () => true, io);
  assert.equal(
    q.db.prepare("SELECT turns FROM refresh_budget").get()?.turns,
    1,
  );
  q.db.close();
});
const resolved = "e".repeat(40),
  merged = "f".repeat(40);
const change = {
  tree: resolved,
  additions: [
    { path, contents: Buffer.from("business + upstream\n").toString("base64") },
  ],
};
async function verified(approved = true) {
  const { q, api, io, pull } = setup();
  poll(q, task, flow(q, task)!, () => true, api);
  await reconcile(q, () => true, io);
  const next = refreshed(task, main);
  q.db.prepare("UPDATE jobs SET status='review' WHERE id=?").run(next.id);
  registerBuildReview(q, next, "combined", true);
  assert.equal(flow(q, next)?.stage, "review");
  poll(q, next, flow(q, next)!, () => true, api);
  assert.equal(flow(q, next)?.stage, "review");
  assert.ok(
    q.db
      .prepare(
        "SELECT 1 FROM jobs WHERE status='queued' AND json_extract(task,'$.subject')=?",
      )
      .get(next.id),
  );
  if (approved) {
    const pin = reviewPin(q, next);
    const reviewer: Task = {
      ...next,
      id: next.id + "-review",
      kind: "review",
      parent: next.id,
    };
    q.add(reviewer);
    q.db
      .prepare("UPDATE jobs SET status='ready' WHERE id IN (?,?)")
      .run(next.id, reviewer.id);
    saveReview(
      q,
      pin,
      "review",
      [
        {
          job: reviewer.id,
          role: "review",
          verdict: "approve",
          disposition: "low-risk",
          findings: [],
          resolved: [],
        },
      ],
      {
        revision: pin.revision,
        action: "final-review",
        reason: "approved",
        blockers: [],
        followUps: [],
        advice: [],
        dismissed: [],
      },
    );
    save(
      q,
      "review-snapshot:" + next.id,
      JSON.stringify({
        base: main,
        tree: resolved,
        patch: digest("combined"),
        commit: resolved,
      }),
    );
    onOutcome(q, reviewer, "ready", "", {
      report: "ok",
      verdict: "approve",
      disposition: "low-risk",
    });
    assert.equal(flow(q, next)?.stage, "publish");
  }
  const writes: string[] = [];
  const commit = {
    sha: merged,
    tree: { sha: resolved },
    parents: [{ sha: head }, { sha: main }],
  };
  const remote: Endpoint = <T>(url: string, method = "GET", body?: unknown) => {
    if (method === "GET") {
      if (url === "git/commits/" + main)
        return { sha: main, tree: { sha: base } } as T;
      if (url === "git/commits/" + merged) return commit as T;
      if (url === "commits/main") return { sha: main } as T;
      if (url === "git/ref/heads/" + branch)
        return {
          ref: "refs/heads/" + branch,
          object: { type: "commit", sha: head },
        } as T;
      return api<T>(url, method, body);
    }
    writes.push(url);
    assert.equal(method, "POST");
    if (url === "git/trees") {
      assert.deepEqual(body, {
        base_tree: base,
        tree: [
          {
            path,
            mode: "100644",
            type: "blob",
            content: "business + upstream\n",
          },
        ],
      });
      return { sha: resolved } as T;
    }
    if (url === "git/commits") {
      assert.deepEqual(body, {
        message: "Merge main and resolve conflicts",
        tree: resolved,
        parents: [head, main],
      });
      return commit as T;
    }
    assert.equal(url, "graphql");
    assert.deepEqual((body as { variables: unknown }).variables, {
      input: {
        repositoryId: "repo",
        clientMutationId: merged,
        refUpdates: [
          {
            name: "refs/heads/" + branch,
            beforeOid: head,
            afterOid: merged,
            force: false,
          },
        ],
      },
    });
    pull.head.sha = merged;
    pull.mergeable = true;
    pull.mergeable_state = "clean";
    return { data: { updateRefs: { clientMutationId: merged } } } as T;
  };
  const run = (endpoint: Endpoint = remote, tip = main) =>
    advance(q, () => true, Infinity, false, {
      ...io,
      trustedTip: () => tip,
      sealedPatch: () => "combined",
      poll: () => {},
      discussion: () => {},
      github: () => endpoint,
      authenticate: () => {},
      change: () => change,
      tree: () => resolved,
      confirmSync,
      sync() {
        throw Error("ordinary sync cannot resolve conflicts");
      },
    });
  return { q, run, pull, next, writes, remote, io };
}
test("only the exact verified two-parent commit can resume fresh review, including after restart", async () => {
  const { q, run, next, writes, io, remote } = await verified();
  run();
  assert.deepEqual(writes, ["git/trees", "git/commits", "graphql"]);
  assert.equal(flow(q, next)?.stage, "sync");
  assert.equal(control(q, "conflict-head:" + next.id), merged);
  q.recover(Date.now());
  run();
  const f = flow(q, next)!;
  assert.equal(f.stage, "refresh");
  assert.equal(control(q, "rereview:" + next.id), merged);
  assert.equal(f.pr, 73);
  assert.equal(f.tree, resolved);
  assert.equal(f.head, merged);
  assert.equal(f.branch, branch);
  assert.equal(f.digest, digest("combined"));
  assert.equal(f.attempt, 0);
  assert.equal(control(q, "approved:" + f.root), undefined);
  assert.equal(q.db.prepare("SELECT count(*) n FROM revisions").get()?.n, 2);
  assert.equal(writes.length, 3);
  const final = refreshed(next, main, true);
  await reconcile(q, () => true, {
    ...io,
    github: () => remote,
    sealedPatch: () => "combined",
    replayPatch: () => ({ patch: "combined", files: [] }),
    verify: async (job, _, record) => {
      assert.deepEqual(job, final);
      record("combined");
      return "combined";
    },
  });
  assert.equal(flow(q, final)?.stage, "draft");
  run();
  assert.equal(flow(q, final)?.stage, "review");
  assert.equal(reviewPin(q, final).head, merged);
  assert.equal(
    q.db.prepare("SELECT status FROM jobs WHERE id=?").get(final.id + "-review")
      ?.status,
    "queued",
  );
  assert.equal(writes.length, 3);
  q.db.close();
});
test("ownership changes and unconfirmed writes never retry the branch update", async () => {
  for (const fault of [
    "moved head",
    "moved base",
    "lost reply",
    "veto",
    "tree",
    "checks",
    "stale approval",
    "changed repository",
    "changed topic",
    "changed discussion",
    "competing assignment",
  ]) {
    const { q, run, pull, remote, next, writes } = await verified();
    if (fault === "stale approval")
      save(q, "review-snapshot:" + next.id, "null");
    if (fault === "changed repository") pull.base.repo = { ...repo, id: 0 };
    if (fault === "changed topic") pull.head.ref = "someone-else";
    if (fault === "changed discussion") pull.comments = 1;
    if (fault === "competing assignment") q.add({ ...task, id: "duplicate" });
    const intercept: Endpoint = <T>(
      url: string,
      method?: string,
      body?: unknown,
    ) => {
      if (fault === "checks" && url.endsWith("check-runs?per_page=100"))
        return {
          total_count: 1,
          check_runs: [
            { head_sha: head, status: "completed", conclusion: "failure" },
          ],
        } as T;
      if (
        writes.length === 2 &&
        fault === "moved head" &&
        url.startsWith("git/ref/")
      )
        return {
          ref: "refs/heads/" + branch,
          object: { type: "commit", sha: base },
        } as T;
      if (
        writes.length === 2 &&
        fault === "moved base" &&
        url === "commits/main"
      )
        return { sha: base } as T;
      const response = remote<T>(url, method, body);
      if (url === "graphql" && fault === "lost reply") throw Error("timeout");
      if (url === "git/trees" && fault === "veto")
        save(q, "veto:" + task.id, "yes");
      if (url === "git/trees" && fault === "tree") return { sha: base } as T;
      return response;
    };
    run(intercept);
    assert.equal(flow(q, next)?.stage, "held", fault);
    assert.equal(writes.includes("graphql"), fault === "lost reply", fault);
    if (fault === "lost reply")
      assert.equal(control(q, "ambiguous:" + next.id), "yes");
    const count = writes.length;
    q.recover(Date.now());
    run();
    assert.equal(writes.length, count);
    q.db.close();
  }
});
test("another commit with matching parents and tree cannot be adopted after an acknowledged update", async () => {
  const { q, run, next, writes, remote, pull } = await verified();
  run();
  const other = "8".repeat(40);
  pull.head.sha = other;
  run(<T>(url: string, method?: string, body?: unknown) => {
    if (url === "git/commits/" + other)
      return {
        sha: other,
        tree: { sha: resolved },
        parents: [{ sha: head }, { sha: main }],
      } as T;
    return remote<T>(url, method, body);
  });
  assert.equal(flow(q, next)?.stage, "held");
  assert.equal(flow(q, next)?.head, head);
  assert.equal(control(q, "ambiguous:" + next.id), "yes");
  assert.equal(writes.length, 3);
  q.db.close();
});
test("a newer main supersedes an unpublished resolution without advancing the PR", async () => {
  const { q, run, next, writes } = await verified();
  run(undefined, "2".repeat(40));
  assert.equal(flow(q, task)?.stage, "refresh");
  assert.equal(flow(q, task)?.digest, digest("original"));
  assert.equal(flow(q, task)?.head, head);
  assert.equal(flow(q, next), undefined);
  assert.deepEqual(writes, []);
  q.db.close();
});
test("existing holds, stale review, incomplete evidence and exhausted budgets keep the PR intact", async () => {
  for (const fault of [
    "veto",
    "freeze",
    "ambiguous",
    "review-stop",
    "requested-repair",
    "stale review",
    "unverified",
    "exhausted",
    "missing snapshot",
    "deleted upstream",
  ]) {
    const { q, io, api } = setup();
    if (fault === "stale review")
      q.db.exec("DELETE FROM controls WHERE name LIKE 'review-round:%'");
    else if (fault === "unverified")
      q.db.exec("UPDATE jobs SET status='held' WHERE id LIKE '%-review'");
    else if (fault === "exhausted")
      q.db
        .prepare("INSERT INTO refresh_budget VALUES(?,?,1,6,0)")
        .run(task.id, Date.now());
    else if (fault === "missing snapshot")
      io.snapshot = () => ({ commit: head, tree: main, patch: "original" });
    else if (fault === "deleted upstream")
      io.prepare = () => "scope does not match pinned files";
    else save(q, fault + ":" + task.id, "yes");
    poll(q, task, flow(q, task)!, () => true, api);
    await reconcile(q, () => true, io);
    assert.equal(flow(q, task)?.stage, "held", fault);
    assert.equal(
      q.db.prepare("SELECT count(*) n FROM refresh_conflicts").get()?.n,
      0,
    );
    q.db.close();
  }
});
test("one failed offline verification can retry within the same published repair budget", async () => {
  const { q, io, api } = setup();
  poll(q, task, flow(q, task)!, () => true, api);
  await reconcile(q, () => true, io);
  const next = refreshed(task, main);
  q.db.prepare("UPDATE jobs SET status='held' WHERE id=?").run(next.id);
  assert.equal(retryConflict(q, next, "verification failed"), true);
  const id = String(q.db.prepare("SELECT job FROM deliveries").get()?.job);
  current(q, { ...next, id }, io);
  assert.equal(retryConflict(q, { ...next, id }, "verification failed"), false);
  assert.equal(flow(q, { ...next, id })?.head, head);
  assert.equal(flow(q, { ...next, id })?.attempt, 0);
  q.db.close();
});
test("a ready PR stays untouched until the private resolution has independent approval", async () => {
  const { q, api, pull } = setup();
  save(q, "draft:" + task.id, "no");
  q.db.exec("UPDATE deliveries SET stage='ci'");
  pull.draft = false;
  poll(q, task, flow(q, task)!, () => true, api);
  assert.equal(flow(q, task)?.stage, "refresh");
  assert.equal(control(q, "draft:" + task.id), "no");
  q.db.close();
  const pending = await verified(false);
  pending.run();
  assert.equal(flow(pending.q, pending.next)?.stage, "review");
  assert.deepEqual(pending.writes, []);
  pending.q.db.close();
  const approved = await verified();
  save(approved.q, "draft:" + task.id, "no");
  approved.pull.draft = false;
  const writes: string[] = [];
  approved.run(<T>(url: string, method?: string, body?: unknown) => {
    if (url === "graphql") {
      assert.equal(method, "POST");
      assert.match(
        (body as { query: string }).query,
        /convertPullRequestToDraft/,
      );
      writes.push(url);
      return {
        data: {
          convertPullRequestToDraft: {
            pullRequest: { isDraft: true, headRefOid: head },
          },
        },
      } as T;
    }
    return approved.remote<T>(url, method, body);
  });
  assert.deepEqual(writes, ["graphql"]);
  assert.equal(flow(approved.q, approved.next)?.stage, "publish");
  assert.equal(control(approved.q, "draft:" + task.id), "yes");
  assert.equal(flow(approved.q, approved.next)?.head, head);
  approved.q.db.close();
});
test("commit statuses and non-green checks must not disappear behind a fresh head", async () => {
  for (const fault of [
    "failure",
    "pending",
    "error",
    "truncated",
    "foreign",
    "skipped",
    "neutral",
  ]) {
    const { q, run, next, writes, remote } = await verified();
    run(<T>(url: string, method?: string, body?: unknown) => {
      if (["skipped", "neutral"].includes(fault)) {
        if (url.endsWith("check-runs?per_page=100"))
          return {
            total_count: 1,
            check_runs: [
              {
                name: "unit",
                app: { id: 15368 },
                head_sha: head,
                status: "completed",
                conclusion: fault,
              },
            ],
          } as T;
      } else if (url.endsWith("/status?per_page=100"))
        return {
          sha: fault === "foreign" ? main : head,
          total_count: fault === "truncated" ? 2 : 1,
          state: ["foreign", "truncated"].includes(fault) ? "success" : fault,
          statuses: [
            {
              context: "license/cla",
              state: ["foreign", "truncated"].includes(fault)
                ? "success"
                : fault,
            },
          ],
        } as T;
      return remote<T>(url, method, body);
    });
    assert.equal(flow(q, next)?.stage, "held", fault);
    assert.deepEqual(writes, [], fault);
    q.db.close();
  }
});
test("a clean ready PR on a stale base still uses the normal draft conversion and replay", async () => {
  const { q, io, api, pull } = setup();
  pull.mergeable = true;
  pull.mergeable_state = "clean";
  pull.draft = false;
  q.db.exec("UPDATE deliveries SET stage='ci'");
  save(q, "draft:" + task.id, "no");
  const writes: string[] = [];
  const remote: Endpoint = <T>(
    url: string,
    method?: string,
    body?: unknown,
  ) => {
    if (url === "graphql") {
      assert.equal(method, "POST");
      assert.match(
        (body as { query: string }).query,
        /convertPullRequestToDraft/,
      );
      writes.push(url);
      pull.draft = true;
      return {
        data: {
          convertPullRequestToDraft: {
            pullRequest: { isDraft: true, headRefOid: head },
          },
        },
      } as T;
    }
    return api<T>(url, method, body);
  };
  advance(q, () => true, Infinity, false, {
    ...io,
    poll: (queue, t, f, active) => poll(queue, t, f, active, remote),
    discussion: () => {},
    github: () => remote,
    authenticate: () => {},
    change: () => change,
    tree: () => resolved,
    confirmSync,
    sync() {
      throw Error("no sync during redraft");
    },
  });
  assert.deepEqual(writes, ["graphql"]);
  assert.equal(flow(q, task)?.stage, "refresh");
  assert.equal(control(q, "draft:" + task.id), "yes");
  await reconcile(q, () => true, {
    ...io,
    github: () => remote,
    replayPatch: () => ({ patch: "original", files: [] }),
    verify: async (_job, _, record) => {
      record("original");
      return "original";
    },
  });
  const next = refreshed(task, main);
  assert.equal(flow(q, next)?.stage, "draft");
  assert.equal(conflictFiles(q, next.id), undefined);
  assert.equal(flow(q, next)?.pr, 73);
  assert.deepEqual(writes, ["graphql"]);
  q.db.close();
});
