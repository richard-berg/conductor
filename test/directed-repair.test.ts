import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import {
  assignmentPreview,
  submitAssignment,
  lookupAssignment,
} from "../src/assignment-control.ts";
import { processAssignments } from "../src/assignment-execution.ts";
import { scenario } from "./scenario.ts";
import { snapshots } from "../src/candidates.ts";
import {
  flow,
  registerBuildReview,
  onOutcome,
  control,
  repair,
  eligible,
  save,
} from "../src/delivery.ts";
import { previewDirectedRepair } from "../src/directed-repair.ts";
import { authorizeRepair } from "../src/extra-repair.ts";
import {
  rememberBuild,
  checkIntent,
  recordExport,
  interruptedExport,
} from "../src/inflight.ts";
import { checkPilot } from "../src/pilot-scope.ts";
import { admit, assignment } from "../src/pilot.ts";
import type { Task } from "../src/policy.ts";
import { digest } from "../src/publisher.ts";
import { finishReview, resolvePanel } from "../src/quality.ts";
import {
  reconcile,
  refreshed,
  type PrivateReplayHost,
} from "../src/reconcile.ts";
import {
  finalPlan,
  history,
  reviewPin,
  storeInput,
} from "../src/review-history.ts";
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

function specialists(
  q: Queue,
  b: Task,
  n: number,
  legacy = false,
  clean = false,
) {
  for (const row of q.db
    .prepare("SELECT task FROM jobs WHERE json_extract(task,'$.subject')=?")
    .all(b.id)) {
    const audit: Task = JSON.parse(String(row.task));
    const architecture = audit.specialist === "architecture";
    const fix = architecture && !clean;
    q.recordLocal(audit, "scripted specialist");
    if (!legacy)
      storeInput(q, b, audit, {
        verdict: fix ? "changes" : "complete",
        disposition: fix ? "repair" : "operator",
        review: {
          findings: fix ? [finding(n)] : [],
          resolved:
            architecture && n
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
const dashboard = "<table><th>Project</th><td>initial</td></table>\n".repeat(2);
const fixedRefresh = `export function refresh(html, value) {
  return html.replaceAll(/<td>[^<]*<\\/td>/g, "<td>" + value + "</td>");
}
`;
const brokenRefresh = fixedRefresh.replace(
  "return html.replaceAll",
  'return html.replace("<th>Project</th>", "").replaceAll',
);
const regression = `import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { refresh } from "../src/dashboard-help.js";
test("both dashboard headings survive a refresh", () => {
  let html = readFileSync("src/dashboard.html", "utf8");
  assert.equal((html.match(/<th>Project<\\/th>/g) ?? []).length, 2);
  for (const value of ["first", "second"]) {
    html = refresh(html, value);
    assert.equal(html.split("<td>" + value + "</td>").length - 1, 2);
    assert.equal((html.match(/<th>Project<\\/th>/g) ?? []).length, 2, "refresh removed a heading");
  }
});
`;

function fixture(ctx: TestContext, exercise = false, extra = false) {
  const s = scenario(ctx);
  const repo = s.repo();
  const { cwd, git } = repo;
  let base = repo.commit("dashboard");
  if (exercise) {
    mkdirSync(join(cwd, "src"), { recursive: true });
    git("config", "core.autocrlf", "false");
    writeFileSync(join(cwd, "src/dashboard.html"), dashboard);
    writeFileSync(join(cwd, "src/dashboard-help.js"), brokenRefresh);
    writeFileSync(join(cwd, "README.md"), "Dashboard documentation\n");
    git("add", "src/dashboard.html", "src/dashboard-help.js", "README.md");
    git("commit", "-m", "#7 baseline loses a heading on refresh");
    base = git("rev-parse", "HEAD");
  }
  const source = { repository: "richard-berg/conductor", issue, base };
  let build = assignment(issue, base);
  const root = build.id;
  const q = s.q;
  admit(q, build, "operator");
  const meter = {
    owner: "premium-1",
    at: s.now,
    windows: [
      {
        windowDurationMins: 10080,
        usedPercent: 5,
        resetsAt: s.now / 1000 + 500000,
      },
    ],
  };
  q.connect("premium-1", meter, s.now);
  const claim = () => {
    meter.at = s.now;
    return s.q.claim("premium-1", meter, s.now);
  };
  mkdirSync(join(cwd, "test"));
  const file = build.create![0]!;
  function start(b: Task, n: number) {
    assert.equal(claim()?.id, b.id);
    rememberBuild(q, b);
    q.record(b.id, "model");
    if (exercise && n === (extra ? 3 : 2)) {
      writeFileSync(join(cwd, file), regression);
      writeFileSync(join(cwd, "src/dashboard-help.js"), fixedRefresh);
      git("add", file, "src/dashboard-help.js");
      return (
        git("diff", "--cached", base, "--", file, "src/dashboard-help.js") +
        "\n"
      );
    }
    writeFileSync(join(cwd, file), "// heading test " + n + "\n");
    git("add", file);
    return git("diff", "--cached", base, "--", file) + "\n";
  }
  function seal(b: Task, patch: string, n: number) {
    q.release(b, "premium-1", s.now);
    if (n < 2) return recordExport(q, b, patch);
    const saved = snapshots(b, false, cwd);
    saved.save(patch);
    recordExport(
      q,
      b,
      patch,
      extra ? { ...saved.inspect(), base: b.base, created: true } : undefined,
    );
  }
  function complete(b: Task, patch: string, n: number, legacy = false) {
    seal(b, patch, n);
    q.finish(
      b,
      "premium-1",
      "review",
      "verified",
      1,
      meter,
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
  let patch = start(build, 2);
  let receipt: string | undefined;
  if (extra) {
    complete(build, patch, 2);
    const review = claim()!;
    assert.equal(review.id, build.id + "-review");
    const decision = {
      verdict: "changes",
      disposition: "budget-only",
      review: { findings: [finding(2)], resolved: [] },
    };
    const plan = finalPlan(q, review, decision);
    q.finish(
      review,
      "premium-1",
      plan.status,
      "independent adjudication",
      1,
      meter,
      undefined,
      s.now,
      () => assert.ok(finishReview(q, review, decision, plan)),
    );
    const context = () => ({
      paused: false,
      delivery: true,
      release: "fixture",
    });
    const selector = "conductor/issues/7";
    const choice = assignmentPreview(q, selector, context()).choices[0]!;
    assert.ok(choice.options.some((o) => o.action === "extra"));
    const intent = {
      root,
      selection: choice.selection,
      action: "extra" as const,
      feedback: "",
      stop: false,
    };
    const request = submitAssignment(
      q,
      selector,
      intent,
      randomUUID(),
      "dashboard",
      context,
    );
    receipt = request.id;
    const snapshot = snapshots(build, false, cwd).inspect();
    processAssignments(q, context, () => ({ issue, tip: base, snapshot }));
    assert.equal(lookupAssignment(q, receipt)?.state, "applied");
    assert.equal(
      submitAssignment(q, selector, intent, randomUUID(), "cli", context).id,
      receipt,
    );
    build = JSON.parse(
      String(
        q.db.prepare("SELECT task FROM jobs JOIN deliveries ON id=job").get()!
          .task,
      ),
    );
    assert.equal(flow(q, build)?.attempt, 3);
    patch = start(build, 3);
  }
  return {
    s,
    source,
    repo,
    root,
    build,
    patch,
    meter,
    claim,
    receipt,
    seal: () => seal(build, patch, extra ? 3 : 2),
    finish: (legacy = false) => complete(build, patch, 2, legacy),
    preview: () => previewDirectedRepair(s.q, source, cwd),
  };
}

test("two repairs lead to adjudication, then an independent hold, never another writer", (ctx) => {
  const { s, finish, preview, build, patch, root, claim, meter } = fixture(ctx);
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
  assert.equal(claim()?.id, review.id);
  q.finish(
    review,
    "premium-1",
    plan.status,
    "test",
    1,
    meter,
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

function recoverInterrupted(
  s: ReturnType<typeof scenario>,
  build: Task,
  phase: "running" | "verifying",
) {
  const job = () =>
    s.q.db
      .prepare("SELECT status,started,ended,reason FROM jobs WHERE id=?")
      .get(build.id)!;
  assert.equal(job().started, s.now);
  assert.equal(job().status, phase);
  assert.deepEqual(
    s.q.db
      .prepare(
        "SELECT phase FROM history WHERE job=? AND phase IN ('running','model','verifying') ORDER BY rowid",
      )
      .all(build.id)
      .map((row) => row.phase),
    phase === "verifying"
      ? ["running", "model", "verifying"]
      : ["running", "model"],
  );
  // A restart alone cannot reclaim a live reservation. The age cutoff is strict.
  s.advance(90 * 60000);
  s.restart();
  s.q.recover(s.now);
  assert.equal(job().status, phase);
  assert.equal(job().ended, null);
  interruptedExport(s.q, () =>
    assert.fail("Live export must remain untouched"),
  );
  assert.equal(control(s.q, "interrupted:" + build.id), undefined);
  s.advance(1);
  s.q.recover(s.now);
  const held = job();
  assert.equal(held.status, "held");
  assert.equal(held.ended, s.now);
  assert.equal(held.reason, "Interrupted. Inspect checkout before requeue.");
  assert.equal(
    s.q.db
      .prepare(
        "SELECT count(*) n FROM notices WHERE job=? AND detail='Interrupted job held'",
      )
      .get(build.id)?.n,
    1,
  );
  assert.equal(control(s.q, "interrupted:" + build.id), undefined);
}

test("an interrupted second writer with an unknown outcome cannot spend again", (ctx) => {
  const { s, preview, build } = fixture(ctx);
  recoverInterrupted(s, build, "running");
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

for (const outcome of [
  "approved",
  "blocked",
  "failed checks",
  "extra repair",
] as const)
  test(
    "#7 interrupted repair automatically replays over #28 with " + outcome,
    async (ctx) => {
      const extra = outcome === "extra repair";
      const attempt = extra ? 3 : 2;
      const {
        receipt,
        s,
        source,
        repo: { git, cwd },
        root,
        build,
        patch,
        seal,
        preview,
        claim,
        meter,
      } = fixture(ctx, true, extra);
      const original = flow(s.q, build)!;
      assert.equal(original.stage, "repairing");
      assert.equal(original.attempt, attempt);
      const oldRounds = history(s.q, root);
      assert.equal(oldRounds.length, extra ? 4 : 2);
      seal();
      const sealed = snapshots(build, false, cwd).inspect();
      assert.equal(sealed.patch, patch);
      writeFileSync(join(cwd, "README.md"), "Unrelated documentation update\n");
      git("add", "README.md");
      git("commit", "-m", "#28 unrelated documentation", "--", "README.md");
      const base = git("rev-parse", "HEAD");
      recoverInterrupted(s, build, "verifying");
      assert.notEqual(base, build.base);
      assert.equal(git("diff", "--name-only", build.base, base), "README.md");
      const next = refreshed(build, base);
      const checkout = join(cwd, "fresh-verification");
      const file = build.create![0]!;
      const checks: number[] = [];
      let loads = 0;
      let materializations = 0;
      let replayed: typeof sealed | undefined;
      let failedAdditionalCheck = false;
      const runRegression = (baseline: boolean) => {
        // Execute only the known fixture sources from the detached checkout.
        assert.equal(readFileSync(join(checkout, file), "utf8"), regression);
        assert.equal(
          readFileSync(join(checkout, "src/dashboard.html"), "utf8"),
          dashboard,
        );
        assert.equal(
          readFileSync(join(checkout, "src/dashboard-help.js"), "utf8"),
          baseline ? brokenRefresh : fixedRefresh,
        );
        const environment = { ...process.env };
        delete environment.NODE_TEST_CONTEXT;
        const result = spawnSync(
          process.execPath,
          ["--test", "--test-reporter=tap", file],
          {
            cwd: checkout,
            windowsHide: true,
            encoding: "utf8",
            env: environment,
          },
        );
        assert.ifError(result.error);
        const output = result.stdout + "\n" + result.stderr;
        assert.equal(result.signal, null, output);
        assert.equal(result.status, baseline ? 1 : 0, output);
        assert.match(
          result.stdout,
          baseline
            ? /^not ok 1 - both dashboard headings survive a refresh/m
            : /^ok 1 - both dashboard headings survive a refresh/m,
          output,
        );
        if (baseline) {
          assert.match(result.stdout, /refresh removed a heading/, output);
          assert.match(result.stdout, /ERR_ASSERTION/, output);
        }
        checks.push(result.status!);
      };
      const io: PrivateReplayHost = {
        trustedTip: () => git("rev-parse", "HEAD"),
        readTree: (_, sha) => git("ls-tree", "-r", "-z", sha),
        inputs: () => "same",
        reviewedBase: () => undefined,
        work: () => cwd,
        load(task, hash) {
          loads++;
          assert.equal(task.id, build.id);
          const bytes = snapshots(task, false, cwd).read();
          assert.equal(digest(bytes), hash);
          return bytes;
        },
        assertCurrent(task) {
          assert.equal(task.base, git("rev-parse", "HEAD"));
          assert.deepEqual(task.brief, build.brief);
          assert.deepEqual(task.paths, build.paths);
        },
        prepare(_, task) {
          assert.equal(task.id, next.id);
          return "eligible";
        },
        current(queue, task) {
          checkPilot(queue, task, build.id);
          checkIntent(queue, task);
          assert.equal(task.base, git("rev-parse", "HEAD"));
        },
        materialize(previous, task, bytes) {
          assert.equal(++materializations, 1);
          assert.equal(previous.id, build.id);
          assert.equal(task.base, base);
          assert.equal(bytes, patch);
          git("worktree", "add", "--detach", checkout, task.base);
          assert.equal(
            readFileSync(join(checkout, "README.md"), "utf8"),
            "Unrelated documentation update\n",
          );
          assert.equal(git("-C", checkout, "rev-parse", "HEAD"), task.base);
          const input = join(cwd, "verified.patch");
          writeFileSync(input, bytes);
          git(
            "-C",
            checkout,
            "apply",
            "--index",
            "--whitespace=error",
            "--include=" + file,
            input,
          );
          assert.equal(
            git("-C", checkout, "diff", "--cached", "--name-only", task.base),
            file,
          );
          runRegression(true);
          git("-C", checkout, "restore", "--staged", "--worktree", "--", file);
          assert.equal(git("-C", checkout, "status", "--porcelain"), "");
          git("-C", checkout, "apply", "--index", "--whitespace=error", input);
        },
        async verify(task, exported) {
          const bytes =
            git("-C", checkout, "diff", "--cached", task.base) + "\n";
          assert.equal(bytes, patch);
          snapshots(task, false, cwd).save(bytes);
          replayed = snapshots(task, false, cwd).inspect();
          assert.equal(replayed.patch, patch);
          assert.equal(replayed.tree, git("-C", checkout, "write-tree"));
          exported(bytes);
          runRegression(false);
          if (outcome === "failed checks") {
            failedAdditionalCheck = true;
            throw Error("Additional offline check failed");
          }
          return bytes;
        },
      };
      await reconcile(s.q, () => true, io);
      const context = () =>
        JSON.stringify({
          loads,
          materializations,
          interrupted: control(s.q, "interrupted:" + build.id),
          delivery: s.q.db
            .prepare("SELECT job,stage,attempt FROM deliveries WHERE root=?")
            .get(root),
          notices: s.q.db
            .prepare(
              "SELECT job,detail FROM notices WHERE job IN (?,?) ORDER BY id DESC LIMIT 4",
            )
            .all(build.id, next.id),
        });
      assert.equal(
        control(s.q, "interrupted:" + build.id),
        "reserved",
        context(),
      );
      assert.equal(loads, 2, context());
      assert.equal(materializations, 1, context());
      assert.deepEqual(checks, [1, 0], context());
      assert.equal(
        failedAdditionalCheck,
        outcome === "failed checks",
        context(),
      );
      assert.ok(replayed, context());
      assert.notEqual(replayed.commit, sealed.commit);
      assert.notEqual(replayed.tree, sealed.tree);
      s.restart();
      s.q.recover(s.now);
      await reconcile(s.q, () => true, io);
      const q = s.q;
      assert.deepEqual(snapshots(build, false, cwd).inspect(), sealed);
      assert.deepEqual(snapshots(next, false, cwd).inspect(), replayed);
      assert.deepEqual(checks, [1, 0], context());
      assert.equal(loads, 2);
      assert.equal(materializations, 1);
      const delivery = flow(q, next)!;
      assert.equal(delivery.root, root);
      assert.equal(delivery.branch, original.branch);
      assert.equal(delivery.attempt, attempt);
      assert.equal(delivery.pr, null);
      assert.equal(delivery.head, null);
      assert.equal(
        q.db.prepare("SELECT count(*) n FROM deliveries").get()?.n,
        1,
      );
      assert.equal(
        q.db
          .prepare(
            "SELECT count(*) n FROM integrations WHERE previous=? AND job=? AND mode='replay' AND digest=?",
          )
          .get(build.id, next.id, digest(patch))?.n,
        1,
      );
      assert.equal(
        q.db.prepare("SELECT tries FROM refresh_budget WHERE root=?").get(root)
          ?.tries,
        1,
      );
      assert.equal(
        q.db.prepare("SELECT turns FROM refresh_budget WHERE root=?").get(root)
          ?.turns,
        0,
      );
      assert.equal(
        q.db.prepare("SELECT count(*) n FROM history WHERE phase='model'").get()
          ?.n,
        attempt + 1,
      );
      if (extra) {
        assert.ok(receipt);
        assert.equal(lookupAssignment(q, receipt)?.state, "applied");
        const grant = JSON.parse(control(q, "extra-repair:" + root)!);
        assert.equal(grant.request, receipt);
        assert.equal(grant.seed.job, grant.job);
        assert.equal(grant.seed.hash, grant.hash);
        assert.equal(grant.base, build.base);
        assert.notEqual(grant.base, next.base);
        assert.notEqual(grant.hash, digest(patch));
        assert.equal(
          q.db
            .prepare(
              "SELECT count(*) n FROM controls WHERE name GLOB 'assignment-receipt:*'",
            )
            .get()?.n,
          1,
        );
      } else assert.equal(control(q, "extra-repair:" + root), undefined);
      assert.deepEqual(s.effects, []);
      assert.deepEqual(history(q, root), oldRounds);
      if (outcome === "failed checks") {
        assert.equal(delivery.stage, "held", context());
        assert.equal(delivery.digest, null);
        assert.equal(control(q, "approved:" + root), undefined);
        assert.equal(
          q.db
            .prepare(
              "SELECT count(*) n FROM jobs WHERE json_extract(task,'$.parent')=? OR json_extract(task,'$.subject')=?",
            )
            .get(next.id, next.id)?.n,
          0,
        );
        assert.equal(claim(), undefined);
        assert.equal(
          q.db
            .prepare("SELECT count(*) n FROM panel_results WHERE subject=?")
            .get(next.id)?.n,
          0,
        );
        return;
      }
      assert.equal(delivery.stage, "review");
      assert.equal(delivery.digest, digest(patch));
      assert.equal(snapshots(next, false, cwd).read(), patch);
      const pin = reviewPin(q, next);
      assert.equal(pin.base, base);
      assert.equal(pin.patch, digest(patch));
      assert.ok(
        oldRounds.every((round) => round.pin.revision !== pin.revision),
      );
      assert.equal(
        q.db.prepare("SELECT count(*) n FROM jobs WHERE status='queued'").get()
          ?.n,
        3,
      );
      specialists(q, next, attempt, false, outcome === "approved" || extra);
      const panel = history(q, root).at(-1)!;
      assert.deepEqual(panel.pin, pin);
      assert.equal(panel.phase, "panel");
      assert.deepEqual(panel.inputs.map((input) => input.role).sort(), [
        "architecture",
        "security",
      ]);
      assert.ok(
        panel.inputs.every((input) =>
          oldRounds.every(
            (round) => !round.inputs.some((old) => old.job === input.job),
          ),
        ),
      );
      if (outcome === "approved" || extra) {
        assert.equal(panel.decision.action, "final-review");
        const reviewer = claim()!;
        assert.equal(reviewer.kind, "review");
        assert.equal(reviewer.parent, next.id);
        assert.equal(reviewer.base, base);
        const answer = {
          verdict: "approve",
          disposition: "manual-pr",
          report: "Both headings survive a refresh on the new base.",
          publication: {
            title: "Preserve dashboard headings during refresh",
            summary:
              "Keep both project headings visible while updating dashboard rows.",
            verification:
              "The local regression reproduced the missing heading and passed after the correction.",
          },
          review: { findings: [], resolved: [] },
        };
        const plan = finalPlan(q, reviewer, answer);
        assert.equal(plan.status, "ready");
        q.finish(
          reviewer,
          "premium-1",
          plan.status,
          "independent review",
          1,
          meter,
          undefined,
          s.now,
          () => {
            if (!finishReview(q, reviewer, answer, plan))
              onOutcome(q, reviewer, plan.status, "", answer, true);
          },
        );
        s.restart();
        await reconcile(s.q, () => true, io);
        const final = flow(s.q, next)!;
        assert.equal(final.stage, "local");
        assert.equal(final.attempt, attempt);
        assert.equal(final.head, null);
        assert.equal(control(s.q, "approved:" + root), undefined);
        assert.equal(
          s.q.db.prepare("SELECT count(*) n FROM discussion").get()?.n,
          0,
        );
        assert.equal(
          s.q.db
            .prepare("SELECT count(*) n FROM history WHERE phase='model'")
            .get()?.n,
          attempt + 1,
        );
        assert.equal(final.pr, null);
        assert.equal(final.digest, digest(patch));
        assert.deepEqual(history(s.q, root).at(-1)?.pin, pin);
        assert.equal(
          history(s.q, root).filter(
            (round) => round.pin.job === next.id && round.phase === "review",
          ).length,
          1,
        );
        assert.equal(claim(), undefined);
        assert.equal(materializations, 1);
        assert.equal(
          s.q.db.prepare("SELECT count(*) n FROM revisions").get()?.n,
          0,
        );
        assert.deepEqual(s.effects, []);
        return;
      }
      assert.equal(panel.decision.action, "adjudicate");
      assert.throws(preview, /base changed/);
      source.base = base;
      const view = preview();
      assert.equal(view.candidate.job, next.id);
      assert.equal(view.candidate.patch, digest(patch));
      assert.equal(view.budget.spent, 2);
      assert.equal(view.budget.writers[1]!.job, build.id);
      assert.equal(view.eligible, false);
      assert.equal(
        q.db.prepare("SELECT count(*) n FROM history WHERE phase='model'").get()
          ?.n,
        3,
      );
      assert.ok(!eligible(q, next, flow(q, next)!));
      const reviewer = claim()!;
      assert.equal(reviewer.parent, next.id);
      const answer = {
        verdict: "changes",
        disposition: "repair",
        review: { findings: [finding(2)], resolved: [] },
      };
      const plan = finalPlan(q, reviewer, answer);
      assert.equal(plan.phase, "adjudication");
      q.finish(
        reviewer,
        "premium-1",
        plan.status,
        "independent adjudication",
        1,
        meter,
        undefined,
        s.now,
        () => assert.ok(finishReview(q, reviewer, answer, plan)),
      );
      s.restart();
      await reconcile(s.q, () => true, io);
      assert.equal(flow(s.q, next)?.stage, "held");
      assert.equal(flow(s.q, next)?.attempt, 2);
      assert.throws(preview, /review-hold/);
      assert.equal(claim(), undefined);
      assert.equal(materializations, 1);
      assert.deepEqual(s.effects, []);
    },
  );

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

test("#7 an interrupted sealed correction cannot clear assignment restrictions", (ctx) => {
  for (const restriction of [
    "veto",
    "rejected",
    "review-hold",
    "single",
    "freeze",
    "ambiguous",
  ]) {
    const { s, build, seal, root, repo, claim } = fixture(ctx);
    seal();
    save(s.q, restriction + ":" + root, "operator");
    recoverInterrupted(s, build, "verifying");
    for (let i = 0; i < 2; i++) {
      s.restart();
      s.q.recover(s.now);
      interruptedExport(s.q, () => snapshots(build, false, repo.cwd).read());
      assert.notEqual(flow(s.q, build)?.stage, "refresh");
      assert.equal(flow(s.q, build)?.attempt, 2);
      assert.equal(control(s.q, restriction + ":" + root), "operator");
      assert.equal(
        s.q.db.prepare("SELECT count(*) n FROM integrations").get()?.n,
        0,
      );
      assert.equal(claim(), undefined);
      assert.deepEqual(s.effects, []);
    }
  }
});
