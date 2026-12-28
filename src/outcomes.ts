import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { Task } from "./policy.ts";

// Only the supervisor supplies these links. Unambiguous build bindings can
// deduplicate impact counts. They grant no eligibility, budget or delivery rights.
export const reference = (id: string) =>
  createHash("sha256").update(id).digest("hex").slice(0, 16);
export const phases = [
  "queue",
  "provisioning",
  "checkout",
  "startup",
  "model",
  "unsplitModel",
  "preflight",
  "export",
  "meter",
  "serialization",
  "dependency",
  "offline",
  "verification",
  "specialist",
  "final",
  "ci",
  "poll",
  "integration",
  "reviewHandoff",
  "workerTurn",
] as const;
export const causes = [
  "human",
  "queue",
  "worker",
  "dependency",
  "engineering",
  "external",
  "repair",
  "ci",
  "integration",
] as const;
export type Cause = (typeof causes)[number];
export type Phase = (typeof phases)[number];
export type Successor = {
  previous: string;
  reason: "retry" | "resume" | "replacement" | "repair" | "refresh";
  operator?: boolean;
  // Execution of an already recorded grant carries assistance without
  // attributing a second operator action to the supervisor's reservation.
  assisted?: boolean;
};
export const codes = {
  admission: [
    "accepted",
    "retry",
    "resume",
    "replacement",
    "repair",
    "refresh",
    "linked",
    "legacy",
  ],
  job: [
    "queued",
    "waiting",
    "running",
    "verifying",
    "held",
    "review",
    "complete",
    "ready",
    "closed",
  ],
  delivery: [
    "review",
    "draft",
    "scope",
    "publish",
    "publishing",
    "repair",
    "repairing",
    "sync",
    "refresh",
    "replaying",
    "image-wait",
    "redraft-review",
    "redraft-repair",
    "ci",
    "merging",
    "merged",
    "held",
    "closed",
    "superseded",
    "local",
  ],
  proposed: ["discarded", "pending"],
  gate: ["readiness", "safe-ci", "merge", "approved"],
  request: [
    "received",
    "attached",
    "recorded",
    "running",
    "paused",
    "continued",
    "cancelled",
    "rejected",
    "succeeded",
    "failed",
    "superseded",
    "reconciling",
    "duplicate",
    "visible",
  ],
  open: causes,
  close: causes,
  intervention: ["once", "reverify", "approve-pr", "authorize-repair"],
  classification: ["avoidable", "necessary"],
  objective: ["verified", "target-green", "reopened", "rejected", "retired"],
  recovery: ["started", "reconciled", "failed", "external"],
  evidence: [
    "candidate",
    "follow-up",
    "charged",
    "superseded",
    "failed-check",
    "review-passed",
  ],
  contention: ["serialization", "dependency", "clear"],
  expired: [
    "heartbeat",
    "scope",
    "sync",
    "ci",
    "discussion",
    "replaying",
    "publishing",
    "merging",
  ],
  passed: phases,
  failed: phases,
} as const;
export type Fact = {
  [K in keyof typeof codes]: { kind: K; code: (typeof codes)[K][number] };
}[keyof typeof codes] & {
  actor?: "operator" | "supervisor" | "worker" | "external";
  link?: string;
  candidate?: string | null;
  at?: number;
  started?: number;
};

// All producers share the same indexed sequence allocation, including writes
// outside an explicit Queue.tx. Trigger bodies execute inside the state write.
// Only opaque refs and fixed codes enter the journal.
function insert(
  key: string,
  kind: string,
  code: string,
  actor = "'supervisor'",
  link = "NULL",
  candidate = "NULL",
  pr = "NULL",
  occurred = "metric_now()",
  started = "NULL",
) {
  return `INSERT INTO outcome_events_v1
    SELECT 1, b.project,b.stream,
      coalesce((SELECT sequence FROM outcome_events_v1 e WHERE e.project=b.project AND e.stream=b.stream ORDER BY sequence DESC LIMIT 1),0)+1,
      lower(hex(randomblob(16))),${occurred},metric_now(),metric_release(),
      b.work,b.issue,b.assignment,b.attempt,b.job,b.role,
      ${kind},${code},${actor},${link},${candidate},${pr},${started}
    FROM outcome_bindings_v1 b WHERE b.job=${key}`;
}

export function installOutcomes(db: DatabaseSync, release?: string) {
  db.function("metric_now", () => Date.now());
  db.function("metric_release", () => (release ? reference(release) : null));
  db.function("metric_ref", (id) =>
    typeof id === "string" ? reference(id) : null,
  );
  const job = "metric_ref(NEW.job)";
  const delivery = insert(
    job,
    "'delivery'",
    "NEW.stage",
    "'supervisor'",
    "metric_ref(NEW.head)",
    "metric_ref(NEW.digest)",
    "NEW.pr",
  );
  db.exec(`
    CREATE TABLE IF NOT EXISTS outcome_bindings_v1(
      job TEXT PRIMARY KEY, project TEXT, stream TEXT, work TEXT, issue INTEGER,
      assignment TEXT, attempt TEXT, role TEXT);
    CREATE TABLE IF NOT EXISTS outcome_events_v1(
      version INTEGER, project TEXT, stream TEXT, sequence INTEGER, id TEXT UNIQUE,
      occurred INTEGER, recorded INTEGER, release TEXT, work TEXT, issue INTEGER,
      assignment TEXT, attempt TEXT, job TEXT, role TEXT, kind TEXT, code TEXT,
      actor TEXT, link TEXT, candidate TEXT, pr INTEGER, started INTEGER,
      PRIMARY KEY(project,stream,sequence));
    CREATE TABLE IF NOT EXISTS outcome_capacity_v1(job TEXT PRIMARY KEY);
    CREATE TEMP TRIGGER outcome_status AFTER UPDATE OF status ON jobs
    WHEN OLD.status IS NOT NEW.status BEGIN
      DELETE FROM outcome_capacity_v1 WHERE job=metric_ref(NEW.id);
      ${insert("metric_ref(NEW.id)", "'job'", "NEW.status")};
    END;
    CREATE TEMP TRIGGER outcome_delivery AFTER INSERT ON deliveries BEGIN
      ${delivery};
    END;
    CREATE TEMP TRIGGER outcome_transition AFTER UPDATE OF stage,job,head,pr,digest ON deliveries
    WHEN OLD.stage IS NOT NEW.stage OR OLD.job IS NOT NEW.job OR OLD.head IS NOT NEW.head OR OLD.pr IS NOT NEW.pr OR OLD.digest IS NOT NEW.digest BEGIN
      ${delivery};
    END;
    CREATE TEMP TRIGGER outcome_capacity_start AFTER INSERT ON outcome_capacity_v1 BEGIN
      ${insert("NEW.job", "'open'", "'worker'", "'supervisor'", "NEW.job")};
    END;
    CREATE TEMP TRIGGER outcome_capacity_end AFTER DELETE ON outcome_capacity_v1 BEGIN
      ${insert("OLD.job", "'close'", "'worker'", "'supervisor'", "OLD.job")};
    END;
    CREATE TEMP TRIGGER outcome_image_start AFTER INSERT ON controls
    WHEN NEW.name GLOB 'blocked:*' BEGIN
      ${insert("metric_ref(substr(NEW.name,9))", "'open'", "'dependency'", "'supervisor'", "metric_ref(NEW.name)")};
    END;
    CREATE TEMP TRIGGER outcome_image_end AFTER DELETE ON controls
    WHEN OLD.name GLOB 'blocked:*' BEGIN
      ${insert("metric_ref(substr(OLD.name,9))", "'close'", "'dependency'", "'supervisor'", "metric_ref(OLD.name)")};
    END;
    CREATE TEMP TRIGGER outcome_followup AFTER INSERT ON controls
    WHEN NEW.name GLOB 'review-follow-up:*' AND json_valid(NEW.value) BEGIN
      ${insert("metric_ref(json_extract(NEW.value,'$.pin.job'))", "'evidence'", "'follow-up'", "'supervisor'", "metric_ref(NEW.name)", "metric_ref(json_extract(NEW.value,'$.pin.patch'))")};
    END;
    CREATE TEMP TRIGGER outcome_export AFTER INSERT ON controls
    WHEN NEW.name GLOB 'export:*' AND json_valid(NEW.value) BEGIN
      ${insert("metric_ref(substr(NEW.name,8))", "'evidence'", "'candidate'", "'supervisor'", "NULL", "metric_ref(json_extract(NEW.value,'$.patch'))")};
    END;
    CREATE TEMP TRIGGER outcome_proposal AFTER INSERT ON proposals
    WHEN NEW.id GLOB 'finding-*' BEGIN
      INSERT INTO outcome_bindings_v1 VALUES(metric_ref('proposal:'||NEW.id),NEW.project,
        metric_ref('finding:'||NEW.id),'maintenance',NULL,NULL,NULL,'source');
      ${insert("metric_ref('proposal:'||NEW.id)", "'proposed'", "CASE WHEN NEW.state='discarded' THEN 'discarded' ELSE 'pending' END")};
    END;
    CREATE TEMP TRIGGER outcome_proposal_discard AFTER UPDATE OF state ON proposals
    WHEN NEW.id GLOB 'finding-*' AND OLD.id=NEW.id AND OLD.project=NEW.project
      AND OLD.state IS NOT NEW.state AND NEW.state='discarded'
      AND EXISTS(SELECT 1 FROM outcome_bindings_v1 WHERE job=metric_ref('proposal:'||NEW.id)
        AND project=NEW.project AND role='source') BEGIN
      ${insert("metric_ref('proposal:'||NEW.id)", "'proposed'", "'discarded'")};
    END;
  `);
}

// Arm only the dedicated, short-lived local command connection. The first
// matching operational mutation consumes the marker in its own transaction.
// A refusal, rollback or unrelated job cannot earn an intervention.
export function observeOperatorAction(
  db: DatabaseSync,
  job: string,
  action: (typeof codes.intervention)[number],
) {
  if (!codes.intervention.includes(action) || !/^[-a-z0-9]{1,80}$/.test(job))
    throw Error("Invalid operator telemetry target");
  db.exec(
    `CREATE TEMP TABLE outcome_operator(job TEXT PRIMARY KEY, action TEXT NOT NULL)`,
  );
  db.prepare("INSERT INTO outcome_operator VALUES(?,?)").run(
    reference(job),
    action,
  );
  const consume = (key: string) => `
    ${insert(key, "'intervention'", "(SELECT action FROM outcome_operator)", "'operator'")};
    DELETE FROM outcome_operator;`;
  db.exec(`
    CREATE TEMP TRIGGER outcome_operator_job AFTER UPDATE OF status ON jobs
    WHEN EXISTS(SELECT 1 FROM outcome_operator WHERE job=metric_ref(NEW.id) AND
      ((action='once' AND OLD.status='queued' AND NEW.status='running') OR
       (action='reverify' AND OLD.status='held' AND NEW.status='verifying')))
    BEGIN ${consume("metric_ref(NEW.id)")} END;
    CREATE TEMP TRIGGER outcome_operator_delivery AFTER UPDATE OF stage ON deliveries
    WHEN OLD.job=NEW.job AND OLD.stage IS NOT NEW.stage AND
      EXISTS(SELECT 1 FROM outcome_operator WHERE job=metric_ref(NEW.job) AND
        (action='approve-pr' OR (action='authorize-repair' AND NEW.stage='repair')))
    BEGIN ${consume("metric_ref(NEW.job)")} END;
    CREATE TEMP TRIGGER outcome_operator_approval AFTER INSERT ON controls
    WHEN NEW.name GLOB 'approved:*' AND EXISTS(
      SELECT 1 FROM deliveries d JOIN outcome_operator o ON o.job=metric_ref(d.job)
      WHERE o.action='approve-pr' AND NEW.name='approved:'||d.root)
    BEGIN ${consume("(SELECT job FROM outcome_operator)")} END;
  `);
}

const sql = insert("?", "?", "?", "?", "?", "?", "NULL", "?", "?");
export function recordOutcome(db: DatabaseSync, job: string, f: Fact) {
  db.prepare(sql).run(
    f.at ?? Date.now(),
    f.kind,
    f.code,
    f.actor ?? "supervisor",
    f.link ? reference(f.link) : null,
    f.candidate ? reference(f.candidate) : null,
    f.started ?? null,
    reference(job),
  );
}

export function admitOutcome(db: DatabaseSync, t: Task, successor?: Successor) {
  if ((t.kind === "audit" && !t.specialist) || /^diagnostic-/.test(t.id))
    return;
  const previous = t.subject ?? t.parent ?? successor?.previous;
  const prior = previous
    ? db
        .prepare("SELECT * FROM outcome_bindings_v1 WHERE job=? AND project=?")
        .get(reference(previous), t.project)
    : undefined;
  const role = t.specialist
    ? "specialist"
    : t.kind === "review"
      ? "final"
      : "build";
  const work = t.id.startsWith("main-fix-")
    ? "incident"
    : t.brief
      ? "dashboard"
      : t.finding
        ? "maintenance"
        : (t.work ?? "directed");
  // A shared issue number alone is insufficient. Only explicit goal steps,
  // a finding and its implementation, or a reserved successor share a stream.
  const key = t.finding
    ? "finding:" + t.finding
    : t.proposal
      ? "goal:" + t.proposal
      : "root:" + (previous ?? t.id);
  const job = reference(t.id);
  db.prepare("INSERT INTO outcome_bindings_v1 VALUES(?,?,?,?,?,?,?,?)").run(
    job,
    t.project,
    prior?.stream ?? reference(key),
    prior?.work ?? work,
    prior?.issue ?? t.issue ?? t.brief?.issue ?? null,
    prior?.assignment ?? reference(previous ?? t.id),
    role === "build" ? job : (prior?.attempt ?? reference(previous ?? t.id)),
    role,
  );
  recordOutcome(db, t.id, {
    kind: "admission",
    code:
      previous && !prior
        ? "legacy"
        : role !== "build"
          ? "linked"
          : (successor?.reason ?? "accepted"),
    actor: successor?.operator ? "operator" : "supervisor",
    ...(previous ? { link: previous } : {}),
  });
  if (successor && prior && successor.reason !== "replacement")
    recordOutcome(db, t.id, {
      kind: "recovery",
      code: "started",
      actor: successor.assisted ? "operator" : "supervisor",
      link: successor.previous,
    });
}

export function capacityWait(db: DatabaseSync, job: string, waiting: boolean) {
  db.prepare(
    waiting
      ? "INSERT OR IGNORE INTO outcome_capacity_v1 SELECT job FROM outcome_bindings_v1 WHERE job=?"
      : "DELETE FROM outcome_capacity_v1 WHERE job=?",
  ).run(reference(job));
}

// Record changes in observed contention, including across scheduler restarts.
// The revision and stage must still match the scheduler's observation. A
// delivery transition ends the previous observation without a second write.
const contentionSql =
  insert(
    "?",
    "'contention'",
    "?",
    "'supervisor'",
    "metric_ref(?)",
    "metric_ref(?)",
    "?",
  ) +
  ` AND EXISTS (
  SELECT 1 FROM deliveries d WHERE d.job=? AND d.root=? AND d.stage=?
    AND d.updated=? AND d.head IS ? AND d.digest IS ? AND d.pr IS ?
) AND coalesce((
  SELECT CASE WHEN e.kind='contention' THEN e.code ELSE 'clear' END
  FROM outcome_events_v1 e WHERE e.project=b.project AND e.stream=b.stream
    AND e.assignment=b.assignment AND e.kind IN ('delivery','contention')
  ORDER BY e.sequence DESC LIMIT 1
),'clear')<>?`;

export function observeContention(
  db: DatabaseSync,
  f: {
    job: string;
    root: string;
    stage: string;
    updated: number;
    head?: string | null | undefined;
    digest: string | null;
    pr?: number | null | undefined;
  },
  code: (typeof codes.contention)[number],
) {
  if (f.stage !== "ci" && f.stage !== "publish") return;
  try {
    db.prepare(contentionSql).run(
      code,
      f.head ?? null,
      f.digest,
      f.pr ?? null,
      reference(f.job),
      f.job,
      f.root,
      f.stage,
      f.updated,
      f.head ?? null,
      f.digest,
      f.pr ?? null,
      code,
    );
  } catch {
    // A missing observation cannot change delivery eligibility.
  }
}

export function observeExpiry(
  db: DatabaseSync,
  job: string,
  code: (typeof codes.expired)[number],
  started: number,
) {
  try {
    if (Number.isSafeInteger(started) && started >= 0 && started <= Date.now())
      recordOutcome(db, job, { kind: "expired", code, started });
  } catch {
    // The existing timeout disposition is authoritative.
  }
}

// Timers never hold a transaction across work or turn a successful effect
// into a retry if an optional measurement fails.
export function timer(db: DatabaseSync, job: string, code: Phase) {
  const started = Date.now();
  let done = false;
  return (passed: boolean) => {
    if (done) return;
    done = true;
    if (Date.now() < started) return;
    try {
      recordOutcome(
        db,
        job,
        passed
          ? { kind: "passed", code, started }
          : { kind: "failed", code, started },
      );
    } catch {
      // No usable sample. Never retry the operation for telemetry.
    }
  };
}
// A successful turn without a startup signal has one known duration. Never
// invent a split, start a second model clock, or convert telemetry into a veto.
export async function measureModel<T>(
  db: DatabaseSync,
  job: string,
  run: (started: () => void) => Promise<T>,
): Promise<T> {
  const startup = timer(db, job, "startup");
  const unsplit = timer(db, job, "unsplitModel");
  let execution: ReturnType<typeof timer> | undefined;
  let settled = false;
  try {
    const result = await run(() => {
      if (settled || execution) return;
      execution = timer(db, job, "model");
      startup(true);
    });
    settled = true;
    if (execution) execution(true);
    else unsplit(true);
    return result;
  } catch (error) {
    settled = true;
    (execution ?? startup)(false);
    throw error;
  }
}

export function measure<T>(
  db: DatabaseSync,
  job: string,
  code: Phase,
  run: () => T,
): T {
  const end = timer(db, job, code);
  try {
    const result = run();
    end(true);
    return result;
  } catch (error) {
    end(false);
    throw error;
  }
}
export async function measureAsync<T>(
  db: DatabaseSync,
  job: string,
  code: Phase,
  run: () => Promise<T>,
): Promise<T> {
  const end = timer(db, job, code);
  try {
    const result = await run();
    end(true);
    return result;
  } catch (error) {
    end(false);
    throw error;
  }
}
