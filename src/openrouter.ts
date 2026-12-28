import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, renameSync, writeFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { root, data, env } from "./host.ts";
import type { Point } from "./session-reader.ts";

const day = 86400000;
const cache = join(data, "openrouter-usage.json");
const secret =
  process.platform === "linux"
    ? undefined
    : join(
        process.env.LOCALAPPDATA ?? "",
        "Conductor",
        "secrets",
        "openrouter-readonly.dpapi",
      );
export type Generation = {
  key: string;
  model: string;
  point: Point;
  usd: number;
};
export type Workspace = {
  at: number;
  full: number;
  failed: boolean;
  entries: Generation[];
  difference?: { requests: number; tokens: number } | null;
};
type Row = {
  created_at__hour: string;
  generation_id: string;
  model: string;
  request_count: number;
  tokens_prompt: number;
  tokens_completion: number;
  tokens_total: number;
  cached_tokens: number | null;
  reasoning_tokens: number | null;
  total_usage: number;
};
type Page = {
  metadata: { row_count: number; truncated: boolean };
  data: Row[];
};
type Query = (from: number, to: number) => Page;
const count = (n: unknown): n is number =>
  Number.isSafeInteger(n) && Number(n) >= 0;

function query(from: number, to: number, summary = false): Page {
  if (!secret) throw Error("OpenRouter collection requires Windows DPAPI");
  const output = execFileSync(
    join(
      process.env.ProgramFiles ?? "C:\\Program Files",
      "PowerShell",
      "7",
      "pwsh.exe",
    ),
    [
      "-NoProfile",
      "-NonInteractive",
      "-File",
      join(root, "src/openrouter.ps1"),
      String(Math.floor(from / 1000)),
      String(Math.ceil(to / 1000)),
      ...(summary ? ["-Summary"] : []),
    ],
    {
      env: env(),
      windowsHide: true,
      timeout: 35000,
      stdio: "pipe",
      maxBuffer: 16 * 1024 * 1024,
      encoding: "utf8",
    },
  );
  return JSON.parse(output);
}

function generation(row: Row): Generation {
  const {
    tokens_prompt: input,
    tokens_completion: output,
    cached_tokens: cached,
    reasoning_tokens: reasoning,
    total_usage: usd,
    model,
    generation_id: id,
  } = row;
  const hour = Date.parse(row.created_at__hour.replace(" ", "T") + "Z");
  if (
    !count(hour) ||
    typeof id !== "string" ||
    !id ||
    typeof model !== "string" ||
    !/^~?[a-z0-9][a-z0-9._:/@-]{0,150}$/i.test(model) ||
    row.request_count !== 1 ||
    !count(input) ||
    !count(output) ||
    !count(row.tokens_total) ||
    row.tokens_total !== input + output ||
    !Number.isFinite(usd) ||
    usd < 0
  )
    throw Error("Incomplete OpenRouter counters");
  // Only use the more precise time when it falls in the reported UTC hour.
  const seconds = Number(/^gen-(\d{10})-/.exec(id)?.[1]) * 1000;
  const at = seconds >= hour && seconds < hour + 3600000 ? seconds : hour;
  return {
    key: createHash("sha256")
      .update("Pi|" + id)
      .digest("hex")
      .slice(0, 24),
    model,
    usd,
    point: [
      at,
      input,
      output,
      count(cached) && cached <= input ? cached : null,
      count(reasoning) && reasoning <= output ? reasoning : null,
    ],
  };
}

// Recheck recent settlements and rebuild the rolling history daily. An
// incomplete page must never turn into apparent missing traffic.
export function refreshWorkspace(
  prior: Workspace | undefined,
  now: number,
  read: Query = query,
): Workspace {
  const since = now - 30 * day;
  const rebuild = !prior?.full || now - prior.full >= day || prior.at > now;
  const from = rebuild ? since : Math.max(since, prior.at - day);
  const entries = new Map<string, Generation>();
  if (!rebuild)
    for (const e of prior.entries)
      if (e.point[0] >= since && e.point[0] < from) entries.set(e.key, e);
  function load(start: number, end: number) {
    const { metadata, data } = read(start, end);
    if (
      !Array.isArray(data) ||
      metadata.row_count !== data.length ||
      typeof metadata.truncated !== "boolean"
    )
      throw Error("Invalid analytics page");
    if (metadata.truncated) {
      if (end - start <= 3600000)
        throw Error("Too many generations in one hour");
      const mid = Math.floor((start + end) / 7200000) * 3600000;
      if (mid <= start || mid >= end)
        throw Error("Cannot split analytics page");
      load(start, mid);
      load(mid, end);
      return;
    }
    for (const row of data) {
      const e = generation(row);
      if (e.point[0] >= since && e.point[0] <= now) entries.set(e.key, e);
    }
  }
  load(from, now);
  return {
    at: now,
    full: rebuild ? now : prior.full,
    failed: false,
    entries: [...entries.values()],
    difference: prior?.difference ?? null,
  };
}

// Aggregate-only traffic has no generation ID. Display the last independent
// comparison without attributing the difference to any client or machine.
export function compareSummary(
  entries: Generation[],
  page: Pick<Page, "metadata"> & {
    data: Pick<Row, "request_count" | "tokens_total">[];
  },
) {
  if (
    page.metadata.truncated !== false ||
    page.metadata.row_count !== page.data.length ||
    page.data.some((r) => !count(r.request_count) || !count(r.tokens_total))
  )
    throw Error("Invalid summary");
  return {
    requests:
      page.data.reduce((n, r) => n + r.request_count, 0) - entries.length,
    tokens:
      page.data.reduce((n, r) => n + r.tokens_total, 0) -
      entries.reduce((n, r) => n + r.point[1] + r.point[2], 0),
  };
}

function version() {
  if (!secret) return;
  return statSync(secret, { throwIfNoEntry: false })?.mtimeMs;
}
export function readWorkspace(): Workspace | undefined {
  const keyVersion = version();
  if (!keyVersion) return;
  try {
    const saved = JSON.parse(readFileSync(cache, "utf8"));
    if (saved.version === keyVersion && Array.isArray(saved.entries))
      return saved;
  } catch {
    /* Not collected yet. */
  }
  return { at: 0, full: 0, failed: true, entries: [] };
}
export function collectWorkspace() {
  if (!secret)
    return { configured: false, disabled: "Windows DPAPI unavailable" };
  const stamp = version(),
    prior = readWorkspace();
  if (!stamp || !prior) return { configured: false };
  let next: Workspace;
  try {
    next = refreshWorkspace(prior, Date.now());
    if (next.full === next.at || prior.difference === undefined) {
      try {
        next.difference = compareSummary(
          next.entries,
          query(next.at - 30 * day, next.at, true),
        );
      } catch {
        next.difference = null;
      }
    }
  } catch {
    next = { ...prior, failed: true };
  }
  const temp = cache + "." + process.pid + ".tmp";
  writeFileSync(temp, JSON.stringify({ ...next, version: stamp }));
  renameSync(temp, cache);
  return {
    configured: true,
    verified: !next.failed,
    generations: next.entries.length,
  };
}
