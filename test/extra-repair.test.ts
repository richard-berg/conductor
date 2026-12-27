import test from "node:test";
import assert from "node:assert/strict";
import { Queue } from "../src/state.ts";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { scenario } from "./scenario.ts";
import { snapshots } from "../src/candidates.ts";
import { rememberBuild, recordExport } from "../src/inflight.ts";
import { resolvePanel, schedulePanel } from "../src/quality.ts";
import { authorizeRepair, extraRepair } from "../src/extra-repair.ts";
import {
  modelEffort,
  control,
  save,
  repair,
  flow,
  buildContext,
  onOutcome,
} from "../src/delivery.ts";
import { digest } from "../src/publisher.ts";
import { codexArgs } from "../src/host.ts";
import type { Task } from "../src/policy.ts";

const task: Task = {
  id: "board-example-1",
  base: "a".repeat(40),
  issue: 1,
  boardDigest: "b".repeat(64),
  work: "issue",
  kind: "build",
  project: "beancount-household",
  paths: ["README.md"],
  create: [],
  objective: "Improve example",
  priority: 1,
};
test("explicit Max follows the authorized builder through reconciliation while reviews stay xhigh", () => {
  const q = new Queue(":memory:");
  const feedback = "architecture review: fix the demonstrated failure";
  q.add(task);
  onOutcome(q, task, "review", "old", undefined, true);
  q.db.exec("UPDATE deliveries SET stage='repair',attempt=2");
  assert.equal(modelEffort(q, task), "max");
  assert.throws(() => authorizeRepair(q, task.id, digest("old"), () => true));
  q.db.prepare("INSERT INTO controls VALUES(?,?)").run(
    "extra-repair:" + task.id,
    JSON.stringify({
      job: task.id,
      hash: digest("old"),
      board: task.boardDigest,
      feedback: digest(feedback),
      effort: "max",
    }),
  );
  const refreshed = { ...task, id: "refresh-example", base: "c".repeat(40) };
  q.add(refreshed);
  q.db
    .prepare("UPDATE deliveries SET job=?,feedback=?,digest=?")
    .run(refreshed.id, feedback, digest("fresh"));
  assert.equal(modelEffort(q, task), "medium");
  assert.equal(modelEffort(q, refreshed), "max");
  assert.equal(extraRepair(q, refreshed, task.id, "different findings"), false);
  assert.equal(
    extraRepair(
      q,
      { ...refreshed, boardDigest: "d".repeat(64) },
      task.id,
      feedback,
    ),
    false,
  );
  const f = flow(q, refreshed)!;
  repair(q, refreshed, f, feedback, "fresh");
  const next: Task = JSON.parse(
    String(
      q.db.prepare("SELECT task FROM jobs ORDER BY rowid DESC LIMIT 1").get()!
        .task,
    ),
  );
  assert.equal(flow(q, next)!.attempt, 3);
  assert.match(buildContext(q, next), /demonstrated failure/);
  assert.equal(extraRepair(q, refreshed, task.id, feedback), false);
  assert.equal(modelEffort(q, next), "max");
  assert.equal(
    modelEffort(q, {
      ...next,
      kind: "audit",
      specialist: "architecture",
      id: "specialist",
      subject: next.id,
    }),
    "xhigh",
  );
  assert.equal(
    modelEffort(q, {
      ...next,
      kind: "review",
      id: next.id + "-review",
      parent: next.id,
    }),
    "xhigh",
  );
  assert.equal(modelEffort(q, { ...next, id: "unrelated" }), "medium");
  q.db
    .prepare("UPDATE deliveries SET stage='repair',digest=?")
    .run(digest("again"));
  repair(q, next, flow(q, next)!, feedback, "again");
  assert.equal(flow(q, next)?.stage, "held");
  q.db.close();
});
test("issue builds escalate on substantive corrections only, with Fast independent of effort", () => {
  const q = new Queue(":memory:");
  const launch = (t: Task, expected: string) => {
    const worker = t.kind === "build" ? "a".repeat(64) : undefined;
    const args = codexArgs(
      t.kind,
      "out",
      worker,
      Date.UTC(2026, 11, 26),
      modelEffort(q, t),
    );
    assert.equal(args[args.indexOf("--model") + 1], "gpt-6.3-astra");
    assert.equal(args[args.indexOf("--effort") + 1], expected);
    assert.equal(args[args.indexOf("--service-tier") + 1], "fast");
  };
  const build = { ...task };
  q.add(build);
  launch(build, "medium");
  onOutcome(q, build, "review", "patch", undefined, true);
  launch(build, "medium");
  for (const expected of ["xhigh", "max"]) {
    const f = flow(q, build)!;
    repair(q, build, f, "fix", "patch");
    const next = JSON.parse(
      String(
        q.db.prepare("SELECT task FROM jobs ORDER BY rowid DESC LIMIT 1").get()!
          .task,
      ),
    );
    Object.assign(build, next);
    launch(build, expected);
    launch(
      { ...build, kind: "review", parent: build.id, id: build.id + "-review" },
      "xhigh",
    );
    launch(
      {
        ...build,
        kind: "audit",
        specialist: "challenge",
        subject: build.id,
        id: "specialist",
      },
      "xhigh",
    );
    onOutcome(q, build, "review", "patch", undefined, true);
  }
  const f = flow(q, build)!;
  repair(q, build, f, "fix", "patch");
  assert.equal(flow(q, build)?.stage, "held");
  q.db
    .prepare("INSERT INTO refresh_conflicts VALUES(?,?,?,?)")
    .run(build.id, task.id, build.base, "[]");
  launch(build, "xhigh");
  q.db.prepare("DELETE FROM refresh_conflicts").run();
  launch(build, "max");
  const other: Task = {
    id: "other",
    project: task.project,
    base: task.base,
    priority: 1,
    objective: "Maintenance",
    kind: "build",
    paths: [],
    work: "maintenance",
  };
  launch(other, "xhigh");
  launch({ ...other, kind: "audit" }, "high");
  launch({ ...other, kind: "audit", planning: true }, "xhigh");
  q.db.close();
});

test("an actual unpublished specialist hold admits one exact board correction and no fourth writer", (ctx) => {
  const s = scenario(ctx);
  const repo = s.repo();
  const { git, cwd } = repo;
  repo.commit("initial");
  writeFileSync(join(cwd, "README.md"), "Original example\n");
  git("add", "README.md");
  git("commit", "-m", "example baseline");
  let build: Task = { ...task, base: git("rev-parse", "HEAD") };
  const root = build.id;
  const meter = {
    owner: "premium-1",
    at: s.now,
    windows: [
      {
        windowDurationMins: 10080,
        usedPercent: 5,
        resetsAt: s.now / 1000 + 500000,
      },
    ],
  };
  s.q.connect("premium-1", meter, s.now);
  s.q.add(build);
  const claim = () => s.q.claim("premium-1", meter, s.now);
  function complete(n: number) {
    const q = s.q;
    const writer = claim()!;
    assert.equal(writer.kind, "build");
    if (n === 0) assert.equal(writer.id, root);
    build = writer;
    rememberBuild(q, build);
    q.record(build.id, "model");
    writeFileSync(join(cwd, "README.md"), "Verified example " + n + "\n");
    git("add", "README.md");
    const bytes = git("diff", "--cached", build.base, "--", "README.md") + "\n";
    snapshots(build, false, cwd).save(bytes);
    recordExport(q, build, bytes);
    q.finish(
      build,
      "premium-1",
      "review",
      "verified",
      1,
      meter,
      undefined,
      s.now,
      () => {
        onOutcome(q, build, "review", bytes, undefined, true);
        schedulePanel(q, build);
      },
    );
    for (const row of q.db
      .prepare("SELECT task FROM jobs WHERE json_extract(task,'$.subject')=?")
      .all(build.id)) {
      const specialist: Task = JSON.parse(String(row.task));
      const fix = specialist.specialist === "architecture";
      q.recordLocal(specialist, "independent review");
      q.db
        .prepare("INSERT INTO panel_results VALUES(?,?,?,?,?)")
        .run(
          specialist.id,
          build.id,
          specialist.specialist!,
          fix ? "repair" : "complete",
          fix ? "Fix the demonstrated example failure " + n : "No concerns.",
        );
      resolvePanel(q, build.id);
    }
    assert.equal(flow(q, build)?.attempt, n);
    return bytes;
  }
  for (let n = 0; n < 2; n++) {
    const bytes = complete(n);
    const f = flow(s.q, build)!;
    assert.equal(f.stage, "repair");
    repair(s.q, build, f, f.feedback!, bytes);
  }
  const bytes = complete(2);
  const hash = digest(bytes);
  assert.equal(flow(s.q, build)?.stage, "held");
  s.restart();
  const grant = (value = hash, active = () => true) =>
    authorizeRepair(s.q, build.id, value, active, cwd);
  assert.throws(() => grant("0".repeat(64)));
  assert.throws(() => grant(hash, () => false));
  const q = s.q;
  for (const restriction of [
    "veto",
    "freeze",
    "rejected",
    "review-hold",
    "ambiguous",
    "single",
  ]) {
    q.db.exec("SAVEPOINT restriction");
    try {
      save(q, restriction + ":" + root, "operator");
      assert.throws(() => grant());
      assert.equal(control(q, "extra-repair:" + root), undefined);
      assert.equal(flow(q, build)?.stage, "held");
    } finally {
      q.db.exec("ROLLBACK TO restriction; RELEASE restriction");
    }
  }
  let reads = 0;
  assert.throws(() => grant(hash, () => ++reads === 1), /changed/);
  assert.equal(control(q, "extra-repair:" + root), undefined);
  assert.equal(flow(q, build)?.stage, "held");
  grant();
  const receipt = JSON.parse(control(q, "extra-repair:" + root)!);
  assert.equal(receipt.job, build.id);
  assert.equal(receipt.hash, hash);
  assert.equal(receipt.board, build.boardDigest);
  assert.equal(receipt.effort, "max");
  assert.equal(flow(q, build)?.stage, "repair");
  assert.equal(claim(), undefined);
  assert.throws(() => grant());
  s.restart();
  assert.throws(() => grant());
  const f = flow(s.q, build)!;
  assert.equal(f.attempt, 2);
  assert.equal(receipt.feedback, digest(f.feedback!));
  assert.equal(extraRepair(s.q, build, root, f.feedback!), true);
  assert.equal(extraRepair(s.q, build, root, "other findings"), false);
  assert.equal(
    extraRepair(s.q, { ...build, id: "unrelated" }, root, f.feedback!),
    false,
  );
  repair(s.q, build, f, f.feedback!, bytes);
  const consumed = JSON.parse(control(s.q, "extra-repair:" + root)!);
  assert.equal(consumed.seed.job, build.id);
  assert.equal(consumed.seed.hash, hash);
  assert.equal(extraRepair(s.q, build, root, f.feedback!), false);
  s.restart();
  complete(3);
  assert.equal(modelEffort(s.q, build), "max");
  assert.equal(flow(s.q, build)?.stage, "held");
  assert.equal(flow(s.q, build)?.attempt, 3);
  assert.equal(claim(), undefined);
  assert.throws(() => grant(digest(snapshots(build, false, cwd).read())));
  assert.equal(
    s.q.db.prepare("SELECT count(*) n FROM history WHERE phase='model'").get()
      ?.n,
    4,
  );
  assert.equal(s.q.db.prepare("SELECT count(*) n FROM revisions").get()?.n, 0);
  assert.deepEqual(s.effects, []);
});
