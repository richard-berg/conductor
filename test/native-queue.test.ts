import { author } from "../src/identity.ts";
import {
  poll,
  save,
  control,
  flow,
  target,
  sendNotice,
} from "../src/delivery.ts";
import type { Task } from "../src/policy.ts";
import test from "node:test";
import { managedIncident } from "./managed-incident.ts";
import assert from "node:assert/strict";
import { scenario } from "./scenario.ts";
import { description, type Target, type Endpoint } from "../src/publisher.ts";
import { spec } from "../src/registry.ts";
import { integrate, reconcileEntry, entry } from "../src/integration.ts";
import { route } from "../src/native-queue.ts";

for (const outcome of ["ejected", "merged", "changed"])
  test(
    "native queue " + outcome + " across restart without managed fallback",
    (t) => {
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
      const pr = {
        id: "node",
        headRefOid: head,
        baseRefName: "main",
        isMergeQueueEnabled: true,
        isInMergeQueue: false,
        mergeQueueEntry: null as null | { id: string; state: string },
        timelineItems: { nodes: [] as unknown[] },
      };
      const remote = {
        databaseId: repo.id,
        nameWithOwner: repo.full_name,
        owner: { __typename: "User" },
        pullRequest: pr,
      };
      const api: Endpoint = <T>(
        path: string,
        method?: string,
        body?: any,
      ): T => {
        if (path === "graphql") {
          if (body.query.startsWith("mutation")) {
            s.effect("enqueue", body.variables.input);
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
          "pulls/11/reviews?per_page=100": [],
          "pulls/11/comments?per_page=100": [],
          "issues/11/comments?per_page=100": [],
          ["git/commits/" + head]: { tree: { sha: d.tree } },
          "rules/branches/main": [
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
        integrate(s.q, d, api, "job", "digest", () => true, s.now, {
          mode: "native",
          groupChecks: config.checks,
        }, () => true);
      assert.throws(send, /organization/);
      remote.owner.__typename = "Organization";
      p.mergeable = false;
      assert.throws(send, /conflict/);
      p.mergeable = true;
      assert.throws(send, /timeout/);
      s.restart();
      assert.equal(reconcileEntry(s.q, project, api), "waiting");
      assert.throws(send);
      if (outcome === "ejected") {
        pr.mergeQueueEntry = { id: "group", state: "UNMERGEABLE" };
        assert.equal(reconcileEntry(s.q, project, api), "waiting");
        assert.equal(reconcileEntry(s.q, project, api), "waiting");
        assert.equal(
          s.q.db.prepare("SELECT count(*) n FROM notices").get()?.n,
          2,
        );
      }
      if (outcome === "merged") {
        managedIncident(s);
        assert.equal(reconcileEntry(s.q, project, api), "waiting");
      }
      pr.isInMergeQueue = false;
      pr.mergeQueueEntry = null;
      if (outcome === "changed") {
        p.head.sha = base;
        assert.throws(() => reconcileEntry(s.q, project, api), /changed/);
        assert.ok(entry(s.q, project));
      } else {
        if (outcome === "merged") {
          p.merged = true;
          p.state = "closed";
        } else
          pr.timelineItems.nodes.push({
            id: "event",
            reason: "CHECKS_FAILED",
            beforeCommit: { oid: head },
          });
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
          assert.equal(writes.length, 1);
          assert.match(writes[0]!, /operator must inspect/);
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
