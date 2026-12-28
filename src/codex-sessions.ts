import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  hash,
  localProject,
  sessionFiles,
  valid,
  type Entry,
  type Point,
} from "./session-reader.ts";

type Usage = Record<string, unknown>;
function counters(u: Usage | undefined) {
  const input = u?.input_tokens,
    output = u?.output_tokens;
  if (!valid(input) || !valid(output) || !valid(input + output)) return;
  const cached = u?.cached_input_tokens,
    reasoning = u?.reasoning_output_tokens;
  return {
    input,
    output,
    cached: valid(cached) && cached <= input ? cached : null,
    reasoning: valid(reasoning) && reasoning <= output ? reasoning : null,
  };
}
type Counts = NonNullable<ReturnType<typeof counters>>;
type Reading = {
  at: number;
  client: NonNullable<Entry["client"]>;
  project: string;
  model: string;
  total: Counts;
  last: Counts | undefined;
};

function clientOf(meta: Usage) {
  // Conductor workers use exec. Never import those rollouts or their children.
  if (
    meta.source === "exec" ||
    meta.originator === "codex_exec" ||
    (meta.model_provider && meta.model_provider !== "openai")
  )
    return;
  if (
    meta.originator === "Codex Desktop" ||
    meta.originator === "ChatGPT Desktop"
  )
    return "Codex Desktop";
  if (meta.originator === "codex-tui" || meta.source === "cli")
    return "Codex TUI";
}

function projectOf(cwd: unknown, aliases: Record<string, string>) {
  if (typeof cwd !== "string") return "Other local";
  const windows = /^c:[\\/]code[\\/]([^\\/]+)/i.exec(cwd)?.[1];
  if (windows) return localProject(windows, aliases);
  if (/(?:^|\/)\.\.?(?:\/|$)/.test(cwd)) return "Other local";
  const posix =
    /^\/(?:home\/\w[\w.-]{0,31}\/|root\/)?[Cc]ode\/([\w.-]+)(?:\/|$)/.exec(
      cwd,
    )?.[1];
  const session = /^\/home\/\w[\w.-]{0,31}\/\.conductor-sessions\/([a-f0-9]{32})\/([\w.-]+)-\1(?:\/|$)/.exec(cwd);
  return localProject(posix ?? session?.[2], aliases);
}

function collectFile(
  path: string,
  aliases: Record<string, string>,
  threads: Map<string, Reading[]>,
) {
  let thread: string | undefined, client: Reading["client"] | undefined;
  let model = "Codex · unknown",
    project = "Other local";
  for (const line of readFileSync(path, "utf8").split("\n")) {
    // Most of a rollout is conversation and tool output. Skip those records.
    if (!/"(?:session_meta|turn_context|token_count)"/.test(line)) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    } // Writer may still be appending.
    const p = row?.payload;
    if (!p) continue;
    if (row.type === "session_meta") {
      if (typeof p.id !== "string" || !p.id) return;
      // A fork can contain its parent's metadata. Keep the outer thread ID.
      if (thread && thread !== p.id) continue;
      thread = p.id;
      client = clientOf(p);
      if (!client) return;
      project = projectOf(p.cwd, aliases);
    } else if (row.type === "turn_context") {
      if (p.cwd) project = projectOf(p.cwd, aliases);
      model =
        typeof p.model === "string" &&
        /^(?:gpt-|codex-|o\d)[a-z0-9._-]{0,80}$/i.test(p.model)
          ? p.model
          : "Codex · unknown";
    } else if (
      thread &&
      client &&
      row.type === "event_msg" &&
      p.type === "token_count"
    ) {
      const total = counters(p.info?.total_token_usage);
      const at = Date.parse(row.timestamp);
      if (!total || !valid(at)) continue;
      if (!threads.has(thread)) threads.set(thread, []);
      threads
        .get(thread)!
        .push({
          at,
          client,
          project,
          model,
          total,
          last: counters(p.info?.last_token_usage),
        });
    }
  }
}

function subset(
  current: number | null,
  previous: number | null,
  limit: number,
) {
  if (current === null || previous === null) return null;
  const delta = current - previous;
  return valid(delta) && delta <= limit ? delta : null;
}

export function scanCodex(
  home: string,
  prior: string,
  now: number,
  aliases: Record<string, string>,
) {
  const since = now - 30 * 86400000;
  const files = sessionFiles(join(home, "sessions"), since);
  const archive = join(home, "archived_sessions");
  if (existsSync(archive)) files.push(...sessionFiles(archive, since));
  const fingerprint = hash(JSON.stringify(["posix", files, aliases]));
  if (fingerprint === prior) return { fingerprint, entries: null };

  // Merge copies and resumes before differencing, including any baseline
  // before the reporting window. Thread IDs distinguish child agents.
  const threads = new Map<string, Reading[]>();
  for (const file of files) collectFile(file.path, aliases, threads);
  const entries: Entry[] = [];
  for (const [thread, readings] of threads) {
    const job = hash("Codex|" + thread).slice(0, 12);
    let prev: Counts | undefined;
    for (const { at, client, project, model, total, last } of readings.sort(
      (a, b) => a.at - b.at,
    )) {
      const input = total.input - (prev?.input ?? 0);
      const output = total.output - (prev?.output ?? 0);
      if (input < 0 || output < 0 || !(input + output)) continue;
      // A fork or partial history can begin with inherited cumulative usage.
      const point: Point =
        !prev && last && last.input <= input && last.output <= output
          ? [at, last.input, last.output, last.cached, last.reasoning]
          : [
              at,
              input,
              output,
              subset(total.cached, prev ? prev.cached : 0, input),
              subset(total.reasoning, prev ? prev.reasoning : 0, output),
            ];
      prev = total;
      if (at < since || !(point[1] + point[2])) continue;
      entries.push({
        key: hash(["Codex", thread, total.input, total.output].join("|")),
        job,
        model,
        client,
        project,
        provider: "OpenAI",
        point,
      });
    }
  }
  return { fingerprint, entries };
}
