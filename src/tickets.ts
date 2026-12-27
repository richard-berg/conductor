import { denialState, observeIssues } from "./denials.ts";
import { assessBenefit, recordFinding, type Finding } from "./benefit.ts";
import { author, publisherApp } from "./identity.ts";
import { github } from "./publisher.ts";
import { isConductorReport, pilotProject } from "./pilot-scope.ts";
import { maintenance } from "./registry.ts";
import type { Queue } from "./state.ts";
import type { Task } from "./policy.ts";
import { proactive } from "./capacity.ts";
import { workLabel } from "./work-label.ts";

export type Ticket = {
  number: number;
  state: string;
  title: string;
  body: string | null;
  user: { login: string } | null;
  pull_request?: unknown;
};
type Copy = { title: string; body: string };
export type Desk = {
  bot: string;
  list: () => Ticket[];
  create: (copy: Copy) => Ticket;
};
export type Evidence = {
  item: Finding;
  origin: "scan" | "incidental";
  job: string;
  reason: string;
  issue?: number;
};
function repository(project: string, active: () => boolean): Desk {
  if (!publisherApp()) throw Error("Issue publisher unavailable");
  const api = github(project, active, true);
  return {
    bot: author(),
    list() {
      const all: Ticket[] = [];
      for (let page = 1; ; page++) {
        const batch = api<Ticket[]>(
          "issues?state=all&per_page=100&page=" + page,
        );
        if (!Array.isArray(batch)) throw Error("Incomplete issue list");
        all.push(...batch);
        if (batch.length < 100) return all;
      }
    },
    create: (copy) => api<Ticket>("issues", "POST", copy),
  };
}
export function collectIncidental(
  q: Queue,
  t: Task,
  items: unknown,
  tree: string,
) {
  if (
    !Array.isArray(items) ||
    t.project === "conductor" ||
    q.maintenanceHold(t)
  )
    return;
  const files = new Set(
    tree
      .split("\0")
      .filter((line) => /^100644 blob [a-f0-9]{40}\t/.test(line))
      .map((line) => line.split("\t")[1]),
  );
  for (const item of items) {
    if (!item || !files.has(item.source)) continue;
    recordFinding(q, t, item, proactive(t) && !t.work ? "scan" : "incidental");
  }
}
export function publicCopy(item: Finding): Copy {
  const b = item.benefit;
  return {
    title: item.title,
    body: [
      "Observed",
      b.observed,
      "Evidence",
      b.evidence,
      "Expected behavior",
      b.contract,
      "Impact",
      b.gain,
      "Verify",
      item.acceptance,
    ]
      .map((s, i) => (i % 2 ? s : "### " + s))
      .join("\n\n"),
  };
}
const titleKey = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
function valid(r: Ticket) {
  return (
    Number.isSafeInteger(r.number) &&
    r.number > 0 &&
    typeof r.title === "string" &&
    ["open", "closed"].includes(r.state)
  );
}
function same(r: Ticket, copy: Copy, bot: string) {
  return (
    valid(r) &&
    !r.pull_request &&
    r.user?.login === bot &&
    r.title === copy.title &&
    r.body?.replaceAll("\r\n", "\n") === copy.body
  );
}
// Only the dedicated source scan may file on the supervisor repository.
// A directed pilot and its private review context remain local.
function confirmedReport(q: Queue, evidence: Evidence) {
  if (evidence.origin !== "scan") return false;
  const row = q.db
    .prepare(
      "SELECT task FROM jobs WHERE id=? AND project=? AND status='complete'",
    )
    .get(evidence.job, pilotProject);
  return !!row && isConductorReport(JSON.parse(String(row.task)));
}
// Reserve the write in SQLite before POST. Loss of the response or process
// permits reads only. Never assume a missing issue means a failed write.
export function processFindings(
  q: Queue,
  active: () => boolean,
  open = repository,
) {
  const rows = q.db
    .prepare(
      "SELECT id,project,plan,state FROM proposals WHERE id LIKE 'finding-%' AND state IN ('awaiting issue','filing') ORDER BY created,id",
    )
    .all();
  const desks = new Map<string, { desk: Desk; entries: Ticket[] }>();
  for (const row of rows) {
    const project = String(row.project),
      id = String(row.id);
    const evidence: Evidence = JSON.parse(String(row.plan));
    const { item, origin } = evidence;
    const allowed = () =>
      active() &&
      !q.paused(project) &&
      (project !== pilotProject || confirmedReport(q, evidence)) &&
      (origin === "incidental" ||
        (origin === "scan" && maintenance(project) !== "off"));
    if (!allowed() || assessBenefit(project, item).state !== "awaiting issue")
      continue;
    const held = () =>
      denialState(q, project, id).open.find(
        (e) => e.operation === "publishIssue",
      );
    const copy = publicCopy(item),
      key = titleKey(copy.title);
    const update = (from: string, state: string, issue?: number) =>
      q.db
        .prepare("UPDATE proposals SET state=?,plan=? WHERE id=? AND state=?")
        .run(state, JSON.stringify({ ...evidence, issue }), id, from).changes;
    try {
      let remote = desks.get(project);
      if (!remote) {
        const desk = open(project, () => active() && !q.paused(project));
        const entries = [...desk.list()];
        if (!entries.every(valid)) throw Error("Incomplete issue list");
        remote = { desk, entries };
        desks.set(project, remote);
      }
      const { entries, desk } = remote;
      const matches = entries.filter(
        (r) => titleKey(r.title) === key || r.body?.includes(copy.title),
      );
      const own = matches.find((r) => same(r, copy, desk.bot));
      const incident = held();
      if (incident) {
        // A unique exact publisher match reconciles either filing state.
        // Never adopt a similar issue or assume absence proves a failed POST.
        const confirmed = !!own && matches.length === 1;
        observeIssues(q, id, {
          incident: incident.id,
          state: confirmed ? "confirmed" : matches.length ? "possible" : "none",
          numbers: matches.map((r) => r.number),
        });
        if (!confirmed) continue;
      }
      if (own) {
        update(
          String(row.state),
          own.state === "open" ? "filed" : "closed",
          own.number,
        );
        continue;
      }
      if (row.state === "filing") continue;
      const existing = matches[0];
      if (existing) {
        update(
          "awaiting issue",
          existing.pull_request
            ? "existing PR"
            : existing.state === "closed"
              ? "closed"
              : "linked",
          existing.number,
        );
        continue;
      }
      if (!allowed()) continue;
      const reserved = q.tx(() => {
        if (held()) return false;
        const busy = q.db
          .prepare(
            "SELECT task FROM jobs WHERE project=? AND status IN ('queued','running','waiting','review','verifying','ready','held')",
          )
          .all(project);
        if (
          busy.some(
            (r) => titleKey(workLabel(JSON.parse(String(r.task)))) === key,
          )
        ) {
          update("awaiting issue", "existing work");
          return false;
        }
        const duplicate = q.db
          .prepare(
            "SELECT plan FROM proposals WHERE project=? AND id LIKE 'finding-%' AND state IN ('filing','filed','linked','assigned')",
          )
          .all(project)
          .some((r) => titleKey(JSON.parse(String(r.plan)).item.title) === key);
        if (duplicate) {
          update("awaiting issue", "duplicate");
          return false;
        }
        return update("awaiting issue", "filing");
      });
      if (!reserved) continue;
      if (!allowed() || held()) {
        update("filing", "awaiting issue");
        continue;
      }
      const result = desk.create(copy);
      if (!same(result, copy, desk.bot) || result.state !== "open")
        throw Error("Unconfirmed issue");
      entries.push(result);
      update("filing", "filed", result.number);
    } catch {
      const incident = held();
      if (incident) {
        observeIssues(q, id, {
          incident: incident.id,
          state: "unavailable",
          numbers: [],
        });
        continue;
      }
      if (
        q.db
          .prepare("INSERT OR IGNORE INTO controls VALUES(?,?)")
          .run("filing-error:" + id, "1").changes
      )
        q.notice(
          id,
          "Check GitHub issue filing for " +
            project +
            ". An uncertain write needs reconciliation.",
        );
    }
  }
}
