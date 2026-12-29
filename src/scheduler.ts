import { emergencyGeneration, monitoring } from "./monitoring.ts";
import { pilotObservationDue } from "./pilot-merge.ts";
import { consumeWakeups } from "./issues.ts";
import { trackSupervisorPause } from "./assignment-preflight.ts";
import { sample, writeReport } from "./report.ts";
import { spawnScheduled } from "./scheduled-command.ts";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { data, root, node, stopFile, env } from "./host.ts";
import { linuxServiceHome } from "./host-paths.ts";
import { jobLimit } from "./risk.ts";
import { cutoff } from "./policy.ts";
import { Queue } from "./state.ts";
import { acquireSupervisorLease } from "./supervisor-lease.ts";
import { dashboard, supervisorDashboard } from "./dashboard.ts";
import { pendingWork, workLimitMinutes } from "./new-work.ts";
import { installedControl, protectedFence } from "./protected-control.ts";
import {
  admitWriter,
  boundState,
  installed,
  selectedRelease,
} from "./writer.ts";
import { DatabaseSync } from "node:sqlite";
// Validate the installed service environment before any writable queue open,
// including during a paused start that won't launch children immediately.
const serviceEnv = installed ? env() : undefined;
if (serviceEnv) linuxServiceHome(serviceEnv);
const lease = acquireSupervisorLease();
const q = new Queue(join(data, "conductor.sqlite"));
const trackPause = trackSupervisorPause(q);
const children = new Map<string, ReturnType<typeof spawnScheduled>>();
const clock = new Map<string, number>();
let nextProbe = 0;
let disconnected = false;
let closing = false;
const fence = protectedFence();
const supervisor = installed
  ? supervisorDashboard(
      q,
      currentRelease,
      () => fence.stopping || closing,
      installedControl(
        () => (fence.draining || closing ? undefined : currentRelease()),
        fence,
      ),
    )
  : undefined;
const server = supervisor?.server ?? dashboard(q, undefined, currentRelease);
const pulse = q.db.prepare("INSERT OR REPLACE INTO pulses VALUES(?,?,?,?)");
let handoff: Promise<void> | undefined;
async function releaseLease() {
  if (!lease) return;
  if (!fence.draining) await fence.drained;
  lease.close();
}
function closeQueue() {
  q.db.close();
  if (!disconnected) void releaseLease();
}
function closeDashboard() {
  if (closing) return;
  closing = true;
  fence.stop();
  clearInterval(interval);
  const settled = supervisor?.drain();
  server.close(async () => {
    // The launcher starts the replacement on this message. It must be
    // able to acquire both the port and the lease on its first attempt.
    if (handoff) await handoff;
    if (disconnected && import.meta.main && process.connected)
      process.send?.("released");
    if (settled) void settled.then(closeQueue);
    else closeQueue();
  });
  // A partial HTTP request must not hold the launcher during handoff.
  setImmediate(() => server.closeAllConnections());
}
function currentRelease() {
  if (disconnected) return;
  const version = selectedRelease();
  if (version) return version;
  if (!installed && !boundState(data)) return "development";

  // A protected worker has its own writable connection. Close admission
  // before yielding ownership, even if selection is restored while it runs.
  fence.stop();
  disconnected = true;
  clearInterval(interval);
  q.db.exec("PRAGMA query_only=ON");
  // Child watchdogs keep their independent reservations across handoff.
  // Only a standalone scheduler keeps serving reads until its children exit.
  if (lease) handoff = releaseLease();
  if (!children.size || (import.meta.main && process.connected))
    closeDashboard();
}
// A previous scheduler can still be watching a singleton such as integrate.
// Use a separate empty SQLite file per command so its OS lock never blocks
// the queue. Closing the handle (including process exit) drops the lock.
function reserve(key: string) {
  const lock = new DatabaseSync(
    admitWriter(join(data, "supervisor-" + key + ".sqlite")),
  );
  try {
    lock.exec("BEGIN IMMEDIATE");
    return lock;
  } catch (error) {
    lock.close();
    if (error instanceof Error && "errcode" in error && error.errcode === 5)
      return; // SQLITE_BUSY
    throw error;
  }
}
function launch(
  key: string,
  command: string,
  period: number,
  minutes: number,
  grant?: string,
) {
  const emergency = emergencyGeneration();
  if (
    emergency === "unavailable" ||
    (grant ? monitoring().current() !== grant : existsSync(stopFile))
  )
    return;
  if (
    children.has(key) ||
    (clock.get(key) ?? 0) > Date.now() ||
    !currentRelease()
  )
    return;
  // Work claims already enforce capacity and project limits in SQLite.
  let lock: DatabaseSync | undefined;
  if (installed && command !== "work") {
    try {
      lock = reserve(key);
    } catch {
      if (currentRelease()) q.event(key, "Cannot reserve supervisor command");
      return;
    }
    if (!lock) return;
  }
  const child = spawnScheduled(
    node,
    command === "new-work"
      ? ["src/new-work-runner.ts"]
      : ["src/main.ts", command, ...(grant ? [grant] : [])],
    { env: serviceEnv ?? env(), cwd: root },
    minutes * 60000,
    () => {
      if (currentRelease())
        q.notice(
          key,
          grant
            ? "Monitoring timed out. Check coverage and credentials."
            : command === "new-work"
              ? "New work checks timed out. Inspect the receipt and validation resources before refreshing the preview."
              : "Worker exceeded its time limit. Inspect the job and Docker resources.",
        );
    },
    finished,
  );
  const guard = setInterval(() => {
    if (
      emergencyGeneration() !== emergency ||
      (grant && (closing || fence.stopping || monitoring().current() !== grant))
    ) {
      child.cancel();
      clearInterval(guard);
    }
  }, 1000);
  children.set(key, child);
  clock.set(key, Date.now() + period);
  child.on("error", () => {
    if (currentRelease()) q.notice(key, "Cannot launch supervisor child");
  });
  function finished(code: number | null, cleanupUnconfirmed: boolean) {
    clearInterval(guard);
    lock?.close();
    children.delete(key);
    if (disconnected) {
      if (!children.size && server.listening) closeDashboard();
      return;
    }
    if (!currentRelease()) return;
    if (cleanupUnconfirmed)
      q.notice(
        key,
        "Cannot confirm timed-out process group exit. Inspect remaining processes and Docker resources.",
      );
    if (command === "work") {
      if (code === 0) {
        clock.set(key, 0);
        nextProbe = 0;
      } else {
        clock.set(key, Date.now() + (code === 3 ? 30000 : 60000));
        if (code === 3) nextProbe = Date.now() + 30000;
      }
    }
    if (code !== 0 && code !== 3) q.event(key, "Child exited " + code);
  }
}
let lastGrant: string | undefined;
let nextAlert = 0;
function step() {
  const now = Date.now();
  const version = currentRelease();
  if (!version) return;
  if (now >= cutoff) fence.stop();
  // Stop dispatch immediately. Let an admitted decision finish before
  // announcing drain or closing its dashboard connection.
  if (fence.stopping && !fence.draining) return;
  const draining = fence.draining;
  const paused = existsSync(stopFile);
  trackPause(paused);
  pulse.run(
    "@supervisor",
    now,
    draining ? "draining" : paused ? "paused" : "online",
    process.pid,
  );
  if (draining) {
    if (!children.size) closeDashboard();
    return;
  }
  if (paused) {
    const grant = monitoring().current();
    if (grant && grant !== lastGrant) {
      for (const key of ["meters", "sessions", "openrouter", "monitor-github"])
        clock.delete(key);
    }
    lastGrant = grant;
    if (grant) {
      launch("meters", "meters", 60000, 1, grant);
      launch("sessions", "sessions", 60000, 1, grant);
      launch("openrouter", "openrouter", 300000, 4, grant);
      launch("monitor-github", "monitor-github", 300000, 4, grant);
    }
    return;
  }
  if (existsSync(stopFile)) return;
  if (installed && pendingWork(q))
    launch("new-work", "new-work", 1000, workLimitMinutes);
  if (now >= nextAlert) {
    nextAlert = now + 30000;
    q.recover(now);
    for (const row of q.db
      .prepare(
        "SELECT id FROM pulses WHERE id NOT LIKE '@%' AND at<? AND id IN (SELECT id FROM jobs WHERE status IN ('running','verifying'))",
      )
      .all(now - 180000)) {
      const key = "stalled:" + row.id;
      if (!clock.has(key)) {
        q.notice(
          String(row.id),
          "Heartbeat is stale. Worker remains reserved until recovery.",
        );
        clock.set(key, now);
      }
    }
    try {
      sample(q, now);
      if ((clock.get("report") ?? 0) <= now) {
        writeReport(q);
        clock.set("report", now + 300000);
      }
    } catch {
      q.event("report", "Report update failed");
    }
    launch("notify", "notify", 30000, 2);
  }
  if (
    installed &&
    !q.db
      .prepare("SELECT 1 FROM controls WHERE name=?")
      .get("observed-upgrade:" + version)
  )
    launch("recovery", "observe-upgrade", 300000, 8);
  launch("meters", "meters", 60000, 1);
  if (
    q.db
      .prepare(
        "SELECT 1 FROM deliveries WHERE stage IN ('held','closed') AND pr IS NOT NULL LIMIT 1",
      )
      .get() ||
    pilotObservationDue(q)
  )
    launch("handoffs", "handoffs", 60000, 2);
  launch("integration", "integrate", 45000, 12);
  if (!currentRelease()) return;
  if (!children.has("discovery") && consumeWakeups(q))
    clock.delete("discovery");
  launch("discovery", "discover", 180000, 12);
  launch("planner", "strategize", 300000, 10);
  launch("refresh", "refresh", 60000, 40);
  const rows = q.db
    .prepare(
      `SELECT j.status,count(*) AS n FROM jobs j WHERE j.status IN ('running','verifying')
       OR (j.status='queued' AND j.project NOT IN (SELECT project FROM paused_projects)
       AND NOT EXISTS (SELECT 1 FROM jobs p WHERE p.status!='complete'
           AND json_extract(p.task,'$.subject')=json_extract(j.task,'$.parent'))
       AND (json_extract(j.task,'$.subject') IS NULL OR EXISTS (
           SELECT 1 FROM jobs b WHERE b.id=json_extract(j.task,'$.subject') AND b.status='review')))
       GROUP BY j.status`,
    )
    .all();
  const count = (s: string) => Number(rows.find((r) => r.status === s)?.n ?? 0);
  const workers = [...children.keys()].filter((k) =>
    k.startsWith("worker-"),
  ).length;
  // Avoid a storm of simultaneous probes. Atomic claims remain in SQLite.
  if (
    now >= nextProbe &&
    count("queued") &&
    count("running") + count("verifying") < jobLimit &&
    workers <
      Math.min(
        jobLimit,
        count("running") + count("verifying") + count("queued"),
      )
  ) {
    const key = Array.from({ length: jobLimit }, (_, i) => "worker-" + i).find(
      (k) => !children.has(k) && (clock.get(k) ?? 0) <= now,
    );
    if (key) launch(key, "work", 10000, 85);
  }
}
let interval: NodeJS.Timeout | undefined;
server.once("listening", () => {
  if (closing || disconnected) return;
  interval = setInterval(step, 3000);
  step();
});
server.on("error", (e) => {
  if (currentRelease()) q.event("supervisor", e.message);
  closeDashboard();
  process.exitCode = 1;
});
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.on(signal, () => {
    fence.stop();
  });
