import { run } from "./host.ts";
import { operator } from "./identity.ts";
import { detail, prepare, trustedTip, type Issue } from "./intake.ts";
import { ensureMirror } from "./projects.ts";
import { briefHash, type Task } from "./policy.ts";
import {
  dashboardScope,
  pilotKey,
  pilotProject as project,
} from "./pilot-scope.ts";
import type { Queue } from "./state.ts";

type Source = "operator-tables" | "operator" | "schedule" | `comment-${number}`;
const repo = "repos/richard-berg/conductor";

export function pilotSource(args: string[]): Source {
  if (!args.length) return "operator";
  if (args.length === 1 && args[0] === "--tables") return "operator-tables";
  if (args.length === 1 && args[0] === "--scheduled") return "schedule";
  throw Error("Use pilot ISSUE [--scheduled | --tables]");
}

export function assignment(i: Issue, base: string, tables = false): Task {
  if (
    !Number.isSafeInteger(i.number) ||
    i.number < 1 ||
    i.state !== "OPEN" ||
    i.author?.login !== "richard-berg" ||
    (i.lastEditedAt && i.editor?.login !== "richard-berg") ||
    i.labels.totalCount !== i.labels.nodes.length ||
    i.labels.nodes.some((l) =>
      ["external", "needs-operator", "needs-review"].includes(l.name),
    ) ||
    i.assignees.totalCount ||
    i.closedByPullRequestsReferences.totalCount ||
    !i.body.trim() ||
    i.body.length > 24000
  )
    throw Error(
      "Expected an open, unassigned operator issue without a linked PR or hold",
    );
  return {
    id: "pilot-dashboard-" + i.number,
    project,
    base,
    manual: true,
    kind: "build",
    priority: 1,
    brief: {
      issue: i.number,
      hash: briefHash(i.body),
      ...(tables ? { tables: true as const } : {}),
    },
    ...dashboardScope(i.number, tables),
    objective:
      "Dashboard issue #" +
      i.number +
      "\nImplement the dashboard change and regression tests described in the approved issue within the " +
      (tables ? "named files only." : "three named files only.") +
      " Demonstrate a baseline failure and a passing fix. The supervisor handles browser verification and post-deploy checks separately. Report those as pending." +
      (tables
        ? " You may adjust local table controls. Do not change project controls, authority or data access."
        : " Do not change controls, authority or data access."),
  };
}

function status(q: Queue, n: number, source?: Source) {
  const row = q.db
    .prepare(
      `SELECT j.id, j.status, d.stage, d.digest, d.attempt,
    json_extract(c.value,'$.source') AS source, json_extract(j.task,'$.base') AS base
    FROM controls c JOIN jobs j ON j.project='conductor'
    AND json_extract(j.task,'$.kind')='build' AND json_extract(j.task,'$.brief.issue')=?
    LEFT JOIN deliveries d ON d.job=j.id
    WHERE c.name=? AND j.id NOT LIKE 'draft-dashboard-%' ORDER BY j.rowid DESC LIMIT 1`,
    )
    .get(n, pilotKey(n));
  if (row && source === "operator-tables" && row.source !== source)
    throw Error("Cannot expand an existing pilot assignment");
  return row;
}

export function admit(q: Queue, t: Task, source: Source) {
  return q.tx(()=>admitPilotInTransaction(q,t,source));
}
export function admitPilotInTransaction(q:Queue,t:Task,source:Source){
  if(!q.db.isTransaction)throw Error("Pilot admission requires a transaction");
  const n = t.brief?.issue;
  if (
    !n ||
    t.project !== project ||
    t.kind !== "build" ||
    t.id !== "pilot-dashboard-" + n
  )
    throw Error("Invalid pilot assignment");
    const prior = status(q, n, source);
    if (prior) return prior;
    if (q.paused(project)) throw Error("Conductor pilot paused");
    if (
      q.db
        .prepare("SELECT 1 FROM controls WHERE name=?")
        .get("draft:dashboard:" + n)
    )
      throw Error("Issue already has a directed draft assignment");
    q.db.prepare("INSERT INTO controls VALUES(?,?)").run(
      pilotKey(n),
      JSON.stringify({
        id: t.id,
        base: t.base,
        hash: t.brief!.hash,
        objective: t.objective,
        source,
      }),
    );
    q.add(t);
    q.event(t.id, "Directed dashboard assignment from " + source);
    return status(q, n)!;
}

export function requestPilot(q: Queue, n: number, source: Source) {
  if (!Number.isSafeInteger(n) || n < 1) throw Error("Expected issue number");
  const prior = status(q, n, source);
  if (prior) return prior;
  if (q.paused(project)) throw Error("Conductor pilot paused");
  const issue = detail(project, n);
  if (issue.number !== n) throw Error("Unexpected pilot issue");
  const t = assignment(
    issue,
    trustedTip(project),
    source === "operator-tables",
  );
  ensureMirror(project);
  const ready = prepare(q, t, true);
  if (ready !== "eligible") throw Error(ready);
  return admit(q, t, source);
}

type Comment = {
  id: number;
  body: string;
  user: { id: number; type: string } | null;
  issue_url: string;
  created_at: string;
  updated_at: string;
};

export function commentIssue(c: Comment) {
  const match =
    /^https:\/\/api\.github\.com\/repos\/richard-berg\/conductor\/issues\/([1-9]\d*)$/.exec(
      c.issue_url,
    );
  if (
    !match ||
    !Number.isSafeInteger(c.id) ||
    c.id < 1 ||
    c.user?.type !== "User" ||
    c.user.id !== operator ||
    c.created_at !== c.updated_at ||
    c.body.trim() !== "/conductor pilot dashboard"
  )
    return;
  const n = Number(match[1]);
  if (Number.isSafeInteger(n)) return n;
}

// Ignore historical comments on installation. Overlap scans for delayed
// GitHub results. The transactional issue key makes replay harmless.
function readComments(cursor: string): Comment[][] {
  const data = run("gh", [
    "api",
    "--paginate",
    "--slurp",
    repo + "/issues/comments?per_page=100&since=" + encodeURIComponent(cursor),
  ]);
  return JSON.parse(data);
}

export function scanPilots(
  q: Queue,
  now = Date.now(),
  read = readComments,
  request = requestPilot,
) {
  if (q.paused(project)) return;
  const key = "pilot:comments";
  const row = q.db.prepare("SELECT value FROM controls WHERE name=?").get(key);
  if (!row) {
    q.db
      .prepare("INSERT OR IGNORE INTO controls VALUES(?,?)")
      .run(key, JSON.stringify({ since: now, start: now }));
    return;
  }
  const { since, start } = JSON.parse(String(row.value));
  const cursor = new Date(Math.max(start, since - 60000)).toISOString();
  const pages = read(cursor);
  for (const c of pages.flat()) {
    const n = commentIssue(c);
    if (
      !n ||
      !(Date.parse(c.created_at) >= start) ||
      status(q, n) ||
      q.db
        .prepare("SELECT 1 FROM controls WHERE name=?")
        .get("pilot:error:" + c.id)
    )
      continue;
    try {
      request(q, n, `comment-${c.id}`);
    } catch {
      if (
        q.db
          .prepare("INSERT OR IGNORE INTO controls VALUES(?,?)")
          .run("pilot:error:" + c.id, String(now)).changes
      )
        q.notice(
          project,
          "Dashboard pilot #" +
            n +
            " was not queued. Check issue eligibility and the reviewed image, then retry from the operator CLI.",
        );
    }
  }
  q.db
    .prepare("UPDATE controls SET value=? WHERE name=? AND value=?")
    .run(JSON.stringify({ start, since: now }), key, row.value!);
}
