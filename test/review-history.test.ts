import { pilotReport } from "../src/pilot-report.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { summary } from "../src/report.ts";
import { decision as inspectDecision } from "../src/decision.ts";
import { scenario } from "./scenario.ts";
import type { Queue } from "../src/state.ts";
import type { Task } from "../src/policy.ts";
import {
  qualityContext,
  finishPanel,
  schedulePanel,
  resolvePanel,
  finishReview,
  holdReview,
} from "../src/quality.ts";
import {
  onOutcome,
  flow,
  repair,
  registerBuildReview,
} from "../src/delivery.ts";
import { digest } from "../src/publisher.ts";
import {
  reviewInput,
  reviewHistory,
  saveReview,
  reviewPin,
  history,
  storeInput,
  finalPlan,
  type Answer,
} from "../src/review-history.ts";

import { admit, assignment } from "../src/pilot.ts";

import { accept } from "../src/response.ts";
import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";

const build: Task = {
  id: "synthetic",
  project: "tactus",
  kind: "build",
  paths: ["packages/synthetic/src/generate.ts"],
  objective: "Preserve both panels across refresh.",
  base: "a".repeat(40),
  priority: 1,
  publish: true,
};
const patch = "diff --git a/grid b/grid\n+old\n";
const nextPatch = "diff --git a/grid b/grid\n+new\n";
const problem = {
  id: "refresh",
  kind: "acceptance",
  severity: "major",
  scope: "assignment",
  evidence: "A second poll removes the inbox.",
  impact: "Pending requests disappear.",
  resolution: "Assert both panels are visible after two polls.",
} as const;
const correction = {
  verdict: "changes",
  disposition: "repair",
  review: { findings: [problem], resolved: [] },
};
const reviewer: Task = {
  ...build,
  id: "synthetic-review",
  kind: "review",
  parent: build.id,
};
test("a correction needs private evidence, separate from optional public text", () => {
  assert.throws(
    () => reviewInput(reviewer, { ...correction, review: null }),
    /evidence/,
  );
  assert.throws(() =>
    reviewInput(reviewer, {
      ...correction,
      review: { findings: [], resolved: [] },
    }),
  );
  assert.throws(() =>
    reviewInput(reviewer, {
      ...correction,
      verdict: "approve",
      disposition: "low-risk",
    }),
  );
  for (const field of Object.keys(problem)) {
    assert.throws(
      () =>
        reviewInput(reviewer, {
          ...correction,
          review: { findings: [{ ...problem, [field]: "" }], resolved: [] },
        }),
      field,
    );
  }
  const schema = JSON.parse(
    readFileSync(join(import.meta.dirname, "../result.schema.json"), "utf8"),
  );
  assert(schema.required.includes("review"));
  assert.deepEqual(
    schema.properties.review.properties.findings.items.required.sort(),
    Object.keys(problem).sort(),
  );
});
test("repeat reviewers get previous dispositions and the changes between sealed patches", (ctx) => {
  const s = scenario(ctx);
  s.q.add(build);
  onOutcome(s.q, build, "review", patch, undefined, true);
  const prior = reviewPin(s.q, build);
  assert.equal(prior.patch, digest(patch));
  const input = reviewInput(reviewer, correction);
  saveReview(s.q, prior, "review", [input], {
    action: "repair",
    reason: "material findings",
    revision: prior.revision,
    blockers: ["refresh"],
    followUps: [],
    advice: [],
    dismissed: [],
  });
  s.restart();
  const next = { ...build, id: "fix" };
  s.q.add(next);
  s.q.db
    .prepare("UPDATE deliveries SET job=?,attempt=1,digest=?")
    .run(next.id, digest(nextPatch));
  const context = reviewHistory(s.q, next, false, (t) =>
    t.id === build.id ? patch : nextPatch,
  );
  for (const text of ["refresh", "repair", "removes the inbox", "+new", "+old"])
    assert(context.includes(text), text);
  assert.throws(
    () => reviewHistory(s.q, next, false, () => "wrong"),
    /changed/,
  );
  s.q.db.prepare("UPDATE jobs SET status='review' WHERE id=?").run(next.id);
  schedulePanel(s.q, next);
  const blind = JSON.parse(
    String(
      s.q.db
        .prepare(
          "SELECT task FROM jobs WHERE json_extract(task,'$.specialist')='challenge'",
        )
        .get()!.task,
    ),
  );
  assert.equal(qualityContext(s.q, blind), "");
  assert.equal(flow(s.q, next)!.attempt, 1);
});

const optional = {
  ...problem,
  kind: "robustness",
  severity: "minor",
  scope: "outside",
  evidence:
    "Malformed rows can lose pagination after repeated previous actions.",
} as const;
const clear = {
  verdict: "complete",
  disposition: "operator",
  review: { findings: [], resolved: [] },
};
const proof = {
  id: "refresh",
  evidence:
    "Both panels and original rows remain visible across the second poll.",
};
const approve = {
  verdict: "approve",
  disposition: "manual-pr",
  report: "Checks and independent evidence verified.",
  review: { findings: [], resolved: [] },
  publication: {
    title: "Restore both dashboard panels",
    summary:
      "Keep dashboard tables visible after a successful automatic refresh.",
    verification:
      "Checked the visible rows across two simulated refresh cycles.",
  },
};

function panelResult(q: Queue, b: Task, answer: Answer, attempt = 0) {
  q.recordLocal(b, "verified");
  onOutcome(q, b, "review", patch, undefined, true);
  q.db
    .prepare("UPDATE deliveries SET attempt=? WHERE job=?")
    .run(attempt, b.id);
  schedulePanel(q, b);
  for (const row of q.db
    .prepare("SELECT task FROM jobs WHERE json_extract(task,'$.subject')=?")
    .all(b.id)) {
    const audit: Task = JSON.parse(String(row.task));
    const result = audit.specialist === "challenge" ? clear : answer;
    q.tx(() => {
      q.db
        .prepare("UPDATE jobs SET status='complete' WHERE id=?")
        .run(audit.id);
      storeInput(q, b, audit, result);
      q.db
        .prepare("INSERT INTO panel_results VALUES(?,?,?,?,?)")
        .run(
          audit.id,
          b.id,
          audit.specialist!,
          result.verdict === "changes" ? "repair" : "complete",
          "Protect the inbox after the second poll.",
        );
      resolvePanel(q, b.id);
    });
  }
}
function finish(
  q: Queue,
  b: Task,
  answer: Answer & Pick<import("../src/delivery.ts").Decision, "publication">,
  archive: () => string = () => {
    throw Error("Unexpected retry");
  },
) {
  const task: Task = {
    ...b,
    id: b.id + "-review",
    parent: b.id,
    kind: "review",
  };
  const plan = finalPlan(q, task, answer);
  assert.equal(
    q.db
      .prepare(
        "UPDATE jobs SET status='running',lane='premium-1' WHERE id=? AND status='queued'",
      )
      .run(task.id).changes,
    1,
  );
  q.finish(
    task,
    "premium-1",
    plan.status,
    "test",
    1,
    { at: 1, owner: "test", windows: [] },
    undefined,
    2,
    () => {
      if (!finishReview(q, task, answer, plan, archive))
        onOutcome(
          q,
          task,
          plan.status,
          "",
          { ...answer, report: "Independent review completed." },
          true,
        );
    },
  );
  return plan;
}

test("a final reviewer sees that the specialist panel already resolved the prior blocker", (ctx) => {
  const s = scenario(ctx);
  const b: Task = { ...build, objective: "Check access control" };
  s.q.add(b);
  panelResult(s.q, b, correction);
  const f = flow(s.q, b)!;
  repair(s.q, b, f, f.feedback!, patch);
  const next: Task = JSON.parse(
    String(
      s.q.db.prepare("SELECT task FROM jobs JOIN deliveries ON job=id").get()!
        .task,
    ),
  );
  panelResult(
    s.q,
    next,
    { ...clear, review: { findings: [], resolved: [proof] } },
    1,
  );
  s.restart();
  const instructions = reviewHistory(s.q, next, false, () => patch);
  assert.match(instructions, /Open IDs: \["refresh"\]/);
  assert.match(instructions, /only IDs in the open list/);
  const prompt = reviewHistory(s.q, next, true, () => patch);
  assert.match(prompt, /Open IDs: \[\]/);
  assert.match(prompt, /Return resolved as an empty array/);
  assert.doesNotMatch(prompt, /resolution of prior blockers/);
  const reviewer: Task = {
    ...next,
    id: next.id + "-review",
    parent: next.id,
    kind: "review",
  };
  const duplicate = finalPlan(s.q, reviewer, {
    ...approve,
    review: { findings: [], resolved: [proof] },
  });
  assert.equal(duplicate.status, "held");
  assert.equal(finalPlan(s.q, reviewer, approve).status, "ready");
});

test("a repeated specialist blocker goes to one independent adjudication without spending a second repair", (ctx) => {
  const s = scenario(ctx);
  const b: Task = { ...build, objective: "Check access control" };
  s.q.add(b);
  panelResult(s.q, b, correction);
  const f = flow(s.q, b)!;
  assert.equal(f.stage, "repair");
  assert.deepEqual(history(s.q, b.id)[0]!.decision.blockers, ["refresh"]);
  repair(s.q, b, f, f.feedback!, patch);
  const next: Task = JSON.parse(
    String(
      s.q.db.prepare("SELECT task FROM jobs JOIN deliveries ON job=id").get()!
        .task,
    ),
  );
  panelResult(s.q, next, correction, 1);
  s.restart();
  assert.equal(flow(s.q, next)!.stage, "review");
  assert.equal(history(s.q, b.id).at(-1)!.decision.action, "adjudicate");
  assert.match(
    reviewHistory(s.q, next, true, () => patch),
    /one independent adjudicator/,
  );
  const decision = finish(s.q, next, {
    ...approve,
    review: { findings: [optional], resolved: [proof] },
  });
  assert.equal(decision.phase, "adjudication");
  assert.equal(decision.status, "ready");
  const metrics = summary(s.q, Date.now(), 0).reviews;
  assert.equal(metrics.followUps, 1);
  assert.equal(metrics.repairRequests, 1);
  assert.equal(metrics.adjudications, 1);
  assert.equal(metrics.objectives, 1);
  assert.equal(flow(s.q, next)!.attempt, 1);
  assert.equal(
    s.q.db
      .prepare(
        "SELECT count(*) n FROM controls WHERE name LIKE 'review-follow-up:%'",
      )
      .get()!.n,
    1,
  );
  assert.equal(
    s.q.db
      .prepare("SELECT value FROM controls WHERE name=?")
      .get("human:" + b.id)!.value,
    "required",
  );
});
test("first dispute in final review archives once and leaves delivery blocked until fresh judgment", (ctx) => {
  const s = scenario(ctx);
  s.q.add(build);
  panelResult(s.q, build, clear, 2);
  const archive = () => {
    s.effect("archive", reviewer.id);
    return "private-review";
  };
  assert.equal(
    finish(s.q, build, correction, archive).decision.action,
    "adjudicate",
  );
  s.restart();
  assert.equal(
    s.q.db.prepare("SELECT status FROM jobs WHERE id=?").get(reviewer.id)!
      .status,
    "queued",
  );
  assert.equal(
    s.q.db.prepare("SELECT status FROM jobs WHERE id=?").get(build.id)!.status,
    "review",
  );
  const result = finish(s.q, build, correction, archive);
  assert.equal(result.phase, "adjudication");
  assert.equal(result.status, "held");
  assert.equal(s.effects.length, 1);
  assert.equal(flow(s.q, build)!.stage, "held");
  assert.equal(flow(s.q, build)!.attempt, 2);
  holdReview(s.q, build.id, "unresolved adjudication");
  assert.equal(s.q.db.prepare("SELECT count(*) n FROM notices").get()!.n, 1);
  assert.throws(() => finalPlan(s.q, reviewer, approve), /Inactive/);
});
test("an operator veto and missing proof survive adjudication", (ctx) => {
  const s = scenario(ctx);
  s.q.add(build);
  panelResult(s.q, build, correction, 2);
  const veto = {
    verdict: "changes",
    disposition: "operator",
    review: {
      findings: [{ ...problem, kind: "privacy" as const }],
      resolved: [],
    },
  };
  assert.equal(finalPlan(s.q, reviewer, approve).status, "held");
  assert.equal(finish(s.q, build, veto).status, "held");
  assert.equal(flow(s.q, build)!.stage, "held");
  assert.equal(
    history(s.q, build.id).at(-1)!.inputs[0]!.disposition,
    "operator",
  );
});
test("a stale head or swapped evidence cannot clear an adjudication", (ctx) => {
  const s = scenario(ctx);
  s.q.add(build);
  panelResult(s.q, build, correction, 2);
  const answer = { ...approve, review: { findings: [], resolved: [proof] } };
  const plan = finalPlan(s.q, reviewer, answer);
  s.q.db.prepare("UPDATE deliveries SET head=?").run("e".repeat(40));
  assert.throws(() => finishReview(s.q, reviewer, answer, plan), /Inactive/);
  assert.equal(flow(s.q, build)!.stage, "review");
});
test("a bare veto holds even if the reviewer omitted structured findings", (ctx) => {
  const s = scenario(ctx);
  s.q.add(build);
  panelResult(s.q, build, clear);
  const result = finish(s.q, build, {
    verdict: "changes",
    disposition: "operator",
    review: null,
  });
  assert.equal(result.decision.reason, "veto");
  assert.equal(flow(s.q, build)?.stage, "held");
  assert.equal(s.q.db.prepare("SELECT count(*) n FROM notices").get()!.n, 1);
});
test("a final review cannot skip required specialist evidence", (ctx) => {
  const s = scenario(ctx);
  s.q.add(build);
  s.q.recordLocal(build, "verified");
  onOutcome(s.q, build, "review", patch, undefined, true);
  assert.throws(() => finalPlan(s.q, reviewer, approve), /panel/);
  const prompt = reviewHistory(s.q, build, false, () => patch);
  assert(prompt.includes(reviewPin(s.q, build).revision));
  assert.throws(
    () => reviewHistory(s.q, build, false, () => nextPatch),
    /changed/,
  );
});

test("directed #31 rehearsal preserves human control across a disputed fix and restart", (ctx) => {
  const s = scenario(ctx);
  const b = assignment(
    {
      number: 31,
      state: "OPEN",
      author: { login: "richard-berg" },
      editor: null,
      lastEditedAt: null,
      title: "Keep worker profiles visible",
      body: "Keep profiles visible and current across two to three to two jobs. Include a bidirectional test.",
      labels: { nodes: [], totalCount: 0 },
      assignees: { totalCount: 0 },
      closedByPullRequestsReferences: { totalCount: 0 },
    },
    build.base,
  );
  assert.throws(() => s.q.add(b), /pilot/i);
  admit(s.q, b, "operator");
  const blocker = {
    ...problem,
    id: "profiles-transition",
    kind: "verification" as const,
    evidence:
      "The regression test ends at three jobs. It misses the return to two.",
    impact:
      "A missing status update after the third job finishes goes undetected.",
    resolution:
      "Check both visibility and current worker status after returning to two jobs.",
  };
  const fixed = {
    id: blocker.id,
    evidence:
      "The two-to-three-to-two test now asserts each visible status and fails with stale statuses.",
  };
  const followUp = {
    ...optional,
    id: "profile-order",
    evidence:
      "Profile order changes between polls while the same profiles and statuses remain visible.",
    impact: "The operator may need to scan the list again.",
    resolution: "Consider retaining the order of profiles on refresh.",
  };
  function panels(task: Task, bytes: string, revised: boolean) {
    s.q.recordLocal(task, "scripted verification");
    registerBuildReview(s.q, task, bytes, false);
    const audits = s.q.db
      .prepare(
        "SELECT task FROM jobs WHERE json_extract(task,'$.subject')=? ORDER BY id",
      )
      .all(task.id);
    assert.equal(audits.length, 2);
    for (const row of audits) {
      const audit: Task = JSON.parse(String(row.task));
      assert.equal(audit.brief?.hash, b.brief?.hash);
      const result =
        audit.specialist === "architecture"
          ? {
              ...correction,
              review: {
                findings: [
                  revised
                    ? {
                        ...blocker,
                        evidence:
                          "Reviewer disputes whether the final status assertion runs after the count changes.",
                      }
                    : blocker,
                ],
                resolved: [],
              },
            }
          : revised
            ? { ...clear, review: { findings: [followUp], resolved: [fixed] } }
            : clear;
      const dir = join(s.root, audit.id);
      mkdirSync(dir);
      writeFileSync(
        join(dir, "answer.json"),
        JSON.stringify({
          ...result,
          edits: [],
          findings: [],
          publication: null,
          incidental: [],
          report: result.review.findings.length
            ? result.review.findings
                .map((f) => f.evidence + " " + f.resolution)
                .join("\n")
            : "Checked the current profiles and independent verification evidence.",
        }),
      );
      accept(audit, dir, dir);
      s.q.recordLocal(audit, "scripted audit");
      s.q.tx(() => finishPanel(s.q, audit, true, dir));
      s.restart();
    }
  }
  panels(b, patch, false);
  const f = flow(s.q, b)!;
  assert.equal(f.stage, "repair");
  assert.equal(f.attempt, 0);
  repair(s.q, b, f, f.feedback!, patch);
  const next: Task = JSON.parse(
    String(
      s.q.db.prepare("SELECT task FROM jobs JOIN deliveries ON job=id").get()!
        .task,
    ),
  );
  panels(next, nextPatch, true);
  const decision = history(s.q, b.id).at(-1)!.decision;
  assert.equal(decision.action, "adjudicate");
  assert.equal(decision.reason, "conflicting findings");
  assert.match(
    reviewHistory(s.q, next, true, (t) => (t.id === b.id ? patch : nextPatch)),
    /profiles-transition/,
  );
  const approval = finish(s.q, next, {
    ...approve,
    publication: {
      title: "Keep worker status visible during dashboard refresh",
      summary:
        "Worker profiles remain readable as the active job count crosses the previous threshold.",
      verification:
        "The scripted test checks profile visibility and updated statuses in both directions.",
    },
    review: {
      findings: [followUp],
      resolved: [
        {
          id: blocker.id,
          evidence:
            "Independent inspection confirms both transitions wait for the new status and assert the visible rows.",
        },
      ],
    },
  });
  assert.equal(approval.phase, "adjudication");
  s.restart();
  const status = admit(s.q, b, "operator");
  assert.equal(status.id, next.id);
  assert.equal(status.attempt, 1);
  assert.equal(status.stage, "local");
  assert.equal(status.digest, digest(nextPatch));
  const view = inspectDecision(s.q, b.id, {
    paused: false,
    delivery: true,
    release: "rehearsal",
  })!;
  assert.equal(view.candidate.patch, status.digest);
  assert.equal(view.followUps, 1);
  assert.equal(view.repairs.spent, 1);
  assert.ok(view.local && view.human && !view.scheduled);
  assert.equal(view.unresolvedFindings, false);
  assert.equal(flow(s.q, next)!.pr, null);
  assert.equal(
    s.q.db
      .prepare("SELECT value FROM controls WHERE name=?")
      .get("human:" + b.id)?.value,
    "required",
  );
  assert.equal(summary(s.q, Date.now(), 0).reviews.followUps, 1);
  assert.equal(
    s.q.db.prepare("SELECT count(*) n FROM jobs WHERE status='queued'").get()!
      .n,
    0,
  );
  const evidence = pilotReport(s.q.db, 31)!;
  assert.equal(evidence.currentApproval, true);
  assert.equal(evidence.adjudications, 1);
  assert.equal(evidence.followUps, 1);
  assert.equal(evidence.repairs, 1);
  assert.equal(evidence.linkedPR, null);
  assert.equal(typeof evidence.finalReviewMs, "number");
  assert.doesNotMatch(
    JSON.stringify(evidence),
    /profile-order|Independent inspection/,
  );
  s.q.db.exec("SAVEPOINT changed");
  s.q.db
    .prepare("UPDATE deliveries SET digest=? WHERE root=?")
    .run(digest(patch), b.id);
  assert.equal(pilotReport(s.q.db, 31)?.currentApproval, false);
  assert.equal(pilotReport(s.q.db, 31)?.finalReviewMs, null);
  s.q.db.exec("ROLLBACK TO changed; RELEASE changed");
});
