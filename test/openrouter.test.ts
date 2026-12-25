import { test } from "node:test";
import assert from "node:assert/strict";
import { compareSummary, refreshWorkspace } from "../src/openrouter.ts";
import { sessionReport } from "../src/sessions.ts";
import { response } from "../src/session-reader.ts";
const now = Date.parse("2026-12-25T03:15:00Z");
const record = {
  generation_id: "gen-" + (now / 1000 - 5) + "-private",
  model: "deepseek/flash-test",
  created_at__hour: "2026-12-25 03:00:00",
  request_count: 1,
  tokens_total: 105,
  tokens_prompt: 90,
  tokens_completion: 15,
  cached_tokens: 40,
  reasoning_tokens: 7,
  total_usage: 0.015,
};
const page = (...data: (typeof record)[]) => ({
  data,
  metadata: { row_count: data.length, truncated: false },
});
test("truncated intervals split, duplicates fold, and a summary discrepancy never inflates counters", () => {
  let calls = 0;
  const report = refreshWorkspace(undefined, now, () => {
    if (!calls++)
      return { data: [], metadata: { row_count: 0, truncated: true } };
    return page(record);
  });
  assert.equal(calls, 3);
  assert.equal(report.entries.length, 1);
  assert.deepEqual(report.entries[0]?.point, [now - 5000, 90, 15, 40, 7]);
  assert(!JSON.stringify(report).includes("private"));
  assert.deepEqual(compareSummary(report.entries, page(record, record)), {
    requests: 1,
    tokens: 105,
  });
  assert.equal(report.entries.length, 1);
});
test("malformed and incomplete analytics responses never replace a valid report", () => {
  const prior = refreshWorkspace(undefined, now, () => page(record));
  for (const broken of [
    page({ ...record, tokens_total: 500 }),
    { data: [], metadata: { row_count: 1, truncated: false } },
    { data: [], metadata: { row_count: 0, truncated: true } },
  ]) {
    assert.throws(() => refreshWorkspace(prior, now + 1000, () => broken));
  }
  assert.equal(prior.entries[0]?.point[2], 15);
  const recent = refreshWorkspace(prior, now + 1000, () =>
    page({ ...record, cached_tokens: -1, reasoning_tokens: 17 }),
  );
  assert.deepEqual(recent.entries[0]?.point, [now - 5000, 90, 15, null, null]);
});
test("incremental sync preserves older entries and replaces recent settlements", () => {
  const prior = refreshWorkspace(undefined, now, () =>
    page(record, {
      ...record,
      generation_id: "earlier",
      created_at__hour: "2026-12-10 00:00:00",
    }),
  );
  const next = refreshWorkspace(prior, now + 300000, (from) => {
    assert.equal(from, now - 86400000);
    return page({ ...record, total_usage: 0.025 });
  });
  assert.equal(next.entries.length, 2);
  assert.equal(next.entries.find((e) => e.point[0] === now - 5000)?.usd, 0.025);
  const rebuilt = refreshWorkspace(next, now + 86400000, () => page());
  assert.equal(rebuilt.entries.length, 0);
});
test("matching Pi calls retain attribution, unmatched workspace and local requests remain distinct", () => {
  const workspace = refreshWorkspace(undefined, now, () =>
    page(record, { ...record, generation_id: "another-private-id" }),
  );
  const pi = (responseId: string) =>
    response(
      JSON.stringify({
        timestamp: new Date(now - 2000).toISOString(),
        message: {
          role: "assistant",
          responseId,
          model: "deepseek/alias",
          provider: "openrouter",
          usage: { input: 33, output: 1 },
        },
      }),
      "Pi",
      "tactus",
      "abc",
    )!;
  const local = {
    "tactus · Pi": {
      at: now,
      failed: false,
      entries: [pi(record.generation_id), pi("pending")],
      fingerprint: "test",
    },
  };
  const report = sessionReport(local, now, workspace);
  assert.equal(report.runs.length, 3);
  const points = report.runs.flatMap((r) => r.points);
  assert.equal(
    points.reduce((s, p) => s + p[1] + p[2], 0),
    244,
  );
  assert.equal(points.filter((p) => p[5] != null).length, 2);
  assert.equal(
    report.runs.find((r) => r.environment === "Workspace only")?.source,
    "Unknown client",
  );
  assert.equal(
    report.runs.find((r) => r.project === "tactus" && r.model === record.model)
      ?.points[0]?.[5],
    0.015,
  );
  assert.equal(sessionReport(local, now).runs.length, 1);
  assert(!JSON.stringify(report).includes("private"));
});
