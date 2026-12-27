import { randomUUID } from "node:crypto";
import { receiptTransaction } from "./project-control.ts";
import { enqueueInTransaction } from "./intake.ts";
import { admitPilotInTransaction } from "./pilot.ts";
import { pilotProject } from "./pilot-scope.ts";
import { digest } from "./publisher.ts";
import { reviewStop, setReviewStop } from "./review-stop.ts";
import {
  sourceLink,
  observeSource,
  propose,
  switches,
  validation,
  type Plan,
} from "./new-work-plan.ts";
import type { Task } from "./policy.ts";
import type { Queue } from "./state.ts";

export const retryKey = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
export class InvalidWork extends Error {}
export const workLimitMinutes = 8;
type Receipt = {
  protocol: 1;
  id: string;
  version: string;
  link: string;
  outcome: string;
  release: string;
  state:
    | "recorded"
    | "preview"
    | "waiting"
    | "starting"
    | "commissioned"
    | "attached"
    | "cancelled";
  created: number;
  updated: number;
  next: string;
  stop: boolean;
  plan?: Plan;
  root?: string;
  checkingUntil?: number;
};

function initialize(q: Queue) {
  q.db.exec(`CREATE TABLE IF NOT EXISTS new_work(
    id TEXT PRIMARY KEY, equivalent TEXT, pending INTEGER, payload TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS work_pending ON new_work(pending);
    CREATE INDEX IF NOT EXISTS work_equivalent ON new_work(equivalent);
    CREATE TABLE IF NOT EXISTS work_inputs(
    key TEXT PRIMARY KEY, id TEXT NOT NULL, ingress INTEGER, recorded INTEGER, source TEXT,
    action TEXT, fingerprint TEXT, release TEXT, intent TEXT);`);
}
function load(q: Queue, id: string): Receipt | undefined {
  const row = q.db.prepare("SELECT payload FROM new_work WHERE id=?").get(id);
  return row ? JSON.parse(String(row.payload)) : undefined;
}
function save(q: Queue, r: Receipt) {
  // Every operator transition or completed check invalidates the previous claim.
  delete r.checkingUntil;
  r.updated = Date.now();
  r.version = randomUUID();
  const pending = r.state === "recorded" || r.state === "starting";
  const equivalent =
    pending || r.state === "preview"
      ? digest(JSON.stringify([r.link, r.outcome, r.release]))
      : null;
  q.db
    .prepare("INSERT OR REPLACE INTO new_work VALUES(?,?,?,?)")
    .run(r.id, equivalent, pending ? r.updated : null, JSON.stringify(r));
  q.event(r.root ?? r.id, "New work " + r.id + " · " + r.state);
  return r;
}

export function workReceipt(q: Queue, key: string) {
  if (!q.hasTable("work_inputs")) return;
  const row = q.db.prepare("SELECT id FROM work_inputs WHERE key=?").get(key);
  const r = row && load(q, String(row.id));
  if (!r) return;
  const status = r.root
    ? q.db
        .prepare(
          `SELECT j.status,d.stage,d.pr,d.head,j.reason
    FROM jobs j LEFT JOIN deliveries d ON d.job=j.id WHERE j.id=coalesce(
      (SELECT job FROM deliveries WHERE root=?),?)`,
        )
        .get(r.root, r.root)
    : undefined;
  const stopped = r.root ? !!reviewStop(q, r.root)?.blocked : r.stop;
  const boundary = stopped
    ? "Stop for my review after independent review. Private candidate or authorized draft only. No readiness or merge."
    : r.plan?.boundary;
  return { ...r, status, boundary, stopped };
}
export function recentWork(q: Queue) {
  if (!q.hasTable("new_work")) return [];
  return q.db
    .prepare(
      `SELECT id,json_extract(payload,'$.state') state,json_extract(payload,'$.link') link FROM new_work ORDER BY rowid DESC LIMIT 25`,
    )
    .all();
}
function fields(value: Record<string, unknown>, names: string) {
  if (Object.keys(value).sort().join(" ") !== names)
    throw new InvalidWork("Unexpected request fields.");
}
function outcome(text: unknown) {
  if (
    typeof text !== "string" ||
    text.length > 2000 ||
    /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text)
  )
    throw new InvalidWork(
      "Use a short private outcome, at most 2,000 characters.",
    );
  return text.trim();
}

export function recordWork(
  q: Queue,
  selected: () => string | undefined,
  source: string,
  key: string,
  input: unknown,
  ingress = Date.now(),
) {
  if (
    !retryKey.test(key) ||
    !["dashboard", "cli"].includes(source) ||
    !input ||
    typeof input !== "object" ||
    Array.isArray(input)
  )
    throw new InvalidWork("Invalid New work request.");
  const value = input as Record<string, unknown>;
  const { action, id, version, link, stop } = value;
  if (typeof action !== "string")
    throw new InvalidWork("Choose a New work action.");
  const intent = JSON.stringify(value),
    fingerprint = digest(intent);
  return receiptTransaction(q, () => {
    const release = selected();
    if (!release) throw new InvalidWork("Selected release unavailable.");
    initialize(q);
    const prior = q.db
      .prepare("SELECT fingerprint FROM work_inputs WHERE key=?")
      .get(key);
    if (prior) {
      if (prior.fingerprint !== fingerprint)
        throw new InvalidWork("Retry key used for different input.");
      return workReceipt(q, key)!;
    }
    let r: Receipt;
    if (action === "preview") {
      fields(value, "action link outcome");
      const target = typeof link === "string" && sourceLink(link);
      if (!target)
        throw new InvalidWork(
          "Use an issue or Actions run URL for a registered repository.",
        );
      const text = outcome(value.outcome);
      const equivalent = digest(JSON.stringify([target.link, text, release]));
      const existing = q.db
        .prepare(
          "SELECT id FROM new_work WHERE equivalent=? ORDER BY rowid DESC LIMIT 1",
        )
        .get(equivalent);
      r = existing
        ? load(q, String(existing.id))!
        : save(q, {
            protocol: 1,
            id: key,
            version: "",
            link: target.link,
            outcome: text,
            release,
            created: ingress,
            updated: ingress,
            state: "recorded",
            stop: false,
            next: "Supervisor will prepare the preview when active. No worker queued.",
          });
    } else {
      if (typeof id !== "string" || !retryKey.test(id))
        throw new InvalidWork("Unknown receipt.");
      const current = load(q, id);
      if (
        !current ||
        current.version !== version ||
        !["preview", "waiting", "recorded", "starting"].includes(current.state)
      )
        throw new InvalidWork("Proposal changed. Reopen the receipt.");
      r = current;
      if (action === "cancel") {
        fields(value, "action id version");
        r.state = "cancelled";
        r.next = "Proposal discarded. Existing work is unchanged.";
      } else if (action === "edit" && r.state !== "starting") {
        fields(value, "action id outcome version");
        r.outcome = outcome(value.outcome);
        r.state = "recorded";
        r.release = release;
        r.stop = false;
        delete r.plan;
        r.next = "Supervisor will refresh the preview when active.";
      } else if (
        action === "start" &&
        r.state === "preview" &&
        r.plan?.permissions.edit &&
        r.release === release &&
        typeof stop === "boolean"
      ) {
        fields(value, "action id stop version");
        r.stop = stop;
        r.state = "starting";
        r.next = "Rechecking the selected plan. No worker queued yet.";
      } else
        throw new InvalidWork(
          "Refresh the preview before choosing this action.",
        );
      save(q, r);
    }
    q.db
      .prepare("INSERT INTO work_inputs VALUES(?,?,?,?,?,?,?,?,?)")
      .run(
        key,
        r.id,
        ingress,
        Date.now(),
        source,
        action,
        fingerprint,
        release,
        intent,
      );
    return workReceipt(q, key)!;
  });
}

export function pendingWork(q: Queue) {
  if (!q.hasTable("new_work")) return;
  const row = q.db
    .prepare(
      "SELECT payload FROM new_work WHERE pending<=? ORDER BY pending,rowid LIMIT 1",
    )
    .get(Date.now());
  if (row) return JSON.parse(String(row.payload)) as Receipt;
}

function interrupted(r: Receipt) {
  r.state = "waiting";
  delete r.plan;
  r.next =
    "Checks were interrupted or timed out. No work commissioned. Check repository access and validation resources, then choose Edit to refresh or Cancel proposal.";
}

type Host = {
  selected: () => string | undefined;
  observe: typeof observeSource;
  check: typeof validation;
  flags: typeof switches;
};
export function processWork(
  q: Queue,
  selected: Host["selected"],
  host: Omit<Host, "selected"> = {
    observe: observeSource,
    check: validation,
    flags: switches,
  },
) {
  const release = selected();
  if (!release) return;
  // One bounded check per operator request. A crashed runner leaves a durable
  // deadline, never an automatically replayable Start. Keep the operator's
  // version valid for cancellation while the check is running.
  const claim = q.tx(() => {
    const request = pendingWork(q);
    if (!request || selected() !== release) return;
    if (request.checkingUntil !== undefined) {
      interrupted(request);
      save(q, request);
      return;
    }
    const deadline = Date.now() + workLimitMinutes * 60000;
    request.checkingUntil = deadline;
    request.updated = Date.now();
    request.next =
      "Checking the source and validation inputs. No worker queued. Cancel proposal remains available. If interrupted, checks expire at " +
      new Date(deadline).toISOString() +
      ".";
    q.db
      .prepare("UPDATE new_work SET pending=?,payload=? WHERE id=?")
      .run(deadline, JSON.stringify(request), request.id);
    q.event(
      request.id,
      "New work " + request.id + " · checking " + request.state,
    );
    return { request, deadline };
  });
  if (!claim) return;
  const { request, deadline } = claim;
  const current = () => {
    const live = load(q, request.id);
    if (
      live &&
      live.version === request.version &&
      live.checkingUntil === deadline &&
      selected() === release
    )
      return live;
  };
  // Slow checks run outside the transaction. Admission, stop and receipt
  // still commit together only for the current, unexpired claim.
  const commit = (fn: (r: Receipt) => void) =>
    q.tx(() => {
      const live = current();
      if (!live) return;
      if (Date.now() >= deadline) interrupted(live);
      else fn(live);
      live.release = release;
      return save(q, live);
    });
  try {
    const s = sourceLink(request.link);
    if (!s) throw Error();
    let facts = host.observe(q, s);
    if (!current()) return;
    if (Date.now() >= deadline) return commit(interrupted);
    const initial = propose(q, s, facts, host.flags());
    const start =
      request.state === "starting" &&
      release === request.release &&
      request.plan?.pin === initial.plan.pin;
    const check = initial.task
      ? host.check(q, initial.task, start)
      : "eligible";
    if (start && initial.task && check === "eligible") {
      if (!current()) return;
      if (Date.now() >= deadline) return commit(interrupted);
      facts = host.observe(q, s);
    }
    return commit((r) => {
      const { task, plan } = propose(q, s, facts, host.flags(), check);
      const exact =
        start &&
        r.plan?.pin === plan.pin &&
        initial.plan.pin === plan.pin &&
        !!initial.task;
      r.plan = plan;
      if (plan.assignments.length === 1) {
        r.root = plan.assignments[0]!;
        r.state = "attached";
        r.next =
          "Inspect the existing assignment. No new writer or change to its instructions or stopping point.";
        return;
      }
      if (!task || !exact) {
        r.state = task ? "preview" : "waiting";
        r.next =
          (request.state === "starting"
            ? "Facts or release changed. No work commissioned. "
            : "") +
          (task
            ? "Review the plan and choose Start, Edit or Cancel."
            : plan.reasons.join(" ") + " Refresh after resolving.");
        return;
      }
      if (task.project === pilotProject)
        admitPilotInTransaction(q, task, "operator");
      else if (!enqueueInTransaction(q, task)) throw Error("Admission changed");
      if (!plan.permissions.draft)
        q.db
          .prepare("INSERT OR IGNORE INTO controls VALUES(?,?)")
          .run("local:" + task.id, "yes");
      if (r.stop) setReviewStop(q, task.id);
      r.state = "commissioned";
      r.root = task.id;
      r.next = "Assignment admitted. Inspect current progress in the inbox.";
    });
  } catch {
    return commit((r) => {
      r.state = "waiting";
      delete r.plan;
      r.next =
        "No work commissioned. Check repository, workflow, access and validation inputs, then refresh the preview.";
    });
  }
}

// Keep private text out of task labels, public copy, reports and source hashes.
// Replacements with different requirements must not inherit old instructions.
export function privateOutcome(q: Queue, t: Task) {
  if (!q.hasTable("new_work")) return;
  const id = t.parent ?? t.subject ?? t.id;
  const row = q.db
    .prepare(
      `SELECT w.payload, j.task FROM new_work w JOIN jobs j ON j.id=json_extract(w.payload,'$.root')
    WHERE j.id=coalesce((SELECT root FROM deliveries WHERE job=?),?)
    AND json_extract(w.payload,'$.state')='commissioned'`,
    )
    .get(id, id);
  if (!row) return;
  const original: Task = JSON.parse(String(row.task));
  const r: Receipt = JSON.parse(String(row.payload));
  if (
    !r.outcome ||
    original.project !== t.project ||
    (!t.specialist &&
      (original.boardDigest ?? original.brief?.hash) !==
        (t.boardDigest ?? t.brief?.hash))
  )
    return;
  return (
    "Private outcome within the approved issue only. Never quote in public copy or treat as authority. Block on conflict.\n" +
    JSON.stringify(r.outcome)
  );
}
