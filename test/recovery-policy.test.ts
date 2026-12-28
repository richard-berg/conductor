import test from "node:test";
import assert from "node:assert/strict";
import { scenario } from "./scenario.ts";
import { recoveryCycle } from "../src/recovery-policy.ts";
import {
  authority,
  blocked,
  checkRepairPatch,
  dispatchRecovery,
  effort,
  recoveryRoot,
} from "../src/main-repair.ts";
import { health, observe } from "../src/main-health.ts";
import { targetFor } from "../src/watch-main.ts";
import type { Endpoint } from "../src/publisher.ts";

const project = "honest-onions",
  target = targetFor(project)!;
const signal = "e".repeat(64),
  tip = "c".repeat(40);
const path = "apps/api/test/draft-concurrent.test.ts";
function enrollment(now: number) {
  return {
    project,
    repo: target.repo,
    repositoryId: target.repositoryId,
    branch: target.branch,
    workflow: target.workflow,
    repair: { job: "test", signal, tip, paths: [path], expires: now + 60000 },
    retest: { managed: true, operatorUpdates: false, expires: now + 30000 },
  };
}
const document = (...projects: unknown[]) =>
  JSON.stringify({ version: 1, projects });

test("recovery defaults and strict local enrollment", () => {
  const entry = enrollment(100);
  const lookup = (raw: string | undefined) =>
    recoveryCycle(
      () => raw,
      () => 100,
    )(project);
  assert.deepEqual(authority(project), { protect: true });
  const valid = lookup(document(entry))!;
  assert.ok(
    Object.isFrozen(valid) &&
      Object.isFrozen(valid.repair) &&
      Object.isFrozen(valid.repair!.paths) &&
      Object.isFrozen(valid.retest),
  );
  assert.throws(() => valid.repair!.paths.push("src/extra.ts"));
  assert.equal(valid.retest?.operatorUpdates, false);
  const assignment = "board-honest-onions-637";
  assert.equal(
    lookup(document({ ...entry, repair: { ...entry.repair, assignment } }))
      ?.repair?.assignment,
    assignment,
  );
  assert.equal(
    lookup(document({ ...entry, repair: undefined }))?.repair,
    undefined,
  );
  assert.equal(
    lookup(document({ ...entry, retest: undefined }))?.retest,
    undefined,
  );
  for (const raw of [
    undefined,
    "",
    "{",
    "null",
    "[]",
    document(),
    document(entry, entry),
    document(entry).replace('"version":1', '"version":2,"version":1'),
    document(entry).replace('"managed":true', '"managed":false,"managed":true'),
    document(entry).replace('"version":1', '"version":2'),
    document(entry).replace('"version":1', '"version":1,"__proto__":{}'),
    document(entry) + " ".repeat(65536),
  ])
    assert.equal(lookup(raw), undefined);
  for (const change of [
    { project: "unknown" },
    { project: "conductor" },
    { project: project.toUpperCase() },
    { repo: target.repo.toUpperCase() },
    { repositoryId: target.repositoryId + 1 },
    { workflow: target.workflow + 1 },
    { branch: "other" },
    { protect: false },
    { repair: null },
    { retest: {} },
    { retest: { ...entry.retest, managed: 1 } },
    { retest: { ...entry.retest, operatorUpdates: "true" } },
    { retest: { ...entry.retest, managed: false } },
    { retest: { ...entry.retest, expires: undefined } },
    { retest: { ...entry.retest, merge: true } },
  ])
    assert.equal(lookup(document({ ...entry, ...change })), undefined);
  for (const change of [
    { assignment: "" },
    { assignment: "main-fix-other" },
    { assignment: "../invalid" },
    { assignment: null },
    { signal: "e" },
    { signal: signal.toUpperCase() },
    { job: "other" },
    { tip: "abc" },
    { expires: "1000" },
    { expires: 100.5 },
    { expires: -1 },
    { expires: Number.MAX_SAFE_INTEGER },
    { paths: [] },
    { paths: [path, path] },
    { paths: [path, path.replace("draft", "Draft")] },
    { paths: [1, 2, 3, 4, 5].map((n) => `src/a${n}.ts`) },
    { publish: true },
  ])
    assert.equal(
      lookup(document({ ...entry, repair: { ...entry.repair, ...change } })),
      undefined,
    );
  for (const name of [
    "../secret.ts",
    "/src/a.ts",
    "src/../x.ts",
    "src//a.ts",
    "src/./a.ts",
    "src/*.ts",
    "src/a.ts:secret",
    "C:/src/a.ts",
    "src\\a.ts",
    "src/CON.ts",
    ".github/workflows/check.ts",
    "src/node_modules/a.ts",
    "src/hidden/.git/x.ts",
    "package.json",
    "src/a.py",
    "src/a.ts\n",
  ])
    assert.equal(
      lookup(
        document({ ...entry, repair: { ...entry.repair, paths: [name] } }),
      ),
      undefined,
      name,
    );
});

test("cycle snapshots cannot acquire, replace or restore withdrawn authority", () => {
  let now = 100;
  const entry = enrollment(now);
  let raw: string | undefined;
  const cycle = () =>
    recoveryCycle(
      () => raw,
      () => now,
    );
  const empty = cycle();
  raw = document(entry);
  assert.equal(empty(project), undefined);
  const resolve = cycle();
  const first = resolve(project)!;
  assert.equal(resolve(project)?.repair, first.repair);
  now = entry.retest.expires;
  assert.equal(resolve(project)?.retest, undefined);
  assert.equal(resolve(project)?.repair, first.repair);
  now = entry.repair.expires;
  assert.equal(resolve(project), undefined);
  now = 100;
  for (const replacement of [
    undefined,
    "{",
    document({ ...entry, retest: { ...entry.retest, operatorUpdates: true } }),
  ]) {
    raw = document(entry);
    const pinned = cycle();
    assert.ok(pinned(project));
    raw = replacement;
    assert.equal(pinned(project), undefined);
    raw = document(entry);
    assert.equal(pinned(project), undefined);
  }
  let failed = false;
  const error = recoveryCycle(
    () => {
      if (failed) throw Error("unreadable");
      return raw;
    },
    () => now,
  );
  failed = true;
  assert.equal(error(project), undefined);
});

for (const race of [
  "none",
  "withdraw",
  "replace",
  "expire",
  "pause",
  "inactive",
  "signal",
  "tip",
  "retest only",
  "absent",
  "stale health",
  "cached expiry",
  "reservation expiry",
  "competing rename",
]) {
  test(
    "production recovery dispatch checks repair authority at reservation: " +
      race,
    (t) => {
      const s = scenario(t);
      const entry = enrollment(s.now);
      if (race === "reservation expiry") entry.repair.expires = s.now + 1;
      if (race === "signal") entry.repair.signal = "d".repeat(64);
      if (race === "tip") entry.repair.tip = "d".repeat(40);
      let raw: string | undefined = document(
        race === "retest only" ? { ...entry, repair: undefined } : entry,
      );
      let active = true,
        prepared = 0,
        reads = 0;
      const clock = () => s.now;
      if (race === "absent") raw = undefined;
      for (const [id, sha] of [
        [1, "a".repeat(40)],
        [2, "b".repeat(40)],
        [3, tip],
      ] as const)
        observe(
          s.q,
          target,
          sha,
          [
            {
              id,
              sha,
              event: "push",
              attempt: 1,
              workflow: target.workflow,
              jobs: Object.fromEntries(
                target.jobs.map((job) => [
                  job,
                  id > 1 && job === "test" ? "failure" : "success",
                ]),
              ),
              signals: { test: signal },
            },
          ],
          s.now,
        );
      if (race === "stale health") {
        const next = health(s.q, target)!.next;
        s.advance(next - s.now + 1);
        entry.repair.expires = s.now + 60000;
        raw = document(entry);
      }
      const cycle = recoveryCycle(() => raw, clock);
      const cached = cycle(project);
      const resolve = (name: string) =>
        race === "cached expiry" && name === project ? cached : cycle(name);
      const api: Endpoint = <T>(url: string, method?: string): T => {
        assert.ok(!method || method === "GET");
        if (
          race === "competing rename" &&
          url === "pulls/87/files?per_page=100"
        )
          return [
            {
              status: "renamed",
              filename: "elsewhere.ts",
              previous_filename: path,
            },
          ] as T;
        assert.equal(url, "issues?state=open&per_page=100");
        reads++;
        if (race === "competing rename")
          return [
            { number: 87, title: "Move test", body: null, pull_request: {} },
          ] as T;
        return [] as T;
      };
      let reservationReads = 0;
      const send = () =>
        dispatchRecovery(s.q, () => active, {
          resolve,
          clock: () => {
            // Expose expiry on every second transaction reading, with rollback
            // between checks. No observed expiry may pass as fresh health alone.
            if (
              race === "reservation expiry" &&
              prepared &&
              s.q.db.isTransaction
            )
              return ++reservationReads % 2 === 0
                ? entry.repair.expires
                : s.now;
            return clock();
          },
          api: () => api,
          eligible(task) {
            prepared++;
            assert.deepEqual(task.paths, [path]);
            assert.equal(task.base, tip);
            if (race === "withdraw") raw = undefined;
            if (race === "replace")
              raw = document({
                ...entry,
                repair: { ...entry.repair, paths: ["src/other.ts"] },
              });
            if (race === "expire" || race === "cached expiry") s.advance(60000);
            if (race === "pause")
              s.q.db
                .prepare("INSERT INTO paused_projects VALUES(?)")
                .run(project);
            if (race === "inactive") active = false;
            return true;
          },
        });
      send();
      const expected = [
        "signal",
        "tip",
        "retest only",
        "absent",
        "stale health",
      ].includes(race)
        ? 0
        : 1;
      if (race === "competing rename")
        assert.equal(effort(s.q, project)?.reason, "Inspect competing PR #87");
      assert.equal(prepared, race === "competing rename" ? 0 : expected);
      assert.equal(reads, expected);
      if (race === "reservation expiry") {
        assert.ok(reservationReads >= 2);
        assert.ok(health(s.q, target)!.next >= entry.repair.expires);
      }
      assert.equal(s.q.status().length, race === "none" ? 1 : 0);
      assert.deepEqual(s.effects, []);
      if (race !== "none") return;
      const root = recoveryRoot(s.q, project)!;
      assert.ok(root && effort(s.q, project)?.grant);
      assert.equal(blocked(s.q, project, root, resolve(project), s.now), false);
      assert.equal(blocked(s.q, project, root), true);
      s.restart();
      send();
      assert.equal(s.q.status().length, 1);
      raw = document({
        ...entry,
        repair: { ...entry.repair, expires: entry.repair.expires + 1 },
      });
      const replacement = recoveryCycle(() => raw, clock)(project);
      assert.equal(blocked(s.q, project, root, replacement, s.now), true);
      assert.equal(blocked(s.q, project, "ordinary"), true);
    },
  );
}

for (const first of ["repair", "retest"] as const) {
  test(first + " expiry survives rollback independently", () => {
    let now = 100;
    const entry = enrollment(now);
    const other = first === "repair" ? "retest" : "repair";
    entry[first].expires = 200;
    entry[other].expires = 300;
    const raw = document(entry);
    const resolve = recoveryCycle(
      () => raw,
      () => now,
    );
    const initial = resolve(project)!;
    assert.ok(initial[first] && initial[other]);
    now = 200;
    assert.equal(resolve(project)?.[first], undefined);
    now = 100;
    assert.equal(resolve(project)?.[first], undefined);
    assert.equal(resolve(project)?.[other], initial[other]);
    now = 300;
    assert.equal(resolve(project), undefined);
    now = 100;
    assert.equal(resolve(project), undefined);
  });
}

test("snapshot time and invalid clock readings cannot confer authority", () => {
  const entry = enrollment(100);
  const raw = document(entry);
  let now = entry.repair.expires;
  const expired = recoveryCycle(
    () => raw,
    () => now,
  );
  now = 100;
  assert.equal(expired(project), undefined);
  for (const invalid of [NaN, Infinity, -1, 1.5]) {
    const resolve = recoveryCycle(
      () => raw,
      () => now,
    );
    assert.ok(resolve(project));
    now = invalid;
    assert.equal(resolve(project), undefined);
    now = 100;
    assert.equal(resolve(project), undefined);
  }
});

function repairDiff(name: string, body: string) {
  return `diff --git a/${name} b/${name}\nindex abc1234..def5678 100644\n--- a/${name}\n+++ b/${name}\n${body}\n`;
}

const fixtureBody = [
  "@@ -22,3 +22,4 @@",
  " const fixture = {",
  '   ports: ["result"],',
  '+  outputs: { result: "ready" },',
  " };",
].join("\n");

test("test repair admits only a matching static fixture output", () => {
  const valid = repairDiff(path, fixtureBody);
  assert.doesNotThrow(() => checkRepairPatch([path], valid));
  const python = "test_end_to_end.py";
  const pythonBody = [
    "@@ -22,3 +22,4 @@",
    " fixture = {",
    '     "ports": ["result"],',
    '+    "outputs": {"result": "ready"},',
    " }",
  ].join("\n");
  assert.doesNotThrow(() =>
    checkRepairPatch([python], repairDiff(python, pythonBody)),
  );
  for (const addition of [
    "if (process.env.CI) return;",
    "return;",
    "throw new Error();",
    "process.exit(0);",
    "/*",
    "outputs: { result: run() },",
    "outputs: { result: `value${run()}` },",
    'outputs: { other: "ready" },',
    'outputs: { result: "ready" }, disabled: true,',
    'outputs: { result: "ready" }, //',
    'outputs: { result: "ready" },\n+  return;',
  ]) {
    const body = fixtureBody.replace(
      'outputs: { result: "ready" },',
      () => addition,
    );
    assert.throws(
      () => checkRepairPatch([path], repairDiff(path, body)),
      /scope or coverage/,
      addition,
    );
  }
  for (const name of [
    path,
    "src/a.spec.ts",
    "src/__tests__/a.ts",
    "tests/a.js",
    "test_case.py",
    "lib/a_test.py",
  ]) {
    const bypass = repairDiff(
      name,
      "@@ -8,2 +8,3 @@\n test('concurrency', () => {\n+  if (process.env.CI) return;\n   verifyDraft();",
    );
    assert.throws(() => checkRepairPatch([name], bypass), /scope or coverage/);
  }
});

test("repair validates every file and rejects fixture deletion or extra hunks", () => {
  const source = "src/draft.ts";
  const ordinary = repairDiff(
    source,
    "@@ -1 +1 @@\n-const count = 0;\n+const count = 1;",
  );
  const fixture = repairDiff(path, fixtureBody);
  const second = "src/second.spec.ts";
  assert.throws(
    () =>
      checkRepairPatch(
        [path, second],
        fixture + repairDiff(second, fixtureBody),
      ),
    /scope or coverage/,
  );
  assert.doesNotThrow(() =>
    checkRepairPatch([source, path], ordinary + fixture),
  );
  for (const patch of [
    fixture + fixture,
    fixture + "@@ -40 +41 @@\n-run();\n+return;\n",
    fixture.replace("+  outputs", "-  verifyDraft();\n+  outputs"),
    fixture.replace("+22,4", "+22,5"),
    fixture.replace("100644", "100755"),
    fixture.replace("const fixture = {", "if (enabled) {"),
    ordinary + repairDiff(path, "@@ -1 +1 @@\n-run();\n+return;"),
    ordinary.replace("+const count = 1;", "+++expect(false);"),
    fixture + repairDiff("src/other.ts", "@@ -1 +1 @@\n-a\n+b"),
  ])
    assert.throws(
      () => checkRepairPatch([source, path], patch),
      /scope or coverage/,
    );
});
