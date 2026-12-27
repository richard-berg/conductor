import { projects as registrations } from "./registry.ts";
import { recoveryLines } from "./recovery-report.ts";
import { join } from "node:path";
import { writeFileSync, renameSync } from "node:fs";
import { data } from "./host.ts";
import type { Queue } from "./state.ts";
import { backlog, queueTarget } from "./reserve.ts";
import { projects } from "./policy.ts";
import { readHandoffs } from "./operator-queue.ts";

export function reportPull(project: string, pr: number) {
  const slug = registrations[project]?.repository;
  return slug
    ? "[PR " + pr + "](https://github.com/" + slug + "/pull/" + pr + ")"
    : "PR " + pr;
}
const minute = 60000;
export function sample(q: Queue, now = Date.now()) {
  const n = backlog(q),
    active = !!q.db
      .prepare(
        "SELECT 1 FROM jobs WHERE status IN ('running','verifying') UNION ALL SELECT 1 FROM deliveries WHERE stage='replaying' LIMIT 1",
      )
      .get();
  const key = "idle-since";
  if (active || Object.keys(projects).every((project) => q.paused(project))) {
    q.db
      .prepare(
        "DELETE FROM controls WHERE name IN ('idle-since','idle-notice')",
      )
      .run();
  } else {
    q.db
      .prepare("INSERT OR IGNORE INTO controls VALUES(?,?)")
      .run(key, String(now));
    const start = Number(
      q.db.prepare("SELECT value FROM controls WHERE name=?").get(key)?.value,
    );
    if (
      now - start >= 15 * minute &&
      q.db
        .prepare("INSERT OR IGNORE INTO controls VALUES('idle-notice',?)")
        .run(String(now)).changes
    )
      q.notice(
        "capacity",
        n
          ? "Idle 15 minutes with queued builds. Check profile availability, conflicts and validation."
          : "Idle 15 minutes. No available build reserve. Inspect report decisions and planner proposals.",
      );
  }
  q.db
    .prepare("INSERT OR REPLACE INTO controls VALUES(?,?)")
    .run("sample:" + Math.floor(now / minute), String(Number(active || n > 0)));
  q.db
    .prepare(
      "DELETE FROM controls WHERE name LIKE 'sample:%' AND CAST(substr(name,8) AS INTEGER)<?",
    )
    .run(Math.floor(now / minute) - 30 * 1440);
}
export function kind(paths: string[]) {
  if (!paths.length) return "unknown";
  if (paths.every((p) => /\.test\.tsx?$|^test_\w+\.py$/.test(p)))
    return "tests";
  if (paths.every((p) => p.endsWith(".md"))) return "docs";
  if (paths.some((p) => /^(deploy|infra|\.github)\//.test(p))) return "infra";
  return "product";
}
export function summary(
  q: Queue,
  now = Date.now(),
  since = now - 1440 * minute,
  holdLimit = 25,
  handoffs = readHandoffs(data),
) {
  const operatorNote = (job: unknown) =>
    handoffs.find(
      (note) =>
        note.category === "Decision" &&
        note.stage === "held" &&
        note.jobs.length === 1 &&
        note.jobs[0] === job,
    );
  const sample = q.db
    .prepare(
      "SELECT round(100*avg(CAST(value AS INTEGER))) pct,count(*) minutes FROM controls WHERE name LIKE 'sample:%' AND CAST(substr(name,8) AS INTEGER) BETWEEN ? AND ?",
    )
    .get(Math.floor(since / minute), Math.floor(now / minute))!;
  const sinceIdle = q.db
    .prepare("SELECT value FROM controls WHERE name='idle-since'")
    .get();
  const launches = q.db
    .prepare(
      `SELECT count(*) claimed,sum(CASE WHEN EXISTS(
  SELECT 1 FROM history m WHERE m.job=h.job AND m.phase='model' AND m.rowid>h.rowid
  AND NOT EXISTS(SELECT 1 FROM history n WHERE n.job=h.job AND n.phase='running' AND n.rowid BETWEEN h.rowid+1 AND m.rowid))
  OR ((j.tokens>0 OR j.status='running' AND EXISTS(SELECT 1 FROM pulses p WHERE p.id=j.id AND p.phase='build'))
   AND NOT EXISTS(SELECT 1 FROM history n WHERE n.job=h.job AND n.phase='running' AND n.rowid>h.rowid))
  THEN 1 ELSE 0 END) launched
  FROM history h JOIN jobs j ON j.id=h.job WHERE h.phase='running' AND h.at BETWEEN ? AND ? AND json_extract(j.task,'$.kind')='build'`,
    )
    .get(since, now)!;
  const ci = q.db
    .prepare(
      "SELECT count(*) resolved,sum(green) green FROM (SELECT job,max(detail LIKE 'Merged reviewed patch %' OR detail LIKE 'Green PR requires operator%' OR detail='CI green') green FROM events WHERE time BETWEEN ? AND ? AND (detail LIKE 'Merged reviewed patch %' OR detail LIKE 'Green PR requires operator%' OR detail IN ('CI green','CI repair','CI operator')) GROUP BY job)",
    )
    .get(since, now)!;
  const results = q.db
    .prepare(
      `SELECT d.root,d.project,d.pr,d.stage,j.task,json_extract(j.task,'$.work') work,json_extract(j.task,'$.issue') issue,c.value category,EXISTS(SELECT 1 FROM controls WHERE name='restore:'||d.root) recovered FROM deliveries d JOIN jobs j ON j.id=d.job LEFT JOIN controls c ON c.name='kind:'||d.job WHERE d.updated BETWEEN ? AND ? AND (d.stage IN ('merged','local') OR d.pr IS NOT NULL) ORDER BY d.updated DESC`,
    )
    .all(since, now)
    .map((x) => ({
      change: x.root,
      project: x.project,
      pr: x.pr,
      status: x.stage,
      work: x.work,
      issue: x.issue,
      kind: x.category ?? kind(JSON.parse(String(x.task)).paths),
      origin: x.recovered ? "recovered" : "new",
    }));
  const decisions = q.db
    .prepare(
      `SELECT d.project,d.root AS change,d.pr,d.job,d.stage,j.reason,s.state AS github,s.checked,
 EXISTS(SELECT 1 FROM events e WHERE e.job=d.job AND e.time>=d.updated AND e.detail LIKE 'Green PR requires operator%') green,
 EXISTS(SELECT 1 FROM events e WHERE e.job=d.job AND e.time>=d.updated AND e.detail LIKE 'Review passed. Waiting for operator approval%') approval,
 EXISTS(SELECT 1 FROM controls WHERE name IN ('freeze:'||d.root,'feedback:'||d.root)) veto,
 EXISTS(SELECT 1 FROM controls WHERE name='review-hold:'||d.job) reviewHold,
 EXISTS(SELECT 1 FROM events e WHERE e.job=d.job AND e.time>=d.updated AND (e.detail LIKE 'Restricted work requires operator%' OR e.detail LIKE 'Operator review required.%' OR e.detail LIKE 'Driver instructions require operator%')) escalation
 FROM deliveries d JOIN jobs j ON j.id=d.job LEFT JOIN pull_status s ON s.job=d.job WHERE d.stage IN ('held','image-wait') AND (d.updated BETWEEN ? AND ? OR d.pr IS NOT NULL) ORDER BY d.pr IS NULL,d.updated DESC`,
    )
    .all(since, now)
    .map((r) => {
      const note =
        !r.pr && r.stage === "held" ? operatorNote(r.job) : undefined;
      return {
        project: r.project,
        change: r.change,
        category:
          note ||
          r.reviewHold ||
          r.veto ||
          r.escalation ||
          ((r.green || r.approval) &&
            r.github !== "changed" &&
            r.github !== "conflict")
            ? "Decision"
            : "Engineering",
        action:
          r.github === "conflict"
            ? "Resolve conflict on PR #" + r.pr
            : r.veto
              ? "Check explicit hold and feedback"
              : r.reviewHold
                ? "Inspect independent review and decide whether to request a fresh review"
                : note
                  ? note.action
                  : r.approval && r.github === "draft"
                    ? "Review draft PR #" + r.pr
                    : r.pr &&
                        r.github &&
                        (r.github !== "open" ||
                          Number(r.checked) < now - 2 * minute)
                      ? "Inspect PR #" +
                        r.pr +
                        " (" +
                        (Number(r.checked) < now - 2 * minute
                          ? "stale"
                          : r.github) +
                        ")"
                      : r.green
                        ? "Review and merge PR #" + r.pr
                        : r.stage === "image-wait"
                          ? "Check validation inputs"
                          : r.pr
                            ? "Inspect PR #" + r.pr
                            : /Specialist/.test(String(r.reason))
                              ? "Resolve review findings"
                              : "Inspect hold",
        evidence: r.job,
      };
    });
  const holds = q.db
    .prepare(
      `SELECT j.project,j.id AS change,CASE WHEN EXISTS(SELECT 1 FROM controls WHERE name='blocked:'||j.id) THEN 'Check validation image' WHEN reason LIKE '%scope%' OR reason LIKE '%source%' THEN 'Reassess source scope' ELSE 'Inspect build' END action,j.id evidence FROM jobs j WHERE json_extract(j.task,'$.kind')='build' AND ((j.status='queued' AND EXISTS(SELECT 1 FROM controls WHERE name='blocked:'||j.id)) OR (j.ended BETWEEN ? AND ? AND j.status='held' AND NOT EXISTS(SELECT 1 FROM controls WHERE name='superseded:'||j.id) AND NOT EXISTS(SELECT 1 FROM deliveries WHERE job=j.id OR root=j.id) AND j.id NOT IN (SELECT job FROM events WHERE job IS NOT NULL AND detail LIKE 'Infrastructure retry %') AND NOT EXISTS(SELECT 1 FROM integrations WHERE previous=j.id) AND 'Bounded repair of '||j.id NOT IN (SELECT detail FROM events WHERE detail LIKE 'Bounded repair of %'))) ORDER BY j.rowid DESC LIMIT ?`,
    )
    .all(since, now, holdLimit);
  const infrastructure = q.db
    .prepare(
      "SELECT count(*) n FROM events WHERE time BETWEEN ? AND ? AND detail LIKE 'Infrastructure retry %'",
    )
    .get(since, now)!;
  const groups = new Set<string>();
  const activeHolds = holds.filter((h) => {
    if (h.action !== "Check validation image") return true;
    const key = String(h.project);
    if (groups.has(key)) return false;
    groups.add(key);
    return true;
  });
  const plans = q.db
    .prepare(
      "SELECT project,id AS change,'Review plan' action,id evidence FROM proposals WHERE state='operator' AND created BETWEEN ? AND ?",
    )
    .all(since, now);
  const portfolio = Object.keys(projects).map((project) => {
    const merged = results.filter(
      (r) => r.project === project && r.status === "merged",
    );
    const feedback = q.db
      .prepare(
        `SELECT count(*) samples, sum(json_extract(c.value,'$.minutes')) minutes,
      sum(json_extract(c.value,'$.defects')) defects FROM deliveries d JOIN controls c ON c.name='outcome:'||d.root
      WHERE d.project=? AND d.stage='merged' AND d.updated BETWEEN ? AND ?`,
      )
      .get(project, since, now)!;
    return {
      project,
      merged: merged.length,
      boardIssues: new Set(
        merged.filter((r) => r.work === "issue" && r.issue).map((r) => r.issue),
      ).size,
      maintenance: merged.filter((r) => r.work === "maintenance").length,
      product: merged.filter((r) => r.kind === "product").length,
      tests: merged.filter((r) => r.kind === "tests").length,
      local: results.filter(
        (r) => r.project === project && r.status === "local",
      ).length,
      samples: Number(feedback.samples),
      humanMinutes: feedback.minutes,
      reportedDefects: feedback.defects,
    };
  });
  const reviews = q.db
    .prepare(
      `SELECT
    count(*) rounds,
    count(DISTINCT json_extract(value,'$.pin.root')) objectives,
    count(*) FILTER(WHERE json_extract(value,'$.phase')='adjudication') adjudications,
    count(*) FILTER(WHERE json_extract(value,'$.decision.action')='repair') repairRequests,
    count(*) FILTER(WHERE json_extract(value,'$.decision.action')='held') holds,
    coalesce(sum(json_array_length(value,'$.decision.followUps')),0) followUps
    FROM controls WHERE name GLOB 'review-round:*' AND json_extract(value,'$.at') BETWEEN ? AND ?`,
    )
    .get(since, now)!;
  return {
    reviews,
    portfolio,
    boardIssues: portfolio.reduce((n, p) => n + p.boardIssues, 0),
    maintenance: portfolio.reduce((n, p) => n + p.maintenance, 0),
    reserve: backlog(q),
    target: queueTarget(q),
    idleMinutes: sinceIdle
      ? Math.floor((now - Number(sinceIdle.value)) / minute)
      : 0,
    availablePercent: sample.pct,
    observedMinutes: sample.minutes,
    buildClaims: launches.claimed,
    modelStarts: launches.launched ?? 0,
    ciResolved: ci.resolved,
    ciGreen: ci.green ?? 0,
    results,
    retries: infrastructure.n,
    decisions: [
      ...decisions,
      ...activeHolds.map((r) => {
        const note =
          r.action === "Check validation image"
            ? undefined
            : operatorNote(r.evidence);
        return Object.assign(r, {
          category: note ? "Decision" : "Engineering",
          action: note?.action ?? r.action,
        });
      }),
      ...plans.map((r) => Object.assign(r, { category: "Decision" })),
    ],
  };
}
export function writeReport(q: Queue) {
  const s = summary(q);
  const lines = [
    "# Conductor · last 24 hours",
    "",
    new Date().toISOString(),
    "",
    s.reserve +
      " queued builds of " +
      s.target +
      " targeted · " +
      s.idleMinutes +
      " minutes idle",
    s.modelStarts +
      " model starts from " +
      s.buildClaims +
      " build claims · " +
      s.ciGreen +
      " green of " +
      s.ciResolved +
      " recorded CI outcomes",
    s.observedMinutes
      ? "Active or queued in " +
        s.availablePercent +
        "% of " +
        s.observedMinutes +
        " observed minutes"
      : "Sampling starts with the supervisor",
    s.retries + " infrastructure retries",
    s.reviews.rounds +
      " independent review decisions across " +
      s.reviews.objectives +
      " objectives · " +
      s.reviews.repairRequests +
      " repair requests · " +
      s.reviews.adjudications +
      " adjudications · " +
      s.reviews.holds +
      " holds · " +
      s.reviews.followUps +
      " private follow-ups",
    "",
    "## Delivery by project",
    "",
    "| Project | Merged | Board issues merged | Maintenance merged | Product | Tests | Local | Outcomes recorded | Human minutes | Reported defects |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ...s.portfolio.map(
      (p) =>
        "| " +
        Object.values(p)
          .map((v) => v ?? "—")
          .join(" | ") +
        " |",
    ),
    "",
    "Board issues count distinct issue numbers with merged board assignments per project. Maintenance counts merged maintenance changes. Product and test changes are subsets of merges. Human time and defects cover recorded outcomes only.",
    "",
    ...recoveryLines(q),
    "## Decisions and engineering follow-up",
    "",
    ...(s.decisions.length ? [] : ["No pending decisions in this window."]),
    ...s.decisions.map(
      (r) =>
        "- " +
        r.category +
        " · " +
        r.project +
        " / " +
        r.change +
        " — " +
        r.action +
        " · " +
        r.evidence,
    ),
    "",
    "## Results",
    "",
    ...s.results.map(
      (r) =>
        "- " +
        r.project +
        " / " +
        r.change +
        " · " +
        r.kind +
        " · " +
        r.origin +
        " · " +
        r.status +
        (r.pr ? " · " + reportPull(String(r.project), Number(r.pr)) : ""),
    ),
    "",
    "Full evidence is under `data/runs/<job>`. CI outcomes include verified merges and manual handoffs. Older failed CI runs may be missing.",
  ];
  const path = join(data, "morning.md");
  writeFileSync(path + ".tmp", lines.join("\n") + "\n");
  renameSync(path + ".tmp", path);
}
