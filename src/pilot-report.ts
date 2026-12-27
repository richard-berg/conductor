import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { pilotTiming } from "./pilot-timing.ts";

// Read only the supervisor's structured evidence. In particular, an old grant
// can point at a refreshed build. The admission clock belongs to the root.
export function pilotReport(db: DatabaseSync, issue: number) {
  if (!Number.isSafeInteger(issue) || issue < 1)
    throw Error("Expected a positive issue number");
  const root = "pilot-dashboard-" + issue;
  const stats = db
    .prepare(
      `SELECT
 min(CASE WHEN j.id=? AND h.phase='queued' THEN h.at END) admitted,
 min(CASE WHEN h.phase='review' THEN h.at END) verified,
 count(DISTINCT CASE WHEN h.phase='model' THEN j.id END) writers,
 count(DISTINCT CASE WHEN h.phase='review' THEN j.id END) verifiedBuilds,
 count(DISTINCT json_extract(j.task,'$.base')) bases
 FROM jobs j LEFT JOIN history h ON h.job=j.id
 WHERE j.project='conductor' AND json_extract(j.task,'$.kind')='build'
 AND j.id NOT LIKE 'draft-dashboard-%' AND json_extract(j.task,'$.brief.issue')=? AND
 EXISTS(SELECT 1 FROM jobs first WHERE first.id=? AND first.project=j.project AND
 json_extract(first.task,'$.brief.hash')=json_extract(j.task,'$.brief.hash'))`,
    )
    .get(root, issue, root)!;
  if (!stats.bases) return null;
  // An infrastructure retry before first verification creates a new
  // delivery root. Keep the original admission clock for the same brief.
  const deliveries = db
    .prepare(
      `SELECT d.root,d.stage,d.attempt,d.pr,d.job,d.digest,d.head,
 json_extract(j.task,'$.base') base FROM deliveries d JOIN jobs j ON j.id=d.job
 JOIN jobs first ON first.id=? AND first.project=d.project
 WHERE d.project='conductor' AND j.project=d.project AND j.id NOT LIKE 'draft-dashboard-%' AND json_extract(j.task,'$.brief.issue')=?
 AND json_extract(j.task,'$.kind')='build'
 AND json_extract(first.task,'$.brief.hash')=json_extract(j.task,'$.brief.hash')`,
    )
    .all(root, issue);
  if (deliveries.length > 1) throw Error("Ambiguous pilot delivery");
  const delivery = deliveries[0];
  const reviewRoot = String(delivery?.root ?? root);
  const rounds = db
    .prepare(
      `SELECT json_extract(value,'$.phase') phase,json_extract(value,'$.at') at,
 json_extract(value,'$.decision.action') action,
 json_extract(value,'$.pin.job') job,json_extract(value,'$.pin.patch') patch,
 json_extract(value,'$.pin.head') head,json_extract(value,'$.pin.base') base,
 json_extract(value,'$.pin.attempt') attempt FROM controls
 WHERE name GLOB ? AND json_extract(value,'$.pin.root')=? ORDER BY rowid`,
    )
    .all("review-round:" + reviewRoot + ":*", reviewRoot);
  const last = rounds.at(-1);
  const current =
    delivery &&
    last &&
    typeof delivery.digest === "string" &&
    last.job === delivery.job &&
    last.patch === delivery.digest &&
    last.base === delivery.base &&
    last.attempt === delivery.attempt &&
    last.head === delivery.head;
  const final =
    current &&
    (last.phase === "review" || last.phase === "adjudication") &&
    (last.action === "final-review" || last.action === "held");
  const elapsed = (at: unknown) =>
    typeof at === "number" &&
    typeof stats.admitted === "number" &&
    at >= stats.admitted
      ? at - stats.admitted
      : null;
  return {
    issue,
    admittedAt: stats.admitted,
    firstVerifiedMs: elapsed(stats.verified),
    buildTiming: pilotTiming(db, root, issue),
    finalReviewMs: final ? elapsed(last.at) : null,
    writerJobs: stats.writers,
    verifiedBuilds: stats.verifiedBuilds,
    distinctBases: stats.bases,
    repairs: delivery?.attempt ?? null,
    stage: delivery?.stage ?? null,
    linkedPR: delivery?.pr ?? null,
    currentApproval: !!(final && last.action === "final-review"),
    adjudications: rounds.length
      ? rounds.filter((r) => r.phase === "adjudication").length
      : null,
    followUps: rounds.length
      ? db
          .prepare("SELECT count(*) n FROM controls WHERE name GLOB ?")
          .get("review-follow-up:" + reviewRoot + ":*")!.n
      : null,
  };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const folder = args[0] === "--data" ? args.splice(0, 2)[1] : undefined;
  if (
    !folder ||
    !args.length ||
    args.some((i) => !/^[1-9]\d*$/.test(i) || !Number.isSafeInteger(Number(i)))
  )
    throw Error(
      "Usage: node src/pilot-report.ts --data DIRECTORY ISSUE [ISSUE ...]",
    );
  const db = new DatabaseSync(join(folder, "conductor.sqlite"), {
    readOnly: true,
  });
  try {
    db.exec("PRAGMA query_only=ON; BEGIN");
    console.log(
      JSON.stringify(
        [...new Set(args.map(Number))].map(
          (issue) => pilotReport(db, issue) ?? { issue, admittedAt: null },
        ),
        null,
        2,
      ),
    );
  } finally {
    db.close();
  }
}
