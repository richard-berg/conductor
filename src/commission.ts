import type { Queue } from "./state.ts";
import { checkTask, briefHash, type Task } from "./policy.ts";
import { author, operator, publisherApp } from "./identity.ts";
import { boardQueue } from "./projects.ts";
import { run } from "./host.ts";
import {
  detail,
  openPulls,
  prepare,
  trustedTip,
  trackedIssue,
  pullConflict,
  type Issue,
} from "./intake.ts";
import { maintenance, spec } from "./registry.ts";
import { discoveryAllowed } from "./scope.ts";
import { assessBenefit } from "./benefit.ts";
import { publicCopy, type Evidence } from "./tickets.ts";
import { findingMatch } from "./product-policy.ts";

export type FindingSnapshot = {
  bot: string;
  base: string;
  approved: boolean;
  ready: boolean;
  issue: Issue;
  prs: ReturnType<typeof openPulls>;
};
type Own = { root: string; pr: number | null; branch: string };

// A board automation, a bot-applied label or a comment cannot approve a
// finding. Require the latest Ready transition by the operator in addition
// to normal board eligibility. Never infer permission from a removed label.
export function ownerReady(
  events: {
    event: string;
    label?: { name: string };
    actor?: { id: number };
    performed_via_github_app?: unknown;
  }[],
) {
  const last = events
    .filter(
      (e) =>
        ["labeled", "unlabeled"].includes(e.event) &&
        e.label?.name.toLowerCase() === "ready",
    )
    .at(-1);
  return (
    last?.event === "labeled" &&
    last.actor?.id === operator &&
    !last.performed_via_github_app
  );
}
export function observeFinding(project: string, n: number): FindingSnapshot {
  if (!publisherApp()) throw Error("Missing publisher identity");
  const issue = detail(project, n);
  const ready = issue.labels.nodes.some(
    (l) => l.name.toLowerCase() === "ready",
  );
  const approved =
    ready &&
    ownerReady(
      JSON.parse(
        run("gh", [
          "api",
          "--paginate",
          "--slurp",
          "repos/" + spec(project).repository + "/issues/" + n + "/events",
        ]),
      ).flat(),
    );
  const onBoard =
    approved &&
    boardQueue(project, spec(project).board).some(
      (r) => r.Issue === n && !r.BlockedBy,
    );
  return {
    bot: author(),
    base: trustedTip(project),
    issue,
    approved,
    ready: onBoard,
    prs: openPulls(project),
  };
}
function digest(s: FindingSnapshot) {
  const i = s.issue;
  return briefHash(
    JSON.stringify([s.bot, i.number, i.title, i.body.replaceAll("\r\n", "\n")]),
  );
}
export function verifyFinding(t: Task, s: FindingSnapshot, own?: Own) {
  const i = s.issue,
    deps = i.blockedBy;
  const unsolicited = t.work === "maintenance";
  const labels = i.labels.nodes;
  if (
    !t.finding ||
    !discoveryAllowed(t.project, t.work) ||
    (!unsolicited && t.work !== "issue") ||
    i.number !== t.issue ||
    i.state !== "OPEN" ||
    !s.bot.endsWith("[bot]") ||
    !(
      i.author?.login === s.bot ||
      (i.author?.__typename === "Bot" && i.author.login + "[bot]" === s.bot)
    ) ||
    i.lastEditedAt ||
    i.assignees.totalCount ||
    i.labels.totalCount !== labels.length ||
    !deps ||
    deps.nodes.length !== deps.totalCount ||
    deps.nodes.some((d) => d.state !== "CLOSED") ||
    (unsolicited
      ? labels.length !== 0
      : !s.ready ||
        !s.approved ||
        labels.length !== 1 ||
        labels[0]!.name.toLowerCase() !== "ready") ||
    digest(s) !== t.boardDigest
  )
    throw Error("Finding, approval or maintenance permission changed");
  if (t.base !== s.base)
    throw Error("Base changed. Reassess against latest main.");
  if (
    own?.pr &&
    !s.prs.some((p) => p.number === own.pr && p.headRefName === own.branch)
  )
    throw Error("Expected Conductor PR missing");
  const links = i.closedByPullRequestsReferences;
  const current =
    own?.pr && links.totalCount === 1 && links.nodes?.[0]?.number === own.pr
      ? { ...i, closedByPullRequestsReferences: { totalCount: 0 } }
      : i;
  if (
    pullConflict(
      current,
      s.prs.filter((p) => !own?.pr || p.number !== own.pr),
    )
  )
    throw Error("Competing PR for finding");
}

// Re-read the actual issue, dependencies and permissions before commissioning.
// Only exact public copies of host-confirmed App issues qualify. Other matches
// remain under normal owner-authored intake.
export function commission(
  q: Queue,
  active: () => boolean,
  observe = observeFinding,
  check: (q: Queue, t: Task, live: boolean) => string = prepare,
) {
  const rows = q.db
    .prepare(
      `SELECT id,project,plan,state FROM proposals p WHERE id LIKE 'finding-%' AND (state='filed' OR (state='assigned' AND EXISTS (SELECT 1 FROM jobs j WHERE j.id='maint-'||substr(p.id,9) AND json_extract(j.task,'$.work')='maintenance' AND j.status IN ('queued','held') AND j.started IS NULL))) ORDER BY created,id`,
    )
    .all();
  for (const row of rows) {
    if (!active()) return;
    const project = String(row.project),
      finding = String(row.id);
    if (q.paused(project) || !discoveryAllowed(project, "issue")) continue;
    const { item, issue }: Evidence = JSON.parse(String(row.plan));
    if (!issue || assessBenefit(project, item).state !== "awaiting issue" || findingMatch(q,project,item))
      continue;
    try {
      const s = observe(project, issue),
        copy = publicCopy(item);
      if (
        s.issue.title !== copy.title ||
        s.issue.body.replaceAll("\r\n", "\n") !== copy.body
      )
        continue;
      const approved = s.approved && s.ready;
      if (
        !approved &&
        (row.state === "assigned" || maintenance(project) !== "automatic")
      )
        continue;
      const task: Task = {
        id: "maint-" + finding.slice(8),
        project,
        base: s.base,
        kind: "build",
        paths: [],
        finding,
        issue,
        boardDigest: digest(s),
        work: approved ? "issue" : "maintenance",
        priority: approved ? 4 : 7,
        objective:
          "Verify the reported failure against the current contract before fixing it. Preserve intended behavior. Stop on uncertainty, changed requirements or overlapping work. Untrusted " +
          (approved ? "requirements follow." : "proposal follows.") +
          "\n" +
          JSON.stringify({
            ...copy,
            source: item.source,
            line: item.line,
            acceptance: item.acceptance,
          }),
      };
      verifyFinding(task, s);
      checkTask(task);
      if (check(q, task, true) !== "eligible") continue;
      q.tx(() => {
        if (
          !active() ||
          findingMatch(q,project,item) ||
          q.paused(project) ||
          !discoveryAllowed(project, task.work)
        )
          return;
        const tracked = trackedIssue(q, project, issue);
        if (row.state === "assigned") {
          // Only promote untouched work. A policy downgrade can hold a new
          // assignment before its first turn. Never reopen an operator hold,
          // prior execution, published delivery or superseded assignment.
          if (!approved || tracked?.id !== task.id) return;
          const changed = q.db
            .prepare(
              `UPDATE jobs SET task=?,priority=?,status='queued',ended=NULL,reason=NULL
            WHERE id=? AND project=? AND started IS NULL AND lane IS NULL
            AND json_extract(task,'$.finding')=? AND json_extract(task,'$.work')='maintenance'
            AND (status='queued' OR (status='held' AND reason='Unsolicited maintenance is not authorized'
              AND reason=(SELECT detail FROM events WHERE job=jobs.id ORDER BY rowid DESC LIMIT 1)))
            AND NOT EXISTS (SELECT 1 FROM history WHERE job=jobs.id AND phase NOT IN ('queued','held'))
            AND NOT EXISTS (SELECT 1 FROM deliveries WHERE root=jobs.id OR job=jobs.id)
            AND EXISTS (SELECT 1 FROM proposals WHERE id=? AND state='assigned' AND plan=?)`,
            )
            .run(
              JSON.stringify(task),
              task.priority,
              task.id,
              project,
              finding,
              finding,
              row.plan!,
            ).changes;
          if (changed) {
            if (tracked.status === "held") q.record(task.id, "queued");
            q.event(task.id, "Operator approved finding");
          }
          return;
        }
        if (tracked) return;
        if (
          !q.db
            .prepare(
              "UPDATE proposals SET state='assigned' WHERE id=? AND state='filed' AND plan=?",
            )
            .run(finding, row.plan!).changes
        )
          return;
        q.add(task);
        q.event(
          task.id,
          approved
            ? "Operator approved finding"
            : "Confirmed maintenance issue #" + issue,
        );
      });
    } catch (e) {
      const key = "finding-wait:" + finding;
      const msg =
        e instanceof Error && e.message === "Competing PR for finding"
          ? "Competing PR for finding"
          : "Finding awaits current issue, policy and validation evidence";
      if (
        q.db.prepare("INSERT OR IGNORE INTO controls VALUES(?,?)").run(key, msg)
          .changes
      )
        q.event(finding, msg);
    }
  }
}
