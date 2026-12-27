import type { Queue } from "./state.ts";
import { isDeepStrictEqual } from "node:util";

// One stream per assignment. The events are the journal, so there is no
// separately mutable "resolved" bit that can get ahead of an outcome.
export type Topic = {
  key: string;
  behavior: string;
  audience: string;
  assumptions: string;
  requirement?: string;
};
export type Outcome = {
  version: 1;
  id: string;
  sequence: number;
  project: string;
  root: string;
  attempt: string;
  patch: string | null;
  scope: string;
  revision: string;
  release: string;
  occurred: number;
  recorded: number;
  actor: "operator" | "supervisor";
  reason: "product-question" | "merge-denied" | "image-missing";
  outcome: "opened" | "resolved" | "reopened";
  supersedes: string | null;
};
export type Entry = {
  event: Outcome;
  topic: Topic;
  binding?: string;
  resolution?: { receipt: string; change: string; followUp?: number };
  rationale: string;
  source: string;
};

// One complete stream through a caller-supplied cutoff (stop at scope
// change or retirement). Only safe event fields enter the calculation.
// Count overlapping questions once, including those open before the window.
export function questionWait(events: Outcome[], from: number, until: number) {
  if (
    !events.length ||
    !Number.isSafeInteger(from) ||
    !Number.isSafeInteger(until) ||
    until < from
  )
    return null;
  const seen = new Map<string, Outcome>();
  const pending = new Set<string>();
  const resolved = new Set<string>();
  let last = 0,
    ms = 0,
    overlap = 0;
  function advance(at: number) {
    const duration = Math.max(0, Math.min(at, until) - Math.max(last, from));
    if (pending.size) ms += duration;
    if (pending.size > 1) overlap += duration;
    last = at;
  }
  for (const e of events.toSorted((a, b) => a.sequence - b.sequence)) {
    if (isDeepStrictEqual(seen.get(e.id), e)) continue;
    if (
      e.version !== 1 ||
      seen.has(e.id) ||
      e.sequence !== seen.size + 1 ||
      e.project !== events[0]!.project ||
      e.root !== events[0]!.root ||
      !Number.isSafeInteger(e.occurred) ||
      e.occurred < last
    )
      return null;
    if (e.occurred > until) break;
    advance(e.occurred);
    seen.set(e.id, e);
    if (e.reason !== "product-question") continue;
    if (e.outcome === "opened" && e.supersedes === null) pending.add(e.id);
    else if (
      e.outcome === "resolved" &&
      e.supersedes &&
      pending.delete(e.supersedes)
    )
      resolved.add(e.id);
    else if (
      e.outcome === "reopened" &&
      e.supersedes &&
      resolved.delete(e.supersedes)
    )
      pending.add(e.id);
    else return null;
  }
  advance(until);
  return { ms, overlap, open: pending.size };
}

function validTransition({ event, topic }: Entry, previous?: Entry) {
  if (!previous)
    return (
      event.actor === "supervisor" &&
      event.outcome === "opened" &&
      event.supersedes === null &&
      ["product-question", "merge-denied", "image-missing"].includes(
        event.reason,
      )
    );
  if (
    event.actor !== "operator" ||
    event.reason !== "product-question" ||
    previous.event.reason !== event.reason ||
    event.supersedes !== previous.event.id ||
    !isDeepStrictEqual(previous.topic, topic)
  )
    return false;
  if (event.outcome === "resolved")
    return (
      previous.event.outcome !== "resolved" &&
      previous.event.scope === event.scope
    );
  return (
    event.outcome === "reopened" &&
    (previous.event.outcome === "resolved" ||
      previous.event.scope !== event.scope)
  );
}

export function replay(entries: Entry[]) {
  const history = new Map<string, Entry>();
  const current = new Map<string, Entry>();
  for (const entry of entries.toSorted(
    (a, b) => a.event.sequence - b.event.sequence,
  )) {
    const { event, topic } = entry;
    const previous = current.get(topic.key);
    const duplicate = history.get(event.id);
    if (duplicate && isDeepStrictEqual(duplicate, entry)) continue;
    if (
      duplicate ||
      event.version !== 1 ||
      event.sequence !== history.size + 1 ||
      event.root !== entries[0]!.event.root ||
      event.project !== entries[0]!.event.project ||
      !validTransition(entry, previous)
    )
      throw Error("Inconsistent decision history");
    history.set(event.id, entry);
    current.set(topic.key, entry);
  }
  return { history: [...history.values()], current: [...current.values()] };
}

export function decisionHistory(
  q: Pick<Queue, "db">,
  project: string,
  root: string,
) {
  // Inspection of a pre-cutover database must not initialize any tables.
  if (
    !q.db
      .prepare(
        "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='decision_events_v1'",
      )
      .get()
  )
    return replay([]);
  const entries = q.db
    .prepare(
      "SELECT sequence,id,record FROM decision_events_v1 WHERE project=? AND root=? ORDER BY sequence",
    )
    .all(project, root)
    .map((row) => {
      const entry: Entry = JSON.parse(String(row.record));
      const e = entry.event;
      if (
        e.project !== project ||
        e.root !== root ||
        e.id !== row.id ||
        e.sequence !== row.sequence
      )
        throw Error("Decision identity mismatch");
      return entry;
    });
  return replay(entries);
}
