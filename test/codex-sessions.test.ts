import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { scanCodex } from "../src/codex-sessions.ts";
import { sessionReport } from "../src/sessions.ts";

const now = Date.now();
function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "codex-sessions-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "sessions", "2026"), { recursive: true });
  mkdirSync(join(dir, "archived_sessions"));
  function write(name: string, ...lines: object[]) {
    writeFileSync(
      join(dir, name + ".jsonl"),
      lines.map((line) => JSON.stringify(line)).join("\n") + '\n{"partial"',
    );
  }
  const read = (prior = "") =>
    scanCodex(dir, prior, now, { conductor: "conductor" });
  return { write, read };
}
function meta(originator: string, id = "PRIVATE-thread", source = "vscode") {
  return {
    type: "session_meta",
    payload: {
      id,
      originator,
      source,
      model_provider: "openai",
      cwd: "C:\\Code\\conductor-" + "a".repeat(32),
      creator_account_id: "PRIVATE",
    },
  };
}
const context = {
  type: "turn_context",
  payload: { model: "gpt-test", instructions: "PRIVATE" },
};
function usage(n: number) {
  return {
    input_tokens: 10 * n,
    output_tokens: 2 * n,
    cached_input_tokens: 5 * n,
    reasoning_output_tokens: n,
  };
}
function event(ms: number, total: object | null, last?: object) {
  return {
    timestamp: new Date(now + ms).toISOString(),
    type: "event_msg",
    payload: {
      type: "token_count",
      info: { total_token_usage: total, last_token_usage: last },
      rate_limits: { token: "PRIVATE" },
    },
  };
}

test("one thread across clients and archived copies contributes only new tokens at each response", (t) => {
  const { read, write } = fixture(t);
  write(
    "sessions/2026/tui",
    meta("codex-tui"),
    context,
    { type: "response_item", payload: { content: "PRIVATE" } },
    event(-400, usage(2), usage(2)),
    event(-300, usage(2), usage(2)),
  );
  write(
    "archived_sessions/resume",
    meta("Codex Desktop"),
    context,
    event(-200, usage(2), usage(2)),
    event(-100, usage(5), usage(3)),
  );
  write(
    "sessions/exec",
    meta("codex_exec", "job", "exec"),
    event(-1, usage(100)),
  );
  write(
    "sessions/helper",
    meta("codex_exec", "agent", "subagent"),
    event(-1, usage(100)),
  );
  const result = read();
  assert.equal(read(result.fingerprint).entries, null);
  assert.deepEqual(read(), result);
  assert(!JSON.stringify(result).includes("PRIVATE"));
  const snapshot = {
    "Windows · Local Codex": {
      ...result,
      entries: result.entries!,
      at: now,
      failed: false,
    },
  };
  const report = sessionReport(snapshot, now);
  assert.deepEqual(
    report.runs.map((r) => [r.source, r.project, r.model, r.points]),
    [
      ["Codex TUI", "conductor", "gpt-test", [[now - 400, 20, 4, 10, 2]]],
      ["Codex Desktop", "conductor", "gpt-test", [[now - 100, 30, 6, 15, 3]]],
    ],
  );
  assert.equal(report.runs[0]?.job, report.runs[1]?.job);
  assert.equal(sessionReport(snapshot, now + 31 * 86400000).runs.length, 0);
  assert(!JSON.stringify(report).includes("PRIVATE"));
});

test("Codex attributes POSIX checkout and worktree paths only under known Code roots", (t) => {
  const { read, write } = fixture(t);
  const start = meta("codex-tui");
  start.payload.cwd = "/home/PRIVATE/Code/conductor/src";
  const paths = [
    "/code/conductor-" + "b".repeat(32) + "/test",
    "/root/code/conductor",
    "/home/PRIVATE/.conductor-sessions/" + "a".repeat(32) + "/conductor-" + "a".repeat(32),
    "/home/PRIVATE/Code/conductor-extra",
    "/tmp/PRIVATE/Code/conductor",
    "/home/PRIVATE/other/conductor",
    "/home/PRIVATE/Code/conductor/../other",
    "/home/PRIVATE/Code/constructor",
    "code/conductor",
  ];
  write(
    "sessions/posix",
    start,
    event(-50, usage(1)),
    ...paths.flatMap((cwd, i) => [
      { type: "turn_context", payload: { cwd } },
      event(-40 + i, usage(i + 2)),
    ]),
  );
  const result = read();
  assert.deepEqual(
    result.entries!.map((e) => e.project),
    ["conductor", "conductor", "conductor", "conductor", ...Array(6).fill("Other local")],
  );
  assert(!JSON.stringify(result).includes("PRIVATE"));
});

test("Codex respects pre-window and inherited baselines, missing counters and optional subsets", (t) => {
  const { read, write } = fixture(t);
  write(
    "sessions/before",
    meta("codex-tui", "PRIVATE-a", "cli"),
    event(-31 * 86400000, usage(5)),
    event(-500, usage(6)),
    event(-400, null),
    event(-350, { input_tokens: -5, output_tokens: 8 }),
    event(-300, {
      input_tokens: 70,
      output_tokens: 14,
      cached_input_tokens: 100,
    }),
    event(-200, usage(8)),
  );
  write(
    "sessions/fork",
    meta("ChatGPT Desktop", "PRIVATE-b"),
    meta("codex-tui", "PRIVATE-parent"),
    { type: "turn_context", payload: { cwd: "PRIVATE", model: "PRIVATE" } },
    event(-100, usage(10), usage(2)),
  );
  const result = read();
  assert.deepEqual(
    result.entries!.map((e) => e.point),
    [
      [now - 500, 10, 2, 5, 1],
      [now - 300, 10, 2, null, null],
      [now - 200, 10, 2, null, null],
      [now - 100, 20, 4, 10, 2],
    ],
  );
  assert.equal(result.entries!.at(-1)?.client, "Codex Desktop");
  assert.equal(result.entries!.at(-1)?.project, "Other local");
  assert(!JSON.stringify(result).includes("PRIVATE"));
});
