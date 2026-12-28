import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import {
  causes,
  codes,
  reference,
  type Cause,
  type Phase,
} from "./outcomes.ts";
import { timestamp, type Window } from "./objective-waits.ts";
import { pipeline, union, type Attempt } from "./pipeline-report.ts";

type Event = {
  version: number;
  project: string;
  stream: string;
  sequence: number;
  id: string;
  occurred: number;
  recorded: number;
  release: string | null;
  work: string;
  issue: number | null;
  assignment: string | null;
  attempt: string | null;
  job: string;
  role: string;
  kind: keyof typeof codes;
  code: string;
  actor: string;
  link: string | null;
  candidate: string | null;
  pr: number | null;
  started: number | null;
};
export function intervention(e: Pick<Event, "kind" | "actor" | "code">) {
  return (
    e.actor === "operator" &&
    e.kind !== "recovery" &&
    e.kind !== "classification" &&
    e.kind !== "objective" &&
    !(
      e.kind === "request" &&
      ["duplicate", "rejected", "failed", "visible"].includes(e.code)
    )
  );
}

const opaque = (x: unknown) =>
  typeof x === "string" && /^[a-f0-9]{16}$/.test(x);
const positive = (x: unknown) => timestamp(x) && x > 0;
function valid(e: Event) {
  return (
    e.version === 1 &&
    opaque(e.stream) &&
    positive(e.sequence) &&
    typeof e.id === "string" &&
    /^[a-f0-9]{32}$/.test(e.id) &&
    timestamp(e.occurred) &&
    timestamp(e.recorded) &&
    (e.started === null || (timestamp(e.started) && e.started <= e.occurred)) &&
    [e.release, e.link, e.candidate].every((x) => x === null || opaque(x)) &&
    [e.issue, e.pr].every((x) => x === null || positive(x)) &&
    opaque(e.job) &&
    (e.role === "source"
      ? e.assignment === null && e.attempt === null
      : opaque(e.assignment) && opaque(e.attempt)) &&
    ["build", "specialist", "final", "source"].includes(e.role) &&
    [
      "issue",
      "maintenance",
      "goal",
      "initiative",
      "dashboard",
      "directed",
      "incident",
    ].includes(e.work) &&
    ["operator", "supervisor", "external", "worker"].includes(e.actor) &&
    Object.hasOwn(codes, e.kind) &&
    (codes[e.kind] as readonly string[]).includes(e.code)
  );
}

const owners: Record<Cause, string> = {
  human: "operator",
  queue: "scheduler",
  worker: "worker pool",
  dependency: "image maintainer",
  external: "external approver",
  engineering: "engineering",
  repair: "engineering",
  ci: "CI",
  integration: "integrator",
};
function emptyCounts() {
  return {
    admissions: 0,
    attempts: 0,
    retries: 0,
    replacements: 0,
    repairs: 0,
    superseded: 0,
    proposals: 0,
    rejectedBefore: 0,
    rejectedAfter: 0,
    rejectionUnknown: 0,
    completions: 0,
    repeatCompletions: 0,
    reopenings: 0,
    duplicateCompletions: 0,
    merges: 0,
    duplicateMerges: 0,
    duplicateSubmissions: 0,
    interventions: 0,
    escalations: 0,
    classified: 0,
    classificationConflicts: 0,
    avoidable: 0,
    unclassified: 0,
    recoveries: 0,
    autonomous: 0,
    assisted: 0,
    recoveryUnknown: 0,
    failedRecoveries: 0,
    unknown: 0,
    completedWaits: 0,
    openWaits: 0,
  };
}
function summarize(
  events: Event[],
  w: Window,
  decisions = new Map<string, string>(),
) {
  const inside = (at: number) => at >= w.from && at < w.until;
  const first = events[0]!;
  const attempts = new Map<string, Attempt>();
  const jobs = new Map<string, Event>();
  const deliveries = new Map<string, Event>();
  const contention = new Map<string, Event>();
  const pending = new Map<string, { cause: Cause; e: Event }>();
  const waits: {
    cause: Cause;
    owner: string;
    assignment: string | null;
    id: string;
    attempt: string | null;
    start: number;
    end: number | null;
    ageMs: number | null;
    inWindowMs: number;
  }[] = [];
  const assessmentTargets = new Map<
    string,
    { key: string; assignment: string | null }
  >();
  function escalation(e: Event, key: string) {
    const target = { key, assignment: e.assignment };
    // The local evidence protocol addresses the journal event. Existing
    // product answers address the original opaque question reference.
    assessmentTargets.set(reference(e.id), target);
    if (e.kind === "open" && e.link) assessmentTargets.set(e.link, target);
    if (inside(e.occurred)) questions.add(key);
  }
  const recoveries = new Map<
    string,
    { actor: string; interventions: number }
  >();
  const prs = new Set<number>(),
    merged = new Set<number>(),
    followUps = new Set<string>();
  const questions = new Set<string>();
  const gates = new Map<string, string>();
  const latest = new Map<string, string>();
  type ReviewPath = NonNullable<Attempt["reviewPaths"]>[number];
  const reviews = new Map<
    string,
    {
      ready: number;
      joins: Map<string, Omit<ReviewPath, "end" | "failed">>;
    }
  >();
  const panels = new Map<
    string,
    Map<string, { start: number; end: number } | null>
  >();

  const candidates = new Map<string, string>();
  const counts = emptyCounts();
  let state = "source",
    admitted: number | null = null,
    completed: number | null = null;
  let implemented = false,
    proposed = false,
    everCompleted = false;
  const interventionCounts = new Map<string, number>();
  const recoveryOrigins = new Map<string, number>();
  function rejectProposal(period: boolean, confirmed: boolean) {
    if (state === "rejected") return;
    if (period) {
      if (!confirmed) counts.rejectionUnknown++;
      else if (implemented) counts.rejectedAfter++;
      else if (admitted === null) counts.rejectedBefore++;
      else counts.rejectionUnknown++;
    }
    state = "rejected";
  }
  function span(e: Event, phase: Phase, start: number, failed = false) {
    const a = attempts.get(e.attempt!);
    if (!a || start < a.admitted || start > e.occurred) {
      counts.unknown++;
      return;
    }
    a.samples.push({ start, end: e.occurred, phase, attempt: a.ref, failed });
  }
  function wait(cause: Cause, id: string, e: Event, end: number | null) {
    if (end !== null && end < w.from) return;
    if (end !== null && end < e.occurred) {
      counts.unknown++;
      return;
    }
    waits.push({
      cause,
      owner: owners[cause],
      assignment: e.assignment,
      id,
      attempt: e.attempt,
      start: e.occurred,
      end,
      ageMs: end === null ? w.until - e.occurred : null,
      inWindowMs: (end ?? w.until) - Math.max(w.from, e.occurred),
    });
  }
  function close(key: string, at: number) {
    const p = pending.get(key);
    if (!p) return false;
    wait(p.cause, key, p.e, at);
    pending.delete(key);
    return true;
  }
  function endAssignment(e: Event) {
    for (const [key, p] of pending)
      if (p.e.assignment === e.assignment) close(key, e.occurred);
  }
  const verificationFailures = new Set<string>();
  const recovered: {
    assignment: string;
    attempt: string;
    verification: boolean;
    attribution: "assisted" | "unknown" | "autonomous";
  }[] = [];
  function finishRecovery(e: Event, success: boolean) {
    const r = recoveries.get(e.attempt!);
    const assignment = e.assignment!;
    const verification = verificationFailures.has(assignment);
    if (success && latest.get(assignment) === e.attempt) {
      recoveryOrigins.delete(assignment);
      verificationFailures.delete(assignment);
    }
    if (!r) return;
    recoveries.delete(e.attempt!);
    if (!inside(e.occurred)) return;
    if (!success) {
      counts.failedRecoveries++;
      return;
    }
    counts.recoveries++;
    const attribution =
      r.actor === "operator" ||
      (interventionCounts.get(assignment) ?? 0) !== r.interventions
        ? "assisted"
        : e.code === "external" || r.actor !== "supervisor" || counts.unknown
          ? "unknown"
          : "autonomous";
    counts[attribution === "unknown" ? "recoveryUnknown" : attribution]++;
    recovered.push({
      assignment,
      attempt: e.attempt!,
      verification,
      attribution,
    });
  }
  for (const e of events) {
    const at = e.occurred,
      period = inside(at),
      id = e.attempt!,
      assignment = e.assignment!;

    // Preserve the earliest blocker across failed retries. An answer can
    // precede the automatic reservation, even in a different report window.
    const interventions = interventionCounts.get(assignment) ?? 0;
    if (
      e.assignment !== null &&
      !recoveryOrigins.has(assignment) &&
      (e.kind === "failed" ||
        e.kind === "open" ||
        (e.kind === "gate" && e.code !== "approved") ||
        (e.kind === "job" &&
          (e.code === "held" ||
            (e.code === "queued" && jobs.get(e.job)?.code === "running"))) ||
        (e.kind === "delivery" &&
          ["held", "repair", "repairing", "refresh", "image-wait"].includes(
            e.code,
          )))
    )
      recoveryOrigins.set(assignment, interventions);
    if (intervention(e)) {
      if (e.assignment !== null)
        interventionCounts.set(assignment, interventions + 1);
      if (period) counts.interventions++;
    }
    if (e.kind === "proposed") {
      if (!proposed && period) counts.proposals++;
      proposed = true;
      if (e.code === "discarded") {
        rejectProposal(period, true);
        for (const key of pending.keys()) close(key, at);
      }
      continue;
    }
    // A final review can use only the panel evidence present at its start.
    // Even a completed rerun cannot restore an invalidated join.
    const review = reviews.get(id);
    if (e.role === "specialist" && (e.kind === "admission" || e.kind === "job"))
      review?.joins.clear();
    if (e.kind === "admission") {
      jobs.set(e.job, e);
      if (e.role === "specialist") {
        if (!panels.has(id)) panels.set(id, new Map());
        panels.get(id)!.set(e.job, null);
      }
      if (e.role !== "build") continue;
      if (e.code === "legacy") counts.unknown++;
      latest.set(assignment, id);
      if (e.code === "replacement") {
        endAssignment(e);
        recoveryOrigins.delete(assignment);
        verificationFailures.delete(assignment);
      }
      if (e.code === "accepted") {
        if (admitted === null) {
          admitted = at;
          if (period) counts.admissions++;
          if (state === "source") state = "active";
        }
      }
      if (e.link) {
        const before = attempts.get(e.link);
        if (before) {
          close("engineering:" + e.link, at);
          if (e.code === "replacement" || e.code === "refresh") {
            before.outcome = "superseded";
            before.finished = at;
            if (period) counts.superseded++;
          }
        }
      }
      if (period && (e.code === "retry" || e.code === "resume"))
        counts.retries++;
      if (period && e.code === "replacement") counts.replacements++;
      attempts.set(id, {
        ref: id,
        work: e.work,
        outcome: "queued",
        admitted: at,
        finished: null,
        samples: [],
      });

      continue;
    }
    const a = attempts.get(id);
    if (e.kind === "open" || e.kind === "close") {
      if (!e.link) {
        counts.unknown++;
        continue;
      }
      const key = e.code + ":" + e.link;
      if (e.kind === "open") {
        if (pending.has(key)) {
          counts.unknown++;
          continue;
        }
        pending.set(key, { cause: e.code as Cause, e });
        if (e.code === "human") escalation(e, e.link);
      } else if (!close(key, at)) counts.unknown++;
    } else if (e.kind === "gate") {
      const key = "human:" + e.id;
      if (e.code === "approved") {
        const old = gates.get(assignment);
        if (old) close(old, at);
        gates.delete(assignment);
      } else {
        pending.set(key, { cause: "human", e });
        gates.set(assignment, key);
        escalation(e, e.id);
      }
    } else if (e.kind === "classification") {
      const target = e.link ? assessmentTargets.get(e.link) : undefined;
      if (
        e.actor === "operator" &&
        e.candidate &&
        target &&
        target.assignment === e.assignment
      ) {
        // Both evidence paths can assess the same question. Agreement is
        // idempotent. Disagreement leaves only this assessment unresolved.
        const prior = decisions.get(target.key);
        if (prior === undefined) decisions.set(target.key, e.code);
        else if (prior !== e.code) decisions.set(target.key, "conflict");
      } else counts.unknown++;
    } else if (e.kind === "request") {
      if (period && e.code === "duplicate") counts.duplicateSubmissions++;
      if (e.code === "cancelled" && e.link) {
        for (const [key, p] of pending) {
          if (
            p.e.kind === "open" &&
            p.e.assignment === assignment &&
            p.e.link === e.link
          )
            close(key, at);
        }
      }
    } else if (e.kind === "recovery") {
      if (e.code === "started") {
        const origin = jobs.get(e.job);
        const baseline = recoveryOrigins.get(assignment) ?? interventions;
        recoveryOrigins.set(assignment, baseline);
        recoveries.set(id, {
          actor: origin?.actor === "operator" ? "operator" : e.actor,
          interventions: baseline,
        });
      } else if (recoveries.has(id)) finishRecovery(e, e.code !== "failed");
      else counts.unknown++;
    } else if (e.kind === "evidence") {
      if (e.code === "follow-up" && e.link) followUps.add(e.link);
      if (e.code === "charged" && period) counts.repairs++;
      if (e.code === "candidate" && e.candidate) {
        implemented = true;
        candidates.set(id, e.candidate);
      }
      if (e.code === "superseded" && period) counts.superseded++;
    } else if (e.kind === "expired") {
      if (!a || e.started === null) counts.unknown++;
      else
        (a.expiries ??= []).push({
          code: e.code as (typeof codes.expired)[number],
          at,
        });
    } else if (e.kind === "contention") {
      const delivery = deliveries.get(assignment);
      if (
        !delivery ||
        !a ||
        !["ci", "publish"].includes(delivery.code) ||
        delivery.job !== e.job ||
        delivery.attempt !== e.attempt ||
        delivery.link !== e.link ||
        delivery.candidate !== e.candidate ||
        delivery.pr !== e.pr
      ) {
        counts.unknown++;
        continue;
      }
      const prior = contention.get(assignment)?.code ?? "clear";
      if (prior !== e.code) {
        deliveryWait(delivery, e);
        contention.set(assignment, e);
      }
    } else if (e.kind === "passed" || e.kind === "failed") {
      if (e.started === null) {
        counts.unknown++;
        continue;
      }
      span(e, e.code as Phase, e.started, e.kind === "failed");
      if (e.code === "offline" && e.kind === "failed" && e.role === "build") {
        verificationFailures.add(assignment);
        pending.set("engineering:" + id, { cause: "engineering", e });
      }
    } else if (e.kind === "job") {
      const prev = jobs.get(e.job);
      if (!prev || !a) {
        counts.unknown++;
        continue;
      }
      const queued =
        prev.kind === "admission" || ["queued", "waiting"].includes(prev.code);
      if (queued && !["queued", "waiting"].includes(e.code)) {
        wait("queue", e.job, prev, at);
        if (e.code === "running" || e.code === "verifying")
          span(e, "queue", prev.occurred);
      }
      if (prev.code === "running") {
        span(
          e,
          "workerTurn",
          prev.occurred,
          ["held", "queued", "waiting", "closed"].includes(e.code),
        );
        if (e.code === "queued" && period) counts.retries++;
      }
      if (e.role === "build") {
        if (
          e.code === "running" ||
          (e.code === "verifying" && prev.code !== "running")
        ) {
          if (period && e.code === "running") counts.attempts++;
          a.finished = null;
          reviews.delete(id);
        }
        if (e.code === "verifying") close("engineering:" + id, at);
        if (prev.code === "verifying") {
          span(e, "verification", prev.occurred, e.code !== "review");
          if (e.code === "review") {
            reviews.set(id, { ready: at, joins: new Map() });
            finishRecovery(e, true);
          }
        }
        // A clean base replay reserves the saved verification via a transient
        // held row in the same transaction. It has not executed yet.
        if (e.code === "held" && !queued) finishRecovery(e, false);
        if (["held", "ready", "closed", "complete"].includes(e.code))
          a.finished = at;
        a.outcome = e.code;
      } else {
        if (e.role === "specialist" && e.code !== "complete")
          panels.get(id)?.set(e.job, null);
        if (e.role === "final" && e.code === "running") {
          review?.joins.delete(e.job);
          const ready = review?.ready;
          const branches = [...(panels.get(id)?.values() ?? [])];
          if (
            ready !== undefined &&
            ready <= at &&
            branches.every(
              (b) =>
                b !== null &&
                b.start >= ready &&
                b.end >= b.start &&
                b.end <= at,
            )
          ) {
            const last = branches.reduce<{ start: number; end: number } | null>(
              (latest, b) =>
                b &&
                (!latest ||
                  b.end > latest.end ||
                  (b.end === latest.end && b.start < latest.start))
                  ? b
                  : latest,
              null,
            );
            const joined = last?.end ?? ready;
            span(e, "reviewHandoff", joined);
            review?.joins.set(e.job, {
              ready,
              joined,
              lastStart: last?.start ?? null,
              finalStart: at,
            });
          }
        }
        if (
          (prev.code === "running" && e.code !== "verifying") ||
          prev.code === "verifying"
        ) {
          const start =
            prev.code === "verifying" ? prev.started : prev.occurred;
          if (start !== null)
            span(
              e,
              e.role === "specialist" ? "specialist" : "final",
              start,
              ["held", "queued", "waiting", "closed"].includes(e.code),
            );
          if (
            e.role === "specialist" &&
            e.code === "complete" &&
            start !== null
          )
            panels.get(id)?.set(e.job, { start, end: at });
          if (e.role === "final") {
            const path = review?.joins.get(e.job);
            if (
              path &&
              start === path.finalStart &&
              ["ready", "held"].includes(e.code)
            )
              (a.reviewPaths ??= []).push({
                ...path,
                end: at,
                failed: e.code === "held",
              });
            review?.joins.delete(e.job);
          }
        }
      }
      if (!queued || !["waiting", "queued"].includes(e.code))
        jobs.set(
          e.job,
          e.code === "verifying" && prev.code === "running"
            ? { ...e, started: prev.occurred }
            : e,
        );
    } else if (e.kind === "delivery") {
      const gate = gates.get(assignment);
      if (gate) {
        close(gate, at);
        gates.delete(assignment);
      }
      if (e.pr) prs.add(e.pr);
      if (e.candidate) {
        implemented = true;
        candidates.set(id, e.candidate);
      }
      const previous = deliveries.get(assignment);
      if (previous) deliveryWait(previous, e);
      contention.delete(assignment);
      deliveries.set(assignment, e);
      if (e.code === "merged" && e.pr) {
        if (period) {
          if (merged.has(e.pr)) counts.duplicateMerges++;
          else counts.merges++;
        }
        merged.add(e.pr);
      }
      if (["merged", "closed", "superseded"].includes(e.code)) {
        if (a) {
          a.outcome = e.code;
          a.finished = at;
        }
        if (e.code === "superseded" && period) counts.superseded++;
        endAssignment(e);
      }
    } else if (e.kind === "objective") {
      if (e.code === "verified" || e.code === "target-green") {
        if (
          admitted === null ||
          !e.link ||
          !e.candidate ||
          !a ||
          (e.work === "incident"
            ? e.code !== "target-green" || e.actor !== "external"
            : e.code !== "verified" ||
              latest.get(assignment) !== id ||
              candidates.get(id) !== e.candidate ||
              !["ready", "merged", "complete"].includes(a.outcome))
        ) {
          counts.unknown++;
          continue;
        }
        if (state === "completed") {
          if (period) counts.duplicateCompletions++;
          continue;
        }
        if (state !== "active") {
          counts.unknown++;
          continue;
        }
        completed = at;
        if (period) {
          counts.completions++;
          if (everCompleted) counts.repeatCompletions++;
        }
        everCompleted = true;
        state = "completed";
      } else if (e.code === "reopened") {
        if (!["completed", "retired", "rejected"].includes(state)) {
          counts.unknown++;
          continue;
        }
        state = "active";
        if (period) counts.reopenings++;
      } else {
        if (e.code === "rejected" && e.work === "maintenance")
          rejectProposal(period, e.actor === "operator" && !!e.link);
        else state = e.code;
      }
      // A historical attestation cannot resolve an operational blocker.
      if (e.code === "retired")
        for (const key of pending.keys()) close(key, at);
    }
  }

  function deliveryWait(prev: Event, next?: Event) {
    const observation = contention.get(prev.assignment!);
    const start = observation ?? prev;
    const cause =
      observation?.code === "serialization"
        ? "integration"
        : observation?.code === "dependency"
          ? "dependency"
          : (
              {
                ci: "ci",
                merging: "integration",
                refresh: "integration",
                replaying: "integration",
                repair: "repair",
                repairing: "repair",
                "image-wait": "dependency",
              } as Record<string, Cause>
            )[prev.code];
    if (!cause) return;
    wait(cause, start.id, start, next?.occurred ?? null);
    if (cause !== "ci" && cause !== "integration" && cause !== "dependency")
      return;
    const phase =
      observation?.code === "serialization" ? "serialization" : cause;
    if (next) {
      span(
        { ...next, attempt: prev.attempt },
        phase,
        start.occurred,
        next.code === "held",
      );
    } else {
      const a = attempts.get(prev.attempt!);
      if (a && start.occurred >= a.admitted)
        (a.openPhases ??= []).push({ phase, start: start.occurred });
    }
  }
  for (const p of deliveries.values()) deliveryWait(p);
  for (const p of jobs.values()) {
    if (p.kind === "admission" || ["queued", "waiting"].includes(p.code)) {
      wait("queue", p.job, p, null);
      const a = attempts.get(p.attempt!);
      if (a && p.occurred >= a.admitted)
        (a.openPhases ??= []).push({ phase: "queue", start: p.occurred });
    } else if (p.kind === "job" && p.code === "verifying") {
      const a = attempts.get(p.attempt!);
      if (a && p.occurred >= a.admitted) {
        if (p.role === "build")
          (a.openPhases ??= []).push({
            phase: "verification",
            start: p.occurred,
          });
        else if (p.started !== null && p.started >= a.admitted)
          (a.openPhases ??= []).push({
            phase: p.role === "specialist" ? "specialist" : "final",
            start: p.started,
          });
      }
    } else if (p.kind === "job" && p.code === "running") {
      const attempt = attempts.get(p.attempt!);
      if (!attempt || p.occurred < attempt.admitted) {
        counts.unknown++;
        continue;
      }
      (attempt.runningSince ??= []).push(p.occurred);
      if (p.role === "specialist" || p.role === "final")
        (attempt.openPhases ??= []).push({ phase: p.role, start: p.occurred });
    }
  }
  for (const [key, p] of pending) wait(p.cause, key, p.e, null);
  counts.escalations = questions.size;
  for (const key of questions) {
    const decision = decisions.get(key);
    if (decision === "conflict") counts.classificationConflicts++;
    else if (decision) {
      counts.classified++;
      if (decision === "avoidable") counts.avoidable++;
    }
  }
  counts.unclassified = counts.escalations - counts.classified;
  counts.openWaits = waits.filter((x) => x.end === null).length;
  counts.completedWaits = waits.length - counts.openWaits;
  const intervals = waits.map((x) => ({
    cause: x.cause,
    start: Math.max(x.start, w.from),
    end: x.end ?? w.until,
  }));
  const blockedMs = union(intervals);
  const causeMs = Object.fromEntries(
    causes.map((c) => [c, union(intervals.filter((i) => i.cause === c))]),
  );
  const overlapMs =
    Object.values(causeMs).reduce((a, b) => a + b, 0) - blockedMs;
  return {
    ref: first.stream,
    state,
    admitted,
    completed,
    counts,
    recovered,
    waits,
    blockedMs,
    causeMs,
    overlapMs,
    prs: [...prs],
    followUps: [...followUps],
    attempts: [...attempts.values()],
    history: events.map(
      ({
        id,
        sequence,
        occurred,
        recorded,
        release,
        started,
        kind,
        code,
        actor,
        assignment,
        attempt,
        job,
        role,
        issue,
        pr,
        link,
        candidate,
      }) => ({
        id,
        sequence,
        occurred,
        recorded,
        release,
        started,
        kind,
        code,
        actor,
        assignment,
        attempt,
        job,
        role,
        issue,
        pr,
        link,
        candidate,
      }),
    ),
  };
}

type Summary = ReturnType<typeof summarize>;
function aggregate(rows: Summary[], buckets: ReturnType<typeof pipeline>) {
  const sum = (value: (r: Summary) => number) =>
    rows.reduce((n, r) => n + value(r), 0);
  const totals = Object.fromEntries(
    Object.keys(emptyCounts()).map((key) => [
      key,
      sum((r) => r.counts[key as keyof Summary["counts"]]),
    ]),
  ) as Summary["counts"];
  const active = rows.filter((r) => r.admitted !== null);
  const withIntervention = active.filter((r) => r.counts.interventions);
  return {
    ...totals,
    objectives: active.length,
    completedObjectives: active.filter((r) => r.counts.completions).length,
    objectivesWithIntervention: withIntervention.length,
    rejectedProposals: totals.rejectedBefore + totals.rejectedAfter,
    blockedMs: sum((r) => r.blockedMs),
    overlapMs: sum((r) => r.overlapMs),
    causeMs: Object.fromEntries(
      causes.map((c) => [c, sum((r) => r.causeMs[c]!)]),
    ),
    elapsedMs: sum((r) =>
      r.counts.completions ? r.completed! - r.admitted! : 0,
    ),
    workerMs: buckets.reduce((n, b) => n + (b.workerMs ?? 0), 0),
  };
}

function period(streams: Event[][], w: Window) {
  const rows: Summary[] = [];
  let unknownStreams = 0;
  for (const stream of streams) {
    const events = stream.filter((e) => e.occurred < w.until);
    if (!events.length) continue;
    if (
      events.some(
        (e, i) =>
          e.sequence !== i + 1 || e.occurred < (events[i - 1]?.occurred ?? 0),
      )
    ) {
      unknownStreams++;
      continue;
    }
    const r = summarize(events, w);
    if (
      r.waits.length ||
      events.some((e) => e.occurred >= w.from) ||
      r.attempts.some((a) => a.runningSince?.length || a.openPhases?.length)
    )
      rows.push(r);
  }
  const attempts = rows
    .flatMap((r) => r.attempts)
    .filter(
      (a) =>
        a.finished === null ||
        a.finished >= w.from ||
        a.runningSince?.length ||
        a.openPhases?.length ||
        a.expiries?.some((e) => e.at >= w.from) ||
        a.samples.some((s) => s.end >= w.from),
    );
  const buckets = pipeline(attempts, w);
  return {
    ...w,
    unknownStreams,
    totals: aggregate(rows, buckets),
    pipeline: buckets,
    records: rows,
  };
}

// Validate only the bound stream inside the recorder's transaction. A stale
// head, missing history or future event cannot support an attestation.
export function objectiveSnapshot(
  db: DatabaseSync,
  project: string,
  job: string,
  at: number,
) {
  const events = db
    .prepare(
      `SELECT * FROM outcome_events_v1 WHERE project=? AND stream=(
    SELECT stream FROM outcome_bindings_v1 WHERE project=? AND job=? AND role='build'
  ) ORDER BY sequence,id`,
    )
    .all(project, project, job) as Event[];
  if (
    !timestamp(at) ||
    !timestamp(at + 1) ||
    !events.length ||
    events.some(
      (e, i) =>
        !valid(e) ||
        e.sequence !== i + 1 ||
        e.occurred > at ||
        e.occurred < (events[i - 1]?.occurred ?? 0),
    )
  )
    throw Error("Incomplete objective history");
  const decisions = new Map<string, string>();
  const row = summarize(events, { from: 0, until: at + 1 }, decisions);
  return { ...row, decisions };
}

export function outcomes(db: DatabaseSync, project: string, w: Window) {
  if (
    !db
      .prepare(
        "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='outcome_events_v1'",
      )
      .get()
  )
    return null;
  const streams = new Map<string, Event[]>(),
    invalid = new Set<string>();
  const seen = new Map<string, Event>();
  for (const row of db
    .prepare(
      "SELECT * FROM outcome_events_v1 WHERE project=? ORDER BY stream,sequence,id",
    )
    .iterate(project)) {
    const e = row as Event;
    if (!valid(e)) {
      invalid.add(e.stream);
      continue;
    }
    const prior = seen.get(e.id);
    if (prior) {
      if (!isDeepStrictEqual(prior, e)) {
        invalid.add(e.stream);
        invalid.add(prior.stream);
      }
      continue;
    }
    seen.set(e.id, e);
    if (!streams.has(e.stream)) streams.set(e.stream, []);
    streams.get(e.stream)!.push(e);
  }
  for (const stream of invalid) streams.delete(stream);
  const input = [...streams.values()];
  const from = w.from - (w.until - w.from);
  const previous = from >= 0 ? period(input, { from, until: w.from }) : null;
  return {
    version: 1,
    invalidStreams: invalid.size,
    ...period(input, w),
    previous: previous
      ? {
          from,
          until: w.from,
          unknownStreams: previous.unknownStreams,
          totals: previous.totals,
          pipeline: previous.pipeline,
        }
      : null,
  };
}
