import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const script = readFileSync(
  new URL("../src/table-tools.js", import.meta.url),
  "utf8",
);
const records = [
  { values: ["Job 10", 33, "2026-11-01"], search: "PR #33 Ready" },
  { values: ["Job 1", null, "2026-12-02"], search: "No PR" },
  { values: ["Job 2", 9, "2026-12-01"], search: "PR #9 Held" },
];
const select = runInNewContext(script + "\ntableTools.select") as (
  rows: typeof records,
  query: string,
  column: number | null,
  order: number,
) => typeof records;

test("sort numbers, numbered titles and dates without losing default order", () => {
  const names = (column: number | null, order: number) =>
    select(records, "", column, order).map((r) => r.values[0]);
  assert.deepEqual(names(0, 1), ["Job 1", "Job 2", "Job 10"]);
  assert.deepEqual(names(1, 1), ["Job 2", "Job 10", "Job 1"]);
  assert.deepEqual(names(1, -1), ["Job 10", "Job 2", "Job 1"]);
  assert.deepEqual(names(2, -1), ["Job 1", "Job 2", "Job 10"]);
  assert.deepEqual(names(null, 1), ["Job 10", "Job 1", "Job 2"]);
});

test("filter across displayed GitHub links and raw values before sorting", () => {
  assert.deepEqual(select(records, "  HELD   #9  2026-12 ", 0, -1), [
    records[2],
  ]);
  assert.deepEqual(select(records, "PR #", 1, 1), [records[2], records[0]]);
  assert.deepEqual(select(records, "ready #9", null, 1), []);
  assert.deepEqual(select(records, "  ", null, 1), records);
});
