import { test } from "node:test";
import assert from "node:assert/strict";
import { recoveryLines } from "../src/recovery-report.ts";
import { issueStatus } from "../src/issues.ts";
import { scenario } from "./scenario.ts";
import { onOutcome } from "../src/delivery.ts";
import { inventory, type Item } from "../src/inventory.ts";
import { preview } from "../src/recovery-preview.ts";
import { migrate, observeUpgrade } from "../src/upgrade.ts";
import type { Task } from "../src/policy.ts";

const project = "tactus",
  release = "release-a",
  sha = "a".repeat(40);
const task: Task = {
  id: "demo",
  project,
  base: sha,
  kind: "build",
  manual: true,
  paths: ["packages/db/src/bootstrap.ts"],
  priority: 1,
  objective: "Private evidence",
};
function fixture(ctx: test.TestContext) {
  const s = scenario(ctx);
  for (const id of [
    "first",
    "second",
    "blocked",
    "changed",
    "conflict",
    "waiting",
    "rejected",
  ]) {
    const t = { ...task, id };
    s.q.add(t);
    onOutcome(s.q, t, "review", "changes", undefined, true);
  }
  s.q.db
    .exec(`UPDATE jobs SET status='held';UPDATE deliveries SET stage='held',attempt=8,pr=33;
 INSERT INTO controls VALUES('freeze:rejected','1'),('ambiguous:blocked','yes');
 INSERT INTO panel_results VALUES('first','first','quality','changes','private details')`);
  const read = (rows: Item[]) =>
    new Map(
      rows.map((r) => [
        r.root,
        {
          state:
            r.root === "first"
              ? "merged"
              : r.root === "changed"
                ? "changed"
                : r.root === "conflict"
                  ? "conflict"
                  : r.root === "waiting"
                    ? "no PR"
                    : "closed",
          sha,
          at: 1000,
          pr: 33,
        },
      ]),
    );
  const report = () => preview(inventory(s.q.db, s.root, project), read);
  return { s, read, report };
}
test("shadow and bounded rollout preserve vetoes and review history across retries", (ctx) => {
  const { s, read, report } = fixture(ctx);
  const start = report();
  assert.equal(start.examined, 7);
  observeUpgrade(s.q, s.root, release, () => true, read);
  assert.deepEqual(report(), start);
  const run = () =>
    migrate(s.q, s.root, release, project, start.token, 1, () => true, read);
  run();
  s.restart();
  run();
  assert.equal(report().examined, 6);
  assert.equal(
    s.q.db
      .prepare("SELECT count(*) n FROM deliveries WHERE stage='merged'")
      .get()?.n,
    1,
  );
  assert.equal(
    s.q.db.prepare("SELECT decision FROM panel_results").get()?.decision,
    "changes",
  );
  const next = report();
  migrate(s.q, s.root, release, project, next.token, 5, () => true, read);
  assert.equal(report().examined, 5);
  assert.equal(s.q.db.prepare("SELECT count(*) n FROM jobs").get()?.n, 7);
  assert.equal(
    s.q.db
      .prepare(
        "SELECT count(*) n FROM controls WHERE name LIKE 'freeze:%' OR name LIKE 'ambiguous:%'",
      )
      .get()?.n,
    2,
  );
});

test("release switch between remote read and local commit stops the batch and resumes the same target set", (ctx) => {
  const { s, read, report } = fixture(ctx);
  const start = report();
  let active = true;
  assert.throws(
    () =>
      migrate(
        s.q,
        s.root,
        release,
        project,
        start.token,
        1,
        () => active,
        (rows) => {
          if (rows.length === 1) active = false;
          return read(rows);
        },
      ),
    /Release changed/,
  );
  assert.equal(report().examined, 7);
  s.restart();
  assert.throws(
    () =>
      migrate(s.q, s.root, release, project, start.token, 2, () => true, read),
    /original limit/,
  );
  migrate(s.q, s.root, release, project, start.token, 1, () => true, read);
  assert.equal(report().examined, 6);
});
test("a veto racing the last GitHub check prevents retirement and preserves unrelated progress", (ctx) => {
  const { s, read, report } = fixture(ctx);
  const start = report();
  const result = migrate(
    s.q,
    s.root,
    release,
    project,
    start.token,
    2,
    () => true,
    (rows) => {
      if (rows.length === 1 && rows[0]?.job === "first")
        s.q.db.exec("INSERT INTO controls VALUES('freeze:first','operator')");
      return read(rows);
    },
  );
  assert.equal(result.retired, 1);
  assert.equal(result.skipped, 1);
  assert.equal(
    s.q.db.prepare("SELECT stage FROM deliveries WHERE job='first'").get()
      ?.stage,
    "held",
  );
  assert.equal(
    s.q.db.prepare("SELECT stage FROM deliveries WHERE job='second'").get()
      ?.stage,
    "closed",
  );
  assert.equal(report().examined, 6);
});
test("stale preview refuses a different result without starting a batch", (ctx) => {
  const { s, read, report } = fixture(ctx);
  const start = report();
  s.q.db.exec("UPDATE deliveries SET head='other' WHERE job='first'");
  assert.throws(
    () =>
      migrate(s.q, s.root, release, project, start.token, 2, () => true, read),
    /Preview changed/,
  );
  assert.equal(report().examined, 7);
});
test("no-PR draft evidence stays private and stale recovery notes expire", (ctx) => {
  const s = scenario(ctx);
  const id = "board-tactus-71";
  const { manual, ...base } = task;
  s.q.add({
    ...base,
    id,
    paths: [],
    work: "issue",
    issue: 71,
    boardDigest: "b".repeat(64),
  });
  s.q.db
    .exec(`UPDATE jobs SET status='held',ended=100,reason='Original blocker';
 INSERT INTO controls VALUES('partial:board-tactus-71','{"state":"partial","paths":["secret-path"]}')`);
  const view = () =>
    issueStatus(s.q, s.now, 0, false, true, true, new Map()).find(
      (r) => r.issue === 71,
    )!;
  observeUpgrade(
    s.q,
    s.root,
    release,
    () => true,
    (items) =>
      new Map(
        items.map((i) => [i.root, { state: "no PR", requirements: "revised" }]),
      ),
  );
  const row = view();
  assert.match(row.detail, /unverified/);
  assert.match(row.detail, /Last recovery preview/);
  assert.match(row.reason, /Original blocker/);
  const report = recoveryLines(s.q).join("\n");
  assert.match(report, /tactus · examined 1/);
  assert.doesNotMatch(
    report + JSON.stringify(row),
    /Private evidence|secret-path/,
  );
  s.q.db.exec("UPDATE jobs SET ended=200");
  assert.doesNotMatch(view().detail, /Last recovery preview/);
});
test("ordinary draft closure can retire a historical specialist hold while uncertain writes and rejections remain separate", (ctx) => {
  const { s, read, report } = fixture(ctx);
  s.q.db
    .exec(`INSERT INTO controls VALUES('review-hold:second','held after failed tests'),('rejected:rejected','private reason');
 INSERT INTO panel_results VALUES('specialist','second','security','changes','private')`);
  const start = report();
  const second = start.rows.find((r) => r.job === "second")!;
  assert.equal(second.after, "closed");
  assert.ok(second.assessment.blockers.includes("independent findings"));
  const rejection = start.rows.find((r) => r.job === "rejected")!;
  assert.equal(rejection.after, "restricted");
  assert.ok(rejection.assessment.blockers.includes("rejected"));
  assert.equal(rejection.assessment.needsDecision, false);
  assert.equal(
    start.rows.find((r) => r.job === "blocked")?.after,
    "restricted",
  );
  migrate(s.q, s.root, release, project, start.token, 5, () => true, read);
  assert.equal(
    s.q.db
      .prepare("SELECT decision FROM panel_results WHERE job='specialist'")
      .get()?.decision,
    "changes",
  );
  assert.equal(
    s.q.db.prepare("SELECT stage FROM deliveries WHERE job='second'").get()
      ?.stage,
    "closed",
  );
  assert.equal(
    s.q.db
      .prepare(
        "SELECT count(*) n FROM controls WHERE name='review-hold:second'",
      )
      .get()?.n,
    1,
  );
});

test("account for concurrent retirements, arrivals and unexplained gaps across restart", (ctx) => {
  const { s, read, report } = fixture(ctx);
  const start = report();
  const run = () =>
    migrate(
      s.q,
      s.root,
      release,
      project,
      start.token,
      1,
      () => true,
      (rows) => {
        if (rows.length === 1) {
          s.q.db.exec(
            "UPDATE deliveries SET stage='closed' WHERE job='second'; DELETE FROM deliveries WHERE job='waiting'; UPDATE jobs SET status='complete' WHERE id='waiting'",
          );
          s.q.add({ ...task, id: "arrival" });
        }
        return read(rows);
      },
    );
  const summary = run();
  assert.deepEqual(summary.coverage, {
    before: 7,
    remaining: 4,
    retired: 1,
    external: 1,
    unaccounted: 1,
    added: 1,
  });
  const ledger = JSON.parse(
    String(
      s.q.db
        .prepare("SELECT value FROM controls WHERE name=?")
        .get("upgrade:" + release + ":" + project + ":after:" + start.token)
        ?.value,
    ),
  ).ledger;
  assert.equal(ledger.length, 8);
  assert.equal(
    ledger.find((r: { root: string }) => r.root === "waiting").state,
    "unaccounted",
  );
  assert.match(recoveryLines(s.q).join(" "), /unaccounted 1/);
  assert.doesNotMatch(recoveryLines(s.q).join(" "), /waiting|arrival|private/);
  s.restart();
  assert.deepEqual(run(), summary);
  const events = s.q.db
    .prepare(
      "SELECT detail FROM events WHERE job='first' AND detail LIKE 'Recovery v1 %' ORDER BY rowid",
    )
    .all();
  assert.equal(events.length, 2);
  assert.match(String(events[0]!.detail), /started/);
  assert.match(String(events[1]!.detail), /merged/);
});
test("a transient unavailable observation does not consume future previews", (ctx) => {
  const { s, read, report } = fixture(ctx);
  const start = report();
  const run = () =>
    migrate(
      s.q,
      s.root,
      release,
      project,
      start.token,
      1,
      () => true,
      (rows) => (rows.length === 1 ? new Map() : read(rows)),
    );
  const skipped = run();
  assert.equal(skipped.skipped, 1);
  s.restart();
  assert.deepEqual(run(), skipped);
  const fresh = report();
  assert.notEqual(fresh.token, start.token);
  const result = migrate(
    s.q,
    s.root,
    release,
    project,
    fresh.token,
    1,
    () => true,
    read,
  );
  assert.equal(result.retired, 1);
  assert.equal(report().examined, 6);
});
