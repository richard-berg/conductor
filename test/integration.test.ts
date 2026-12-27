import test from "node:test";
import assert from "node:assert/strict";
import { scenario } from "./scenario.ts";
import { description, type Target, type Endpoint } from "../src/publisher.ts";
import { integrate, reconcileEntry, entry } from "../src/integration.ts";
import { spec } from "../src/registry.ts";

test("two green heads require fresh combined CI, strict protection and exactly one write across a crash", (t) => {
  const s = scenario(t),
    repo = s.repo();
  const good = repo.commit("good"),
    first = repo.commit("fixture", good),
    second = repo.commit("validator", good),
    combined = repo.commit("combined", first, second);
  const project = "honest-onions",
    remote = { full_name: spec(project).repository, id: 1414638260 };
  const d: Target = {
    project,
    root: "work",
    pr: 624,
    base: first,
    head: second,
    tree: "tree",
    branch: "topic",
    legacyOwner: true,
    copy: {
      title: "Validate declared ports",
      summary: "Ensure every declared port has an explicit output mapping.",
      verification:
        "Check the draft concurrency fixture and invalid declarations.",
    },
  };
  const p = {
    number: d.pr,
    user: { login: "richard-berg", id: 23229242, type: "User" },
    base: { ref: "main", sha: first, repo: remote },
    head: { ref: d.branch, sha: second, repo: remote },
    ...description(d),
    state: "open",
    merged: false,
    draft: false,
    labels: [],
    assignees: [],
    comments: 0,
    review_comments: 0,
    mergeable: true,
    mergeable_state: "clean",
    merge_commit_sha: "landed",
  };
  let strict = false,
    red = false,
    tip = first;
  const required = spec(project).checks;
  const api: Endpoint = <T>(
    path: string,
    method?: string,
    body?: unknown,
  ): T => {
    if (method === "PUT") {
      s.effect("merge", body);
      p.merged = true;
      p.state = "closed";
      throw Error("lost response");
    }
    const data: Record<string, unknown> = {
      "pulls/624": p,
      "pulls/624/reviews": [],
      "rules/branches/main": [
        {
          type: "required_status_checks",
          parameters: {
            strict_required_status_checks_policy: strict,
            required_status_checks: required.map((context) => ({
              context,
              integration_id: 15368,
            })),
          },
        },
      ],
      ["compare/" + first + "..." + d.head]: {
        merge_base_commit: { sha: d.head === combined ? first : good },
      },
      ["git/commits/" + d.head]: { tree: { sha: d.tree } },
      ["commits/" + d.head + "/check-runs?per_page=100"]: {
        total_count: required.length,
        check_runs: required.map((name) => ({
          app: { id: 15368 },
          name,
          status: "completed",
          conclusion: red && name === "test" ? "failure" : "success",
          head_sha: d.head,
        })),
      },
      "commits/main": { sha: tip },
      "git/commits/landed": {
        tree: { sha: d.tree },
        parents: [{ sha: first }],
      },
    };
    if (!(path in data)) throw Error(path);
    return data[path] as T;
  };
  const send = () => integrate(s.q, d, api, "job", "digest", () => true, s.now);
  s.q.db
    .prepare(
      "INSERT INTO deliveries(root,job,project,branch,pr,head,tree,digest,stage,updated) VALUES('work','job',?,'topic',624,?,'tree','digest','ci',?)",
    )
    .run(project, d.head, s.now);
  assert.throws(send, /strict/);
  strict = true;
  assert.throws(send, /combined/);
  d.head = p.head.sha = combined;
  s.q.db.prepare("UPDATE deliveries SET head=?").run(combined);
  red = true;
  assert.throws(send, /checks/);
  red = false;
  tip = repo.commit("racing push", first);
  assert.throws(send, /advanced|changed/);
  assert.equal(s.effects.length, 0);
  tip = first;
  assert.throws(send, /lost response/);
  s.restart();
  assert.ok(entry(s.q, project));
  assert.throws(send);
  p.head.sha = second;
  assert.throws(() => reconcileEntry(s.q, project, api), /changed/);
  p.head.sha = combined;
  assert.equal(reconcileEntry(s.q, project, api), "landed");
  assert.equal(entry(s.q, project), undefined);
  assert.equal(
    s.q.db.prepare("SELECT stage FROM deliveries").get()?.stage,
    "merged",
  );
  assert.deepEqual(
    s.effects.map((e) => e.value),
    [{ merge_method: "squash", sha: combined }],
  );
});
