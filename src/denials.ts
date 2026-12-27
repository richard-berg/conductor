import { decisionHistory } from "./decision-history.ts";
import type { Endpoint } from "./publisher.ts";
import type { Queue } from "./state.ts";

export const effects = {
  merge: "Merge or enter the integration queue",
  ready: "Mark a draft ready for CI",
  publishDraft: "Publish or update the draft",
  publishIssue: "Create the issue",
};
export type Effect = keyof typeof effects;
export const reasons = {
  approval: "Approval required",
  policy: "Policy prohibits the action",
  duplicate: "Reviewer suspected a duplicate",
  investigate: "Cause unknown",
};
export type Reason = keyof typeof reasons;
export function remedy(reason: Reason) {
  return (
    {
      approval: "Obtain fresh approval in the external system.",
      policy: "Ask the external policy owner to review the restriction.",
      duplicate:
        "Check for a prior write and resolve the duplicate concern with the external reviewer.",
      investigate: "Investigate the refusal in the originating client.",
    }[reason] +
    " Reconcile possible writes and verify fresh clearance. No local override or PR approval can grant it."
  );
}

export function denialNotice(
  q: Queue,
  root: string,
  id: string,
  detail: string,
  at: number,
) {
  const notice = q.db
    .prepare("INSERT INTO notices(job,detail,time) VALUES(?,?,?)")
    .run(root, detail, at);
  q.db
    .prepare("INSERT INTO controls VALUES(?,?)")
    .run("denial-notice:" + root + ":" + id, String(notice.lastInsertRowid));
  q.event(root, detail);
}

export type Pin = {
  project: string;
  root: string;
  attempt: string;
  pr: number | null;
  base: string;
  head: string | null;
  tree: string | null;
  patch: string | null;
  scope: string;
};
export type DenialEvent = Pin & {
  protocol: 1;
  id: string;
  release: string;
  revision: string;
  source: "cli" | "dashboard";
  actor: "operator";
  reviewer: "external (operator reported)";
  at: number;
  operation: Effect;
  reason: Reason;
  outcome: "reported" | "clearance checked";
  supersedes: string | null;
  next: string;
};

// Immutable local receipts are also the incident stream. Include existing
// trusted merge observations without inferring an operation from their prose.
export function denialState(
  q: Queue,
  project: string,
  root: string,
  journal = decisionHistory(q, project, root),
) {
  const open = new Map<
    string,
    Pick<DenialEvent, "id" | "operation" | "reason" | "at">
  >();
  // Validate clearance receipts against every trusted incident before
  // projecting the restrictions that are still current.
  for (const { event } of journal.history)
    if (event.reason === "merge-denied")
      open.set(event.id, {
        id: event.id,
        operation: "merge",
        reason: "investigate",
        at: event.recorded,
      });
  // Only host identifiers can select this prefix. Fail closed on invalid
  // keys instead of interpreting an identifier as a SQLite glob.
  if (!/^[-a-z0-9]{1,80}$/.test(root)) throw Error("Invalid denial target");
  const history = q.db
    .prepare("SELECT name,value FROM controls WHERE name GLOB ? ORDER BY rowid")
    .all("denial-event:" + root + ":*")
    .map((row) => {
      const e: DenialEvent = JSON.parse(String(row.value));
      if (
        e.project !== project ||
        e.root !== root ||
        row.name !== "denial-event:" + root + ":" + e.id ||
        !Object.hasOwn(effects, e.operation) ||
        !Object.hasOwn(reasons, e.reason)
      )
        throw Error("Invalid external denial");
      if (e.outcome === "reported" && !e.supersedes && !open.has(e.id))
        open.set(e.id, e);
      else if (
        e.outcome === "clearance checked" &&
        e.supersedes &&
        open.get(e.supersedes)?.operation === e.operation
      )
        open.delete(e.supersedes);
      else throw Error("Inconsistent external clearance");
      return e;
    });
  const current = new Set(journal.current.map(({ event }) => event.id));
  for (const { event } of journal.history)
    if (event.reason === "merge-denied" && !current.has(event.id))
      open.delete(event.id);
  return { open: [...open.values()], history };
}

// A different attempt, head or integration mode is never a bypass. Reads
// (including reconciliation of an already reserved effect) remain available.
export function denied(
  q: Queue,
  project: string,
  root: string,
  operation: Effect,
) {
  return denialState(q, project, root).open.some(
    (e) => e.operation === operation,
  );
}

export class ExternalDenial extends Error {
  constructor() {
    super("Check the external denial in the private inbox.");
  }
}
export function requireClear(
  q: Queue,
  project: string,
  root: string,
  operation: Effect,
) {
  if (denied(q, project, root, operation)) throw new ExternalDenial();
}

// A publication can contain several writes. Recheck between them, even
// when the initial reservation predated a new denial.
export function guardedWrites(
  q: Queue,
  target: { project: string; root: string },
  operation: Effect,
  api: Endpoint,
): Endpoint {
  return <T>(path: string, method?: string, body?: unknown) => {
    if (method && method !== "GET")
      requireClear(q, target.project, target.root, operation);
    return api<T>(path, method, body);
  };
}

type Observation = {
  incident: string;
  state: "unavailable" | "none" | "possible" | "confirmed";
  numbers: number[];
};
export function issueObservation(
  q: Queue,
  root: string,
): (Observation & { at: number }) | undefined {
  const row = q.db
    .prepare("SELECT value FROM controls WHERE name=?")
    .get("denial-read:" + root);
  return row && JSON.parse(String(row.value));
}
export function observeIssues(q: Queue, root: string, observed: Observation) {
  const previous = issueObservation(q, root);
  if (
    !previous ||
    observed.incident !== previous.incident ||
    observed.state !== previous.state ||
    observed.numbers.length !== previous.numbers.length ||
    observed.numbers.some((n, i) => n !== previous.numbers[i])
  ) {
    q.event(
      root,
      "Read-only issue search · " +
        observed.state +
        " · " +
        observed.numbers.join(", ") +
        " · " +
        observed.incident,
    );
  }
  q.db
    .prepare("INSERT OR REPLACE INTO controls VALUES(?,?)")
    .run(
      "denial-read:" + root,
      JSON.stringify({ ...observed, at: Date.now() }),
    );
}
