import { taskBlocked } from "./assignment-gates.ts";
import { queuedReservationRestriction } from "./preflight.ts";
import { blocked as recoveryBlocked, managedRepair } from "./main-repair.ts";
import {
  isolatedEngine,
  autonomy,
  observer,
  projects as registrations,
} from "./registry.ts";
import {
  checkPilot,
  directedBuild,
  isConductorReport,
  pilotProject,
} from "./pilot-scope.ts";
import { recoveryRestrictions } from "./recovery-restrictions.ts";
import { discoveryAllowed, maintenanceBlock } from "./scope.ts";
import { rankQueue, rankingScans, type intakeReservations } from "./ranking.ts";
import { capacityOrder } from "./capacity.ts";
import { parallelBoard, jobLimit, projectWait } from "./risk.ts";
import { DatabaseSync } from "node:sqlite";
import { admitWriter, selectedRelease } from "./writer.ts";
import { productHold } from "./product-policy.ts";
import {
  admitOutcome,
  capacityWait,
  installOutcomes,
  measureAsync,
  observeExpiry,
  reference,
  type Successor,
} from "./outcomes.ts";
import {
  checkTask,
  eligible,
  budgetStatus,
  coverage,
  cost75,
  defaultCost,
  placement,
  initialRatio,
  usageRatio,
  validReading,
  lanes,
  type Task,
  type Lane,
  type Meter,
} from "./policy.ts";
const handoffPrefix =
  "Green PR requires operator approval and merge https://github.com/";

// Keep the view usable by read-only SQLite clients. Refresh its definition
// only on upgrade or a change in registered ownership. Never edit events.
function pendingView(db: DatabaseSync) {
  const quote = db.prepare("SELECT quote(?) AS literal");
  const aliases = Object.entries(registrations)
    .filter(([key, p]) => p.repository !== "richard-berg/" + key)
    .map(
      ([key, p]) =>
        "WHEN " +
        quote.get(key)!.literal +
        " THEN " +
        quote.get(p.repository)!.literal,
    );
  const personal = "'richard-berg/'||d.project";
  const active = aliases.length
    ? "(CASE d.project " + aliases.join(" ") + " ELSE " + personal + " END)"
    : personal;
  const url = (repo: string, prefix = handoffPrefix) =>
    "'" + prefix + "'||" + repo + "||'/pull/'||d.pr";
  // Match host-generated requests exactly. Other alerts (especially
  // uncertain writes) remain pending even on the same job and PR.
  const requests = (details: string[]) =>
    details.flatMap((detail) =>
      [personal, active].map((repo) =>
        url(repo, detail + " https://github.com/"),
      ),
    );
  const approvals = [
    url(personal),
    url(active),
    ...requests([
      "Review passed. Waiting for operator approval of this draft",
      "Draft reviewed. Operator controls readiness and merge.",
    ]),
  ];
  const obsolete = requests([
    "Merge conflict with main",
    "CI or mergeability unresolved after six hours",
  ]);
  // A recorded decision replaces its host handoff even after acknowledgement.
  // Never use an arbitrary notice body to infer an assignment outcome.
  const covered = `(d.stage IN ('merged','closed','superseded')
    OR EXISTS (SELECT 1 FROM controls c WHERE c.name='rejected:'||d.root AND c.value='yes')
    OR EXISTS (SELECT 1 FROM inbox_alerts i WHERE i.item=d.root
      AND (i.current=1 OR i.notice>n.id)))`;
  // holdConflict joins scoped paths with ", ". Keep the URL comparison
  // literal and reject other prose between the prefix and the PR link.
  const conflict = "Merge conflict with main in ";
  const link = "instr(n.detail,' https://github.com/')";
  const files = `substr(n.detail,${conflict.length + 1},${link}-${conflict.length + 1})`;
  const links = [personal, active].map((repo) =>
    url(repo, " https://github.com/"),
  );
  return `CREATE VIEW pending_notices AS
    SELECT n.id,coalesce(a.item,n.job) job,CASE WHEN d.job IS NULL OR n.detail NOT IN (${url(personal)},${url(active)}) THEN n.detail ELSE ${url(active)} END AS detail,
           n.time,n.seen,n.notified
    FROM notices n
    LEFT JOIN inbox_alerts a ON a.notice=n.id
    LEFT JOIN superseded_predecessors p ON p.job=n.job
    LEFT JOIN external_merges m ON m.job=p.successor
    LEFT JOIN deliveries d ON d.job=coalesce(p.successor,n.job)
      AND (p.job IS NULL OR (d.stage='superseded' AND d.pr=m.pr AND d.head=m.recorded_head))
      AND (n.detail IN (${approvals.join(",")})
        OR (d.stage='superseded' AND (n.detail IN (
          'PR identity or reviewed head changed. Inspect PR #'||d.pr,
          'PR #'||d.pr||' reopened for manual review',
          'PR #'||d.pr||' closed without merge',
          ${obsolete.join(",")})
          OR (n.detail GLOB '${conflict}?*' AND ${link}>${conflict.length + 1}
            AND substr(n.detail,${link}) IN (${links.join(",")})
            AND replace(${files},', ','/') NOT GLOB '*[^a-zA-Z0-9_./@+-]*'))))
    WHERE n.seen=0 AND coalesce(a.current,1)=1
      AND (d.job IS NULL OR NOT ${covered})
      AND NOT EXISTS (
        SELECT 1 FROM jobs j
        JOIN jobs b ON b.id=coalesce(json_extract(j.task,'$.subject'),json_extract(j.task,'$.parent'))
          AND b.project=j.project AND json_extract(b.task,'$.kind')='build'
        JOIN deliveries d ON d.job=b.id AND d.project=b.project
        WHERE j.id=n.job AND j.status='held'
          AND json_extract(j.task,'$.kind') IN ('audit','review')
          AND (
            ((n.detail=j.reason OR n.detail='Interrupted job held') AND ${covered})
            OR EXISTS (SELECT 1 FROM notices newer WHERE newer.job=n.job
              AND newer.time=n.time AND newer.detail=n.detail AND newer.id>n.id)
          )
      )`;
}

export class Queue {
  db: DatabaseSync;
  private readonly impactOverride: boolean | undefined;
  readonly readOnly: boolean;
  constructor(
    path: string,
    impactScheduling?: boolean,
    { readOnly = false } = {},
  ) {
    this.impactOverride = impactScheduling;
    this.readOnly = readOnly;
    this.db = readOnly
      ? new DatabaseSync(path, { readOnly: true })
      : new DatabaseSync(admitWriter(path));
    // Existing events retain their original links after a transfer. Only
    // recognize the personal URL and the currently registered destination.
    this.db.function("manual_handoff", (detail, project, pr) => {
      if (typeof project !== "string" || typeof pr !== "number") return 0;
      const current = registrations[project]?.repository;
      const prefix = handoffPrefix;
      return Number(
        detail === prefix + "richard-berg/" + project + "/pull/" + pr ||
          (current !== undefined &&
            detail === prefix + current + "/pull/" + pr),
      );
    });
    if (readOnly) return;
    this.db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL;
 CREATE TABLE IF NOT EXISTS meter_status(lane TEXT PRIMARY KEY, verified INTEGER, checked INTEGER NOT NULL, problem TEXT);
 CREATE TABLE IF NOT EXISTS pull_status(job TEXT PRIMARY KEY, checked INTEGER NOT NULL, state TEXT NOT NULL, verified INTEGER);
 CREATE TABLE IF NOT EXISTS external_merges(job TEXT PRIMARY KEY, repository TEXT NOT NULL, target TEXT NOT NULL, pr INTEGER NOT NULL, recorded_head TEXT NOT NULL, merged_head TEXT NOT NULL, merge_commit TEXT NOT NULL, merged_at INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS superseded_predecessors(job TEXT PRIMARY KEY, successor TEXT NOT NULL REFERENCES external_merges(job));
 CREATE TABLE IF NOT EXISTS workers(lane TEXT PRIMARY KEY,owner TEXT NOT NULL UNIQUE,reading TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS native_routes(lane TEXT PRIMARY KEY REFERENCES workers(lane), enabled INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS profile_homes(lane TEXT PRIMARY KEY, home TEXT NOT NULL UNIQUE);
 CREATE TABLE IF NOT EXISTS usage_floors(lane TEXT NOT NULL, minutes INTEGER NOT NULL, reset INTEGER NOT NULL, expires INTEGER NOT NULL, used REAL NOT NULL, PRIMARY KEY(lane,minutes));
 CREATE TABLE IF NOT EXISTS usage_turns(job TEXT NOT NULL,lane TEXT NOT NULL,minutes INTEGER NOT NULL,reset INTEGER NOT NULL,expires INTEGER NOT NULL,observed REAL NOT NULL,estimate REAL NOT NULL,released INTEGER NOT NULL DEFAULT 0);
 CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY,project TEXT NOT NULL,task TEXT NOT NULL,priority INTEGER NOT NULL,status TEXT NOT NULL, lane TEXT,started INTEGER,ended INTEGER,reason TEXT,tokens INTEGER,weekly REAL,short REAL);
 DROP INDEX IF EXISTS one_worker;
 CREATE INDEX IF NOT EXISTS running_profile ON jobs(lane) WHERE status='running';
 DROP INDEX IF EXISTS one_writer;
 CREATE TABLE IF NOT EXISTS pulses(id TEXT PRIMARY KEY,at INTEGER,phase TEXT,pid INTEGER);
 CREATE TABLE IF NOT EXISTS proposals(id TEXT PRIMARY KEY,project TEXT,base TEXT,plan TEXT,state TEXT,created INTEGER);
 CREATE TABLE IF NOT EXISTS paused_projects(project TEXT PRIMARY KEY);
 CREATE TABLE IF NOT EXISTS issue_impact(project TEXT NOT NULL,issue INTEGER NOT NULL,downstream INTEGER NOT NULL,PRIMARY KEY(project,issue));
 CREATE TABLE IF NOT EXISTS refresh_budget(root TEXT PRIMARY KEY,started INTEGER NOT NULL,tries INTEGER NOT NULL,turns INTEGER NOT NULL,due INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS refresh_conflicts(job TEXT PRIMARY KEY,root TEXT NOT NULL,base TEXT NOT NULL,files TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS integrations(job TEXT PRIMARY KEY,previous TEXT,digest TEXT,mode TEXT);
 CREATE TABLE IF NOT EXISTS panel_results(job TEXT PRIMARY KEY,subject TEXT,role TEXT,decision TEXT,report TEXT);
 CREATE TABLE IF NOT EXISTS history(job TEXT,phase TEXT,at INTEGER);
 CREATE TABLE IF NOT EXISTS controls(name TEXT PRIMARY KEY,value TEXT);
 CREATE INDEX IF NOT EXISTS job_history ON history(job,phase,at);
 CREATE INDEX IF NOT EXISTS job_status ON jobs(status,priority);
 CREATE INDEX IF NOT EXISTS project_turn ON jobs(project,priority,started);
 CREATE TABLE IF NOT EXISTS revisions(root TEXT,job TEXT,head TEXT,base TEXT,tree TEXT,pr INTEGER,created INTEGER,PRIMARY KEY(root,head));
 CREATE INDEX IF NOT EXISTS revision_job ON revisions(job);
 CREATE TABLE IF NOT EXISTS discussion(root TEXT,head TEXT,kind TEXT,id INTEGER,actor INTEGER,hash TEXT,body TEXT,outcome TEXT,PRIMARY KEY(root,kind,id));
 CREATE TABLE IF NOT EXISTS feedback_versions(version INTEGER PRIMARY KEY,root TEXT NOT NULL,item TEXT NOT NULL,head TEXT NOT NULL,observed INTEGER NOT NULL,evidence TEXT NOT NULL);
 CREATE INDEX IF NOT EXISTS feedback_item ON feedback_versions(root,item,version);
 CREATE TABLE IF NOT EXISTS feedback_clearances(version INTEGER NOT NULL,source TEXT NOT NULL,actor INTEGER NOT NULL,at INTEGER NOT NULL,head TEXT NOT NULL,PRIMARY KEY(version,source));
 CREATE TABLE IF NOT EXISTS feedback_requests(root TEXT NOT NULL,review INTEGER NOT NULL,head TEXT NOT NULL,phase TEXT NOT NULL,reason TEXT,writer TEXT,corrected TEXT,PRIMARY KEY(root,review));
 CREATE TABLE IF NOT EXISTS deliveries(root TEXT PRIMARY KEY,project TEXT NOT NULL,job TEXT UNIQUE NOT NULL,stage TEXT NOT NULL,attempt INTEGER DEFAULT 0,branch TEXT UNIQUE NOT NULL,pr INTEGER,head TEXT,tree TEXT,digest TEXT,feedback TEXT,updated INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS notices(id INTEGER PRIMARY KEY,job TEXT,detail TEXT,time INTEGER,seen INTEGER DEFAULT 0,notified INTEGER DEFAULT 0);
 CREATE INDEX IF NOT EXISTS notice_source_time ON notices(job,time);
 CREATE TABLE IF NOT EXISTS inbox_alerts(notice INTEGER PRIMARY KEY,item TEXT NOT NULL,signature TEXT NOT NULL,current INTEGER NOT NULL DEFAULT 1,retry INTEGER NOT NULL DEFAULT 0);
 CREATE UNIQUE INDEX IF NOT EXISTS current_alert ON inbox_alerts(item) WHERE current=1;
 CREATE TABLE IF NOT EXISTS events(time INTEGER,job TEXT,detail TEXT);
`);
    // Serialize schema inspection and replacement with admission. Preserve
    // the original payload bytes, including unconfirmed remote writes.
    this.tx(() => {
      const legacy = this.db
        .prepare(
          "SELECT 1 FROM pragma_table_info('merge_entries') WHERE name='project' AND pk=1",
        )
        .get();
      if (legacy)
        this.db.exec(
          "ALTER TABLE merge_entries RENAME TO merge_entries_legacy",
        );
      this.db.exec(`CREATE TABLE IF NOT EXISTS merge_entries(
        project TEXT NOT NULL, job TEXT PRIMARY KEY NOT NULL, payload TEXT NOT NULL)`);
      if (legacy)
        this.db.exec(`INSERT INTO merge_entries(project,job,payload)
          SELECT project,job,payload FROM merge_entries_legacy;
          DROP TABLE merge_entries_legacy`);
      this.db
        .exec(`CREATE UNIQUE INDEX IF NOT EXISTS merge_entry_pr ON merge_entries(
        project,json_extract(payload,'$.pr'))`);
    });
    installOutcomes(this.db, selectedRelease());
    const sql = pendingView(this.db);
    if (
      this.db
        .prepare(
          "SELECT sql FROM sqlite_schema WHERE type='view' AND name='pending_notices'",
        )
        .get()?.sql !== sql
    )
      this.tx(() =>
        this.db.exec("DROP VIEW IF EXISTS pending_notices; " + sql),
      );
  }
  // The long-lived dashboard and short-lived intake and dispatch processes
  // share one rollout decision. A comparison fixture can pin either policy.
  get impactScheduling() {
    return (
      this.impactOverride ??
      !!this.db
        .prepare(
          "SELECT 1 FROM controls WHERE name='impact-scheduling' AND value='on'",
        )
        .get()
    );
  }
  setImpactScheduling(enabled: boolean) {
    this.tx(() => {
      const mode = enabled ? "on" : "off";
      this.db
        .prepare(
          "INSERT OR REPLACE INTO controls VALUES('impact-scheduling',?)",
        )
        .run(mode);
      this.event("impact-scheduling", mode);
    });
  }
  // Optional feature tables may not exist yet on a fresh installation.
  hasTable(name: string) {
    return !!this.db
      .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?")
      .get(name);
  }
  record(job: string, phase: string) {
    this.db
      .prepare("INSERT INTO history VALUES(?,?,?)")
      .run(job, phase, Date.now());
  }
  paused(project: string) {
    return (
      observer(project) ||
      !!this.db
        .prepare("SELECT 1 FROM paused_projects WHERE project=?")
        .get(project)
    );
  }
  // Check inside the same write transaction that reserves the assignment.
  // Frozen work releases its place only once the worker has stopped.
  boardWait(t: Task, reservations?: ReturnType<typeof intakeReservations>) {
    const rows = this.db
      .prepare(
        `SELECT task,status FROM jobs j WHERE project=? AND (
          status IN ('running','verifying') OR (
            status IN ('queued','review','waiting') AND json_extract(task,'$.work')='issue'
            AND NOT EXISTS (SELECT 1 FROM deliveries d JOIN controls c ON c.name='freeze:'||d.root
              WHERE d.job IN (j.id,json_extract(j.task,'$.parent'),json_extract(j.task,'$.subject')))
          ))`,
      )
      .all(t.project)
      .map((row) => ({
        status: row.status,
        peer: JSON.parse(String(row.task)) as Task,
      }));
    const blockedParents = new Set<string>();
    if (reservations?.blockedReviews.size) {
      for (const { status, peer } of rows)
        if (
          status === "review" &&
          peer.kind === "build" &&
          peer.work === "issue" &&
          peer.issue !== undefined &&
          reservations.blockedReviews.has(peer.issue)
        )
          blockedParents.add(peer.id);
    }
    const peers = rows.flatMap(({ status, peer }) => {
      if (status === "review" && blockedParents.has(peer.id)) return [];
      if (status === "queued" && peer.work === "issue") {
        if (
          peer.kind === "build" &&
          peer.issue !== undefined &&
          reservations &&
          !reservations.eligible.has(peer.issue)
        )
          return [];
        const parent = peer.subject ?? peer.parent;
        if (
          (peer.kind === "review" || peer.specialist) &&
          parent &&
          blockedParents.has(parent)
        )
          return [];
      }
      return [peer];
    });
    return projectWait(t, peers);
  }
  release(t: Task, lane: Lane, now = Date.now()) {
    this.tx(() => {
      const r = this.db
        .prepare(
          "UPDATE jobs SET status='verifying' WHERE id=? AND status='running' AND lane=?",
        )
        .run(t.id, lane);
      if (!r.changes) throw Error("Lost verification ownership");
      this.endTurn(t.id, lane, now);
      this.record(t.id, "verifying");
    });
  }
  event(job: string, detail: string) {
    this.db
      .prepare("INSERT INTO events VALUES(?,?,?)")
      .run(Date.now(), job, detail);
  }
  add(task: Task, retryOf?: string, successor?: Successor): void {
    if (!this.db.isTransaction)
      return this.tx(() => this.add(task, retryOf, successor));
    checkTask(task);
    if (observer(task.project)) throw Error("Project is observation only");
    if (task.project === pilotProject) checkPilot(this, task, retryOf);
    const prior = this.db
      .prepare("SELECT task FROM jobs WHERE id=?")
      .get(task.id);
    if (prior && prior.task !== JSON.stringify(task))
      throw Error("Task ID already used");
    if (prior) return;
    this.db
      .prepare(
        "INSERT INTO jobs(id,project,task,priority,status) VALUES(?,?,?,?,'queued')",
      )
      .run(task.id, task.project, JSON.stringify(task), task.priority);
    admitOutcome(
      this.db,
      task,
      successor ??
        (retryOf ? { previous: retryOf, reason: "retry" } : undefined),
    );
    this.event(task.id, "queued");
    this.record(task.id, "queued");
  }
  enroll(lane: Lane, m: Meter) {
    if (!validReading(m, lane, m.at))
      throw Error("Lane does not match live windows");
    this.db
      .prepare("INSERT INTO workers VALUES(?,?,?)")
      .run(lane, m.owner, JSON.stringify(m.windows));
    this.refresh(lane, m);
    this.event(lane, "enrolled");
  }
  checkIdentity(lane: Lane, m: Meter) {
    const other = this.db
      .prepare("SELECT lane FROM workers WHERE owner=? AND lane<>?")
      .get(m.owner, lane);
    if (other)
      throw Error("This identity is already assigned to " + other.lane);
    if (
      this.db
        .prepare("SELECT 1 FROM workers WHERE lane=? AND owner<>?")
        .get(lane, m.owner)
    )
      throw Error(
        lane +
          " is bound to a different identity. Choose its original login and workspace.",
      );
  }
  home(lane: Lane): Lane {
    const row = this.db
      .prepare("SELECT home FROM profile_homes WHERE lane=?")
      .get(lane);
    if (!row) return lane;
    const home = lanes.find((l) => l === row.home);
    if (!home) throw Error("Unknown Codex profile home");
    return home;
  }
  // Map labels only during first enrollment. Never move credentials, reassign
  // an existing native profile or change the binding of a disabled profile.
  connect(
    lane: Lane,
    m: Meter,
    now = Date.now(),
    source: Lane = lane,
    metersOnly = false,
  ) {
    if (!validReading(m, lane, now)) throw Error("Invalid native reading");
    this.tx(() => {
      this.checkIdentity(lane, m);
      if (source !== lane) {
        if (
          !lanes.includes(source) ||
          this.db
            .prepare("SELECT 1 FROM native_routes WHERE lane IN (?,?)")
            .get(lane, source)
        )
          throw Error("An enrolled profile cannot be remapped");
        const original = this.home(lane),
          selected = this.home(source);
        this.db
          .prepare("DELETE FROM profile_homes WHERE lane IN (?,?)")
          .run(lane, source);
        this.db
          .prepare("INSERT INTO profile_homes VALUES(?,?),(?,?)")
          .run(lane, selected, source, original);
      }
      if (this.db.prepare("SELECT 1 FROM workers WHERE lane=?").get(lane))
        this.refresh(lane, m);
      else this.enroll(lane, m);
      // Keep meter-only bindings disabled even for older dispatchers.
      if (metersOnly && this.routes()?.includes(lane))
        throw Error("Existing dispatch route requires separate administration");
      this.db
        .prepare(
          "INSERT INTO native_routes VALUES(?,?) ON CONFLICT(lane) DO UPDATE SET enabled=excluded.enabled",
        )
        .run(lane, metersOnly ? 0 : 1);
      if (metersOnly)
        this.db
          .prepare("INSERT OR REPLACE INTO controls VALUES(?, 'yes')")
          .run("meter-only:" + lane);
      else
        this.db
          .prepare("DELETE FROM controls WHERE name=?")
          .run("meter-only:" + lane);
      this.event(
        lane,
        metersOnly ? "native meter connected" : "native profile connected",
      );
    });
  }
  // Once native routing is configured, an empty set means stay idle. Never
  // silently fall back to a desktop login when all routes are disabled.
  routes(): Lane[] | undefined {
    const rows = this.db
      .prepare("SELECT lane,enabled FROM native_routes")
      .all();
    return rows.length
      ? lanes.filter((l) => rows.some((r) => r.lane === l && r.enabled === 1))
      : undefined;
  }
  meterOnly(lane: Lane) {
    return !!this.db
      .prepare("SELECT 1 FROM controls WHERE name=? AND value='yes'")
      .get("meter-only:" + lane);
  }
  disable(lane: Lane) {
    this.tx(() => {
      if (
        !this.db
          .prepare("UPDATE native_routes SET enabled=0 WHERE lane=?")
          .run(lane).changes
      )
        throw Error("No such native profile");
      this.db
        .prepare("DELETE FROM controls WHERE name=?")
        .run("meter-only:" + lane);
      this.event(lane, "native profile disabled");
    });
  }
  refresh(lane: Lane, m: Meter): boolean {
    // Claims, enrollment and background polls may overlap. A slower probe
    // cannot roll a newer reading back or clear a more recent failure.
    const save = () => {
      this.checkIdentity(lane, m);
      if (!validReading(m, lane, m.at)) throw Error("Invalid meter");
      const newer = this.db
        .prepare("SELECT 1 FROM meter_status WHERE lane=? AND checked>?")
        .get(lane, m.at);
      if (newer) return false;
      if (
        !this.db
          .prepare("UPDATE workers SET reading=? WHERE lane=? AND owner=?")
          .run(JSON.stringify(m.windows), lane, m.owner).changes
      )
        throw Error("Worker not enrolled or workspace changed");
      this.db
        .prepare(
          `INSERT INTO meter_status VALUES(?,?,?,?) ON CONFLICT(lane) DO UPDATE SET
       verified=excluded.verified, checked=excluded.checked,
       problem=excluded.problem`,
        )
        .run(lane, m.at, m.at, m.limited ? "exhausted" : null);
      return true;
    };
    return this.db.isTransaction ? save() : this.tx(save);
  }
  meterFailure(lane: Lane, at: number, problem: string) {
    this.tx(() => {
      const old = this.db
        .prepare("SELECT problem,checked FROM meter_status WHERE lane=?")
        .get(lane);
      if (old && Number(old.checked) > at) return;
      this.db
        .prepare(
          "INSERT INTO meter_status VALUES(?,NULL,?,?) ON CONFLICT(lane) DO UPDATE SET checked=excluded.checked,problem=excluded.problem",
        )
        .run(lane, at, problem);
      if (old?.problem !== problem)
        this.event(
          lane,
          "Unavailable (" +
            problem +
            "). Check native login, workspace and usage windows.",
        );
    });
  }
  tx<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
  claim(lane: Lane, m: Meter, now = Date.now()) {
    return this.route([{ lane, m }], now)?.task;
  }
  // A provider meter can lag behind a just-completed turn. Keep its estimated
  // consumption across process restarts, without adding it to billed usage.
  budget(lane: Lane, m: Meter, now: number): Meter {
    // Carry any pre-upgrade aggregate until its original expiry. New
    // turns record the raw reading at claim time, never a cumulative floor.
    const rows = this.db
      .prepare(
        `SELECT minutes,used FROM usage_floors
       WHERE lane=? AND expires>? AND reset*1000>?`,
      )
      .all(lane, now, now);
    const turns = this.db
      .prepare(
        `SELECT minutes,observed,estimate FROM usage_turns
       WHERE lane=? AND (released=0 OR expires>?) AND reset*1000>? ORDER BY rowid`,
      )
      .all(lane, now, now);
    return {
      ...m,
      windows: m.windows.map((w) => {
        let floor = Number(
          rows.find((r) => r.minutes === w.windowDurationMins)?.used ?? 0,
        );
        for (const turn of turns)
          if (turn.minutes === w.windowDurationMins)
            floor =
              Math.max(floor, Number(turn.observed)) + Number(turn.estimate);
        return { ...w, usedPercent: Math.max(w.usedPercent, floor) };
      }),
    };
  }
  private endTurn(job: string, lane: Lane, now: number) {
    // A later offline verification cannot renew a released model turn.
    this.db
      .prepare(
        "UPDATE usage_turns SET expires=?,released=1 WHERE job=? AND lane=? AND released=0",
      )
      .run(now + 600000, job, lane);
  }
  // Both deltas must be observed on the same turn with no intervening
  // reset. finish() writes NULL for missing or reset-crossing readings.
  placement(lane: Lane, m: Meter, now: number) {
    const budget = this.budget(lane, m, now);
    let ratio = initialRatio;
    if (lane.startsWith("standard")) {
      const pair = this.db
        .prepare(
          `SELECT SUM(weekly) weekly,SUM(short) short FROM jobs
        WHERE lane=? AND ended BETWEEN ? AND ? AND weekly BETWEEN 0 AND 100 AND short BETWEEN 0 AND 100`,
        )
        .get(lane, now - 7 * 86400000, now)!;
      ratio = usageRatio(Number(pair.weekly), Number(pair.short));
    }
    return { lane, m, budget, ratio, ...placement(budget, now, ratio) };
  }
  private reserveTurn(
    job: string,
    lane: Lane,
    reading: Meter,
    now: number,
    weekly: number,
    short: number,
  ) {
    this.db
      .prepare("DELETE FROM controls WHERE name=?")
      .run("shared-meter:" + job);
    // One account reading cannot attribute a delta to overlapping model
    // turns. Mark both sides in the same transaction as the claim, even
    // if one finishes first or releases its profile before verification.
    if (
      this.db
        .prepare("SELECT 1 FROM jobs WHERE lane=? AND status='running'")
        .get(lane)
    ) {
      this.db
        .prepare(
          "INSERT OR IGNORE INTO controls SELECT 'shared-meter:'||id,'1' FROM jobs WHERE lane=? AND status='running'",
        )
        .run(lane);
      this.db
        .prepare("INSERT OR IGNORE INTO controls VALUES(?, '1')")
        .run("shared-meter:" + job);
    }
    this.db
      .prepare(
        "DELETE FROM usage_turns WHERE lane=? AND ((released=1 AND expires<=?) OR reset*1000<=?)",
      )
      .run(lane, now, now);
    const save = this.db.prepare(
      "INSERT INTO usage_turns(job,lane,minutes,reset,expires,observed,estimate) VALUES(?,?,?,?,?,?,?)",
    );
    for (const w of reading.windows)
      save.run(
        job,
        lane,
        w.windowDurationMins,
        w.resetsAt,
        now + 600000,
        w.usedPercent,
        w.windowDurationMins === 300 ? short : weekly,
      );
  }
  // Only called before any model result was accepted or exported. Keep the
  // job identity, priority, pin, parent review and repair authorization intact.
  retryExhausted(
    t: Task,
    lane: Lane,
    after: Meter,
    now: number,
    archive: () => string,
  ) {
    if (
      this.maintenanceHold(t) ||
      budgetStatus(after, lane, now) !== "exhausted"
    )
      return false;
    return this.tx(() => {
      if (!this.refresh(lane, after)) return false;
      const changed = this.db
        .prepare(
          "UPDATE jobs SET status='queued',lane=NULL,started=NULL,reason=NULL WHERE id=? AND lane=? AND status='running' AND task=?",
        )
        .run(t.id, lane, JSON.stringify(t));
      if (!changed.changes) throw Error("Lost job ownership");
      this.endTurn(t.id, lane, now);
      this.db.prepare("DELETE FROM pulses WHERE id=?").run(t.id);
      this.record(t.id, "queued");
      this.event(
        t.id,
        lane +
          " exhausted. Requeued after archiving interruption in " +
          archive(),
      );
      return true;
    });
  }
  maintenanceHold(t: Task) {
    return productHold(this, t) ?? this.sourceHold(t);
  }
  sourceHold(t: Task) {
    if (t.finding) {
      const row = this.db
        .prepare(
          "SELECT plan FROM proposals WHERE project=? AND id=? AND state='assigned'",
        )
        .get(t.project, t.finding);
      if (
        !row ||
        (!t.specialist && JSON.parse(String(row.plan)).issue !== t.issue)
      )
        return "Missing confirmed issue";
    }
    // Old scope reviews and hashed retry IDs may lack the original work type.
    if (!t.work && !t.manual && !t.boardDigest && !t.proposal) {
      const job =
        t.planning && t.id.startsWith("scope-")
          ? this.db
              .prepare(
                "SELECT json_extract(value,'$.job') job FROM controls WHERE name=?",
              )
              .get(t.id)?.job
          : (t.subject ?? t.parent ?? t.id);
      if (typeof job === "string") {
        const root = this.db
          .prepare("SELECT root FROM deliveries WHERE job=?")
          .get(job)?.root;
        return maintenanceBlock(t, String(root ?? job));
      }
    }
    return maintenanceBlock(t);
  }
  holdMaintenance(now: number) {
    // Policy changes must not discard evidence or take ownership from a worker,
    // replay or potentially ambiguous remote write. Leave terminal history alone.
    this.tx(() => {
      const jobs = this.db
        .prepare(
          `SELECT j.id,j.task FROM jobs j WHERE status IN ('queued','waiting','review')
        AND NOT EXISTS (SELECT 1 FROM deliveries d WHERE d.job=j.id AND
          d.stage IN ('publishing','merging','replaying','merged','closed','local','superseded'))`,
        )
        .all();
      for (const row of jobs) {
        const t: Task = JSON.parse(String(row.task));
        const reason = this.maintenanceHold(t);
        if (!reason || t.id !== row.id) continue;
        this.db
          .prepare(
            "UPDATE jobs SET status='held',ended=coalesce(ended,?),reason=? WHERE id=?",
          )
          .run(now, reason, t.id);
        this.record(t.id, "held");
        this.event(t.id, reason);
      }
      const pending = this.db
        .prepare(
          `SELECT d.root, d.job, j.task FROM deliveries d JOIN jobs j ON j.id=d.job
        WHERE d.stage IN ('repair','repairing','scope','review','draft','publish','ci','sync','refresh','image-wait','redraft-review','redraft-repair')
        AND j.status NOT IN ('running','verifying')`,
        )
        .all();
      for (const row of pending) {
        const t: Task = JSON.parse(String(row.task));
        const reason =
          productHold(this, t, String(row.root)) ??
          maintenanceBlock(t, String(row.root));
        if (!reason || t.id !== row.job) continue;
        this.db
          .prepare("UPDATE deliveries SET stage='held',updated=? WHERE job=?")
          .run(now, t.id);
        this.db
          .prepare("INSERT OR REPLACE INTO controls VALUES(?,?)")
          .run("maintenance-hold:" + t.id, reason);
        this.event(t.id, "Delivery held. " + reason);
      }
    });
  }
  recover(now: number) {
    this.tx(() => this.holdInterrupted(now));
    this.holdMaintenance(now);
  }
  private holdInterrupted(now: number) {
    const stale = this.db
      .prepare(
        "UPDATE jobs SET status='held',ended=?,reason='Interrupted. Inspect checkout before requeue.' WHERE status IN ('running','verifying') AND started<? AND NOT EXISTS (SELECT 1 FROM pulses WHERE pulses.id=jobs.id AND at>?) RETURNING task,lane,started",
      )
      .all(now, now - 90 * 60000, now - 90000);
    for (const row of stale) {
      const task: Task = JSON.parse(String(row.task));
      if (row.lane) this.endTurn(task.id, row.lane as Lane, now);
      if (typeof row.started === "number")
        observeExpiry(this.db, task.id, "heartbeat", row.started);
      if (task.kind === "review" && task.parent)
        this.db
          .prepare(
            "UPDATE jobs SET status='held',reason='Review interrupted' WHERE id=? AND status='review'",
          )
          .run(task.parent);
      this.event(task.id, "Interrupted job held");
      this.notice(task.id, "Interrupted job held");
      if (task.specialist && task.subject) {
        this.db
          .prepare(
            "UPDATE jobs SET status='held',reason='Specialist interrupted' WHERE (id IN (?,?) OR json_extract(task,'$.subject')=?) AND status IN ('review','queued')",
          )
          .run(task.subject, task.subject + "-review", task.subject);
        this.db
          .prepare(
            "UPDATE deliveries SET stage='held' WHERE job=? AND stage='review'",
          )
          .run(task.subject);
      }
    }
  }
  route(
    readings: { lane: Lane; m: Meter }[],
    now = Date.now(),
    onlyJob?: string | ReadonlySet<string>,
    readyBuilds?: ReadonlySet<string>,
  ) {
    return this.tx(() => {
      const enabled = this.routes();
      // Recompute inside the claim transaction. Another process might
      // have reserved a turn since the profiles were probed.
      const candidates = readings
        .filter(({ lane, m }) => {
          if (!enabled?.includes(lane)) return false;
          return validReading(m, lane, now) && this.refresh(lane, m);
        })
        .map(({ lane, m }) => this.placement(lane, m, now))
        .sort((a, b) => b.score - a.score);
      this.holdInterrupted(now);
      const options = this.choices(
        candidates,
        now,
        false,
        this.impactScheduling,
        onlyJob,
        readyBuilds,
      );
      for (const option of options) {
        if (!("claim" in option)) continue;
        const t = option.task,
          { lane, m, weekly, short } = option.claim;
        this.reserveTurn(t.id, lane, m, now, weekly, short);
        this.db
          .prepare(
            "UPDATE jobs SET status='running',lane=?,started=? WHERE id=?",
          )
          .run(lane, now, t.id);
        // Resume the iterator only after reserving the first choice.
        try {
          for (const remaining of options) {
            if ("claim" in remaining)
              capacityWait(this.db, remaining.task.id, false);
          }
        } catch {
          // An optional observation of a lower-ranked job cannot replace or
          // prevent a valid reservation. Its wait can be checked next cycle.
        }
        this.event(
          t.id,
          "claimed " + lane + (option.reason ? " · " + option.reason : ""),
        );
        this.record(t.id, "running");
        return { task: t, lane, before: m };
      }
    });
  }

  // Use cached readings and known image waits for display only. Dispatch
  // still probes profiles and images before reserving a turn in SQLite.
  preview(now: number, impact = this.impactScheduling) {
    const candidates = this.db
      .prepare(
        `SELECT w.lane,w.reading,w.owner,m.verified FROM workers w
    JOIN meter_status m ON m.lane=w.lane JOIN native_routes r ON r.lane=w.lane
    WHERE r.enabled=1 AND m.problem IS NULL AND m.verified IS NOT NULL`,
      )
      .all()
      .flatMap((row) => {
        const lane = row.lane as Lane,
          m: Meter = {
            owner: String(row.owner),
            at: Number(row.verified),
            windows: JSON.parse(String(row.reading)),
          };
        return validReading(m, lane, now) ? [this.placement(lane, m, now)] : [];
      });
    const rows = Array.from(this.choices(candidates, now, true, impact));
    const positions = new Map(
      rows
        .filter((r) => !r.wait && !r.restriction)
        .sort((a, b) => a.order - b.order)
        .map((r, i) => [r.task.id, i + 1]),
    );
    return rows
      .map(({ task, wait, reason, restriction }) => ({
        task,
        wait,
        reason,
        restriction,
        proposed: positions.get(task.id) ?? null,
      }))
      .sort((a, b) => Number(!!a.wait) - Number(!!b.wait));
  }
  private *choices(
    candidates: ReturnType<Queue["placement"]>[],
    now: number,
    preview: boolean,
    impact: boolean,
    onlyJob?: string | ReadonlySet<string>,
    readyBuilds?: ReadonlySet<string>,
  ) {
    const busy = this.db
      .prepare("SELECT * FROM jobs WHERE status IN ('running','verifying')")
      .all();
    const replaying = new Set(
      this.db
        .prepare("SELECT project FROM deliveries WHERE stage='replaying'")
        .all()
        .map((row) => row.project),
    );
    const full = () => busy.length + replaying.size >= jobLimit;
    const load = (lane: Lane) =>
      busy.filter((b) => b.status === "running" && b.lane === lane).length;
    // Spread equal fits first. A busy account remains available to other jobs.
    candidates.sort((a, b) => load(a.lane) - load(b.lane));
    const running = busy.map((b) => JSON.parse(String(b.task)) as Task);
    // Keep the cached graph only for the legacy order. Otherwise stale
    // impact could still win a tie after the fresh graph dropped its boost.
    const queued = this.db
      .prepare(
        `SELECT j.task,j.priority,j.rowid AS arrival,coalesce(x.downstream,0) AS downstream,
            CASE WHEN coalesce(json_extract(j.task,'$.work'),json_extract(parent.task,'$.work')) IN ('maintenance','initiative')
                 THEN max(j.priority,6) ELSE j.priority END AS band
         FROM jobs j LEFT JOIN jobs parent ON parent.id=json_extract(j.task,'$.subject')
         LEFT JOIN issue_impact x ON x.project=j.project AND x.issue=coalesce(json_extract(j.task,'$.issue'),json_extract(parent.task,'$.issue'))
         WHERE j.status='queued' ORDER BY band,j.priority,
            CASE WHEN j.priority>0 THEN coalesce((SELECT max(k.started) FROM jobs k WHERE k.project=j.project AND k.priority=j.priority),0) ELSE 0 END,
            j.rowid`,
      )
      .all()
      .map((row) => ({
        band: Number(row.band),
        priority: Number(row.priority),
        arrival: Number(row.arrival),
        downstream: Number(row.downstream),
        task: JSON.parse(String(row.task)) as Task,
      }));
    const context = preview || impact ? rankingScans(this, now) : undefined;
    // The SQL seed also sorts on persisted priority. Rebuild that seed
    // only for the trial when an expired promotion changed a band.
    const trialOrder = () => {
      const adjusted = queued.map((row) => {
        const priority = context?.expiredPriority(row.task);
        return priority === undefined || priority === row.priority
          ? row
          : { ...row, priority, band: priority };
      });
      if (adjusted.every((row, i) => row === queued[i])) return queued;
      const turn = this.db.prepare(
        "SELECT coalesce(max(started),0) AS last FROM jobs WHERE project=? AND priority=?",
      );
      return adjusted
        .map((row) => ({
          ...row,
          last:
            row.priority > 0
              ? Number(turn.get(row.task.project, row.priority)!.last)
              : 0,
        }))
        .sort(
          (a, b) =>
            a.band - b.band ||
            a.priority - b.priority ||
            a.last - b.last ||
            a.arrival - b.arrival,
        );
    };
    const baseline = (legacy: boolean) => {
      const rows = legacy
        ? queued.toSorted(
            (a, b) =>
              a.band - b.band ||
              a.priority - b.priority ||
              b.downstream - a.downstream,
          )
        : trialOrder();
      return capacityOrder(
        this,
        rows.map(({ task }) => task),
        now,
      );
    };
    const ranked = context
      ? rankQueue(this, baseline(false), now, context)
      : [];
    const proposal = new Map(ranked.map((r) => [r.task.id, r]));
    const choices = impact
      ? ranked
      : baseline(true).map(
          (task, order) =>
            proposal.get(task.id) ?? {
              task,
              order,
              reason: "",
              restriction: null,
            },
        );
    // Preserve the cycle's original follow-up order in baseline mode. Read
    // the rollout once, inside this claim, even when the new-work window
    // closes while a different connection changes the setting.
    if (!impact && onlyJob && typeof onlyJob !== "string") {
      const order = new Map([...onlyJob].map((id, i) => [id, i]));
      choices.sort(
        (a, b) =>
          (order.get(a.task.id) ?? order.size) -
          (order.get(b.task.id) ?? order.size),
      );
    }
    let remainingWaits: Set<string> | undefined;
    for (const choice of choices) {
      const t = choice.task;
      if (remainingWaits && !remainingWaits.has(reference(t.id))) continue;
      if (!preview) checkTask(t);
      if (
        typeof onlyJob === "string"
          ? t.id !== onlyJob
          : onlyJob && (t.kind !== "review" || !onlyJob.has(t.id))
      )
        continue;
      if (t.kind === "build" && readyBuilds && !readyBuilds.has(t.id)) continue;
      const blocked = () => {
        const reservation = queuedReservationRestriction(
          this,
          t,
          preview || remainingWaits ? "preview" : now,
        );
        if (reservation) return reservation;
        if (taskBlocked(this, t))
          return "Assignment paused, cancelled or awaiting operator request";
        if (impact && choice.restriction) return choice.restriction;
        // Legacy ordering skips rankQueue on claims. An incident grant
        // must still be current, including for an explicit single job.
        if (!impact && t.kind === "build") {
          const delivery = this.db
            .prepare("SELECT root FROM deliveries WHERE job=?")
            .get(t.id);
          const root = String(delivery?.root ?? t.id);
          if (
            managedRepair(this, t.project, root) &&
            recoveryBlocked(
              Object.create(this, { readOnly: { value: true } }),
              t.project,
              root,
              undefined,
              now,
            )
          )
            return "Waiting for current incident authority";
        }
        const hold = this.maintenanceHold(t);
        if (hold) return hold;
        if (
          (preview || (impact && !readyBuilds)) &&
          t.kind === "build" &&
          this.db
            .prepare("SELECT 1 FROM controls WHERE name=?")
            .get("blocked:" + t.id)
        )
          return "Waiting for validation image";
        if (
          !discoveryAllowed(t.project, t.work) ||
          (autonomy(t.project) === "directed" &&
            ((t.planning && !t.proposal && !isConductorReport(t)) ||
              /^(?:watch|contract|board)-/.test(t.id))) ||
          this.paused(t.project)
        )
          return "Project paused or restricted";
        if (
          this.db
            .prepare(
              "SELECT 1 FROM deliveries d WHERE d.job=? AND ((? AND d.stage!='review') OR EXISTS(SELECT 1 FROM controls WHERE name IN ('freeze:'||d.root,'feedback-stop:'||d.root,'feedback-incomplete:'||d.root)))",
            )
            .get(
              t.subject ?? t.parent ?? t.id,
              Number(!!t.specialist || t.kind === "review"),
            )
        )
          return "Waiting for draft or operator";
        if (directedBuild(t)) {
          const job = t.subject ?? t.parent ?? t.id;
          const root = this.db
            .prepare("SELECT root FROM deliveries WHERE job=?")
            .get(job)?.root;
          if (
            recoveryRestrictions(this.db, t.project, String(root ?? job), job)
              .length
          )
            return "Directed assignment restricted";
        }
        if (replaying.has(t.project)) return "Waiting for integration";
        const wait = projectWait(t, running);
        if (wait) return wait;
        if (
          t.specialist &&
          !this.db
            .prepare("SELECT 1 FROM jobs WHERE id=? AND status='review'")
            .get(t.subject!)
        )
          return "Waiting for review subject";
        if (
          t.kind === "review" &&
          this.db
            .prepare(
              "SELECT 1 FROM jobs WHERE json_extract(task,'$.subject')=? AND status!='complete'",
            )
            .get(t.parent!)
        )
          return "Waiting for specialists";
        if (
          isolatedEngine(t.project) &&
          (t.kind === "build" || t.specialist === "challenge") &&
          running.some(
            (a) =>
              a.project === t.project &&
              (a.kind === "build" || a.specialist === "challenge") &&
              !parallelBoard(a, t),
          )
        )
          return "Private engine busy";
        if (
          t.kind === "build" &&
          running.filter(
            (a, i) =>
              a.kind === "build" &&
              a.project === t.project &&
              busy[i]?.status === "running",
          ).length >= jobLimit
        )
          return "Project build limit";
        if (full()) return "Worker limit";
      };
      const wait = blocked();
      if (!preview && wait)
        capacityWait(
          this.db,
          t.id,
          [
            "Worker limit",
            "Project build limit",
            "Private engine busy",
          ].includes(wait),
        );
      if (wait) {
        if (preview) yield { ...choice, wait };
        continue;
      }
      let best:
        { lane: Lane; m: Meter; weekly: number; short: number } | undefined;
      let bestFit = -1;
      let bestEstimated = -1;
      // Sorted by placement score. Keep that order for equally good fits.
      for (const { lane, m, budget } of candidates) {
        if (!eligible(m, lane, t, now)) continue;

        const history = this.db
          .prepare(
            "SELECT weekly,short FROM jobs WHERE lane=? AND json_extract(task,'$.kind')=? AND project=? AND weekly IS NOT NULL ORDER BY ended DESC LIMIT 30",
          )
          .all(lane, t.kind, t.project);
        const weekly = Math.max(
          t.estimate ?? defaultCost.weekly,
          cost75(
            history.map((a) => Number(a.weekly)),
            t.estimate ?? defaultCost.weekly,
          ),
        );
        const short = Math.max(
          defaultCost.short,
          cost75(
            history.filter((a) => a.short !== null).map((a) => Number(a.short)),
            defaultCost.short,
          ),
        );
        const fit = coverage(m, weekly, short);
        const estimated = coverage(budget, weekly, short);
        // Prefer a full provider window. Within each class, account for
        // concurrent reservations before comparing raw remaining quota.
        if (
          (fit === 1 && bestFit < 1) ||
          ((fit === 1) === (bestFit === 1) &&
            (estimated > bestEstimated ||
              (estimated === bestEstimated && fit > bestFit)))
        ) {
          best = { lane, m, weekly, short };
          bestFit = fit;
          bestEstimated = estimated;
        }
        if (preview || estimated === 1) break;
      }
      if (!preview && !best) capacityWait(this.db, t.id, true);
      if (best) {
        yield { ...choice, wait: null, claim: best };
        if (!preview && !remainingWaits) {
          // route has claimed this turn. Include it in the capacity and
          // project checks for outstanding waits without ranking again.
          busy.push({ status: "running", lane: best.lane });
          running.push(t);
          if (full()) return;
          remainingWaits = new Set(
            this.db
              .prepare("SELECT job FROM outcome_capacity_v1")
              .all()
              .map((r) => String(r.job)),
          );
          if (!remainingWaits.size) return;
        }
      } else if (preview)
        yield {
          ...choice,
          wait: t.lane
            ? "Waiting for " + t.lane
            : "Waiting for profile capacity",
        };
    }
  }
  private requestReview(t: Task) {
    // A completed turn may retain its result after cancellation. Do not
    // reserve a new review for that result, including after reverification.
    if (
      this.db
        .prepare(
          `SELECT 1 FROM controls WHERE name IN (
            'assignment-cancel:'||?,
            'assignment-cancel:'||(SELECT root FROM deliveries WHERE job=?))`,
        )
        .get(t.id, t.id)
    ) {
      const reason = "Assignment cancelled before review";
      const held = this.db
        .prepare(
          `UPDATE jobs SET status='held',reason=?,ended=coalesce(ended,?)
           WHERE (id=? AND status='review') OR
             (status='queued' AND (json_extract(task,'$.subject')=? OR json_extract(task,'$.parent')=?))
           RETURNING id`,
        )
        .all(reason, Date.now(), t.id, t.id, t.id);
      for (const row of held) {
        this.record(String(row.id), "held");
        this.event(String(row.id), reason);
      }
      return false;
    }
    this.add({
      ...t,
      id: t.id + "-review",
      kind: "review",
      priority: 0,
      parent: t.id,
    });
    return true;
  }
  // Explicit recovery for an exported patch held before its first review.
  // Reserve the same project and preserve the original build's usage record.
  async reverify(
    id: string,
    check: (t: Task) => Promise<void>,
    onPass?: (t: Task) => void,
    register?: () => void,
    request?: {
      owns?(): boolean;
      reserved(): void;
      settle(passed: boolean): void;
    },
  ) {
    const t = this.tx(() => {
      register?.();
      const row = this.db
        .prepare(
          "SELECT task FROM jobs WHERE id=? AND status='held' AND NOT EXISTS (SELECT 1 FROM jobs WHERE id=?)",
        )
        .get(id, id + "-review");
      if (!row) throw Error("Expected a held job with no previous review");
      const t: Task = JSON.parse(String(row.task));
      checkTask(t);
      if (t.kind !== "build" || t.id !== id) throw Error("Expected a build");
      if (taskBlocked(this, t)) throw Error("Assignment restricted");
      const hold = this.maintenanceHold(t);
      if (hold) throw Error(hold);
      const busy = this.db
        .prepare(
          "SELECT project FROM jobs WHERE status IN ('running','verifying') UNION ALL SELECT project FROM deliveries WHERE stage='replaying'",
        )
        .all();
      if (
        busy.length >= jobLimit ||
        busy.some((row) => row.project === t.project)
      )
        throw Error("Verification waiting for capacity");
      this.db
        .prepare(
          "UPDATE jobs SET status='verifying',started=?,ended=NULL WHERE id=?",
        )
        .run(Date.now(), id);
      this.record(id, "verifying");
      this.event(id, "Rechecking saved commit");
      request?.reserved();
      return t;
    });
    const pulse = () => {
      if (!this.db.isOpen || (request?.owns && !request.owns())) return;
      this.db
        .prepare(
          "INSERT OR REPLACE INTO pulses SELECT ?,?,?,? WHERE EXISTS (SELECT 1 FROM jobs WHERE id=? AND status='verifying' AND task=?)",
        )
        .run(
          id,
          Date.now(),
          "reverification",
          process.pid,
          id,
          JSON.stringify(t),
        );
    };
    pulse();
    const timer = setInterval(() => {
      try {
        pulse();
      } catch {
        // A busy queue can miss a beat. Completion still requires ownership.
      }
    }, 15000);
    let passed = false;
    try {
      await measureAsync(this.db, t.id, "offline", () => check(t));
      passed = true;
    } finally {
      clearInterval(timer);
      if (request?.owns && !request.owns())
        throw Error("Lost verification supervisor");
      let reason = passed
        ? "Saved commit verified"
        : "Saved commit verification failed";
      const finish = () => {
        if (request?.owns && !request.owns())
          throw Error("Lost verification supervisor");
        request?.settle(passed);
        this.db
          .prepare("DELETE FROM pulses WHERE id=? AND pid=?")
          .run(id, process.pid);
        const result = this.db
          .prepare(
            "UPDATE jobs SET status=?,reason=?,ended=? WHERE id=? AND status='verifying' AND task=?",
          )
          .run(
            passed ? "review" : "held",
            reason,
            Date.now(),
            id,
            JSON.stringify(t),
          );
        if (!result.changes) throw Error("Lost verification reservation");
        if (passed) {
          onPass?.(t);
          if (
            this.db
              .prepare("SELECT 1 FROM jobs WHERE id=? AND status='held'")
              .get(id)
          ) {
            this.record(id, "held");
            this.event(id, "Reverified saved commit. Original hold preserved");
            return;
          }
          if (
            this.db
              .prepare(
                "SELECT 1 FROM deliveries WHERE job=? AND stage='repair'",
              )
              .get(id)
          ) {
            this.db
              .prepare(
                "UPDATE jobs SET status='held',reason='Operator requested updated acceptance criteria' WHERE id=?",
              )
              .run(id);
            this.record(id, "repair");
            this.event(
              id,
              "Saved commit verified. Updated requirements queued for repair",
            );
            return;
          }
          if (!this.requestReview(t)) return;
        }
        this.record(id, passed ? "review" : "held");
        this.event(id, reason);
      };
      try {
        this.tx(finish);
      } catch (error) {
        // Registration and review rolled back together. Release the verifying
        // reservation only if we still own the same unchanged task.
        if (passed) {
          passed = false;
          reason = "Saved commit verified, but review registration failed";
          this.tx(finish);
        }
        throw error;
      }
    }
  }
  recordLocal(t: Task, reason: string) {
    checkTask(t);
    if (t.kind === "review") throw Error("Cannot import review decisions");
    this.tx(() => {
      const next = t.kind === "build" ? "review" : "complete";
      const r = this.db
        .prepare(
          "UPDATE jobs SET status=?,reason=?,ended=? WHERE id=? AND task=? AND status='queued'",
        )
        .run(next, reason, Date.now(), t.id, JSON.stringify(t));
      if (!r.changes) throw Error("Local result does not match a queued job");
      this.event(t.id, "local " + next + " " + reason);
      if (t.kind === "build") this.requestReview(t);
    });
  }
  notice(job: string, detail: string) {
    this.db
      .prepare("INSERT INTO notices(job,detail,time) VALUES(?,?,?)")
      .run(job, detail, Date.now());
    this.event(job, detail);
  }
  finish(
    t: Task,
    lane: Lane,
    status: "complete" | "held" | "review" | "ready",
    reason: string,
    tokens: number,
    before: Meter,
    after?: Meter,
    ended = Date.now(),
    transition?: () => void,
  ) {
    const cost = (mins: number) => {
      if (
        this.db
          .prepare("SELECT 1 FROM controls WHERE name=?")
          .get("shared-meter:" + t.id)
      )
        return null;
      const a = before.windows.find((w) => w.windowDurationMins === mins),
        b = after?.windows.find((w) => w.windowDurationMins === mins);
      return a &&
        b &&
        a.resetsAt === b.resetsAt &&
        before.owner === after?.owner
        ? Math.max(0, b.usedPercent - a.usedPercent)
        : null;
    };
    this.tx(() => {
      const r = this.db
        .prepare(
          "UPDATE jobs SET status=?,reason=?,ended=?,tokens=?,weekly=?,short=? WHERE id=? AND lane=? AND status IN ('running','verifying')",
        )
        .run(status, reason, ended, tokens, cost(10080), cost(300), t.id, lane);
      if (!r.changes) throw Error("Lost job ownership");
      this.endTurn(t.id, lane, ended);
      this.db.prepare("DELETE FROM pulses WHERE id=?").run(t.id);
      this.record(t.id, status);
      this.event(t.id, status + " " + reason);
      transition?.();
      if (
        status === "review" &&
        t.kind === "build" &&
        !this.db
          .prepare("SELECT 1 FROM deliveries WHERE job=? AND stage='repair'")
          .get(t.id)
      )
        this.requestReview(t);
      if (t.kind === "review" && t.parent) {
        this.db
          .prepare(
            "UPDATE jobs SET status=?,reason=? WHERE id=? AND status='review' AND NOT EXISTS(SELECT 1 FROM jobs WHERE id=? AND status='queued')",
          )
          .run(status === "ready" ? "ready" : "held", reason, t.parent, t.id);
      }
    });
  }
  status() {
    return this.db
      .prepare(
        "SELECT id,status,lane,reason,tokens,weekly,short FROM jobs ORDER BY rowid DESC LIMIT 40",
      )
      .all();
  }
}
