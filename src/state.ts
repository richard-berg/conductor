import { DatabaseSync } from "node:sqlite";
import {
  checkTask,
  eligible,
  cost75,
  type Task,
  type Lane,
  type Meter,
} from "./policy.ts";
export class Queue {
  db: DatabaseSync;
  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL;
 CREATE TABLE IF NOT EXISTS workers(lane TEXT PRIMARY KEY,owner TEXT NOT NULL UNIQUE,reading TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY,project TEXT NOT NULL,task TEXT NOT NULL,priority INTEGER NOT NULL,status TEXT NOT NULL, lane TEXT,started INTEGER,ended INTEGER,reason TEXT,tokens INTEGER,weekly REAL,short REAL);
 CREATE UNIQUE INDEX IF NOT EXISTS one_worker ON jobs(lane) WHERE status='running';
 CREATE UNIQUE INDEX IF NOT EXISTS one_writer ON jobs(project) WHERE status='running';
 CREATE TABLE IF NOT EXISTS events(time INTEGER,job TEXT,detail TEXT);`);
  }
  event(job: string, detail: string) {
    this.db
      .prepare("INSERT INTO events VALUES(?,?,?)")
      .run(Date.now(), job, detail);
  }
  add(task: Task) {
    checkTask(task);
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
    this.event(task.id, "queued");
  }
  enroll(lane: Lane, m: Meter) {
    if (
      lane.startsWith("standard") !==
        m.windows.some((w) => w.windowDurationMins === 300) ||
      !m.windows.some((w) => w.windowDurationMins === 10080)
    )
      throw Error("Lane does not match live windows");
    this.db
      .prepare("INSERT INTO workers VALUES(?,?,?)")
      .run(lane, m.owner, JSON.stringify(m.windows));
    this.event(lane, "enrolled");
  }
  refresh(lane: Lane, m: Meter) {
    if (
      !this.db
        .prepare("UPDATE workers SET reading=? WHERE lane=? AND owner=?")
        .run(JSON.stringify(m.windows), lane, m.owner).changes
    )
      throw Error("Worker not enrolled or workspace changed");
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
    return this.tx(() => {
      this.refresh(lane, m);
      const stale = this.db
        .prepare(
          "UPDATE jobs SET status='held',reason='Interrupted. Inspect checkout before requeue.' WHERE status='running' AND started<?",
        )
        .run(now - 90 * 60000);
      if (stale.changes) this.event("recovery", "Stale work held");
      const busy = this.db
        .prepare("SELECT * FROM jobs WHERE status='running'")
        .all();
      if (busy.length >= 4 || busy.some((b) => b.lane === lane)) return;
      const running = busy.map((b) => JSON.parse(String(b.task)) as Task);
      const queued = this.db
        .prepare(
          "SELECT task FROM jobs WHERE status='queued' ORDER BY priority,rowid",
        )
        .all();
      for (const row of queued) {
        const t: Task = JSON.parse(String(row.task));
        checkTask(t);
        if (busy.some((b) => b.project === t.project)) continue;
        if (
          running.filter((a) => a.kind === t.kind).length >=
          (t.kind === "build" ? 3 : 2)
        )
          continue;
        const history = this.db
          .prepare(
            "SELECT weekly,short FROM jobs WHERE lane=? AND json_extract(task,'$.kind')=? AND project=? AND weekly IS NOT NULL ORDER BY ended DESC LIMIT 30",
          )
          .all(lane, t.kind, t.project);
        const weekly = cost75(
          history.map((a) => Number(a.weekly)),
          t.estimate ?? 3,
        );
        const short = cost75(
          history.filter((a) => a.short !== null).map((a) => Number(a.short)),
          15,
        );
        if (!eligible(m, lane, t, now, weekly, short)) continue;
        this.db
          .prepare(
            "UPDATE jobs SET status='running',lane=?,started=? WHERE id=?",
          )
          .run(lane, now, t.id);
        this.event(t.id, "claimed " + lane);
        return t;
      }
    });
  }
  finish(
    t: Task,
    lane: Lane,
    status: "complete" | "held" | "review" | "ready",
    reason: string,
    tokens: number,
    before: Meter,
    after?: Meter,
  ) {
    const cost = (mins: number) => {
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
          "UPDATE jobs SET status=?,reason=?,ended=?,tokens=?,weekly=?,short=? WHERE id=? AND lane=? AND status='running'",
        )
        .run(
          status,
          reason,
          Date.now(),
          tokens,
          cost(10080),
          cost(300),
          t.id,
          lane,
        );
      if (!r.changes) throw Error("Lost job ownership");
      this.event(t.id, status + " " + reason);
      if (status === "review" && t.kind === "build") {
        this.add({
          ...t,
          id: t.id + "-review",
          kind: "review",
          priority: 0,
          parent: t.id,
        });
      }
      if (t.kind === "review" && t.parent) {
        this.db
          .prepare(
            "UPDATE jobs SET status=?,reason=? WHERE id=? AND status='review'",
          )
          .run(status === "ready" ? "ready" : "held", reason, t.parent);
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
