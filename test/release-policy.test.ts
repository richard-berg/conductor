import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { exportRelease } from "../src/release-archive.ts";
import { routineAssessment, verifiedMain } from "../src/release-policy.ts";

const base = "a".repeat(40);
const head = "b".repeat(40);
const repo = { id: 1511736007, full_name: "richard-berg/conductor" };
const path = "docs/timing-report.md";
const revision = {
  repository: repo.id,
  branch: "main",
  pr: 22,
  base,
  head,
  tree: "c".repeat(40),
  patch: "d".repeat(64),
};
function trial() {
  return {
    revision: { ...revision },
    currentBase: base,
    builder: "writer",
    review: {
      reviewer: "reviewer",
      verdict: "approve",
      disposition: "low-risk",
      unresolved: 0,
      revision: { ...revision },
    },
    changes: [{ path, status: "M", beforeMode: "100644", afterMode: "100644" }],
    scope: [path],
    complete: true,
    protected: true,
    verified: { ...revision },
  };
}
function fixture(event = "push") {
  const tip = {
    sha: event === "push" ? head : base,
    author: { login: "richard-berg", id: 23229242 },
    commit: { verification: { verified: true } },
  };
  const pr = {
    number: 22,
    state: "open",
    draft: false,
    mergeable: true,
    mergeable_state: "clean",
    base: { ref: "main", sha: base, repo: { ...repo } },
    head: { ref: "topic", sha: head, repo: { ...repo } },
  };
  const run = {
    id: 51,
    run_attempt: 3,
    workflow_id: 469590479,
    event,
    head_branch: event === "push" ? "main" : "topic",
    head_sha: head,
    repository: { ...repo },
    head_repository: { ...repo },
    pull_requests:
      event === "pull_request"
        ? [
            {
              number: pr.number,
              base: structuredClone(pr.base),
              head: structuredClone(pr.head),
            },
          ]
        : [],
    status: "completed",
    conclusion: "success",
  };
  const runs = { total_count: 1, workflow_runs: [run] };
  const jobs = {
    total_count: 2,
    jobs: ["check (ubuntu-24.04)", "lifecycle (ubuntu-24.04)"].map(
      (name, i) => ({
        id: 101 + i,
        name,
        run_id: 51,
        run_attempt: 3,
        head_sha: head,
        conclusion: "success",
      }),
    ),
  };
  const get = <T>(key: string): T => {
    switch (key) {
      case "commits/main":
        return tip as T;
      case "pulls/22":
        return pr as T;
      case "actions/workflows/469590479/runs?event=" +
        event +
        "&head_sha=" +
        head +
        "&per_page=100":
        return runs as T;
      case "actions/runs/51/attempts/3/jobs?per_page=100":
        return jobs as T;
      default:
        assert.fail("Unexpected read " + key);
    }
  };
  return { tip, pr, run, runs, jobs, get };
}
type Fixture = ReturnType<typeof fixture>;
const drift: ((f: Fixture) => void)[] = [
  (f) => f.run.workflow_id++,
  (f) => f.run.repository.id++,
  (f) => (f.run.head_repository.full_name = "another/conductor"),
  (f) => (f.run.head_sha = base),
  (f) => (f.run.event = "merge_group"),
  (f) => (f.run.status = "queued"),
  (f) => (f.run.conclusion = "cancelled"),
  (f) => f.runs.total_count++,
  (f) => f.runs.workflow_runs.push(f.run),
  (f) => f.jobs.total_count++,
  (f) => (f.jobs.jobs[0]!.name = "other"),
  (f) => (f.jobs.jobs[1]!.name = f.jobs.jobs[0]!.name),
  (f) => f.jobs.jobs[1]!.run_attempt--,
  (f) => f.jobs.jobs[0]!.run_id++,
  (f) => (f.jobs.jobs[1]!.head_sha = base),
  (f) => (f.jobs.jobs[0]!.conclusion = "skipped"),
];

test("isolated main validation pins signed owner or publisher tip and both jobs on one push attempt", () => {
  assert.deepEqual(verifiedMain(head, fixture().get), { run: 51, attempt: 3 });
  const bot = fixture();
  bot.tip.author.login = "devcontainer-agent[bot]";
  assert.throws(() => verifiedMain(head, bot.get));
  bot.tip.author.id = 372672448;
  assert.deepEqual(verifiedMain(head, bot.get), { run: 51, attempt: 3 });
  const invalid: ((f: Fixture) => void)[] = [
    ...drift,
    (f) => (f.tip.author.login = "other[bot]"),
    (f) => (f.tip.author.login = "another"),
    (f) => f.tip.author.id++,
    (f) => (f.tip.sha = base),
    (f) => (f.tip.commit.verification.verified = false),
    (f) => (f.run.head_branch = "topic"),
  ];
  for (const change of invalid) {
    const f = fixture();
    change(f);
    assert.throws(() => verifiedMain(head, f.get), String(change));
  }
});

test("only the independently reviewed report documentation change qualifies in shadow", () => {
  const read = fixture("pull_request").get;
  assert.equal(routineAssessment(trial(), read), "qualified");
  for (const name of [
    "src/supervisor.ts",
    "src/dashboard.html",
    "src/release-policy.ts",
    "validation/start.ps1",
    "projects/conductor.json",
    "test/probe.test.ts",
    "deploy.ps1",
    "launch.pyw",
    "AGENTS.md",
    ".github/workflows/check.yml",
    "docs/operations.md",
    "docs/Timing-report.md",
    "docs/../docs/timing-report.md",
  ]) {
    const t = trial();
    t.changes[0]!.path = name;
    t.scope = [name];
    assert.equal(routineAssessment(t, read), "operator", name);
  }
  const changes: ((t: ReturnType<typeof trial>) => void)[] = [
    (t) => t.scope.push("deploy.ps1"),
    (t) => t.changes.push(t.changes[0]!),
    (t) => (t.changes[0]!.afterMode = "100755"),
    (t) => (t.changes[0]!.beforeMode = "120000"),
    (t) => (t.changes[0]!.status = "R"),
    (t) => (t.changes.length = 0),
    (t) => (t.complete = false),
    (t) => (t.protected = false),
    (t) => (t.verified.tree = head),
    (t) => (t.currentBase = head),
    (t) => (t.review.reviewer = " Writer "),
    (t) => (t.review.verdict = "changes"),
    (t) => (t.review.disposition = "manual-pr"),
    (t) => t.review.unresolved++,
    (t) => (t.review.revision.base = head),
    (t) => (t.review.revision.head = base),
    (t) => (t.review.revision.patch = "x"),
    (t) => t.review.revision.pr++,
  ];
  for (const change of changes) {
    const t = trial();
    change(t);
    assert.equal(routineAssessment(t, read), "operator", String(change));
  }
  const invalid: ((f: Fixture) => void)[] = [
    ...drift,
    (f) => (f.pr.head.sha = base),
    (f) => f.pr.base.repo.id++,
    (f) => {
      Reflect.deleteProperty(f.run, "pull_requests");
    },
    (f) => (f.run.pull_requests.length = 0),
    (f) => f.run.pull_requests.push(structuredClone(f.run.pull_requests[0]!)),
    (f) => f.run.pull_requests[0]!.number++,
    (f) => (f.run.pull_requests[0]!.base.sha = "e".repeat(40)),
    (f) => (f.run.pull_requests[0]!.base.ref = "release"),
    (f) => f.run.pull_requests[0]!.base.repo.id++,
    (f) => (f.run.pull_requests[0]!.head.sha = base),
    (f) => f.run.pull_requests[0]!.head.repo.id++,
    (f) => (f.run.pull_requests[0]!.head.ref = "other"),
    (f) => (f.run.head_branch = "other"),
    (f) => (f.pr.head.ref = "other"),
    (f) => (f.pr.draft = true),
    (f) => (f.pr.mergeable = false),
    (f) => (f.tip.sha = head),
  ];
  for (const change of invalid) {
    const f = fixture("pull_request");
    change(f);
    assert.equal(routineAssessment(trial(), f.get), "operator", String(change));
  }
  assert.equal(
    routineAssessment(trial(), () => {
      throw Error("offline");
    }),
    "operator",
  );
});

test("release inputs compare exact raw blobs from the pinned tools revision", (t) => {
  const root = mkdtempSync(join(tmpdir(), "conductor-release-inputs-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const names = [
    ".node-version",
    "package.json",
    "pnpm-lock.yaml",
    "tsconfig.json",
    ".github/workflows/check.yml",
  ];
  const ids = names.map((_, i) => (i + 1).toString().repeat(40));
  const pins: string[] = [];
  let changed = false;
  const git = (args: string[], input?: string) => {
    if (args[0] === "ls-tree") {
      assert.equal(args[2], head);
      return Buffer.from(
        names.map((name, i) => `100644 blob ${ids[i]}\t${name}\0`).join(""),
      );
    }
    if (args[1] === "--batch") {
      assert.deepEqual(args, ["cat-file", "--batch"]);
      assert.equal(input, ids.join("\n") + "\n");
      return Buffer.from(
        ids
          .map((id, i) => {
            const bytes = changed && i === 1 ? "value\r\n" : "value\n";
            return `${id} blob ${Buffer.byteLength(bytes)}\n${bytes}\n`;
          })
          .join(""),
      );
    }
    const name = names[pins.length % names.length]!;
    assert.deepEqual(args, ["cat-file", "blob", `${base}:${name}`]);
    pins.push(name);
    return Buffer.from("value\n");
  };
  assert.throws(
    () => exportRelease(join(root, "self"), head, git, head),
    /tools revision/,
  );
  assert.throws(
    () => exportRelease(join(root, "missing"), head, git, undefined!),
    /tools revision/,
  );
  exportRelease(join(root, "same"), head, git, base);
  assert.deepEqual(pins, names);
  assert.equal(
    readFileSync(join(root, "same", "package.json"), "utf8"),
    "value\n",
  );
  changed = true;
  assert.throws(
    () => exportRelease(join(root, "changed"), head, git, base),
    /Review changed verification input separately: package\.json/,
  );
});
