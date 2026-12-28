import { author } from "../src/identity.ts";
import {
  poll,
  integrationWait,
  save,
  control,
  flow,
  target,
  sendNotice,
} from "../src/delivery.ts";
import type { Task } from "../src/policy.ts";
import test from "node:test";
import { managedCandidate, managedIncident } from "./managed-incident.ts";
import assert from "node:assert/strict";
import { personalOnions, personalTactus, scenario } from "./scenario.ts";
import {
  description,
  MergeConflict,
  type Target,
  type Endpoint,
} from "../src/publisher.ts";
import { spec } from "../src/registry.ts";
import {
  integrate,
  reconcileEntry,
  entries,
  entry,
  integrationObservations,
  TargetHold,
} from "../src/integration.ts";
import { targetFor, pollMain } from "../src/watch-main.ts";
import { enqueueRefusal, route } from "../src/native-queue.ts";

const denial = {
  type: "UNPROCESSABLE",
  path: ["enqueuePullRequest"],
  message: "Pull request Cannot update this protected ref.",
};
const refusal = {
  data: { enqueuePullRequest: null },
  errors: [denial],
};
const failedGh = { status: 1, signal: null, stdout: JSON.stringify(refusal) };

for (const outcome of [
  "ejected",
  "merged",
  "changed",
  "incident",
  "rejected",
  "rejected with entry",
  "rejected after event",
  "rejected after observation",
  "rejected after local change",
  "rejected after head change",
  "rejected after timeout",
])
  test(
    "native queue " + outcome + " across restart without managed fallback",
    (t) => {
      personalTactus(t);
      const s = scenario(t),
        project = "tactus",
        config = spec(project);
      const repo = { full_name: config.repository, id: 1413816771 };
      const head = "c".repeat(40),
        base = "a".repeat(40);
      const d: Target = {
        project,
        root: "review",
        pr: 11,
        base,
        head,
        tree: "tree",
        branch: "topic",
        legacyOwner: true,
        copy: {
          title: "Fix a fixture",
          summary: "Supply the missing output in the integration test fixture.",
          verification: "The full offline suite passed.",
        },
      };
      const p = {
        number: 11,
        node_id: "node",
        user: { id: 23229242, type: "User", login: "richard-berg" },
        base: { ref: "main", sha: base, repo },
        head: { ref: "topic", sha: head, repo },
        ...description(d),
        state: "open",
        draft: false,
        merged: false,
        labels: [],
        assignees: [],
        comments: 0,
        review_comments: 0,
        mergeable: true,
        mergeable_state: "clean",
        merge_commit_sha: "landed",
      };
      const queuedAt = new Date(s.now).toISOString();
      const mergeQueue = { id: "queue" };
      const enqueuer = { id: "publisher", login: author() };
      const added = {
        __typename: "AddedToMergeQueueEvent",
        id: "added",
        createdAt: queuedAt,
        mergeQueue,
        enqueuer,
      };
      const groupEntry = {
        id: "group",
        state: "AWAITING_CHECKS",
        enqueuedAt: queuedAt,
        mergeQueue,
        enqueuer,
      };
      const removed = {
        __typename: "RemovedFromMergeQueueEvent",
        id: "event",
        reason: "branch_protection_failure",
        beforeCommit: null,
        createdAt: queuedAt,
        mergeQueue,
      };
      const pr = {
        id: "node",
        headRefOid: head,
        baseRefName: "main",
        isMergeQueueEnabled: true,
        isInMergeQueue: false,
        mergeQueueEntry: null as null | { id: string; state: string },
        timelineItems: {
          pageInfo: { hasPreviousPage: false },
          nodes: [] as unknown[],
        },
      };
      const remote = {
        databaseId: repo.id,
        nameWithOwner: repo.full_name,
        owner: { __typename: "User" },
        pullRequest: pr,
      };
      let managed = false;
      const api: Endpoint = <T>(
        path: string,
        method?: string,
        body?: any,
      ): T => {
        if (path === "graphql") {
          if (body.query.startsWith("mutation")) {
            s.effect("enqueue", body.variables.input);
            if (outcome.startsWith("rejected")) {
              if (outcome === "rejected") {
                assert.equal(
                  enqueueRefusal({ query: "query" }, failedGh),
                  undefined,
                );
                for (const error of [
                  { ...failedGh, status: null },
                  { ...failedGh, code: "ETIMEDOUT" },
                  { ...failedGh, signal: "SIGTERM" },
                  { ...failedGh, stdout: "", stderr: failedGh.stdout },
                  { ...failedGh, stdout: failedGh.stdout.slice(0, -1) },
                ])
                  assert.equal(enqueueRefusal(body, error), undefined);
                for (const result of [
                  { ...refusal, data: null },
                  {
                    ...refusal,
                    data: {
                      enqueuePullRequest: { mergeQueueEntry: groupEntry },
                    },
                  },
                  { ...refusal, errors: [denial, denial] },
                  { ...refusal, errors: [{ ...denial, type: "FORBIDDEN" }] },
                  {
                    ...refusal,
                    errors: [
                      {
                        ...denial,
                        path: ["enqueuePullRequest", "mergeQueueEntry"],
                      },
                    ],
                  },
                  {
                    ...refusal,
                    errors: [{ ...denial, message: "Another error" }],
                  },
                ])
                  assert.equal(
                    enqueueRefusal(body, {
                      ...failedGh,
                      stdout: JSON.stringify(result),
                    }),
                    undefined,
                  );
              }
              if (outcome === "rejected with entry") {
                pr.isInMergeQueue = true;
                pr.mergeQueueEntry = groupEntry;
              }
              if (outcome === "rejected after event")
                pr.timelineItems.nodes.push(added, removed);
              if (outcome === "rejected after observation")
                save(s.q, "native-state:job", "waiting");
              if (outcome === "rejected after local change")
                s.q.db.exec(
                  "UPDATE merge_entries SET payload=json_set(payload,'$.at',0)",
                );
              if (outcome === "rejected after head change") p.head.sha = base;
              if (outcome === "rejected after timeout")
                throw Error(denial.message);
              return enqueueRefusal(body, failedGh) as T;
            }
            pr.isInMergeQueue = true;
            pr.mergeQueueEntry = { id: "group", state: "AWAITING_CHECKS" };
            throw Error("timeout");
          }
          return { data: { repository: remote } } as T;
        }
        assert.ok(!method || method === "GET");
        const data: Record<string, unknown> = {
          "pulls/11": p,
          "pulls/11/reviews": [],
          "issues/11/comments?per_page=100": [],
          "pulls/11/comments?per_page=100": [],
          "pulls/11/reviews?per_page=100": [],
          ["compare/" + base + "..." + head]: {
            merge_base_commit: { sha: base },
          },
          ["git/commits/" + head]: { tree: { sha: d.tree } },
          "rules/branches/main": [
            ...(managed ? [] : [{ type: "merge_queue" }]),
            {
              type: "required_status_checks",
              parameters: {
                strict_required_status_checks_policy: managed,
                required_status_checks: config.checks.map((context) => ({
                  context,
                  integration_id: 15368,
                })),
              },
            },
          ],
          "commits/main": { sha: base },
          ["commits/" + head + "/check-runs?per_page=100"]: {
            total_count: config.checks.length,
            check_runs: config.checks.map((name) => ({
              name,
              app: { id: 15368 },
              status: "completed",
              conclusion: "success",
              head_sha: head,
            })),
          },
          "compare/landed...main": { merge_base_commit: { sha: "landed" } },
        };
        if (!(path in data)) throw Error(path);
        return data[path] as T;
      };
      s.q.db
        .prepare(
          "INSERT INTO deliveries(root,job,project,branch,pr,head,tree,digest,stage,updated) VALUES('review','job',?,'topic',11,?,'tree','digest','ci',?)",
        )
        .run(project, head, s.now);
      assert.equal(route(project).mode, "managed");
      const send = () =>
        integrate(
          s.q,
          d,
          api,
          "job",
          "digest",
          () => true,
          s.now,
          {
            mode: "native",
            groupChecks: config.checks,
          },
          () => true,
        );
      assert.throws(send, /organization/);
      remote.owner.__typename = "Organization";
      p.mergeable = false;
      assert.throws(send, /conflict/);
      p.mergeable = true;
      if (outcome === "ejected") {
        pr.timelineItems.nodes = [{ id: "unknown", reason: "CHECKS_FAILED" }];
        assert.throws(send, /incomplete native queue removal/);
        pr.timelineItems.nodes = [];
        assert.equal(entry(s.q, project), undefined);
        assert.equal(s.effects.length, 0);
      }
      if (outcome.startsWith("rejected")) {
        save(s.q, "approved:review", head);
        if (outcome !== "rejected") {
          assert.throws(send, /conflicting|changed|protected ref/);
          s.restart();
          assert.ok(entry(s.q, project));
          assert.equal(
            s.q.db.prepare("SELECT stage FROM deliveries").get()?.stage,
            "merging",
          );
          assert.equal(
            control(s.q, "approved:review"),
            outcome === "rejected after head change" ? undefined : head,
          );
          assert.equal(
            s.q.db.prepare("SELECT count(*) n FROM notices").get()?.n,
            0,
          );
          assert.equal(s.effects.length, 1);
          return;
        }
        send();
        s.restart();
        assert.equal(entry(s.q, project), undefined);
        assert.equal(reconcileEntry(s.q, project, api), undefined);
        assert.equal(control(s.q, "approved:review"), undefined);
        assert.equal(control(s.q, "ejected:review:" + head), undefined);
        assert.equal(
          s.q.db.prepare("SELECT stage FROM deliveries").get()?.stage,
          "held",
        );
        assert.match(
          integrationObservations(s.q).get("review")!,
          /PR #11.*rejected by branch protection/,
        );
        assert.match(
          String(s.q.db.prepare("SELECT detail FROM notices").get()?.detail),
          /publisher App access/,
        );
        s.q.db.exec("UPDATE deliveries SET stage='ci'");
        assert.throws(send, /rejected/);
        managed = true;
        assert.throws(
          () =>
            integrate(
              s.q,
              d,
              api,
              "job",
              "digest",
              () => true,
              s.now,
              undefined,
              () => true,
            ),
          /rejected/,
        );
        assert.equal(s.effects.length, 1);
        assert.equal(
          s.q.db.prepare("SELECT count(*) n FROM notices").get()?.n,
          1,
        );
        assert.equal(integrationObservations(s.q).has("review"), false);
        return;
      }
      if (outcome === "incident") {
        const source = targetFor(project)!;
        let id = 0;
        const check = (conclusion: string) => {
          id++;
          s.advance(1000);
          return pollMain(
            s.q,
            source,
            (path: string): any => {
              if (path === "commits/main") return { sha: base };
              if (path.startsWith("actions/workflows/"))
                return {
                  workflow_runs: [
                    {
                      id,
                      repository: repo,
                      head_repository: repo,
                      workflow_id: source.workflow,
                      run_attempt: 1,
                      head_sha: base,
                      head_branch: "main",
                      event: "push",
                      status: "completed",
                      conclusion,
                    },
                  ],
                };
              if (path.includes("annotations")) return [];
              const jobs = source.jobs.map((name, i) => ({
                id: i + 1,
                name,
                run_attempt: 1,
                run_id: id,
                head_sha: base,
                conclusion: name === "test" ? conclusion : "success",
              }));
              return { jobs, total_count: jobs.length };
            },
            s.now,
          );
        };
        for (managed of [true, false]) {
          const submit = managed
            ? () =>
                integrate(
                  s.q,
                  d,
                  api,
                  "job",
                  "digest",
                  () => true,
                  s.now,
                  undefined,
                  () => true,
                )
            : send;
          // Health changes after all remote preflight reads, just before reservation.
          api.prepareWrite = () => {
            check("failure");
          };
          assert.throws(submit, TargetHold);
          delete api.prepareWrite;
          s.restart();
          assert.throws(submit, TargetHold);
          assert.equal(entry(s.q, project), undefined);
          assert.equal(
            s.q.db.prepare("SELECT stage FROM deliveries").get()?.stage,
            "ci",
          );
          assert.equal(s.effects.length, 0);
          assert.equal(check("success").open.length, 0);
        }
        assert.throws(send, /timeout/);
        const reserved = entry(s.q, project);
        assert.ok(reserved);
        assert.deepEqual(check("failure").open[0]?.affectedPRs, [11]);
        s.restart();
        assert.equal(reconcileEntry(s.q, project, api), "waiting");
        assert.equal(reconcileEntry(s.q, project, api), "waiting");
        assert.throws(send, TargetHold);
        assert.deepEqual(entry(s.q, project), reserved);
        assert.equal(s.effects.length, 1);
        assert.equal(reserved.feedbackEnforced, true);
        assert.equal(
          s.q.db.prepare("SELECT count(*) n FROM notices").get()?.n,
          3,
        );
        return;
      }
      assert.throws(send, /timeout/);
      s.restart();
      if (outcome === "ejected") {
        // A lost reply and an unobserved disappearance are ambiguous.
        pr.isInMergeQueue = false;
        pr.mergeQueueEntry = null;
        pr.timelineItems.nodes = [added, removed];
        assert.equal(reconcileEntry(s.q, project, api), undefined);
        assert.ok(entry(s.q, project));
        pr.isInMergeQueue = true;
        pr.mergeQueueEntry = groupEntry;
        pr.timelineItems.nodes = [
          { ...added, enqueuer: { ...enqueuer, login: "someone-else" } },
        ];
        assert.equal(reconcileEntry(s.q, project, api), "waiting");
        assert.equal(entry(s.q, project)?.receipt, undefined);
        pr.timelineItems.nodes = [added];
      }
      assert.equal(reconcileEntry(s.q, project, api), "waiting");
      if (outcome === "ejected") {
        s.restart();
        assert.equal(entry(s.q, project)?.receipt?.entry, "group");
        pr.mergeQueueEntry = { ...groupEntry, id: "another" };
        assert.throws(
          () => reconcileEntry(s.q, project, api),
          /conflicting native queue entry/,
        );
        assert.ok(entry(s.q, project));
        pr.mergeQueueEntry = groupEntry;
      }
      assert.throws(send);
      if (outcome === "ejected") {
        pr.mergeQueueEntry = { id: "group", state: "UNMERGEABLE" };
        assert.equal(reconcileEntry(s.q, project, api), "waiting");
        assert.equal(reconcileEntry(s.q, project, api), "waiting");
        assert.equal(
          s.q.db.prepare("SELECT count(*) n FROM notices").get()?.n,
          1,
        );
      }
      if (outcome === "merged") {
        personalOnions(t);
        managedIncident(s);
        assert.equal(reconcileEntry(s.q, project, api), "waiting");
      }
      pr.isInMergeQueue = false;
      pr.mergeQueueEntry = null;
      if (outcome === "changed") {
        save(s.q, "approved:review", [head, base, "digest"].join(":"));
        p.head.sha = base;
        assert.throws(() => reconcileEntry(s.q, project, api), /changed/);
        assert.ok(entry(s.q, project));
        assert.equal(control(s.q, "approved:review"), undefined);
        pr.headRefOid = base;
        pr.timelineItems.nodes = [
          {
            __typename: "RemovedFromMergeQueueEvent",
            id: "other",
            reason: "HEAD_CHANGED",
            beforeCommit: { oid: base },
          },
        ];
        assert.throws(
          () => reconcileEntry(s.q, project, api, "job"),
          /changed/,
        );
        assert.equal(entry(s.q, project, "job")?.head, head);
        pr.timelineItems.nodes = [
          {
            __typename: "RemovedFromMergeQueueEvent",
            id: "old",
            reason: "HEAD_CHANGED",
            beforeCommit: { oid: head },
          },
        ];
        s.restart();
        assert.equal(reconcileEntry(s.q, project, api, "job"), "ejected");
        assert.equal(control(s.q, "ejected:review:" + head), "old");
        assert.equal(control(s.q, "ejected:review:" + base), undefined);
        assert.equal(
          s.q.db.prepare("SELECT head FROM deliveries WHERE stage='held'").get()
            ?.head,
          head,
        );
        assert.equal(reconcileEntry(s.q, project, api, "job"), undefined);
      } else {
        if (outcome === "merged") {
          p.merged = true;
          p.state = "closed";
        } else pr.timelineItems.nodes.push(removed);
        assert.equal(
          reconcileEntry(s.q, project, api),
          outcome === "merged" ? "landed" : "ejected",
        );
        assert.equal(
          s.q.db
            .prepare("SELECT stage FROM deliveries WHERE project=?")
            .get(project)?.stage,
          outcome === "merged" ? "merged" : "held",
        );
        if (outcome === "ejected") {
          // Even an explicit mode change and CI recheck cannot erase removal.
          managed = true;
          s.q.db
            .prepare("UPDATE deliveries SET stage='ci' WHERE job='job'")
            .run();
          assert.throws(
            () =>
              integrate(
                s.q,
                d,
                api,
                "job",
                "digest",
                () => true,
                s.now,
                undefined,
                () => true,
              ),
            /ejected/,
          );
          assert.equal(entry(s.q, project), undefined);
          s.q.db
            .prepare("UPDATE deliveries SET stage='held' WHERE job='job'")
            .run();
          managed = false;
          const task: Task = {
            id: "job",
            kind: "build",
            project,
            base,
            paths: ["packages/synthetic/src/generate.ts"],
            objective: "Fix a fixture",
            priority: 1,
            publish: true,
          };
          save(s.q, "publication:review", JSON.stringify(d.copy));
          save(
            s.q,
            "legacy-owner:review",
            JSON.stringify([project, d.pr, d.branch, p.user.id]),
          );
          save(s.q, "draft:review", "no");
          // Interrupt the discussion read. A durable ejection must still be
          // recognized on the next poll, without acknowledging a write.
          const read: Endpoint = <T>(path: string): T => {
            if (path === "pulls/11") return p as T;
            throw Error("discussion unavailable");
          };
          const check = () =>
            assert.throws(
              () => poll(s.q, task, flow(s.q, task)!, () => true, read),
              /discussion unavailable/,
            );
          s.restart();
          p.state = "closed";
          check();
          p.state = "open";
          p.head.sha = base;
          check();
          p.head.sha = head;
          save(s.q, "freeze:review", head);
          check();
          s.q.db
            .prepare("DELETE FROM controls WHERE name='freeze:review'")
            .run();
          assert.equal(control(s.q, "pr-action:review"), undefined);
          check();
          s.restart();
          const status = control(s.q, "pr-action:review");
          assert.ok(status, "missing action after native queue removal");
          assert.equal(JSON.parse(status).action, "ejected");
          const writes: string[] = [];
          const post: Endpoint = <T>(
            path: string,
            method?: string,
            body?: any,
          ): T => {
            if (path === "pulls/11/reviews?per_page=100") return [] as T;
            if (method === "POST") {
              assert.equal(path, "issues/11/comments");
              writes.push(body.body);
              return {
                id: 123,
                user: { type: "Bot", login: author(), id: 456 },
                body: body.body,
                created_at: "2026-12-26T00:00:00Z",
              } as T;
            }
            return api<T>(path, method, body);
          };
          const send = () =>
            sendNotice(s.q, target(s.q, task, flow(s.q, task)!), post);
          send();
          s.restart();
          check();
          send();
          assert.deepEqual(writes, []);
          assert.ok(control(s.q, "local-status:review"));
          assert.equal(control(s.q, "pr-action:review"), undefined);
          assert.equal(flow(s.q, task)!.stage, "held");
          assert.equal(control(s.q, "ejected:review:" + head), "event");
        }
        assert.equal(entry(s.q, project), undefined);
      }
      assert.equal(s.effects.filter((e) => e.kind === "enqueue").length, 1);
      assert.equal((s.effects[0]!.value as any).expectedHeadOid, head);
    },
  );

test("native peers survive migration, fail together and require a newly reviewed revision", (t) => {
  const s = scenario(t);
  personalTactus(t);
  // This fixture proves both heads pass separately and their combined tree fails.
  personalOnions(t);
  const pair = managedCandidate(s);
  const project = "tactus",
    config = spec(project);
  const repo = {
    full_name: config.repository,
    id: targetFor(project)!.repositoryId,
  };
  const policy = { mode: "native" as const, groupChecks: config.checks };
  const writes: string[] = [];
  function fixture(pr: number, head: string) {
    const root = "native-" + pr;
    const d: Target = {
      ...pair.d,
      project,
      root,
      pr,
      head,
      base: pair.good,
      tree: "tree-" + head,
      branch: "topic-" + pr,
    };
    let job = root;
    const p = {
      ...pair.p,
      ...description(d),
      number: pr,
      node_id: root,
      head: { ref: d.branch, sha: head, repo },
      base: { ref: "main", sha: d.base, repo },
    };
    const mergeQueue = { id: "queue" };
    const actor = { id: "BOT_kgDOFjaHwA", login: "devcontainer-agent[bot]" };
    const enqueuedAt = "2026-12-28T00:41:00Z";
    const added = {
      __typename: "AddedToMergeQueueEvent",
      id: "added-" + pr,
      createdAt: enqueuedAt,
      mergeQueue,
      enqueuer: actor,
    };
    const removed = {
      __typename: "RemovedFromMergeQueueEvent",
      id: "removed-" + pr,
      reason: "failed_checks",
      beforeCommit: { oid: "17a5b7639211c1033578132f23676d949ace9f3a" },
      createdAt: "2026-12-28T00:45:42Z",
      mergeQueue,
    };
    const node = {
      id: root,
      headRefOid: head,
      baseRefName: "main",
      isMergeQueueEnabled: true,
      isInMergeQueue: false,
      mergeQueueEntry: null as null | { id: string; state: string },
      timelineItems: {
        pageInfo: { hasPreviousPage: false },
        nodes: [] as unknown[],
      },
    };
    let beforeAck: (() => void) | undefined;
    const api: Endpoint = <T>(path: string, method?: string, body?: any): T => {
      if (path === "graphql") {
        if (body.query.startsWith("mutation")) {
          assert.equal(body.variables.input.expectedHeadOid, d.head);
          assert.equal(body.variables.input.pullRequestId, root);
          writes.push(job);
          node.isInMergeQueue = true;
          assert.match(body.query, /enqueuedAt/);
          const accepted = {
            id: job,
            state: "AWAITING_CHECKS",
            mergeQueue,
            enqueuedAt,
            enqueuer: actor,
          };
          node.mergeQueueEntry = accepted;
          node.timelineItems.nodes.push(added);
          beforeAck?.();
          return {
            data: {
              enqueuePullRequest: { mergeQueueEntry: node.mergeQueueEntry },
            },
          } as T;
        }
        assert.equal(body.variables.pr, pr);
        return {
          data: {
            repository: {
              databaseId: repo.id,
              nameWithOwner: repo.full_name,
              owner: { __typename: "Organization" },
              pullRequest: node,
            },
          },
        } as T;
      }
      assert.ok(!method || method === "GET");
      if (path === "pulls/" + pr) return p as T;
      if (path === "pulls/" + pr + "/reviews") return [] as T;
      if (
        path === "issues/" + pr + "/comments?per_page=100" ||
        path === "pulls/" + pr + "/comments?per_page=100" ||
        path === "pulls/" + pr + "/reviews?per_page=100"
      )
        return [] as T;
      if (path === "git/commits/" + d.head)
        return { tree: { sha: d.tree } } as T;
      if (path === "commits/main") return { sha: d.base } as T;
      if (path === "rules/branches/main")
        return [
          { type: "merge_queue" },
          {
            type: "required_status_checks",
            parameters: {
              required_status_checks: config.checks.map((context) => ({
                context,
                integration_id: 15368,
              })),
            },
          },
        ] as T;
      if (path === "commits/" + d.head + "/check-runs?per_page=100")
        return {
          total_count: config.checks.length,
          check_runs: config.checks.map((name) => ({
            name,
            head_sha: d.head,
            app: { id: 15368 },
            status: "completed",
            conclusion: "success",
          })),
        } as T;
      if (path === "compare/" + p.merge_commit_sha + "...main")
        return { merge_base_commit: { sha: p.merge_commit_sha } } as T;
      throw Error(path);
    };
    s.q.db
      .prepare(
        `INSERT INTO deliveries(root,job,project,branch,pr,head,tree,digest,stage,updated)
      VALUES(?,?,?,?,?,?,?,'digest','ci',?)`,
      )
      .run(root, job, project, d.branch, pr, head, d.tree, s.now);
    return {
      d,
      p,
      node,
      api,
      root,
      send: () =>
        integrate(
          s.q,
          d,
          api,
          job,
          "digest",
          () => true,
          s.now,
          policy,
          () => true,
        ),
      poll: () => reconcileEntry(s.q, project, api, job),
      wait: (mode: "native" | "managed") =>
        integrationWait(s.q, { project, job, pr }, mode),
      added,
      removed,
      delay(fn: () => void) {
        beforeAck = fn;
      },
      remove() {
        node.isInMergeQueue = false;
        node.mergeQueueEntry = null;
        node.timelineItems.nodes.push(removed);
      },
      reviewed(next: string) {
        const previous = job;
        job += "-reviewed";
        d.head = p.head.sha = node.headRefOid = next;
        d.tree = "tree-" + next;
        assert.equal(
          s.q.db
            .prepare(
              `UPDATE deliveries SET job=?,head=?,tree=?,stage='ci',updated=?
          WHERE job=? AND stage='held'`,
            )
            .run(job, next, d.tree, s.now, previous).changes,
          1,
        );
      },
    };
  }
  const a = fixture(11, pair.first),
    b = fixture(12, pair.second);
  assert.equal(b.wait("managed"), true);
  assert.equal(b.wait("native"), false);
  a.send();
  const original = entry(s.q, project, a.root);
  // Reproduce an old on-disk reservation without changing its payload.
  s.q.db.exec(`ALTER TABLE merge_entries RENAME TO fixture_entries;
    CREATE TABLE merge_entries(project TEXT PRIMARY KEY,job TEXT UNIQUE NOT NULL,payload TEXT NOT NULL);
    INSERT INTO merge_entries SELECT project,job,payload FROM fixture_entries;
    DROP TABLE fixture_entries`);
  s.restart();
  assert.deepEqual(entry(s.q, project, a.root), original);
  assert.equal(b.wait("native"), false);
  assert.equal(b.wait("managed"), true);
  assert.throws(
    () => integrate(s.q, b.d, b.api, b.root, "digest", () => true, s.now),
    /pending writes/,
  );
  assert.throws(a.send, /pending writes/);
  // A conflict or new review after the capability probe must stop this
  // submission without disturbing the already reserved peer.
  let probed = false;
  const late: Endpoint = <T>(path: string, method?: string, body?: any): T => {
    if (path === "graphql" && body.query.startsWith("query")) probed = true;
    if (probed && path === "pulls/12/reviews?per_page=100")
      return [
        {
          id: 42,
          user: { id: 8123001, type: "User", login: "independent-reviewer" },
          body: "Check the mapping",
          created_at: new Date(s.now).toISOString(),
        },
      ] as T;
    return b.api<T>(path, method, body);
  };
  assert.throws(
    () =>
      integrate(s.q, b.d, late, b.root, "digest", () => true, s.now, policy),
    /Unprocessed GitHub feedback/,
  );
  b.p.mergeable_state = "dirty";
  assert.throws(b.send, MergeConflict);
  b.p.mergeable_state = "clean";
  assert.deepEqual(writes, [a.root]);
  assert.deepEqual(entry(s.q, project, a.root), original);
  assert.equal(entry(s.q, project, b.root), undefined);
  const prior = {
    ...b.removed,
    id: "prior",
    beforeCommit: null,
    reason: "branch_protection_failure",
    createdAt: "2026-12-27T23:46:35Z",
  };
  b.node.timelineItems.nodes = [prior];
  assert.throws(b.send, /incomplete native/);
  save(s.q, "native-ejected:" + repo.id + ":12:" + pair.good, prior.id);
  b.send();
  assert.equal(entry(s.q, project, b.root)?.priorRemoval, prior.id);
  assert.deepEqual(
    entries(s.q, project).map((e) => e.pr),
    [11, 12],
  );
  assert.throws(() => reconcileEntry(s.q, project, a.api), /by job/);
  assert.throws(pair.send, /lost response/);
  s.restart();
  assert.match(
    integrationObservations(s.q).get(b.root)!,
    /PR #12.*awaiting confirmation/,
  );
  assert.equal(b.poll(), "waiting");
  assert.equal(a.poll(), "waiting");
  b.p.mergeable_state = "dirty";
  assert.equal(b.poll(), "waiting");
  s.restart();
  const observations = integrationObservations(s.q);
  assert.match(observations.get(a.root)!, /PR #11.*last observed waiting/);
  assert.match(observations.get(b.root)!, /PR #12.*last observed conflicting/);
  assert.match(observations.get(pair.d.root)!, /managed queue.*PR #624/);
  b.p.mergeable_state = "clean";
  for (const peer of [a, b]) {
    peer.node.mergeQueueEntry!.state = "UNMERGEABLE";
    assert.equal(peer.poll(), "waiting");
    assert.equal(peer.poll(), "waiting");
    save(s.q, "approved:" + peer.root, "old");
    peer.remove();
  }
  assert.equal(
    s.q.db
      .prepare(
        "SELECT count(*) n FROM notices WHERE detail LIKE 'Combined candidate failing%'",
      )
      .get()?.n,
    2,
  );
  // Match #749's group SHA only after verifying the exact admission.
  s.restart();
  const { added, removed } = b;
  for (const events of [
    [prior],
    [prior, added],
    [prior, removed],
    [added, removed],
    [{ ...prior, id: "another" }, added, removed],
    [prior, { ...added, enqueuer: { id: "other" } }, removed],
    [prior, { ...added, createdAt: prior.createdAt }, removed],
    [prior, added, { ...removed, mergeQueue: { id: "other" } }],
    [prior, added, { ...removed, id: "prior" }],
    [prior, added, { ...removed, beforeCommit: undefined }],
    [prior, added, { ...removed, beforeCommit: null }],
    [prior, added, { ...removed, beforeCommit: { oid: "malformed" } }],
    [
      prior,
      { ...added, mergeQueue: null },
      { ...removed, beforeCommit: { oid: pair.second } },
    ],
    [prior, added, { ...removed, reason: "merged" }],
    [prior, added, { ...removed, createdAt: prior.createdAt }],
  ]) {
    b.node.timelineItems.nodes = events;
    assert.equal(b.poll(), undefined);
    assert.ok(entry(s.q, project, b.root));
  }
  a.node.timelineItems.pageInfo.hasPreviousPage = true;
  assert.equal(a.poll(), undefined);
  a.node.timelineItems.pageInfo.hasPreviousPage = false;
  b.node.timelineItems.nodes = [prior, added, removed];
  b.p.head.sha = b.node.headRefOid = pair.fixed;
  assert.throws(b.poll, /changed/);
  assert.equal(control(s.q, "approved:" + b.root), undefined);
  b.p.head.sha = b.node.headRefOid = pair.second;
  assert.equal(b.poll(), "ejected");
  assert.equal(
    control(s.q, "native-ejected:" + repo.id + ":12:" + pair.second),
    removed.id,
  );
  assert.equal(
    s.q.db
      .prepare(
        "SELECT count(*) n FROM notices WHERE detail LIKE '%failed_checks%'",
      )
      .get()?.n,
    1,
  );
  const remaining = integrationObservations(s.q);
  assert.equal(remaining.has(b.root), false);
  assert.match(remaining.get(a.root)!, /PR #11.*failing or conflicting/);
  assert.deepEqual(entry(s.q, project, a.root), original);
  assert.equal(entry(s.q, project, b.root), undefined);
  assert.equal(control(s.q, "approved:" + a.root), "old");
  assert.equal(control(s.q, "approved:" + b.root), undefined);
  assert.equal(a.poll(), "ejected");
  s.restart();
  assert.equal(a.poll(), undefined);
  assert.equal(b.poll(), undefined);
  assert.equal(entries(s.q, project).length, 0);
  assert.ok(entry(s.q, pair.project, "managed-job"));
  // Simulate an explicit CI reevaluation and a lagging removal timeline.
  s.q.db.prepare("UPDATE deliveries SET stage='ci' WHERE job=?").run(a.root);
  a.node.timelineItems.nodes = [];
  assert.throws(a.send, /ejected/);
  assert.deepEqual(writes, [a.root, b.root]);
  // A separately reviewed successor still passes every ordinary admission gate.
  b.reviewed(pair.fixed);
  b.node.timelineItems.nodes = [{ ...removed, id: "unknown" }];
  assert.throws(b.send, /incomplete native/);
  b.node.timelineItems.nodes = [prior, added, removed];
  b.send();
  b.p.merged = true;
  b.p.state = "closed";
  assert.equal(b.poll(), pair.landed);
  assert.equal(b.poll(), undefined);
  assert.deepEqual(writes, [a.root, b.root, b.root + "-reviewed"]);
  // An acknowledgement arriving after a local reservation change cannot
  // attach to the newer payload, even under the same job and PR.
  const c = fixture(14, pair.first);
  c.p.state = "open";
  c.p.merged = false;
  c.delay(() => {
    s.q.db
      .prepare(
        "UPDATE merge_entries SET payload=json_set(payload,'$.at',0) WHERE job=?",
      )
      .run(c.root);
  });
  assert.throws(c.send, /reservation changed/);
  assert.equal(entry(s.q, project, c.root)?.at, 0);
  assert.equal(entry(s.q, project, c.root)?.receipt, undefined);
  pair.advance();
  assert.equal(
    reconcileEntry(s.q, pair.project, pair.api, "managed-job"),
    pair.landed,
  );
});

import { recoveryRestrictions } from "../src/recovery-restrictions.ts";
test("recovery checks every reservation without fencing unrelated work", (t) => {
  const { q } = scenario(t);
  const project = "tactus";
  const add = q.db.prepare(
    "INSERT INTO merge_entries(project,job,payload) VALUES(?,?,?)",
  );
  for (const [i, root] of ["one", "two"].entries())
    add.run(project, root, JSON.stringify({ root, pr: i + 1 }));
  for (const id of ["one", "two"])
    assert.deepEqual(recoveryRestrictions(q.db, project, id, id), [
      "integration pending",
    ]);
  assert.deepEqual(recoveryRestrictions(q.db, project, "other", "other"), []);
});
