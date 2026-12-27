import { scenario } from "./scenario.ts";
import {
  history as decisions,
  storeInput,
  finalPlan,
  reviewRecords,
} from "../src/review-history.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Queue } from "../src/state.ts";
import { assignment, admit } from "../src/pilot.ts";
import { flow, registerBuildReview, repair } from "../src/delivery.ts";
import { resolvePanel } from "../src/quality.ts";
import { concreteFinding } from "../src/response.ts";
import {
  replayReview,
  type Observation,
  type ReviewRound,
} from "../src/review-convergence.ts";
import { panel } from "../src/risk.ts";
import { digest } from "../src/publisher.ts";
import type { Task } from "../src/policy.ts";

const pilot = assignment(
  {
    number: 7,
    state: "OPEN",
    author: { login: "richard-berg" },
    editor: null,
    lastEditedAt: null,
    title: "Restore Project status",
    body: "Keep tables usable without help. Verify refresh preserves Pull requests and Operator inbox.",
    labels: { nodes: [], totalCount: 0 },
    assignees: { totalCount: 0 },
    closedByPullRequestsReferences: { totalCount: 0 },
  },
  "a".repeat(40),
);

const filter = {
  id: "filter-test",
  kind: "verification",
  severity: "major",
  scope: "assignment",
  evidence: "Disabling filtering still passes because both rows match.",
  impact: "The test cannot detect a broken filter.",
  resolution: "Add a nonmatching row and check it disappears.",
} as const;
const refresh = {
  id: "refresh",
  kind: "acceptance",
  severity: "major",
  scope: "assignment",
  evidence: "The second poll empties Operator inbox with valid rows.",
  impact: "Operator decisions disappear.",
  resolution: "Keep both tables visible on the second poll.",
} as const;
const late = {
  id: "empty-grid",
  kind: "regression",
  severity: "major",
  scope: "introduced",
  evidence: "The refresh fix now throws on the first empty table.",
  impact: "A new project loses all later panels.",
  resolution: "Render an empty table before a populated one and verify both.",
} as const;
const pages = {
  id: "pagination",
  kind: "robustness",
  severity: "minor",
  scope: "outside",
  evidence:
    "Repeated Previous during malformed issue data can underflow a page.",
  impact: "Recovery can hide valid rows on the next poll.",
  resolution: "Clamp the page when issue data recovers.",
} as const;

const stale: Observation = {
  ...pages,
  id: "stale",
  kind: "pre-existing",
  evidence: "The same invalid project list leaves stale controls on the base.",
  impact: "Stale rows contradict the project selection.",
  resolution: "Clear stale rows on deselection after invalid data.",
};
const column: Observation = {
  ...pages,
  id: "column",
  kind: "maintainability",
  scope: "introduced",
  evidence: "The test expects PR to be the fourth column.",
  impact: "A harmless column reorder fails the test.",
  resolution: "Select the labelled sort control.",
};

// Compare legacy and structured verdicts on identical candidates.
function exercise(q: Queue, structured = false) {
  let build = pilot;
  admit(q, build, "operator");
  const stages = [];
  for (const [i, snapshot] of history.entries()) {
    const patch = "synthetic candidate " + i;
    q.recordLocal(build, "verified");
    registerBuildReview(q, build, patch, false);
    for (const { role, findings, resolved } of snapshot.reports) {
      const row = q.db
        .prepare(
          "SELECT task FROM jobs WHERE json_extract(task,'$.subject')=? AND json_extract(task,'$.specialist')=?",
        )
        .get(build.id, role)!;
      const task: Task = JSON.parse(String(row.task));
      const report = findings
        .map((f) => f.evidence + " " + f.resolution)
        .join("\n");
      const fix = structured
        ? findings.some((f) => f.kind !== "robustness")
        : !!report;
      if (structured)
        storeInput(q, build, task, {
          verdict: fix ? "changes" : "complete",
          disposition: fix ? "repair" : "operator",
          review: { findings, resolved },
        });
      if (fix)
        assert(
          concreteFinding(task, {
            verdict: "changes",
            disposition: "repair",
            report,
            edits: [],
          }),
        );
      q.db.prepare("UPDATE jobs SET status='complete' WHERE id=?").run(task.id);
      q.db
        .prepare("INSERT INTO panel_results VALUES(?,?,?,?,?)")
        .run(
          task.id,
          build.id,
          role,
          fix ? "repair" : "complete",
          report || "Checked the candidate against the approved objective.",
        );
      resolvePanel(q, build.id);
    }
    const f = flow(q, build)!;
    assert.equal(f.digest, snapshot.revision);
    assert.equal(f.attempt, snapshot.attempt);
    stages.push(f.stage);
    if (f.stage !== "repair") return { stages, repairs: f.attempt };
    repair(q, build, f, f.feedback!, patch);
    build = JSON.parse(
      String(
        q.db.prepare("SELECT task FROM jobs JOIN deliveries ON job=id").get()!
          .task,
      ),
    );
  }
  throw Error("Unexpected further repair");
}

const required = panel(pilot);
const revision = (i: number) => digest("synthetic candidate " + i);
function round(
  i: number,
  architecture: Observation[],
  security: Observation[] = [],
  resolved: { id: string; evidence: string }[] = [],
): ReviewRound {
  return {
    revision: revision(i),
    previous: i ? revision(i - 1) : null,
    attempt: i,
    reports: [
      {
        role: "architecture",
        revision: revision(i),
        findings: architecture,
        resolved,
      },
      {
        role: "security",
        revision: revision(i),
        findings: security,
        resolved: [],
      },
    ],
  };
}
const history = [
  round(
    0,
    [filter, refresh],
    [{ ...refresh, evidence: "A second valid response clears the inbox." }],
  ),
  round(
    1,
    [late],
    [],
    [
      {
        id: filter.id,
        evidence: "The test now fails with filtering disabled.",
      },
      {
        id: refresh.id,
        evidence: "Both tables keep their rows after the second poll.",
      },
    ],
  ),
  round(
    2,
    [pages],
    [pages],
    [
      {
        id: late.id,
        evidence:
          "The empty first table renders and later panels remain visible.",
      },
    ],
  ),
];

test("#7 routes the same objective to final review after two product repairs across restart", (t) => {
  const s = scenario(t);
  assert.deepEqual(exercise(s.q, true), {
    stages: ["repair", "repair", "review"],
    repairs: 2,
  });
  s.restart();
  const row = s.q.db
    .prepare("SELECT task FROM jobs JOIN deliveries ON job=id")
    .get()!;
  const b: Task = JSON.parse(String(row.task));
  resolvePanel(s.q, b.id);
  assert.equal(flow(s.q, b)!.attempt, 2);
  assert.deepEqual(
    decisions(s.q, pilot.id).map(({ decision: d }) => [
      d.action,
      d.blockers,
      d.followUps,
    ]),
    [
      ["repair", ["filter-test", "refresh"], []],
      ["repair", ["empty-grid"], []],
      ["final-review", [], ["pagination"]],
    ],
  );
  const records = reviewRecords(s.q, pilot.id);
  assert.equal(records.followUps.length, 1);
  assert.equal(records.followUps[0].evidence[0].id, "pagination");
  assert.throws(() => reviewRecords(s.q, "*"));
  const task: Task = {
    ...b,
    kind: "review",
    parent: b.id,
    id: b.id + "-review",
  };
  const plan = finalPlan(s.q, task, {
    verdict: "approve",
    disposition: "manual-pr",
    review: { findings: [pages], resolved: [] },
  });
  assert.deepEqual(plan.decision.followUps, []);
  assert.equal(plan.phase, "review");
  assert.equal(flow(s.q, b)!.stage, "review");
});
test("#7 defers optional pagination and still requires independent review", (t) => {
  const current = exercise(scenario(t).q);
  assert.deepEqual(current, {
    stages: ["repair", "repair", "held"],
    repairs: 2,
  });
  const proposed = replayReview(required, history);
  assert.deepEqual(
    proposed.map((d) => [d.action, d.blockers, d.followUps]),
    [
      ["repair", ["filter-test", "refresh"], []],
      ["repair", ["empty-grid"], []],
      ["final-review", [], ["pagination"]],
    ],
  );
  t.diagnostic(
    "Current: " +
      current.stages.join(" → ") +
      ". Proposed: " +
      proposed.map((d) => d.action).join(" → ") +
      ". Two repairs each. One proposed pagination follow-up.",
  );
});

test("#7 extra historical rounds do not reopen a cleared panel", () => {
  // Synthetic observations of the long tail behind #34 and #35. Neither
  // comparison policy can authorize this sequence on its own.
  const tail = [
    round(3, [pages]),
    round(4, [stale]),
    round(5, [stale], [pages]),
    round(6, [column]),
    round(7, [pages, column]),
    round(8, [stale, column], [pages, stale]),
  ];
  for (const snapshot of tail) {
    assert.throws(() => replayReview(required, [snapshot], history), /history/);
    // Inspect each saved panel in isolation, without replaying a writer grant.
    const [d] = replayReview(required, [{ ...snapshot, previous: null }]);
    assert.equal(d!.action, "final-review");
    if (snapshot.attempt === 8) {
      assert.deepEqual(d!.followUps, [pages.id, stale.id]);
      assert.deepEqual(d!.advice, [column.id]);
    }
  }
});

test("a veto survives simultaneous defects and duplicate panel results", () => {
  const panel = round(0, [filter, pages]);
  panel.reports[1]!.veto =
    "This changes project visibility permissions. An operator must review it.";
  const [decision] = replayReview(required, [panel, structuredClone(panel)]);
  assert.equal(decision!.action, "held");
  assert.equal(decision!.reason, "veto");
  assert.deepEqual(decision!.blockers, [filter.id]);
  assert.deepEqual(decision!.followUps, []);
  assert.throws(() => replayReview(required, [panel, round(1, [])]), /history/);
});

test("safety findings cannot be downgraded by scope, severity or other reviewers", () => {
  for (const kind of [
    "security",
    "privacy",
    "integrity",
    "authority",
  ] as const) {
    const decision = replayReview(required, [
      round(0, [pages], [{ ...pages, kind }]),
    ])[0]!;
    assert.equal(decision.action, "held");
    assert.equal(decision.reason, "safety");
    assert.deepEqual(decision.blockers, [pages.id]);
  }
});

test("missing proof or a weakened test cannot become clearance", () => {
  const weak: Observation = {
    ...filter,
    id: "assertion-removed",
    evidence:
      "Instead of checking both headings the test now checks only the HTTP status.",
    impact: "Missing tables pass undetected.",
    resolution:
      "Restore both heading assertions and verify a missing table fails.",
  };
  const last = structuredClone(history[2]!);
  last.reports[0]!.findings.push(weak);
  const decision = replayReview(required, [...history.slice(0, 2), last]).at(
    -1,
  )!;
  assert.equal(decision.action, "adjudicate");
  assert.equal(decision.reason, "repair limit");
  assert.deepEqual(decision.blockers, [weak.id]);
  for (const field of [
    "id",
    "severity",
    "scope",
    "kind",
    "evidence",
    "impact",
    "resolution",
  ]) {
    const bad = { ...weak, [field]: "" };
    assert.equal(
      replayReview(required, [round(0, [bad])])[0]!.action,
      "held",
      field,
    );
  }
  for (const evidence of ["", "  "]) {
    const next = round(1, [], [], [{ id: refresh.id, evidence }]);
    assert.equal(
      replayReview(required, [round(0, [refresh]), next])[1]!.action,
      "held",
    );
  }
  for (const reports of [
    [],
    [history[0]!.reports[0]!],
    Array(2).fill(history[0]!.reports[0]),
    history[1]!.reports,
  ]) {
    const result = replayReview(required, [{ ...round(0, []), reports }]);
    assert.equal(result[0]!.action, "held");
  }
});

test("disagreement, silence and repeated findings stop the writer after at most one unproductive repair", () => {
  const first = round(0, [refresh]);
  const disagreement = round(0, [refresh], [{ ...pages, id: refresh.id }]);
  assert.equal(
    replayReview(required, [disagreement])[0]!.reason,
    "conflicting findings",
  );
  for (const second of [
    round(1, [refresh]),
    round(1, []),
    round(1, [{ ...pages, id: refresh.id }]),
    round(
      1,
      [],
      [refresh],
      [{ id: refresh.id, evidence: "Both panels are visible." }],
    ),
  ]) {
    const result = replayReview(required, [
      first,
      second,
      structuredClone(second),
    ]);
    assert.deepEqual(
      result.map((d) => d.action),
      ["repair", "adjudicate"],
    );
    assert.deepEqual(result[1]!.blockers, [refresh.id]);
    assert.throws(
      () => replayReview(required, [first, second, round(2, [])]),
      /history/,
    );
  }
});

test("reopening needs current evidence even after two successful fixes", () => {
  const last = structuredClone(history[2]!);
  last.reports[0]!.findings.push({
    ...refresh,
    evidence: "The third scheduled refresh clears a previously valid inbox.",
  });
  const result = replayReview(required, [...history.slice(0, 2), last]).at(-1)!;
  assert.equal(result.action, "adjudicate");
  assert.equal(result.reason, "reopened");
  assert.deepEqual(result.blockers, [refresh.id]);
  last.reports[0]!.revision = revision(0);
  assert.equal(
    replayReview(required, [...history.slice(0, 2), last]).at(-1)!.action,
    "held",
  );
});

test("separate follow-ups, advice and explained dismissals", () => {
  const speculation: Observation = {
    ...pages,
    id: "impossible",
    kind: "speculation",
    evidence:
      "An empty heading cannot reach this call because the registry rejects it.",
    impact: "The alleged crash has no demonstrated path.",
    resolution: "Revisit if empty headings become valid.",
  };
  const [d] = replayReview(required, [
    round(0, [stale, column, speculation], [stale]),
  ]);
  assert.equal(d!.action, "final-review");
  assert.deepEqual(d!.followUps, [stale.id]);
  assert.deepEqual(d!.advice, [column.id]);
  assert.deepEqual(d!.dismissed, [
    { id: speculation.id, evidence: speculation.evidence },
  ]);
});

test("restart at each panel boundary preserves proposals without double counting", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "review-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "review.sqlite");
  const events = structuredClone(history);
  events[0]!.reports[1]!.findings.push(pages);
  const expected = replayReview(required, events);
  for (const [i, event] of events.entries()) {
    const q = new Queue(path);
    try {
      q.db
        .prepare("INSERT INTO controls VALUES(?,?)")
        .run("panel:" + i, JSON.stringify(event));
    } finally {
      q.db.close();
    }
    const restarted = new Queue(path);
    try {
      const saved = restarted.db
        .prepare(
          "SELECT value FROM controls WHERE name LIKE 'panel:%' ORDER BY rowid",
        )
        .all()
        .map((r) => JSON.parse(String(r.value)));
      const replay = replayReview(required, [...saved, ...saved]);
      assert.deepEqual(replay, expected.slice(0, i + 1));
      assert.deepEqual(replayReview(required, saved, saved), []);
      assert.deepEqual(
        replayReview(required, events, saved),
        expected.slice(i + 1),
      );
      assert.equal(
        replay.filter((d) => d.action === "repair").length,
        Math.min(2, i + 1),
      );
      assert.deepEqual(
        replay.flatMap((d) => d.followUps),
        [pages.id],
      );
    } finally {
      restarted.db.close();
    }
  }
  assert.throws(
    () => replayReview(required, [events[0]!, round(0, [])]),
    /Conflicting/,
  );
  assert.throws(() => replayReview(required, events.slice(1)), /history/);
  assert.throws(
    () => replayReview(required, [events[0]!, { ...events[1]!, attempt: 0 }]),
    /history/,
  );
});
