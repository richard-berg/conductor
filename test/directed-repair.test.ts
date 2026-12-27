import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { scenario } from "./scenario.ts";
import { snapshots } from "../src/candidates.ts";
import {
  flow,
  registerBuildReview,
  repair,
  eligible,
  save,
} from "../src/delivery.ts";
import { previewDirectedRepair } from "../src/directed-repair.ts";
import { authorizeRepair } from "../src/extra-repair.ts";
import {
  rememberBuild,
  recordExport,
  interruptedExport,
} from "../src/inflight.ts";
import { compatibleBase } from "../src/intake.ts";
import { admit, assignment } from "../src/pilot.ts";
import { pinPilot } from "../src/pilot-scope.ts";
import type { Task } from "../src/policy.ts";
import { digest } from "../src/publisher.ts";
import { finishReview, resolvePanel } from "../src/quality.ts";
import { refreshed } from "../src/reconcile.ts";
import { replayPatch } from "../src/replay.ts";
import { finalPlan, storeInput } from "../src/review-history.ts";
import type { Queue } from "../src/state.ts";

const issue = {
  number: 7,
  state: "OPEN",
  author: { login: "richard-berg" },
  editor: null,
  lastEditedAt: null,
  title: "Table headings",
  body: "Keep dashboard headings visible after refresh.",
  labels: { nodes: [], totalCount: 0 },
  assignees: { totalCount: 0 },
  closedByPullRequestsReferences: { totalCount: 0 },
};
const finding = (n: number) =>
  ({
    id: "heading-" + n,
    kind: "acceptance",
    severity: "major",
    scope: "assignment",
    evidence: "After poll " + n + " the heading disappears.",
    impact: "The operator cannot identify the table.",
    resolution: "Keep the heading visible across polls.",
  }) as const;

function specialists(q: Queue, b: Task, n: number, legacy = false) {
  for (const row of q.db
    .prepare("SELECT task FROM jobs WHERE json_extract(task,'$.subject')=?")
    .all(b.id)) {
    const audit: Task = JSON.parse(String(row.task));
    const fix = audit.specialist === "architecture";
    q.recordLocal(audit, "scripted specialist");
    if (!legacy)
      storeInput(q, b, audit, {
        verdict: fix ? "changes" : "complete",
        disposition: fix ? "repair" : "operator",
        review: {
          findings: fix ? [finding(n)] : [],
          resolved:
            fix && n
              ? [
                  {
                    id: finding(n - 1).id,
                    evidence: "Earlier poll now retains its heading.",
                  },
                ]
              : [],
        },
      });
    q.db
      .prepare("INSERT INTO panel_results VALUES(?,?,?,?,?)")
      .run(
        audit.id,
        b.id,
        audit.specialist!,
        fix ? "repair" : "complete",
        fix
          ? finding(n).evidence + " " + finding(n).resolution
          : "Checked the assigned scope and found no security concerns.",
      );
    resolvePanel(q, b.id);
  }
}

// Run both ordinary repair transitions. Never set the counter or fabricate
// the exhausted state. Only worker output, checks and reviewers are scripted.
function fixture(ctx: TestContext) {
  const s = scenario(ctx);
  const repo = s.repo();
  const { cwd, git } = repo;
  const base = repo.commit("dashboard");
  const source = { repository: "richard-berg/conductor", issue, base };
  let build = assignment(issue, base);
  const root = build.id;
  const q = s.q;
  admit(q, build, "operator");
  mkdirSync(join(cwd, "test"));
  const file = build.create![0]!;
  function start(b: Task, n: number) {
    q.db
      .prepare(
        "UPDATE jobs SET status='running',started=1,lane='premium-1' WHERE id=? AND status='queued'",
      )
      .run(b.id);
    rememberBuild(q, b);
    q.record(b.id, "model");
    writeFileSync(join(cwd, file), "// heading test " + n + "\n");
    git("add", file);
    return git("diff", "--cached", base, "--", file) + "\n";
  }
  function complete(b: Task, patch: string, n: number, legacy = false) {
    if (n === 2) snapshots(b, false, cwd).save(patch);
    recordExport(q, b, patch);
    q.finish(
      b,
      "premium-1",
      "review",
      "verified",
      1,
      { owner: "test", at: 1, windows: [] },
      undefined,
      s.now,
      () => registerBuildReview(q, b, patch, true),
    );
    specialists(q, b, n, legacy);
  }
  for (let n = 0; n < 2; n++) {
    const patch = start(build, n);
    complete(build, patch, n);
    const f = flow(q, build)!;
    assert.equal(f.stage, "repair");
    repair(q, build, f, f.feedback!, patch);
    build = JSON.parse(
      String(
        q.db.prepare("SELECT task FROM jobs JOIN deliveries ON id=job").get()!
          .task,
      ),
    );
    assert.equal(flow(q, build)!.attempt, n + 1);
  }
  const patch = start(build, 2);
  return {
    s,
    source,
    repo,
    root,
    build,
    patch,
    finish: (legacy = false) => complete(build, patch, 2, legacy),
    preview: () => previewDirectedRepair(s.q, source, cwd),
  };
}

test("two repairs lead to adjudication, then an independent hold, never another writer", (ctx) => {
  const { s, finish, preview, build, patch, root } = fixture(ctx);
  finish();
  s.q.db.exec("PRAGMA query_only=ON");
  const view = preview();
  assert.equal(view.eligible, false);
  assert.match(view.reason, /adjudication/);
  assert.equal(view.decision.reason, "repair limit");
  assert.deepEqual(view.findings, [finding(2)]);
  assert.equal(view.assignment, root);
  assert.equal(view.candidate.patch, digest(patch));
  assert.equal(view.budget.spent, 2);
  assert.equal(view.budget.writers.length, 2);
  s.restart();
  assert.deepEqual(preview(), view);
  const q = s.q;
  const review: Task = JSON.parse(
    String(
      q.db
        .prepare("SELECT task FROM jobs WHERE id=?")
        .get(build.id + "-review")!.task,
    ),
  );
  const answer = {
    verdict: "changes",
    disposition: "repair",
    review: { findings: [finding(2)], resolved: [] },
  };
  const plan = finalPlan(q, review, answer);
  assert.equal(plan.phase, "adjudication");
  assert.equal(plan.decision.reason, "unresolved adjudication");
  q.db
    .prepare("UPDATE jobs SET status='running',lane='premium-1' WHERE id=?")
    .run(review.id);
  q.finish(
    review,
    "premium-1",
    plan.status,
    "test",
    1,
    { owner: "test", at: 1, windows: [] },
    undefined,
    s.now,
    () => assert.ok(finishReview(q, review, answer, plan)),
  );
  assert.throws(preview, /review-hold/);
  assert.equal(flow(q, build)?.stage, "held");
  assert.equal(flow(q, build)?.attempt, 2);
  assert.ok(!eligible(q, build, flow(q, build)!));
  assert.equal(
    q.db.prepare("SELECT count(*) n FROM jobs WHERE status='queued'").get()?.n,
    0,
  );
});

test("legacy specialist exhaustion cannot become a directed grant through the board path", (ctx) => {
  const { s, finish, preview, build, patch } = fixture(ctx);
  finish(true);
  for (let i = 0; i < 2; i++) {
    s.restart();
    assert.throws(preview, /revision-bound/);
    assert.throws(
      () => authorizeRepair(s.q, build.id, digest(patch), () => true),
      /approved issue/,
    );
    assert.equal(flow(s.q, build)?.stage, "held");
    assert.equal(
      s.q.db
        .prepare(
          "SELECT count(*) n FROM controls WHERE name LIKE 'extra-repair:%'",
        )
        .get()?.n,
      0,
    );
  }
});

test("an interrupted second writer with an unknown outcome cannot spend again", (ctx) => {
  const { s, preview, build } = fixture(ctx);
  for (let i = 0; i < 2; i++) {
    s.restart();
    s.q.recover(s.now);
    interruptedExport(s.q, () => assert.fail("No export"));
    assert.throws(preview, /reviewed candidate/);
    assert.equal(flow(s.q, build)?.attempt, 2);
    assert.equal(
      s.q.db.prepare("SELECT count(*) n FROM jobs WHERE status='queued'").get()
        ?.n,
      0,
    );
  }
});

test("a sealed second repair survives restart and clean replay with fresh reviews at the same cost", async (ctx) => {
  const {
    s,
    source,
    repo: { git, cwd },
    root,
    build,
    patch,
    preview,
  } = fixture(ctx);
  snapshots(build, false, cwd).save(patch);
  recordExport(s.q, build, patch);
  writeFileSync(join(cwd, "other.txt"), "unrelated\n");
  git("add", "other.txt");
  git("commit", "-m", "unrelated", "--", "other.txt");
  const base = git("rev-parse", "HEAD");
  s.restart();
  s.q.recover(s.now);
  let reads = 0;
  for (let i = 0; i < 2; i++) {
    interruptedExport(s.q, (task, hash) => {
      reads++;
      const bytes = snapshots(task, false, cwd).read();
      assert.equal(digest(bytes), hash);
      return bytes;
    });
    s.restart();
  }
  assert.equal(reads, 1);
  const q = s.q;
  assert.equal(flow(q, build)?.stage, "refresh");
  const next = refreshed(build, base);
  compatibleBase(
    build,
    base,
    (_, sha) => git("ls-tree", "-r", "-z", sha),
    () => "same",
  );
  assert.deepEqual(replayPatch(build, next, patch, cwd), { patch, files: [] });
  await q.reverify(
    next.id,
    async () => {
      snapshots(next, false, cwd).save(patch);
      recordExport(q, next, patch);
    },
    () => registerBuildReview(q, next, patch, true),
    () => {
      pinPilot(q, build, next);
      q.add(next, build.id);
      q.db.prepare("UPDATE jobs SET status='held' WHERE id=?").run(next.id);
      q.db
        .prepare("INSERT INTO integrations VALUES(?,?,?,'replay')")
        .run(next.id, build.id, digest(patch));
      q.db
        .prepare(
          "UPDATE deliveries SET job=?,stage='repairing',digest=NULL WHERE root=?",
        )
        .run(next.id, root);
      rememberBuild(q, next);
    },
  );
  assert.equal(
    q.db.prepare("SELECT count(*) n FROM jobs WHERE status='queued'").get()?.n,
    3,
  );
  specialists(q, next, 2);
  assert.throws(preview, /base changed/);
  source.base = base;
  const view = preview();
  assert.equal(view.candidate.job, next.id);
  assert.equal(view.candidate.patch, digest(patch));
  assert.equal(view.budget.spent, 2);
  assert.equal(view.budget.writers[1]!.job, build.id);
  assert.equal(view.eligible, false);
  assert.equal(
    q.db.prepare("SELECT count(*) n FROM history WHERE phase='model'").get()?.n,
    3,
  );
  assert.ok(!eligible(q, next, flow(q, next)!));
});

test("stale evidence, duplicate grants, competing work and independent restrictions fail closed", (ctx) => {
  const { s, source, repo, finish, preview, root, build } = fixture(ctx);
  finish();
  const q = s.q;
  const view = preview();
  const changed = { ...issue, body: "Changed scope" };
  assert.throws(
    () => previewDirectedRepair(q, { ...source, issue: changed }, repo.cwd),
    /scope/,
  );
  assert.throws(
    () =>
      previewDirectedRepair(
        q,
        { ...source, repository: "other/conductor" },
        repo.cwd,
      ),
    /repository/,
  );
  const check = (change: () => void, reason: RegExp) => {
    q.db.exec("SAVEPOINT probe");
    try {
      change();
      assert.throws(preview, reason);
    } finally {
      q.db.exec("ROLLBACK TO probe; RELEASE probe");
    }
  };
  for (const name of [
    "veto",
    "review-hold",
    "ambiguous",
    "freeze",
    "single",
    "rejected",
  ]) {
    check(() => save(q, name + ":" + root, "unknown"), new RegExp(name));
  }
  check(() => save(q, "veto:" + view.budget.writers[0]!.job, "yes"), /veto/);
  check(() => save(q, "extra-repair:" + root, "unknown"), /reconciliation/);
  check(
    () => q.db.exec("INSERT INTO paused_projects VALUES('conductor')"),
    /paused/,
  );
  check(() => q.db.exec("UPDATE deliveries SET pr=1"), /private/);
  check(() => q.db.exec("UPDATE deliveries SET attempt=4"), /two repairs/);
  check(
    () => q.db.exec("DELETE FROM history WHERE phase='model'"),
    /completed repair/,
  );
  check(
    () =>
      q.db.exec(
        "UPDATE controls SET value='{}' WHERE name LIKE 'review-input:%'",
      ),
    /specialist evidence/,
  );
  check(
    () => q.db.exec("UPDATE deliveries SET digest='different'"),
    /candidate changed/,
  );
  check(() => q.add({ ...build, id: "competing" }, build.id), /ambiguous/);
  assert.deepEqual(preview(), view);
  q.db
    .prepare(
      "UPDATE panel_results SET report=? WHERE subject=? AND role='architecture'",
    )
    .run("Updated evidence for the last specialist finding.", build.id);
  assert.notEqual(preview().version, view.version);
});
