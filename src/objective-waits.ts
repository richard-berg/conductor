import { questionWait, type Outcome } from "./decision-history.ts";

export type Window = { from: number; until: number };
export type Wait = {
  cause: "queue" | "product-question";
  start: number;
  end: number | null;
  ageMs: number | null;
  inWindowMs: number;
};

export function timestamp(n: unknown): n is number {
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
}

function interval(
  w: Window,
  cause: Wait["cause"],
  start: number,
  end: number | null,
) {
  // At the exclusive upper boundary a resolution belongs to the next window.
  if (start >= w.until || (end !== null && end < w.from)) return [];
  if (end !== null && end >= w.until) end = null;
  return [
    {
      cause,
      start,
      end,
      ageMs: end === null ? w.until - start : null,
      inWindowMs: (end ?? w.until) - Math.max(start, w.from),
    },
  ];
}

// One row per timestamp after collapsing exact duplicates. Don't bridge
// missing transitions or infer availability from a long queue residence.
export type Milestone = { at: number; phase: string; phases: number };
export function queueWaits(rows: Milestone[], pending: boolean, w: Window) {
  const waits: Wait[] = [];
  let unknown = 0;
  for (const [i, row] of rows.entries()) {
    if (row.at >= w.until || row.phase !== "queued") continue;
    const next = rows[i + 1];
    if (next && next.at < w.from) continue;
    if (
      row.phases !== 1 ||
      (next
        ? next.phases !== 1 ||
          !["running", "verifying", "held"].includes(next.phase)
        : !pending)
    ) {
      unknown++;
      continue;
    }
    waits.push(...interval(w, "queue", row.at, next?.at ?? null));
  }
  return { waits, unknown };
}

type RecordRow = { sequence: number; id: string; event: string };

// The recorder binds each transition to a sequence and an actor. Consume
// only event fields. Topics, answers, sources and rationales stay in SQLite.
export function decisions(
  rows: RecordRow[],
  project: string,
  root: string,
  owns: (id: string, at: number) => boolean,
  retired: number | null,
  w: Window,
) {
  const events: Outcome[] = [];
  const pending = new Map<string, number>();
  const waits: Wait[] = [];
  const counts = { resolved: 0, reopened: 0, mergeDenied: 0, imageMissing: 0 };
  for (const row of rows) {
    let e: Outcome;
    try {
      e = JSON.parse(row.event);
    } catch {
      return null;
    }
    if (!timestamp(e?.occurred)) return null;
    if (e.occurred >= w.until) break;
    const opened = e.outcome === "opened";
    if (
      e.project !== project ||
      e.root !== root ||
      e.id !== row.id ||
      e.sequence !== row.sequence ||
      e.recorded !== e.occurred ||
      typeof e.id !== "string" ||
      !/^[a-z0-9-]{1,80}$/.test(e.id) ||
      typeof e.scope !== "string" ||
      !/^[a-f0-9]{64}$/.test(e.scope) ||
      (events.length && e.scope !== events[0]!.scope) ||
      !owns(e.attempt, e.occurred) ||
      (retired !== null && e.occurred >= retired) ||
      e.actor !== (opened ? "supervisor" : "operator") ||
      !["product-question", "merge-denied", "image-missing"].includes(
        e.reason,
      ) ||
      (e.reason !== "product-question" && (!opened || e.supersedes !== null))
    )
      return null;
    events.push(e);
  }
  if (!questionWait(events, w.from, w.until)) return null;
  // questionWait validated the whole supersession chain. Retain individual
  // spans for ages and union across assignments on the same issue.
  for (const e of events) {
    const inside = e.occurred >= w.from;
    if (e.reason !== "product-question") {
      if (inside)
        counts[e.reason === "merge-denied" ? "mergeDenied" : "imageMissing"]++;
    } else if (e.outcome === "resolved") {
      if (inside) counts.resolved++;
      waits.push(
        ...interval(
          w,
          "product-question",
          pending.get(e.supersedes!)!,
          e.occurred,
        ),
      );
      pending.delete(e.supersedes!);
    } else {
      if (inside && e.outcome === "reopened") counts.reopened++;
      pending.set(e.id, e.occurred);
    }
  }
  // Retirement isn't an answer. Never age an outstanding question through it.
  if (retired === null || retired >= w.until)
    for (const start of pending.values())
      waits.push(...interval(w, "product-question", start, null));
  return {
    counts,
    waits,
    unclassified: retired !== null && retired < w.until ? pending.size : 0,
  };
}

export function elapsed(waits: Wait[], w: Window, hasJournal: boolean) {
  function union(cause?: Wait["cause"]) {
    let through = w.from,
      ms = 0;
    for (const wait of ordered) {
      if (cause && wait.cause !== cause) continue;
      const end = wait.end ?? w.until;
      ms += Math.max(0, end - Math.max(through, wait.start));
      through = Math.max(through, end);
    }
    return ms;
  }
  const ordered = waits.toSorted((a, b) => a.start - b.start);
  const queueMs = union("queue"),
    productQuestionMs = union("product-question"),
    eitherMs = union();
  return {
    queueMs,
    productQuestionMs: hasJournal ? productQuestionMs : null,
    eitherMs,
    bothMs: hasJournal ? queueMs + productQuestionMs - eitherMs : null,
  };
}
