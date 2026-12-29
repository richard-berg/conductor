import assert from "node:assert/strict";
import test from "node:test";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
  chmodSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureStatus, exportUsage } from "../src/usage-export.ts";
import { collectSessions, sessionReport } from "../src/sessions.ts";

test("developer exports counters only across environments, with distinct quota and no Docker access", (t) => {
  const home = mkdtempSync(join(tmpdir(), "usage-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  t.mock.property(process, "env", { HOME: home });
  const at = Date.now(),
    timestamp = new Date(at).toISOString(),
    reset = Math.floor(at / 1000) + 100;
  const log = (dir: string, ...rows: unknown[]) => {
    const path = join(home, dir);
    mkdirSync(path, { recursive: true });
    writeFileSync(
      join(path, "PRIVATE.jsonl"),
      rows.map((r) => JSON.stringify(r)).join("\n"),
    );
  };
  log(".claude/projects/demo", {
    timestamp,
    message: {
      role: "assistant",
      id: "PRIVATE",
      model: "claude-test",
      content: "PRIVATE",
      usage: { input_tokens: 1, output_tokens: 2 },
    },
  });
  log(".pi/agent/sessions/demo", {
    timestamp,
    message: {
      role: "assistant",
      responseId: "PRIVATE",
      model: "test",
      provider: "openrouter",
      usage: { input: 10, output: 20 },
    },
  });
  log(
    ".codex/sessions/demo",
    { type: "session_meta", payload: { id: "PRIVATE", source: "cli" } },
    {
      type: "event_msg",
      timestamp,
      payload: {
        type: "token_count",
        info: { total_token_usage: { input_tokens: 7, output_tokens: 8 } },
      },
    },
  );
  captureStatus(
    JSON.stringify({
      transcript_path: "PRIVATE",
      rate_limits: {
        five_hour: { used_percentage: 0, resets_at: reset },
        seven_day: { used_percentage: 101, resets_at: reset },
      },
    }),
    at,
  );
  const report = exportUsage("tactus", at);
  assert(!JSON.stringify(report).includes("PRIVATE"));
  assert.deepEqual(report.claude, {
    at,
    windows: [{ hours: 5, used: 0, reset }],
  });
  const file = join(home, "saved"),
    folder = join(home, "dev"),
    drop = join(folder, "usage.json");
  mkdirSync(folder);
  chmodSync(folder, 0o2750);
  const enroll = () => ({ dev: process.getuid!(), laptop: process.getuid!() });
  const read = (now = at) => {
    collectSessions(() => true, file, home, now, enroll);
    const saved = readFileSync(file, "utf8");
    assert(!saved.includes("PRIVATE"));
    return sessionReport(JSON.parse(saved), now);
  };
  writeFileSync(drop, JSON.stringify({ ...report, secret: "PRIVATE" }));
  chmodSync(drop, 0o640);
  const first = read();
  assert.equal(first.checks.length, 6);
  assert.equal(first.checks.filter((c) => !c.failed).length, 3);
  assert.deepEqual(first.checks[0]?.claude, report.claude);
  assert.equal(first.runs.length, 3);
  assert(
    first.runs.every((r) => r.project === "tactus" && r.environment === "dev"),
  );
  writeFileSync(
    drop,
    JSON.stringify({
      ...report,
      at: at + 10,
      usage: { Pi: [{ ...report.usage.Pi![0], job: "PRIVATE" }] },
    }),
  );
  assert.equal(read(at + 10).runs.length, 3);
  assert(read(at + 10).checks.every((c) => c.failed));
  writeFileSync(drop, JSON.stringify({ ...report, at: at + 100000 }));
  assert(read().checks.every((c) => c.failed));
  rmSync(drop);
  symlinkSync(file, drop);
  assert(read().checks.every((c) => c.failed));
  assert.equal(read(at + 31 * 86400000).runs.length, 0);
});
