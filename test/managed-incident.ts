import { writeFileSync } from "node:fs";
import { join } from "node:path";
import assert from "node:assert/strict";
import { scenario } from "./scenario.ts";
import { description, type Target, type Endpoint } from "../src/publisher.ts";
import {
  integrate,
  reconcileEntry,
  entry,
  uncertain,
} from "../src/integration.ts";
import { spec } from "../src/registry.ts";

export function managedCandidate(
  s: ReturnType<typeof scenario>,
  reply: "lost" | "acknowledged" = "lost",
) {
  const { git, cwd } = s.repo();
  const start = s.effects.length;
  function commit(
    name: string,
    file: string,
    contents: string,
    parent?: string,
  ) {
    writeFileSync(join(cwd, file), contents);
    git("add", "--", file);
    return git(
      "commit-tree",
      git("write-tree"),
      ...(parent ? ["-p", parent] : []),
      "-m",
      name,
    );
  }
  const good = commit("baseline", "port.json", '{"output":"audio"}');
  const first = commit("missing output", "port.json", "{}", good);
  git("read-tree", good);
  const second = commit("require output", "required.json", '["output"]', good);
  const tree = git("merge-tree", "--write-tree", first, second);
  const combined = git(
    "commit-tree",
    tree,
    "-p",
    first,
    "-p",
    second,
    "-m",
    "integration",
  );
  function passes(revision: string) {
    const files = git("ls-tree", "--name-only", revision).split("\n");
    const port = JSON.parse(git("show", revision + ":port.json"));
    const required: string[] = files.includes("required.json")
      ? JSON.parse(git("show", revision + ":required.json"))
      : [];
    return required.every((name) => Boolean(port[name]));
  }
  assert.ok(passes(first) && passes(second));
  assert.equal(passes(combined), false);
  git("read-tree", combined);
  const fixed = commit(
    "supply output",
    "port.json",
    '{"output":"audio"}',
    combined,
  );
  assert.ok(passes(fixed));
  const reviewedTree = git("rev-parse", fixed + "^{tree}");
  const landed = git("commit-tree", reviewedTree, "-p", first, "-m", "squash");
  const project = "honest-onions",
    remote = { full_name: spec(project).repository, id: 1414638260 };
  const d: Target = {
    project,
    root: "work",
    pr: 624,
    base: first,
    head: second,
    tree: "tree",
    branch: "managed-topic",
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
    merge_commit_sha: landed,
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
      if (reply === "lost") throw Error("lost response");
      return { merged: true, sha: landed } as T;
    }
    if (path === "compare/" + landed + "...main")
      return {
        merge_base_commit: { sha: git("merge-base", landed, tip) },
      } as T;
    if (path === "compare/" + first + "..." + d.head)
      return {
        merge_base_commit: { sha: git("merge-base", first, d.head!) },
      } as T;
    const data: Record<string, unknown> = {
      "pulls/624": p,
      "pulls/624/reviews": [],
      "issues/624/comments?per_page=100": [],
      "pulls/624/comments?per_page=100": [],
      "pulls/624/reviews?per_page=100": [],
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
      ["git/commits/" + landed]: {
        tree: { sha: reviewedTree },
        parents: [{ sha: first }],
      },
    };
    if (!(path in data)) throw Error(path);
    return data[path] as T;
  };
  const send = () =>
    integrate(s.q, d, api, "managed-job", "digest", () => true, s.now, undefined, () => true);
  s.q.db
    .prepare(
      "INSERT INTO deliveries(root,job,project,branch,pr,head,tree,digest,stage,updated) VALUES('work','managed-job',?,'managed-topic',624,?,'tree','digest','ci',?)",
    )
    .run(project, d.head, s.now);
  assert.throws(send, /strict/);
  strict = true;
  assert.throws(send, /combined/);
  d.head = p.head.sha = combined;
  s.q.db
    .prepare("UPDATE deliveries SET head=? WHERE project=?")
    .run(combined, project);
  d.tree = tree;
  red = !passes(combined);
  assert.throws(send, /checks/);
  d.head = p.head.sha = fixed;
  d.tree = reviewedTree;
  s.q.db
    .prepare("UPDATE deliveries SET head=?,tree=? WHERE project=?")
    .run(fixed, d.tree, project);
  red = !passes(fixed);
  tip = git("commit-tree", tree, "-p", first, "-m", "racing push");
  assert.throws(send, /advanced|changed/);
  assert.equal(s.effects.length, start);
  tip = first;
  s.q.db.prepare("INSERT INTO paused_projects VALUES(?)").run(project);
  assert.throws(send, /paused/);
  assert.equal(entry(s.q, project), undefined);
  s.q.db.prepare("DELETE FROM paused_projects WHERE project=?").run(project);
  return {
    d,
    p,
    api,
    project,
    send,
    good,
    first,
    second,
    fixed,
    landed,
    advance() {
      tip = git("commit-tree", reviewedTree, "-p", landed, "-m", "later push");
    },
  };
}

export function managedIncident(
  s: ReturnType<typeof scenario>,
  reply: "lost" | "acknowledged" = "lost",
) {
  const start = s.effects.length;
  const { p, api, project, send, second, fixed, landed, advance } =
    managedCandidate(s, reply);
  assert.throws(send, reply === "lost" ? /lost response/ : /target/);
  uncertain(s.q, "managed-job");
  s.restart();
  assert.ok(entry(s.q, project));
  assert.throws(send);
  p.head.sha = second;
  assert.throws(() => reconcileEntry(s.q, project, api), /changed/);
  p.head.sha = fixed;
  // A closed PR and matching squash object do not prove it reached main.
  assert.throws(() => reconcileEntry(s.q, project, api), /target/);
  uncertain(s.q, "managed-job");
  assert.equal(
    s.q.db
      .prepare("SELECT count(*) n FROM notices WHERE job='managed-job'")
      .get()?.n,
    1,
  );
  assert.ok(entry(s.q, project));
  assert.throws(send);
  advance();
  assert.equal(reconcileEntry(s.q, project, api), landed);
  assert.equal(reconcileEntry(s.q, project, api), undefined);
  assert.equal(entry(s.q, project), undefined);
  assert.equal(
    s.q.db.prepare("SELECT stage FROM deliveries WHERE project=?").get(project)
      ?.stage,
    "merged",
  );
  assert.deepEqual(
    s.effects.slice(start).map((e) => e.value),
    [{ merge_method: "squash", sha: fixed }],
  );
}
