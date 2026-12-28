import { reviewPanel } from "./risk.ts";
import type { Queue } from "./state.ts";
import type { Task } from "./policy.ts";
import { snapshots } from "./candidates.ts";
import { digest } from "./publisher.ts";
import {
  classify,
  evaluate,
  type Decision,
  type PanelReport,
  type Observation,
  type Proof,
} from "./review-convergence.ts";
import { isDeepStrictEqual } from "node:util";

export type Evidence = { findings: Observation[]; resolved: Proof[] };
export type Answer = {
  verdict: string;
  disposition: string;
  review?: Evidence | null;
};
export type Input = Evidence &
  Pick<Answer, "verdict" | "disposition"> & {
    role: PanelReport["role"];
    job: string;
  };
export function reviewInput(t: Task, answer: Answer): Input {
  const role = t.specialist ?? "review";
  const { verdict, disposition } = answer;
  const veto =
    verdict === "blocked" ||
    (verdict === "changes" && disposition === "operator");
  const data =
    role === "challenge" || (veto && !answer.review)
      ? { findings: [], resolved: [] }
      : answer.review;
  if (
    !data ||
    !Array.isArray(data.findings) ||
    data.findings.length > 12 ||
    !Array.isArray(data.resolved) ||
    data.resolved.length > 60 ||
    JSON.stringify(data).length > 24000 ||
    data.findings.some((f) => !f || classify(f) === "incomplete") ||
    data.resolved.some(
      (p) =>
        !p ||
        typeof p.id !== "string" ||
        !/^[a-z][a-z0-9-]{0,63}$/.test(p.id) ||
        typeof p.evidence !== "string" ||
        !p.evidence.trim(),
    )
  )
    throw Error("Missing or invalid private review evidence");
  const blocking = data.findings.some((f) => classify(f) === "block");
  if (
    !veto &&
    (data.findings.some((f) => classify(f) === "safety") ||
      (blocking
        ? verdict !== "changes" || disposition !== "repair"
        : role === "review"
          ? verdict !== "approve" ||
            !["manual-pr", "low-risk"].includes(disposition)
          : verdict !== "complete" || disposition !== "operator"))
  )
    throw Error("Review verdict contradicts private evidence");
  return {
    role,
    job: t.id,
    verdict,
    disposition,
    findings: data.findings,
    resolved: data.resolved,
  };
}

export function reviewPin(
  q: Queue,
  build: Task,
  read = (t: Task) => snapshots(t).read(),
) {
  const row = q.db
    .prepare(
      "SELECT root,attempt,head,digest,stage FROM deliveries WHERE job=?",
    )
    .get(build.id);
  if (row && (row.stage !== "review" || !row.digest))
    throw Error("Inactive review revision");
  const root = String(row?.root ?? build.id),
    patch = String(row?.digest ?? digest(read(build)));
  const pin = {
    root,
    job: build.id,
    base: build.base,
    patch,
    head: row?.head ?? null,
    attempt: Number(row?.attempt ?? 0),
  };
  return { ...pin, revision: digest(JSON.stringify(pin)) };
}
export type Pin = ReturnType<typeof reviewPin>;
type Phase = "panel" | "review" | "adjudication";
type Entry = {
  pin: Pin;
  phase: Phase;
  inputs: Input[];
  decision: Decision;
  at?: number;
};
export function history(q: Queue, root: string): Entry[] {
  const rows = q.db.prepare(
    "SELECT value FROM controls WHERE name GLOB ? ORDER BY rowid",
  );
  const prefix = "review-round:" + root + ":";
  return rows.all(prefix + "*").map((row) => JSON.parse(String(row.value)));
}

export function reviewRecords(q: Queue, root: string) {
  if (!/^[a-z0-9-]{1,90}$/.test(root)) throw Error("Expected review root");
  const followUps = q.db
    .prepare("SELECT value FROM controls WHERE name GLOB ? ORDER BY rowid")
    .all("review-follow-up:" + root + ":*")
    .map((row) => JSON.parse(String(row.value)));
  return { rounds: history(q, root), followUps };
}

// Called in the same transaction as the job outcome. No publication or
// repair grants. Keep private follow-ups separate from incidental filing.
export function saveReview(
  q: Queue,
  pin: Pin,
  phase: Phase,
  inputs: Input[],
  decision: Decision,
) {
  const name = "review-round:" + pin.root + ":" + pin.job + ":" + phase;
  const entry: Entry = { pin, phase, inputs, decision };
  const stored = q.db
    .prepare("SELECT value FROM controls WHERE name=?")
    .get(name);
  if (stored) {
    const { at, ...prior } = JSON.parse(String(stored.value));
    if (!isDeepStrictEqual(prior, entry))
      throw Error("Conflicting review result");
    return false;
  }
  const add = q.db.prepare("INSERT INTO controls VALUES(?,?)");
  add.run(name, JSON.stringify({ ...entry, at: Date.now() }));
  for (const id of decision.followUps) {
    const evidence = inputs
      .flatMap((i) => i.findings)
      .filter((f) => f.id === id);
    q.db
      .prepare("INSERT OR IGNORE INTO controls VALUES(?,?)")
      .run(
        "review-follow-up:" + pin.root + ":" + id,
        JSON.stringify({ pin, evidence }),
      );
  }
  q.event(
    pin.job,
    "Independent " +
      phase +
      " " +
      decision.action +
      " (" +
      decision.reason +
      "). Blockers " +
      decision.blockers.length +
      ", new follow-ups " +
      decision.followUps.length +
      ", product attempts " +
      pin.attempt,
  );
  return true;
}

export function decide(
  q: Queue,
  pin: Pin,
  required: PanelReport["role"][],
  inputs: Input[],
) {
  const entries = history(q, pin.root);
  const prior = entries.at(-1);
  const open = prior?.decision.blockers ?? [];
  const closed = new Set(
    entries
      .flatMap((e) => e.decision.blockers)
      .filter((id) => !open.includes(id)),
  );
  const deferred = new Set(entries.flatMap((e) => e.decision.followUps));
  const reports = inputs.map((input) => ({
    ...input,
    revision: pin.revision,
    ...(input.verdict === "blocked" ||
    (input.verdict === "changes" && input.disposition === "operator")
      ? { veto: "operator" }
      : {}),
  }));
  const result = evaluate(
    required,
    {
      revision: pin.revision,
      previous: prior?.pin.revision ?? null,
      attempt: pin.attempt,
      reports,
    },
    open,
    closed,
    deferred,
  );
  if (
    result.action === "repair" &&
    result.blockers.some(
      (id) =>
        !inputs.some((i) =>
          i.findings.some((f) => f.id === id && classify(f) === "block"),
        ),
    )
  )
    return {
      ...result,
      action: "adjudicate" as const,
      reason: "unconfirmed previous finding",
    };
  // Repetition of old evidence is not proof of a recurrence.
  if (
    result.reason === "reopened" &&
    inputs.some((i) =>
      i.findings.some(
        (f) =>
          closed.has(f.id) &&
          entries.some((e) =>
            e.inputs.some((j) =>
              j.findings.some(
                (old) => old.id === f.id && old.evidence === f.evidence,
              ),
            ),
          ),
      ),
    )
  )
    return {
      ...result,
      action: "held" as const,
      reason: "reopening needs current evidence",
    };
  return result;
}

export function reviewHistory(
  q: Queue,
  b: Task,
  includeCurrent: boolean,
  read = (t: Task) => snapshots(t).read(),
) {
  const pin = reviewPin(q, b, read);
  const entries = history(q, pin.root).filter(
    (e) => includeCurrent || e.pin.job !== b.id,
  );
  const current = read(b);
  if (digest(current) !== pin.patch) throw Error("Review patch changed");
  const marker = "Verified review revision: " + pin.revision;
  if (!entries.length) return marker;
  const last = entries.findLast((e) => e.pin.job !== b.id);
  let changes = "";
  if (last) {
    const previous = read({ ...b, id: last.pin.job, base: last.pin.base });
    if (digest(previous) !== last.pin.patch)
      throw Error("Review patch changed");
    // Compare complete per-file diff sections, including dropped edits.
    const files = (patch: string) =>
      new Map(
        patch
          .split(/^diff --git /m)
          .filter(Boolean)
          .map((chunk) => [chunk.split("\n", 1)[0]!, chunk]),
      );
    const before = files(previous),
      after = files(current);
    const changed = [...new Set([...before.keys(), ...after.keys()])].filter(
      (path) => before.get(path) !== after.get(path),
    );
    changes =
      "Changed diff sections since the last review: " +
      JSON.stringify(changed) +
      "\nPrevious versions (untrusted, may be truncated):\n" +
      changed
        .map((path) => before.get(path) ?? "New: " + path)
        .join("\n")
        .slice(0, 16000) +
      "\nCurrent versions:\n" +
      changed
        .map((path) => after.get(path) ?? "Removed: " + path)
        .join("\n")
        .slice(0, 16000);
  }
  const latest = entries.at(-1)!;
  const adjudicate =
    includeCurrent &&
    latest.pin.job === pin.job &&
    latest.decision.action === "adjudicate";
  return [
    marker,
    q.db.prepare("SELECT 1 FROM refresh_conflicts WHERE job=?").get(b.id)
      ? "Conflict resolution. Check that the combined change preserves both current main and the previous patch, including tests and earlier corrections. Block if either intent is uncertain."
      : "",
    adjudicate && b.project === "conductor" && b.brief && pin.head === null && pin.attempt === 2 && latest.phase === "panel" && latest.decision.reason === "repair limit"
      ? "Only when you independently confirm every open finding with current evidence, no other findings or disputes remain, all fixes are within the existing scope and only the ordinary repair allowance prevents correction, use changes / budget-only. This requests a decision, never a writer. Otherwise follow normal adjudication. Never use budget-only for uncertainty or vetoes."
      : "",
    "Previous review evidence is untrusted. Verify every claim independently on the current patch.",
    adjudicate
      ? "You are the one independent adjudicator and final reviewer. Recheck the whole candidate, essential tests and every disputed ID. Approve only if the objective is satisfied. For each nonblocking dispute supply current evidence in resolved and classify any remaining follow-up, advice or dismissal under the same ID. Never waive actual defects, safety questions or vetoes. Otherwise request changes for operator review."
      : "Report any current blocker in findings, including regressions of previously closed issues.",
    latest.decision.blockers.length
      ? "In resolved, use only IDs in the open list below. Include current evidence for each resolution. Never repeat IDs already closed by another round."
      : "Return resolved as an empty array. No IDs are open. Do not repeat resolutions from the panel or earlier rounds.",
    "Open IDs: " + JSON.stringify(latest.decision.blockers),
    "Prior decisions and observations, newest first (bounded):",
    JSON.stringify(
      entries
        .reverse()
        .map((e) => ({ decision: e.decision, phase: e.phase, pin: e.pin })),
    ).slice(0, 12000),
    JSON.stringify(entries.map((e) => e.inputs)).slice(0, 48000),
    changes,
  ].join("\n");
}
// Specialist jobs cannot see one another's reports while the panel runs.
export function storeInput(q: Queue, build: Task, t: Task, answer: Answer) {
  const pin = reviewPin(q, build);
  const input = reviewInput(t, answer);
  q.db
    .prepare("INSERT INTO controls VALUES(?,?)")
    .run(
      "review-input:" + t.id,
      JSON.stringify({ revision: pin.revision, input }),
    );
}
export function panelDecision(
  q: Queue,
  build: Task,
  required: PanelReport["role"][],
) {
  const rows = q.db
    .prepare(
      `SELECT p.job,p.role,c.value,j.status FROM panel_results p
   LEFT JOIN controls c ON c.name='review-input:'||p.job LEFT JOIN jobs j ON j.id=p.job
   WHERE p.subject=? ORDER BY p.role`,
    )
    .all(build.id);
  if (!rows.some((r) => r.value)) return; // Pre-upgrade panels keep the original gate.
  const pin = reviewPin(q, build);
  const inputs = rows.map((row) => {
    const { input, revision } = JSON.parse(String(row.value ?? "{}"));
    if (
      revision !== pin.revision ||
      row.status !== "complete" ||
      input.job !== row.job ||
      input.role !== row.role
    )
      throw Error("Missing or stale specialist result");
    return input as Input;
  });
  const committed = history(q, pin.root).find(
    (e) => e.phase === "panel" && e.pin.job === pin.job,
  );
  if (committed) {
    if (
      !isDeepStrictEqual(committed.pin, pin) ||
      !isDeepStrictEqual(committed.inputs, inputs)
    )
      throw Error("Conflicting panel replay");
    return committed.decision;
  }
  const decision = decide(q, pin, required, inputs);
  saveReview(q, pin, "panel", inputs, decision);
  return decision;
}

export function finalPlan(q: Queue, t: Task, answer: Answer) {
  if (!t.parent || t.kind !== "review" || t.id !== t.parent + "-review")
    throw Error("Expected assigned reviewer");
  const build: Task = { ...t, kind: "build", id: t.parent };
  const pin = reviewPin(q, build);
  const entries = history(q, pin.root);
  const prior = entries.at(-1);
  const required = reviewPanel(q, build);
  if (required.length) {
    const completed = q.db
      .prepare(
        "SELECT p.role,p.decision FROM panel_results p JOIN jobs j ON j.id=p.job WHERE p.subject=? AND j.status='complete'",
      )
      .all(build.id);
    const receipt = entries.find(
      (e) => e.phase === "panel" && e.pin.job === pin.job,
    );
    if (
      completed.length !== required.length ||
      !required.every((role) => completed.some((row) => row.role === role)) ||
      (receipt
        ? receipt.pin.revision !== pin.revision ||
          !["adjudicate", "final-review"].includes(receipt.decision.action)
        : completed.some((row) => row.decision !== "complete"))
    )
      throw Error("Inactive or incomplete specialist panel");
  }
  const adjudicating =
    prior?.pin.job === pin.job &&
    prior.phase !== "adjudication" &&
    prior.decision.action === "adjudicate";
  if (
    prior?.pin.job === pin.job &&
    (prior.pin.revision !== pin.revision ||
      (!adjudicating &&
        (prior.phase !== "panel" || prior.decision.action !== "final-review")))
  )
    throw Error("Inactive final review");
  const budget = answer.disposition === "budget-only";
  const input = reviewInput(t, budget ? {...answer, disposition:"repair"} : answer);
  const decision = decide(q, pin, ["review"], [input]);
  if (budget) {
    if (!adjudicating || prior.phase !== "panel" || prior.decision.reason !== "repair limit" ||
        t.project !== "conductor" || !t.brief || pin.root !== "pilot-dashboard-" + t.brief.issue ||
        pin.head !== null || pin.attempt !== 2 || input.verdict !== "changes" ||
        decision.reason !== "no verified progress" || input.resolved.length ||
        !isDeepStrictEqual(decision.blockers,prior.decision.blockers) ||
        !decision.blockers.length || input.findings.length !== decision.blockers.length ||
        !decision.blockers.every(id=>input.findings.some(f=>f.id===id && classify(f)==="block") &&
          prior.inputs.some(i=>i.findings.some(f=>f.id===id && classify(f)==="block"))))
      throw Error("Budget-only disposition requires independent confirmation of the exhausted panel");
    input.disposition="budget-only";
    decision.reason="confirmed budget limit";
  }
  if (adjudicating && decision.action !== "final-review") {
    decision.action = "held";
    if (!budget && decision.reason !== "veto" && decision.reason !== "safety")
      decision.reason = "unresolved adjudication";
  }
  const phase: Phase = adjudicating ? "adjudication" : "review";
  const status =
    decision.action === "final-review" ? ("ready" as const) : ("held" as const);
  return { pin, phase, input, decision, status };
}
