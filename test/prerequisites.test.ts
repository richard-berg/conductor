import test from "node:test";
import assert from "node:assert/strict";
import type { Task } from "../src/policy.ts";
import { enqueue, recordIntake } from "../src/intake.ts";
import { scenario } from "./scenario.ts";
import { prerequisiteWait } from "../src/intake.ts";
import { prerequisites } from "../src/prerequisites.ts";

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
