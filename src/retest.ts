import { assignmentBlocked, inspectionRequired } from "./assignment-gates.ts";
import {
  route,
  nativeState,
  clearRemovalHistory,
  rejectionKey,
  type Route,
} from "./native-queue.ts";
import type { Queue } from "./state.ts";
import { health, targetKey, type Incident } from "./main-health.ts";
import { targetFor } from "./watch-main.ts";
import { spec } from "./registry.ts";
import { recoveryRestrictions } from "./recovery-restrictions.ts";
import { managedRepair } from "./main-repair.ts";
import { operator } from "./identity.ts";
import { digest, github, type Endpoint } from "./publisher.ts";
import {
  awaitingCLA,
  combinedTree,
  confirmed,
  recoveryChecks,
  inherited,
  openPulls,
  rulesProblem,
  safeDiff,
  trusted,
  workflows,
  type Pull,
} from "./retest-evidence.ts";

export type RetestPolicy = { operatorUpdates: boolean; managed: boolean };
const uncertainRefresh = "Inspect uncertain refresh or missing checks";
const changedHead = "Head changed. Reassess current revision";
const freshFailure = "Inspect fresh PR checks. Run ";
const waiting = ["submitted", "pending", "managed", "queued", uncertainRefresh];
const timeout = 30 * 60000;
type Proof = {
  branch: string;
  draft: boolean;
  mode: Route["mode"];
  source: number;
  sourceAttempt: number;
  testedBase: string;
  failures: string[];
  root?: string;
  resumed?: boolean;
  hold?: string;
  tree?: string;
  candidate?: string;
  run?: number;
  attempt?: number;
};
type Row = {
  pr: number;
  incident: number;
  head: string;
  tip: string;
  status: string;
  updated: number;
  proof: string | null;
};
type Delivery = {
  root: string;
  job: string;
  head: string;
  branch: string;
  stage: string;
  updated: number;
  tree: string;
  digest: string;
};

function init(q: Queue) {
  q.db
    .exec(`CREATE TABLE IF NOT EXISTS retests(project TEXT,pr INTEGER,incident INTEGER,head TEXT,tip TEXT,status TEXT,updated INTEGER,proof TEXT,
 PRIMARY KEY(project,pr,incident,head,tip))`);
  if (
    !q.db
      .prepare("SELECT 1 FROM pragma_table_info('retests') WHERE name='proof'")
      .get()
  )
    q.db.exec("ALTER TABLE retests ADD COLUMN proof TEXT");
}
export function results(q: Queue, project: string) {
  if (q.readOnly && !q.hasTable("retests")) return [];
  if (!q.readOnly) init(q);
  return q.db
    .prepare(
      "SELECT * FROM retests WHERE project=? ORDER BY updated DESC LIMIT 100",
    )
    .all(project);
}

function reserved(q: Queue, project: string, pr: number, queue: Route) {
  if (!q.hasTable("merge_entries")) return false;
  return !!q.db
    .prepare(
      `SELECT 1 FROM merge_entries WHERE project=? AND
    (json_extract(payload,'$.pr')=? OR json_extract(payload,'$.mode')<>?)`,
    )
    .get(project, pr, queue.mode);
}

// Bind the original reviewed hold before observing fresh checks. A later
// decision on the same head must never inherit this authorization.
function reviewedHold(
  q: Queue,
  project: string,
  p: Pull,
  d: Delivery,
  proof: Proof,
  tip: string,
) {
  if (
    !spec(project).automaticDelivery ||
    managedRepair(q, project, d.root) ||
    d.stage !== "held" ||
    d.head !== p.head.sha ||
    d.branch !== p.head.ref ||
    proof.root !== d.root ||
    proof.branch !== p.head.ref ||
    proof.draft !== p.draft ||
    assignmentBlocked(q, d.root) ||
    inspectionRequired(q, d.root) ||
    recoveryRestrictions(q.db, project, d.root, d.job).length
  )
    return;
  const signature = digest(
    proof.failures
      .map((name) => JSON.stringify([name, 15368, "failure"]))
      .sort()
      .join(","),
  );
  const row = q.db
    .prepare(
      `SELECT deliveries.attempt,e.rowid AS eventId,e.detail,
      (SELECT task FROM jobs WHERE id=deliveries.job) AS build,
      (SELECT task FROM jobs WHERE id=deliveries.job||'-review') AS review,
      (SELECT value FROM controls WHERE name='ci-stop:'||deliveries.job) AS stop,
      (SELECT value FROM controls WHERE name='human:'||deliveries.root) AS human,
      (SELECT value FROM controls WHERE name='draft:'||deliveries.root) AS draft
    FROM deliveries JOIN events e ON e.job=deliveries.job
    WHERE project=? AND pr=? AND head=? AND deliveries.job=? AND root=? AND branch=? AND stage='held'
    AND updated=? AND digest=? AND tree=? AND feedback IS NULL
    AND e.time>=deliveries.updated
    AND e.rowid=(SELECT max(rowid) FROM events WHERE job=deliveries.job)
    AND EXISTS(SELECT 1 FROM jobs j JOIN jobs r ON r.id=j.id||'-review'
      WHERE j.id=deliveries.job AND j.project=deliveries.project AND r.project=j.project
      AND j.status='ready' AND r.status='ready' AND json_extract(j.task,'$.base')<>?
      AND json_extract(j.task,'$.id')=j.id AND json_extract(j.task,'$.kind')='build'
      AND json_extract(j.task,'$.project')=deliveries.project
      AND coalesce(json_extract(j.task,'$.manual'),0)=0
      AND (json_extract(j.task,'$.publish')=1 OR json_extract(j.task,'$.boardDigest') IS NOT NULL))
    AND ((e.detail LIKE 'Inspect CI checks %'
      AND coalesce((SELECT value FROM controls WHERE name='draft:'||deliveries.root),'no')='no'
      AND EXISTS(SELECT 1 FROM controls WHERE name='ci-stop:'||deliveries.job AND json_extract(value,'$.head')=deliveries.head
        AND json_extract(value,'$.signature')=?)
      AND NOT EXISTS(SELECT 1 FROM controls WHERE name='human:'||deliveries.root
        AND (value IS NOT 'required' OR EXISTS(SELECT 1 FROM controls WHERE name='draft:'||deliveries.root AND value='yes'))))
    OR (EXISTS(SELECT 1 FROM controls WHERE name='draft:'||deliveries.root AND value='yes')
      AND EXISTS(SELECT 1 FROM controls WHERE name='human:'||deliveries.root AND value='required')
      AND e.detail LIKE 'Review passed. Waiting for operator approval of this draft%'
      AND NOT EXISTS(SELECT 1 FROM controls WHERE name='ci-stop:'||deliveries.job)))
    AND coalesce((SELECT value FROM controls WHERE name='draft:'||deliveries.root),'no')=?
    AND NOT EXISTS(SELECT 1 FROM controls WHERE name IN ('local:'||deliveries.root,'feedback:'||deliveries.root,
      'requested-repair:'||deliveries.job,'repair-sync:'||deliveries.job,'ejected:'||deliveries.root||':'||deliveries.head))
    AND NOT EXISTS(SELECT 1 FROM discussion WHERE root=deliveries.root AND outcome='feedback' AND (kind='review' OR actor=?))`,
    )
    .get(
      project,
      p.number,
      p.head.sha,
      d.job,
      d.root,
      p.head.ref,
      d.updated,
      d.digest,
      d.tree,
      tip,
      signature,
      p.draft ? "yes" : "no",
      operator,
    );
  if (!row) return;
  return digest(
    JSON.stringify([
      project,
      p.number,
      p.user.id,
      p.draft,
      d.root,
      d.job,
      d.branch,
      d.head,
      d.updated,
      d.digest,
      d.tree,
      tip,
      row,
    ]),
  );
}

// Recheck the complete hold and consume only its CI stop and stale
// readiness approval in the same transaction as the retest receipt.
function resume(
  q: Queue,
  project: string,
  p: Pull,
  d: Delivery,
  proof: Proof,
  tip: string,
  now: number,
) {
  if (!proof.hold || reviewedHold(q, project, p, d, proof, tip) !== proof.hold)
    return false;
  const changed = q.db
    .prepare(
      `UPDATE deliveries SET stage=?,updated=?
     WHERE project=? AND pr=? AND head=? AND job=? AND root=? AND branch=?
     AND stage='held' AND updated=? AND digest=? AND tree=? AND feedback IS NULL`,
    )
    .run(
      p.draft ? "refresh" : "ci",
      now,
      project,
      p.number,
      p.head.sha,
      d.job,
      d.root,
      p.head.ref,
      d.updated,
      d.digest,
      d.tree,
    );
  if (!changed.changes) return false;
  q.db
    .prepare("DELETE FROM controls WHERE name IN (?,?)")
    .run("approved:" + d.root, "ci-stop:" + d.job);
  q.event(
    d.job,
    "Inherited CI failure. Revalidate PR #" + p.number + " on " + tip,
  );
  return true;
}

export function retest(
  q: Queue,
  project: string,
  api: Endpoint,
  policy: RetestPolicy,
  now: number,
  queue: Route = route(project),
  clock: () => number = () => now,
  active: () => boolean = () => true,
) {
  const t = targetFor(project);
  if (!t || !active() || q.paused(project)) return;
  const h = health(q, t);
  if (!h || h.status !== "green" || h.open.length || now > h.next) return;
  const tip = h.tip;
  const current = () => {
    const live = health(q, t);
    return (
      active() &&
      !q.paused(project) &&
      live?.status === "green" &&
      !live.open.length &&
      live.tip === tip &&
      clock() <= live.next
    );
  };
  const history = q.db
    .prepare(
      "SELECT incident FROM incident_history WHERE target=? ORDER BY rowid DESC",
    )
    .all(targetKey(t));
  if (!history.length) return;
  const byBase = new Map<string, Incident[]>();
  for (const row of history) {
    const i = JSON.parse(String(row.incident)) as Incident;
    for (const sha of new Set([i.first.sha, i.last.sha, ...(i.bases ?? [])])) {
      const incidents = byBase.get(sha) ?? [];
      incidents.push(i);
      byBase.set(sha, incidents);
    }
  }
  q.tx(() => {
    init(q);
    if (!current()) return;
    // Legacy claims cannot prove an update. Keep the original head protected
    // across target advances without reserving capacity for an unknown write.
    q.db
      .prepare(
        `UPDATE retests SET status=?,updated=? WHERE project=? AND proof IS NULL
         AND status IN ('submitted','pending','managed','queued')`,
      )
      .run(uncertainRefresh, now, project);
  });
  const checks = spec(project).checks;
  const pulls = openPulls(api, t);
  const findRuns = workflows(api, t);
  let writes = 0;
  const delivery = (pr: number) =>
    q.db
      .prepare("SELECT * FROM deliveries WHERE project=? AND pr=?")
      .get(project, pr) as Delivery | undefined;
  const rows = (pr: number) =>
    q.db
      .prepare(
        "SELECT * FROM retests WHERE project=? AND pr=? ORDER BY updated DESC,rowid DESC",
      )
      .all(project, pr) as Row[];
  const liveTip = () =>
    api<{ sha: string }>("commits/" + encodeURIComponent(t.branch)).sha === tip;
  const canStart = () =>
    writes < 2 &&
    Number(
      q.db
        .prepare(
          `SELECT count(*) n FROM retests
    WHERE project=? AND (status IN ('submitted','managed') OR
      (status='pending' AND (json_extract(proof,'$.tree') IS NOT NULL OR json_extract(proof,'$.resumed')=1)))`,
        )
        .get(project)?.n,
    ) < 2;

  // A complete open inventory can retire a closed/retargeted request.
  // Confirm individually in case the list changed during pagination.
  const outstanding = q.db
    .prepare(
      `SELECT DISTINCT pr FROM retests WHERE project=?
    AND status IN ('submitted','pending','managed','queued',?)`,
    )
    .all(project, uncertainRefresh);
  for (const { pr } of outstanding) {
    if (pulls.has(Number(pr))) continue;
    try {
      const live = api<Pull>("pulls/" + pr);
      if (
        live.number === pr &&
        (live.state === "closed" || live.base.ref !== t.branch) &&
        current()
      )
        q.db
          .prepare(
            `UPDATE retests SET status='Closed or retargeted',updated=?
          WHERE project=? AND pr=? AND updated<=? AND status IN ('submitted','pending','managed','queued',?)`,
          )
          .run(now, project, pr!, now, uncertainRefresh);
    } catch {
      q.event("retest-" + project, "Confirm PR #" + pr + " is still open");
    }
  }

  const notifyStatus = (pr: number, status: string) =>
    q.notice(
      "retest-" + project + "-" + pr,
      "PR #" +
        pr +
        " " +
        status +
        " https://github.com/" +
        t.repo +
        "/pull/" +
        pr,
    );

  const inspect = (p: Pull) => {
    const pr = p.number,
      head = p.head.sha;
    const d = delivery(pr);
    const existing = rows(pr);
    const blocks = (r: Row) =>
      waiting.includes(r.status) && (r.proof !== null || r.head === head);
    // An updated candidate keeps the original submission key. A later green
    // attempt can settle its failure receipt, but can never reopen its writer.
    const samePair = (r: Row) =>
      r.tip === tip &&
      (r.head === head ||
        (r.proof !== null &&
          (JSON.parse(r.proof) as Proof).candidate === head));
    const pair = existing.find(samePair);
    const pending =
      existing.find(blocks) ??
      (pair?.status.startsWith(freshFailure) ? pair : undefined);
    const followUp = pending?.status.startsWith(freshFailure) === true;
    if (pending && !pending.proof) return;
    if (!d && p.user.id !== operator && !pending) return;
    if (d && d.head !== head && !pending) return;
    const runs = findRuns(p, tip);
    if (!runs) return;
    const { prior, fresh } = runs;
    let incident: number,
      proof: Proof,
      previous = pending;
    if (pending) {
      incident = pending.incident;
      proof = JSON.parse(pending.proof!);
      if (
        followUp &&
        (proof.candidate !== head ||
          pending.tip !== tip ||
          !proof.run ||
          !proof.attempt ||
          !fresh ||
          fresh.status !== "completed" ||
          fresh.conclusion !== "success" ||
          fresh.id < proof.run ||
          (fresh.id === proof.run && fresh.run_attempt <= proof.attempt))
      )
        return;
    } else {
      if (!prior) return;
      const candidates = byBase.get(prior.base);
      if (!candidates) return;
      previous = pair;
      if (
        previous &&
        (previous.head !== head ||
          (previous.status !== awaitingCLA &&
            !previous.status.startsWith("Authorize")))
      )
        return;
      const matches = inherited(t, checks, api, prior.run, candidates);
      if (!matches) return;
      incident = matches[0]!.first.id;
      proof = {
        branch: p.head.ref,
        draft: p.draft,
        mode: queue.mode,
        source: prior.run.id,
        sourceAttempt: prior.run.run_attempt,
        testedBase: prior.base,
        failures: matches.map((i) => i.job),
        ...(d ? { root: d.root } : {}),
      };
      if (d) {
        const hold = reviewedHold(q, project, p, d, proof, tip);
        if (hold) proof.hold = hold;
      }
    }
    const original = pending?.head ?? head;
    const expected = pending?.tip ?? tip;
    const key = [project, pr, incident, original, expected] as const;
    // Compare the entire observed receipt inside the write transaction.
    // A delayed poll may never overwrite a newer decision or submit twice.
    const record = (status: string, notify = false) => {
      if (followUp && status !== "verified") return false;
      const currentRows = rows(pr);
      const before = currentRows.find(
        (r) =>
          r.incident === incident && r.head === original && r.tip === expected,
      );
      if (
        before?.status !== previous?.status ||
        before?.updated !== previous?.updated ||
        before?.proof !== previous?.proof ||
        currentRows.some(
          (r) =>
            r !== before &&
            (blocks(r) ||
              (r.head === original && r.tip === expected) ||
              (!pending && samePair(r))),
        )
      )
        return false;
      const data = JSON.stringify(proof);
      if (before?.status === status && before.proof === data) return false;
      q.db
        .prepare(
          `INSERT INTO retests(project,pr,incident,head,tip,status,updated,proof) VALUES(?,?,?,?,?,?,?,?)
        ON CONFLICT(project,pr,incident,head,tip) DO UPDATE SET
        status=excluded.status,updated=excluded.updated,proof=excluded.proof`,
        )
        .run(...key, status, now, data);
      if (notify && before?.status !== status) notifyStatus(pr, status);
      return true;
    };
    const save = (status: string, notify = false) =>
      q.tx(() => current() && record(status, notify));
    const wait = () => {
      if (pending && now - pending.updated >= timeout)
        save(uncertainRefresh, true);
    };
    const unchanged = () => {
      const observed = api<Pull>("pulls/" + pr);
      if (
        !trusted(observed, t) ||
        observed.number !== pr ||
        observed.head.sha !== head ||
        observed.head.ref !== p.head.ref ||
        observed.draft !== p.draft ||
        observed.user.id !== p.user.id ||
        observed.base.sha !== p.base.sha ||
        !liveTip() ||
        !current()
      )
        return;
      return observed;
    };
    // A lost PUT response remains unresolved on the original head. Draft,
    // ownership, queue and mergeability changes cannot retire that claim.
    if (pending && proof.tree && original === head) return wait();
    if (pending && original !== head && !unchanged()) return;
    if (
      proof.mode !== queue.mode ||
      proof.root !== d?.root ||
      proof.branch !== p.head.ref ||
      (!d && (p.user.id !== operator || proof.draft !== p.draft))
    ) {
      save("Reassess changed queue, ownership or draft status", true);
      return;
    }
    if (pending && original !== head) {
      // The managed publisher verifies its own exact tree in confirmSync.
      // Only count its recorded revision, never adopt an external edit.
      const tree = d
        ? q.db
            .prepare(
              "SELECT tree FROM revisions WHERE root=? AND head=? AND base=? AND pr=?",
            )
            .get(d.root, head, expected, pr)?.tree
        : proof.tree;
      if (d && d.head === original && ["publishing", "sync"].includes(d.stage))
        return wait();
      if (
        !tree ||
        (d && (d.head !== head || d.tree !== tree)) ||
        !confirmed(api, head, original, expected, String(tree))
      ) {
        save(changedHead, true);
        return;
      }
      proof.candidate = head;
    }
    if (expected !== tip) {
      save(
        "Target advanced. Discard stale checks and inspect the new base",
        !!proof.tree,
      );
      return;
    }
    const live = unchanged();
    if (!live) return;
    if (live.mergeable === false || live.mergeable_state === "dirty") {
      save("Resolve conflict separately", true);
      return;
    }
    const queueClear = () => {
      if (
        q.db
          .prepare("SELECT 1 FROM controls WHERE name=?")
          .get(rejectionKey(t.repositoryId, pr, head))
      ) {
        save(
          "Inspect queue rejection and publisher access before refreshing",
          true,
        );
        return false;
      }
      if (queue.mode !== "native") return true;
      let node;
      try {
        node = nativeState(api, {
          project,
          repository: t.repositoryId,
          pr,
          head,
          branch: t.branch,
        });
      } catch {
        if (!pending)
          save(
            "Authorize and verify native queue access for this revision",
            true,
          );
        return false;
      }
      if (node.isInMergeQueue) {
        save("queued");
        return false;
      }
      if (
        pending?.status === "queued" ||
        !clearRemovalHistory(q, node, t.repositoryId, pr)
      ) {
        save("Inspect prior ejection before refreshing", true);
        return false;
      }
      return true;
    };
    if (!queueClear() || reserved(q, project, pr, queue)) return;
    const conclusion = fresh?.conclusion;
    const sameRun = () => {
      const latest = workflows(api, t, head)(p, tip);
      if (!latest) return false;
      const sameSource =
        latest.prior?.base === proof.testedBase &&
        latest.prior.run.id === proof.source &&
        latest.prior.run.run_attempt === proof.sourceAttempt &&
        latest.prior.run.status === "completed" &&
        latest.prior.run.conclusion === "failure";
      if (fresh)
        return (
          (!d || proof.resumed || original !== head || sameSource) &&
          !!latest.fresh &&
          latest.fresh.id === proof.run &&
          latest.fresh.run_attempt === proof.attempt &&
          latest.fresh.status === "completed" &&
          latest.fresh.conclusion === conclusion
        );
      return !latest.fresh && sameSource;
    };
    if (fresh) {
      proof.run = fresh.id;
      proof.attempt = fresh.run_attempt;
      proof.candidate = head;
      if (fresh.status !== "completed") {
        if (pending?.status === "pending" && now - pending.updated >= timeout)
          return wait();
        if (pending?.status !== uncertainRefresh) save("pending");
        return;
      }
      const problem =
        conclusion === "success"
          ? rulesProblem(api, project, queue, head)
          : undefined;
      const accepted =
        conclusion === "success" &&
        !problem &&
        recoveryChecks(api, t, p, tip, fresh);
      if (accepted === "pending" || problem === awaitingCLA) {
        if (pending?.status !== uncertainRefresh) save("pending");
        return;
      }
      // A rerun can supersede either conclusion during discovery or check lookup.
      if (!sameRun()) return;
      const latest = unchanged();
      if (
        !latest ||
        latest.mergeable === false ||
        latest.mergeable_state === "dirty" ||
        !queueClear()
      )
        return;
      if (conclusion !== "success") {
        save(freshFailure + fresh.id + " on " + head, true);
        return;
      }
      if (!accepted) {
        save(
          problem ?? "Inspect required checks for fresh PR run " + fresh.id,
          true,
        );
        return;
      }
      // A superseding green can release the original managed hold only.
      // External, already resumed and updated candidates remain read-only.
      if (
        followUp &&
        d &&
        !proof.resumed &&
        original === head &&
        (!proof.hold ||
          d.head !== head ||
          d.stage !== "held" ||
          proof.draft !== p.draft)
      )
        return;
      if (
        !d ||
        proof.resumed ||
        d.head !== head ||
        d.stage !== "held" ||
        original !== head
      ) {
        save("verified");
        return;
      }
    } else if (pending) return wait();
    if (d && (d.head !== head || d.branch !== p.head.ref || d.stage !== "held"))
      return;
    if ((!d && !policy.operatorUpdates) || (d && !policy.managed)) {
      save(
        d
          ? "Authorize managed CI refresh"
          : "Authorize a same-repository operator branch update",
        true,
      );
      return;
    }
    if (live.mergeable !== true) return;
    if (!fresh) {
      const problem = rulesProblem(api, project, queue, head);
      if (problem) return save(problem, true);
    }
    if (!safeDiff(api, live))
      return save(
        "Check workflow changes or incomplete file inventory manually",
        true,
      );
    if (!canStart()) return;
    const comparison = api<{ merge_base_commit: { sha: string } }>(
      "compare/" + tip + "..." + head,
    );
    const ancestor = comparison.merge_base_commit.sha;
    if (!/^[a-f0-9]{40}$/.test(ancestor) || ancestor === head)
      return save("Inspect branch ancestry and remaining changes", true);
    if (ancestor === tip)
      return save(
        fresh
          ? "Verified fresh checks. Inspect managed base binding"
          : "Branch already contains target. Inspect missing fresh PR checks",
        true,
      );
    if (d) {
      if (!sameRun() || !queueClear()) return;
      const final = unchanged();
      if (
        !final ||
        final.mergeable !== true ||
        final.mergeable_state === "dirty"
      )
        return;
      q.tx(() => {
        if (
          !policy.managed ||
          !current() ||
          !canStart() ||
          reserved(q, project, pr, queue)
        )
          return;
        if (!resume(q, project, p, d, proof, tip, now)) return;
        proof.resumed = true;
        if (!record(fresh ? "verified" : "managed"))
          throw Error("Retest reservation changed");
        writes++;
      });
      return;
    }
    if (live.user.id !== operator || live.head.ref === t.branch) return;
    if (live.head.ref.startsWith("conductor/"))
      return save("Inspect reserved Conductor branch ownership", true);
    const tree = combinedTree(api, live, tip);
    if (!tree)
      return save(
        "Verify GitHub test merge parents and tree before refreshing",
        true,
      );
    try {
      api.prepareWrite?.();
    } catch {
      return save(
        "Authorize publisher access to update the operator branch",
        true,
      );
    }
    if (!sameRun() || !queueClear()) return;
    const final = unchanged();
    if (
      !final ||
      final.mergeable !== true ||
      final.mergeable_state === "dirty" ||
      final.merge_commit_sha !== live.merge_commit_sha
    )
      return;
    // Only a submission claim carries the prospective update tree.
    proof.tree = tree;
    const claimed = q.tx(
      () =>
        policy.operatorUpdates &&
        current() &&
        canStart() &&
        !reserved(q, project, pr, queue) &&
        !q.db
          .prepare(
            "SELECT 1 FROM deliveries WHERE project=? AND (pr=? OR branch=?)",
          )
          .get(project, pr, p.head.ref) &&
        record("submitted"),
    );
    // Revocation after reservation must never issue a PUT. Retain the
    // conservative receipt for reconciliation rather than retrying it.
    if (!claimed || !current()) return;
    writes++;
    try {
      api("pulls/" + pr + "/update-branch", "PUT", { expected_head_sha: head });
    } catch {
      // The reservation survives a timeout or crash. Only reads follow.
    }
  };
  const visit = (p: Pull) => {
    try {
      if (trusted(p, t)) inspect(p);
    } catch {
      q.event(
        "retest-" + project,
        "Cannot verify recovered checks or queue state for PR #" + p.number,
      );
    }
  };
  // Give outstanding requests a chance to finish before expiring them.
  // Missing associations, failed lookups and early returns must not keep
  // project capacity occupied indefinitely. Keep the receipt for late proof.
  for (const { pr } of outstanding) {
    if (!current()) return;
    const p = pulls.get(Number(pr));
    if (!p) continue;
    pulls.delete(p.number);
    visit(p);
  }
  q.tx(() => {
    if (!current()) return;
    const expired = q.db
      .prepare(
        `UPDATE retests SET status=?,updated=? WHERE project=? AND updated<=?
         AND status IN ('submitted','managed','pending') RETURNING pr`,
      )
      .all(uncertainRefresh, now, project, now - timeout);
    for (const { pr } of expired) notifyStatus(Number(pr), uncertainRefresh);
  });
  for (const p of pulls.values()) {
    if (!current()) return;
    visit(p);
  }
}

export type RetestInputs = {
  api: Endpoint;
  queue: Route;
  clock: () => number;
};

export function checkRecovered(
  q: Queue,
  project: string,
  policy: RetestPolicy,
  active: () => boolean,
  inputs?: RetestInputs,
) {
  try {
    if (!active()) return;
    const clock = inputs ? inputs.clock : Date.now;
    retest(
      q,
      project,
      inputs ? inputs.api : github(project, active),
      policy,
      clock(),
      inputs ? inputs.queue : route(project),
      clock,
      active,
    );
  } catch {
    q.event(
      "retest-" + project,
      "Cannot verify recovered PRs. Recheck GitHub access",
    );
  }
}
