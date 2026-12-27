import test from "node:test";
import assert from "node:assert/strict";
import type { Task } from "../src/policy.ts";
import { enqueue, recordIntake } from "../src/intake.ts";
import { scenario } from "./scenario.ts";
import { prerequisiteWait } from "../src/intake.ts";
import { prerequisites, linkedState } from "../src/prerequisites.ts";

const issue = (issue: number, body: string): Task => ({
  project: "tactus",
  id: "board-tactus-" + issue,
  kind: "build",
  base: "a".repeat(40),
  priority: 1,
  issue,
  boardDigest: "b".repeat(64),
  work: "issue",
  paths: [],
  objective: "Untrusted requirements follow.\n" + JSON.stringify({ body }),
});
const sdk = issue(
  150,
  "**New package `@tactus/object-store`** (`packages/object-store`):\n- [ ] The PR justifies the dependencies: `@aws-sdk/client-s3` and `@aws-sdk/lib-storage` (Apache-2.0).",
);

test("an approved SDK is still absent from the consuming package", () => {
  const wait = prerequisiteWait(
    sdk,
    () => undefined,
    () => true,
  );
  assert.match(wait ?? "", /packages\/object-store.*direct/);
});

test("transitive, stale lock, unavailable image then one eligible continuation after restart", (ctx) => {
  const s = scenario(ctx);
  const task = issue(
    151,
    "Requires package @aws-sdk/client-s3 in packages/store",
  );
  const source = new Map([
    ["pnpm-lock.yaml", "packages:\n  '@aws-sdk/client-s3@1.0.0': {}"],
  ]);
  let loaded = false;
  const scan = () => {
    const reason = prerequisiteWait(
      task,
      (p) => source.get(p),
      () => loaded,
    );
    if (!reason && enqueue(s.q, task)) s.effect("queued", task.id);
    return reason;
  };
  assert.match(scan()!, /direct/);
  source.set(
    "packages/store/package.json",
    JSON.stringify({ dependencies: { "@aws-sdk/client-s3": "^1.0.0" } }),
  );
  assert.match(scan()!, /lockfile/);
  source.set(
    "pnpm-lock.yaml",
    "importers:\n  packages/store:\n    dependencies:\n      '@aws-sdk/client-s3':\n        specifier: ^1.0.0\n        version: 1.2.0",
  );
  assert.match(scan()!, /offline/);
  assert.equal(s.effects.length, 0);
  loaded = true;
  s.q.db.exec("INSERT INTO paused_projects VALUES('tactus')");
  scan();
  assert.equal(s.effects.length, 0);
  s.q.db.exec("DELETE FROM paused_projects");
  scan();
  s.restart();
  scan();
  assert.equal(s.effects.length, 1);
  assert.equal(s.q.db.prepare("SELECT count(*) n FROM deliveries").get()?.n, 0);
});
test("shared blockers have one identity and do not prevent unrelated work", () => {
  const body = "Requires export seed from packages/db/src/index.ts from #41";
  const a = issue(1, body),
    b = issue(2, body);
  const waits = new Map([
    ...prerequisites(a, () => undefined),
    ...prerequisites(b, () => undefined),
  ]);
  assert.equal(waits.size, 1);
  assert.match([...waits.values()][0]!, /#41/);
  assert.equal(
    prerequisiteWait(a, () => "export { seed } from './seed';"),
    undefined,
  );
  assert.match(
    prerequisiteWait(
      issue(3, "Requires contract docs/api.md"),
      () => undefined,
    )!,
    /docs\/api/,
  );
  assert.equal(
    prerequisiteWait(issue(4, "Build a page"), () => undefined),
    undefined,
  );
});
test("external measurement remains separate from local checks and a revised follow-up", () => {
  assert.match(
    prerequisiteWait(
      issue(122, "- [ ] Measure throughput on the homelab"),
      () => undefined,
    )!,
    /benchmark/,
  );
  assert.equal(
    prerequisiteWait(
      issue(122, "Complete the homelab benchmark in #272 before running k6."),
      () => undefined,
    ),
    undefined,
  );
});
test("one outstanding shared prerequisite per project across scans", (ctx) => {
  const s = scenario(ctx);
  const rows = [1, 2].map((issue) => ({
    issue,
    decision: "Prerequisite • land shared helper via #41",
  }));
  recordIntake(s.q, "tactus", rows, s.now);
  s.restart();
  recordIntake(s.q, "tactus", rows, s.now);
  assert.equal(
    s.q.db
      .prepare(
        "SELECT count(*) n FROM events WHERE detail LIKE '%shared helper%'",
      )
      .get()?.n,
    1,
  );
});
test("draft contracts and linked work require positive evidence on the target", () => {
  const task = issue(
    20,
    "## Prerequisites\n- Contract: `docs/model.md`\n- #45\n- PR #83\n## Examples\n- #123",
  );
  const draft = prerequisites(task, () => "# Model\n**Status:** Draft");
  assert.match([...draft.values()].join(" "), /docs\/model.md/);
  assert.equal(draft.size, 3);
  const open = prerequisites(task, () => "Status: approved", undefined, {
    linked: (n) => (n === 45 ? "complete" : "closed without merge"),
  });
  assert.equal(open.size, 1);
  assert.match([...open.values()].join(" "), /#83.*closed without merge/);
  const done = prerequisites(task, () => "Status: approved", undefined, {
    linked: () => "complete",
  });
  assert.equal(done.size, 0);
});
test("resolve workspace entry points by package name and fail closed on ambiguous evidence", () => {
  const t = issue(1, "- [ ] Requires export `seed` from `@acme/db` via #41.");
  const files = new Map([
    [
      "packages/db/package.json",
      JSON.stringify({ name: "@acme/db", exports: { ".": "./src/index.ts" } }),
    ],
    ["packages/db/src/index.ts", "// export const seed = 1"],
  ]);
  const check = () =>
    prerequisiteWait(t, (p) => files.get(p), undefined, {
      files: [...files.keys()],
    });
  assert.match(check()!, /seed.*#41/);
  files.set("packages/db/src/index.ts", "export function seed() {}");
  assert.equal(check(), undefined);
  files.set(
    "packages/db/package.json",
    JSON.stringify({
      name: "@acme/db",
      exports: { ".": { custom: "./lib/file" } },
    }),
  );
  assert.match(check()!, /uncertain/i);
});
test("two mixed prerequisite lists group the common blocker once through restart", (ctx) => {
  const s = scenario(ctx);
  const rows = [
    issue(
      1,
      "Requires helper packages/db/src/shared.ts from #41\nRequires contract docs/api.md",
    ),
    issue(2, "Requires helper packages/db/src/shared.ts from #41"),
  ].map((t) => ({
    issue: t.issue!,
    decision: prerequisiteWait(t, () => undefined)!,
    prerequisites: [...prerequisites(t, () => undefined)],
  }));
  recordIntake(s.q, "tactus", rows, s.now);
  s.restart();
  recordIntake(s.q, "tactus", rows.reverse(), s.now + 1);
  const events = s.q.db
    .prepare("SELECT detail FROM events WHERE detail LIKE '%shared.ts%'")
    .all();
  assert.equal(events.length, 1);
  assert.match(String(events[0]?.detail), /#1, #2/);
  assert.doesNotMatch(String(events[0]?.detail), /api.md/);
});
test("a closed PR, rejected issue and an unrelated merge cannot satisfy a linked requirement", () => {
  const merged = {
    number: 42,
    __typename: "PullRequest",
    state: "MERGED",
    baseRefName: "main",
    mergeCommit: { oid: "a".repeat(40) },
  };
  const link = (item: Parameters<typeof linkedState>[0], onTip = true) =>
    linkedState(item, 42, false, "main", () => onTip);
  assert.equal(link(merged), "complete");
  assert.equal(link({ ...merged, state: "CLOSED" }), "closed without merge");
  assert.equal(link({ ...merged, baseRefName: "next" }), "uncertain");
  assert.equal(link(merged, false), "uncertain");
  assert.equal(link({ ...merged, number: 43 }), "uncertain");
  const closed = {
    number: 42,
    __typename: "Issue",
    state: "CLOSED",
    stateReason: "NOT_PLANNED",
  };
  assert.equal(link(closed), "closed without completion");
  assert.equal(link({ ...closed, stateReason: "COMPLETED" }), "complete");
  assert.equal(
    linkedState(
      { ...closed, stateReason: "COMPLETED" },
      42,
      true,
      "main",
      () => true,
    ),
    "uncertain",
  );
});
test("planned checks exclude fenced examples and hold malformed requirements for inspection", () => {
  const task = issue(
    20,
    "## Prerequisites\n~~~\nRequires helper missing.ts\n~~~\n- [x] #49\n## Commentary\nRelated to #50",
  );
  assert.equal(prerequisites(task, () => undefined).size, 0);
  assert.match(
    prerequisiteWait(issue(30, "Requires contract ../outside"), () =>
      assert.fail("untrusted path"),
    )!,
    /uncertain/i,
  );
  assert.match(
    prerequisiteWait(
      issue(31, "Requires contract for pending API decision"),
      () => undefined,
    )!,
    /uncertain/i,
  );
});
test("mixed blockers suppress only their dependents and resume once as each prerequisite lands", async (ctx) => {
  const s = scenario(ctx);
  const file = "Requires helper packages/db/src/setup.ts from #41";
  const tasks = [
    issue(11, file),
    issue(12, file + "\n- Depends on #50"),
    issue(13, "Requires contract docs/model.md"),
    issue(14, "Independent work"),
  ];
  const files = new Map([["docs/model.md", "Status: Draft"]]);
  let linked = false;
  const allowed = (t: Task) =>
    !prerequisites(t, (p) => files.get(p), undefined, {
      linked: () => (linked ? "complete" : "open"),
    }).size;
  const step = async () => {
    for (const t of tasks)
      if (allowed(t) && enqueue(s.q, t)) s.reply(t.id, "held");
    await s.workers(1, allowed);
    return s.effects.map((e) => (e.value as { id: string }).id);
  };
  assert.deepEqual(await step(), [tasks[3]!.id]);
  files.set("packages/db/src/setup.ts", "export const setup=1");
  assert.deepEqual(await step(), [tasks[3]!.id, tasks[0]!.id]);
  s.restart();
  linked = true;
  assert.equal((await step()).length, 3);
  files.set("docs/model.md", "Status: accepted");
  assert.equal((await step()).length, 4);
  s.restart();
  assert.equal((await step()).length, 4);
  assert.equal(s.q.db.prepare("SELECT count(*) n FROM deliveries").get()?.n, 0);
});
