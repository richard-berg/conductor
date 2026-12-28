import { sessionAliases } from "../src/registry.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Queue } from "../src/state.ts";
import { activityReader, turnUsage } from "../src/activity.ts";
import { response, scan } from "../src/session-reader.ts";
import { sessionReport } from "../src/sessions.ts";

test("Codex counts completed turns once, including optional subsets only where known", () => {
  const usage = turnUsage();
  usage.add({
    input_tokens: 100,
    cached_input_tokens: 80,
    output_tokens: 30,
    reasoning_output_tokens: 12,
  });
  usage.add({
    input_tokens: 40,
    cached_input_tokens: 10,
    output_tokens: 10,
    reasoning_output_tokens: 1,
  });
  assert.deepEqual(usage.result(), {
    tokens: 180,
    split: { input: 140, cached: 90, output: 40, reasoning: 13 },
  });
  usage.add({ input_tokens: 1, cached_input_tokens: 2, output_tokens: 1 });
  assert.deepEqual(usage.result(), {
    tokens: 182,
    split: { input: 141, cached: null, output: 41, reasoning: null },
  });
  usage.add({ input_tokens: 12, output_tokens: -3 });
  assert.deepEqual(usage.result(), { tokens: 182, split: null });
});

test("activity combines held usage and legacy totals once and sees new reports during verification", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "conductor-test-")),
    q = new Queue(":memory:");
  t.after(() => {
    q.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const now = Date.now(),
    read = activityReader(q, dir);
  function job(id: string, tokens: number, at: number | null) {
    q.db
      .prepare(
        "INSERT INTO jobs(id,project,priority,lane,task,status,started,ended,tokens) VALUES(?, 'tactus',1,'premium-1',?,?,?,?,?)",
      )
      .run(
        id,
        JSON.stringify({
          kind: "audit",
          specialist: "architecture",
          objective: "SECRET",
          brief: { issue: 42 },
        }),
        at ? "held" : "verifying",
        (at ?? now) - 5000,
        at,
        tokens,
      );
    mkdirSync(join(dir, id));
  }
  job("old", 99, now - 31 * 86400000);
  job("held", 0, now - 500);
  job("historical", 44, now - 400);
  job("bad", 8, now - 600);
  job("active", 0, null);
  writeFileSync(
    join(dir, "held", "usage.json"),
    JSON.stringify({
      tokens: 32,
      at: now - 700,
      split: { input: 1, output: 4 },
    }),
  );
  writeFileSync(join(dir, "bad", "usage.json"), "{");
  const first = read(now);
  assert.equal(first.jobs.length, 3);
  assert.equal(first.jobs.find((j) => j.job === "held")?.split, null);
  assert(!JSON.stringify(first).includes("SECRET"));
  const split = { input: 55, output: 3, cached: 5, reasoning: null };
  writeFileSync(
    join(dir, "active", "usage.json"),
    JSON.stringify({ tokens: 58, split, at: now }),
  );
  const active = read(now).jobs.find((j) => j.job === "active")!;
  assert.deepEqual(active.split, split);
  assert.equal(active.issue, 42);
  assert.equal(active.role, "architecture");
  q.db.exec(
    "UPDATE jobs SET tokens=58, status='review',ended=" +
      now +
      " WHERE id='active'",
  );
  assert.equal(
    read(now).jobs.reduce((s, j) => s + j.tokens, 0),
    142,
  );
  assert.equal(read(now + 31 * 86400000).jobs.length, 0);
});

test("Claude counts cache creation and reads once, drops duplicate fragments and private fields", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "conductor-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const now = Date.now();
  const row = (n: number) =>
    JSON.stringify({
      timestamp: new Date(now).toISOString(),
      cwd: "PRIVATE",
      message: {
        id: "PRIVATE-ID",
        role: "assistant",
        model: "claude-test",
        content: "PRIVATE",
        usage: {
          input_tokens: 2,
          output_tokens: n,
          cache_creation_input_tokens: 8,
          cache_read_input_tokens: 90,
        },
      },
    });
  mkdirSync(join(dir, "C--Code-tactus"));
  writeFileSync(
    join(dir, "C--Code-tactus", "PRIVATE.jsonl"),
    [row(4), row(20), row(3), "{bad"].join("\n"),
  );
  const result = scan(dir, "Claude Code", "", "", now, sessionAliases);
  assert.equal(result.entries?.length, 1);
  assert.deepEqual(result.entries![0]!.point, [now, 100, 20, 90, null]);
  assert.equal(result.entries![0]!.project, "tactus");
  assert(!JSON.stringify(result).includes("PRIVATE"));
  assert.equal(
    scan(dir, "Claude Code", "", result.fingerprint, now, sessionAliases)
      .entries,
    null,
  );
});

test("Claude and Pi recognize bounded POSIX project folders without exposing unknown paths", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "session-folders-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const now = Date.now();
  const folders = [
    ["-home-PRIVATE--conductor-sessions-" + "a".repeat(32) + "-tactus-" + "a".repeat(32), "tactus"],
    ["-home-PRIVATE-Code-MondaySync", "monday-to-azure"],
    ["--home-PRIVATE-code-tactus-" + "a".repeat(32) + "--", "tactus"],
    ["-code-cantori-attendance", "cantori-attendance"],
    ["--root-Code-conductor--", "conductor"],
    ["--C--Code-tactus--", "tactus"],
    ["-home-PRIVATE-code-tactus-backup", "Other local"],
    ["--tmp-PRIVATE-code-tactus--", "Other local"],
    ["-home-PRIVATE-code-constructor", "Other local"],
    ["-home-PRIVATE-code-tactus-" + "b".repeat(31), "Other local"],
  ] as const;
  for (const [i, [folder]] of folders.entries()) {
    mkdirSync(join(dir, folder));
    writeFileSync(
      join(dir, folder, "PRIVATE.jsonl"),
      JSON.stringify({
        timestamp: new Date(now).toISOString(),
        message: {
          role: "assistant",
          id: String(i),
          responseId: String(i),
          model: "test",
          usage: {
            input: i + 1,
            output: 1,
            input_tokens: i + 1,
            output_tokens: 1,
          },
        },
      }),
    );
  }
  for (const source of ["Claude Code", "Pi"] as const) {
    const result = scan(dir, source, "", "", now, sessionAliases);
    assert.equal(result.entries?.length, folders.length);
    for (const e of result.entries!)
      assert.equal(e.project, folders[e.point[1] - 1]![1]);
    assert(!JSON.stringify(result).includes("PRIVATE"));
  }
});

test("Pi, OpenRouter and DeepSeek refer to one response even if a session was copied", () => {
  const at = Date.now();
  const row = {
    timestamp: new Date(at).toISOString(),
    message: {
      role: "assistant",
      responseId: "private",
      provider: "openrouter",
      model: "deepseek/deepseek-flash",
      usage: {
        input: 4,
        output: 20,
        cacheRead: 50,
        cacheWrite: 6,
        reasoning: 15,
        totalTokens: 80,
      },
    },
  };
  const entry = response(JSON.stringify(row), "Pi", "tactus", "abc")!;
  assert.deepEqual(entry.point, [at, 60, 20, 50, 15]);
  const saved = { at, failed: false, entries: [entry], fingerprint: "foo" };
  const snapshot = {
    "tactus · Pi": saved,
    "honest-onions · Pi": { ...saved, failed: true },
  };
  const report = sessionReport(snapshot, at);
  assert.equal(report.runs.length, 1);
  assert.equal(report.runs[0]?.provider, "OpenRouter");
  assert.equal(report.runs[0]?.environment, "Devcontainer");
  assert.equal(report.runs[0]?.points.length, 1);
  assert.equal(report.checks.filter((c) => !c.failed).length, 1);
  assert(!JSON.stringify(report).includes("private"));
  assert.equal(sessionReport(snapshot, at + 31 * 86400000).runs.length, 0);
});
