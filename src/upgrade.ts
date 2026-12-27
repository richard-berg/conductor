export { selectedRelease } from "./writer.ts";
import { control, save } from "./delivery.ts";
import { inventory, type Item } from "./inventory.ts";
import { preview, github, planKey } from "./recovery-preview.ts";
import { pendingReplacement } from "./replacement.ts";
import { projectNames } from "./registry.ts";
import { digest } from "./publisher.ts";
import type { Queue } from "./state.ts";

type Report = ReturnType<typeof preview>;
type Row = Report["rows"][number];
type Read = (items: Item[]) => ReturnType<typeof github>;
const key = (release: string, project: string) =>
  "upgrade:" + release + ":" + project;
const fingerprint = (row: Row) => digest(JSON.stringify(row));

// Offline qualification consumes the existing private observation. Never run
// discovery, remote reads, recovery planning or a migration to fill a gap.
export function upgradePreviewSubjects(
  q: Queue,
  release: string,
  project: string,
) {
  if (!projectNames.includes(project)) throw Error("Unknown upgrade project");
  const raw = control(q, key(release, project) + ":preview");
  if (!raw) return;
  const report: Report = JSON.parse(raw);
  if (
    !Array.isArray(report.rows) ||
    report.rows.some(
      (r) => typeof r.root !== "string" || typeof r.job !== "string",
    )
  )
    throw Error("Invalid private upgrade observation");
  return report.rows.map(({ root, job }) => ({ root, job }));
}

function snapshot(q: Queue, folder: string, project: string, read: Read) {
  const items = inventory(q.db, folder, project);
  return preview(items, read);
}

// Compare objectives, not counts. A later snapshot can include unrelated
// arrivals or omit a hold while this batch was reading GitHub.
function reconcile(
  q: Queue,
  project: string,
  before: Row[],
  after: Row[],
  results: Map<string, string>,
) {
  const current = new Map(after.map((r) => [r.root, r]));
  const coverage = {
    before: before.length,
    remaining: 0,
    retired: 0,
    external: 0,
    unaccounted: 0,
    added: 0,
  };
  const terminal = q.db.prepare(
    "SELECT stage FROM deliveries WHERE project=? AND root=? AND stage IN ('merged','closed','superseded')",
  );
  const ledger: {
    root: string;
    job: string;
    state: string;
    outcome?: string | undefined;
    successor?: string | undefined;
  }[] = [];
  for (const row of before) {
    const { root, job } = row;
    const next = current.get(root);
    const outcome = results.get(root);
    current.delete(root);
    if (next) {
      coverage.remaining++;
      const successor = job !== next.job ? next.job : undefined;
      ledger.push({
        root,
        job,
        state: successor
          ? "replaced"
          : fingerprint(row) === fingerprint(next)
            ? "unchanged"
            : "changed",
        outcome,
        successor,
      });
    } else if (outcome === "merged" || outcome === "closed") {
      coverage.retired++;
      ledger.push({ root, job, state: "retired", outcome });
    } else {
      const stage = terminal.get(project, root)?.stage;
      if (stage) coverage.external++;
      else coverage.unaccounted++;
      ledger.push({
        root,
        job,
        state: stage ? "observed " + stage : "unaccounted",
        outcome,
      });
    }
  }
  for (const { root, job } of current.values()) {
    coverage.added++;
    ledger.push({ root, job, state: "added" });
  }
  return { coverage, ledger };
}

function progress(
  q: Queue,
  release: string,
  project: string,
  batch: string,
  target: Batch["targets"][number],
  outcome: string,
) {
  const sequence = outcome === "started" ? 1 : 2;
  const stream = digest(batch + ":" + target.pin);
  const id = stream + ":" + sequence;
  const now = Date.now();
  // Keep identities in the private batch. Only the outcome and opaque
  // event reference are needed for the supervisor timeline.
  save(
    q,
    batch + ":event:" + id,
    JSON.stringify({
      version: 1,
      id,
      stream,
      sequence,
      occurred: now,
      recorded: now,
      project,
      release,
      objective: target.root,
      attempt: target.job,
      request: target.request,
      evidence: target.pin,
      actor: "supervisor",
      reason: "upgrade",
      outcome,
    }),
  );
  q.event(target.job, "Recovery v1 " + outcome + " " + id);
}

function record(
  q: Queue,
  release: string,
  project: string,
  report: Report,
  phase: string,
  outcomes: string[] = [],
  comparison?: ReturnType<typeof reconcile>,
) {
  const { examined, held, counts, rows, token } = report;
  const retired = outcomes.filter(
    (o) => o === "closed" || o === "merged",
  ).length;
  const scheduled = outcomes.filter((o) => o === "scheduled").length;
  const summary = {
    ...(comparison && { coverage: comparison.coverage }),
    examined,
    held,
    counts,
    retired,
    scheduled,
    eligible: rows.filter(planKey).length,
    skipped: outcomes.length - retired - scheduled,
  };
  const epoch = key(release, project);
  save(
    q,
    epoch + ":" + phase,
    JSON.stringify({
      token,
      rows,
      summary,
      ledger: comparison?.ledger,
      at: Date.now(),
    }),
  );
  save(q, epoch, JSON.stringify(summary));
  save(q, "recovery-summary:" + project, JSON.stringify(summary));
  for (const r of rows) {
    if (r.before !== "held") continue;
    const { job, action, after, artifact, owner, delivery, attempts } = r;
    save(
      q,
      "recovery-note:" + job,
      JSON.stringify({
        action,
        assessment: r.assessment,
        after,
        owner,
        artifact,
        updated: delivery?.updated,
        ended: attempts.find((a) => a.job === job)?.ended,
      }),
    );
  }
  q.event(
    project,
    "Recovery " + phase.split(":")[0] + " " + JSON.stringify(summary),
  );
  return summary;
}

// Once per release and repository, separately from the scheduling loop.
// Observations never grant a receipt or mutate jobs and deliveries.
export function observeUpgrade(
  q: Queue,
  folder: string,
  release: string,
  active: () => boolean,
  read: Read = (items) => github(items, active, folder),
) {
  for (const project of projectNames) {
    if (!active()) return;
    const epoch = key(release, project);
    if (control(q, epoch)) continue;
    try {
      const report = snapshot(q, folder, project, read);
      q.tx(() => {
        if (active() && !control(q, epoch))
          record(q, release, project, report, "preview");
      });
    } catch {
      if (active())
        q.event(
          project,
          "Recovery preview unavailable. Inspect private inventory.",
        );
    }
  }
  if (active() && projectNames.every((p) => control(q, key(release, p))))
    save(q, "observed-upgrade:" + release, "yes");
}

type Batch = {
  limit: number;
  targets: {
    root: string;
    job: string;
    pin: string;
    request?: string | undefined;
  }[];
};
export function migrate(
  q: Queue,
  folder: string,
  release: string,
  project: string,
  token: string,
  limit: number,
  active: () => boolean,
  read: Read = (items) => github(items, active, folder),
  canSchedule = () => false,
  resume = pendingReplacement,
) {
  if (
    !projectNames.includes(project) ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 25 ||
    !/^([a-f0-9]{64})$/.test(token) ||
    !active()
  )
    throw Error(
      "Expected active release, project, preview token and limit 1–25",
    );
  const epoch = key(release, project);
  const batch = epoch + ":batch:" + token;
  const done = batch + ":done";
  const inspect = () => snapshot(q, folder, project, read);
  if (control(q, done)) return JSON.parse(control(q, done)!);
  if (!control(q, batch)) {
    const before = inspect();
    if (before.token !== token)
      throw Error("Preview changed. Inspect a fresh project report.");
    const targets = before.rows
      .filter(planKey)
      .slice(0, limit)
      .map((row) => ({
        root: row.root,
        job: row.job,
        pin: fingerprint(row),
        request: row.request,
      }));
    if (!targets.length) throw Error("No applicable outcomes or requests");
    q.tx(() => {
      if (!active()) throw Error("Release changed");
      if (control(q, batch)) return;
      save(q, batch, JSON.stringify({ limit, targets }));
      record(q, release, project, before, "before:" + token);
      for (const target of targets)
        progress(q, release, project, batch, target, "started");
    });
  }
  const plan: Batch = JSON.parse(control(q, batch)!);
  if (plan.limit !== limit) throw Error("Resume with the original limit");
  const outcomes: string[] = [];
  for (const target of plan.targets) {
    if (!active())
      throw Error("Release changed. Resume on the selected release.");
    const id = batch + ":" + target.pin;
    const finish = (result: string) => {
      save(q, id, result);
      progress(q, release, project, batch, target, result);
      // Replaying this batch must stay inert. A fresh preview must be
      // retryable even if a transient read failure left no lasting change.
      if (["changed", "disabled", "waiting"].includes(result))
        save(q, "recovery-skip:" + target.job, digest(id));
    };
    if (!control(q, id)) {
      const local = inventory(q.db, folder, project).filter(
        (i) => i.root === target.root,
      );
      const fresh = preview(local, read).rows[0];
      let result = "changed";
      if (fresh && fingerprint(fresh) === target.pin && active()) {
        if (fresh.after === "recheck") {
          if (!canSchedule()) result = "disabled";
          else {
            const next = resume(
              q,
              () => active() && canSchedule(),
              undefined,
              Date.now(),
              fresh.job,
              fresh.request,
            );
            result = next ? "scheduled" : "waiting";
          }
        } else {
          // Read Git and GitHub outside the write transaction. Repeat the
          // local comparison under BEGIN IMMEDIATE using that same evidence.
          q.tx(() => {
            if (!active() || control(q, id)) return;
            const check = inventory(
              q.db,
              folder,
              project,
              Date.now(),
              fresh,
            ).find((i) => i.root === fresh.root);
            if (!check || q.paused(project)) return;
            const row = preview(
              [check],
              () => new Map([[check.root, fresh.remote]]),
            ).rows[0]!;
            if (fingerprint(row) !== target.pin || !active()) return;
            const { job, delivery: d, remote, after } = row;
            if (
              !d ||
              !remote.at ||
              !remote.pr ||
              !["closed", "merged"].includes(after)
            )
              return;
            const moved = q.db
              .prepare(
                "UPDATE deliveries SET stage=?,updated=? WHERE job=? AND stage='held' AND updated=?",
              )
              .run(after, remote.at, job, d.updated);
            if (!moved.changes) return;
            const now = Date.now();
            q.db
              .prepare("INSERT OR REPLACE INTO pull_status VALUES(?,?,?,?)")
              .run(job, now, after, now);
            q.event(
              job,
              after === "closed"
                ? "PR #" + remote.pr + " closed without merge"
                : "Confirmed external merge on GitHub " + remote.sha,
            );
            finish(after);
          });
        }
      }
      q.tx(() => {
        if (!active()) throw Error("Release changed");
        if (control(q, id)) return;
        // A replacement can commit before its batch bookkeeping. Only
        // credit a successor backed by this exact preexisting receipt.
        if (
          target.request &&
          control(q, "replacement-receipt:" + target.request) ===
            control(q, "superseded:" + target.job) &&
          control(q, "superseded:" + target.job)
        )
          result = "scheduled";
        finish(result);
      });
    }
    outcomes.push(control(q, id)!);
  }
  const after = inspect();
  return q.tx(() => {
    if (!active()) throw Error("Release changed");
    if (control(q, done)) return JSON.parse(control(q, done)!);
    const before: Report = JSON.parse(control(q, epoch + ":before:" + token)!);
    const comparison = reconcile(
      q,
      project,
      before.rows,
      after.rows,
      new Map(plan.targets.map((t, i) => [t.root, outcomes[i]!])),
    );
    const summary = record(
      q,
      release,
      project,
      after,
      "after:" + token,
      outcomes,
      comparison,
    );
    save(q, done, JSON.stringify(summary));
    return summary;
  });
}
