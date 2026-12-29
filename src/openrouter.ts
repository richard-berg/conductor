import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  conductorHome,
  linuxCredentialDirectory,
  privateFile,
} from "./host-paths.ts";
import { data } from "./writer.ts";
import { savePrivate } from "./monitoring.ts";
import { createHash } from "node:crypto";
import type { Point } from "./session-reader.ts";
const day = 86400000;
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
type Query = (from: number, to: number) => Page | Promise<Page>;
const count = (n: unknown): n is number =>
  Number.isSafeInteger(n) && Number(n) >= 0;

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
export async function refreshWorkspace(
  prior: Workspace | undefined,
  now: number,
  read: Query,
): Promise<Workspace> {
  const since = now - 30 * day;
  const rebuild = !prior?.full || now - prior.full >= day || prior.at > now;
  const from = rebuild ? since : Math.max(since, prior.at - day);
  const entries = new Map<string, Generation>();
  if (!rebuild)
    for (const e of prior.entries)
      if (e.point[0] >= since && e.point[0] < from) entries.set(e.key, e);
  async function load(start: number, end: number) {
    const { metadata, data } = await read(start, end);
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
      await load(start, mid);
      await load(mid, end);
      return;
    }
    for (const row of data) {
      const e = generation(row);
      if (e.point[0] >= since && e.point[0] <= now) entries.set(e.key, e);
    }
  }
  await load(from, now);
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

function enrollment() {
  const base = conductorHome();
  if (!base) return;
  try {
    const folder = join(base, "monitor"),
      path = join(folder, "openrouter.key");
    linuxCredentialDirectory(folder);
    if (!privateFile(path)) return;
    const stat = lstatSync(path, { bigint: true });
    return { path, version: [stat.dev, stat.ino, stat.ctimeNs].join(":") };
  } catch {
    return;
  }
}
const cache = join(data, "openrouter-usage.json");
export function readWorkspace(file = cache): Workspace | undefined {
  const config = enrollment();
  if (!config) return;
  try {
    const saved = JSON.parse(readFileSync(file, "utf8"));
    if (saved.version === config.version && Array.isArray(saved.entries))
      return saved;
  } catch {
    /* Wait for the first verified page. */
  }
  return { at: 0, full: 0, failed: true, entries: [] };
}

export async function collectWorkspace(active = () => true, file = cache) {
  const config = enrollment(),
    prior = readWorkspace(file);
  if (!config || !prior)
    return { configured: false, disabled: "No workspace collector configured" };
  const current = () => active() && enrollment()?.version === config.version;
  let next: Workspace;
  try {
    if (!current()) return;
    const token = readFileSync(config.path, "utf8").trim();
    if (!/^sk-or-[a-zA-Z0-9_-]+$/.test(token)) throw Error();
    async function query(
      from: number,
      to: number,
      summary = false,
    ): Promise<Page> {
      if (!current()) throw Error();
      const response = await fetch(
        "https://openrouter.ai/api/v1/analytics/query",
        {
          method: "POST",
          redirect: "error",
          signal: AbortSignal.timeout(25000),
          headers: {
            Authorization: "Bearer " + token,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            metrics: [
              "request_count",
              "tokens_total",
              ...(summary
                ? []
                : [
                    "tokens_prompt",
                    "tokens_completion",
                    "reasoning_tokens",
                    "cached_tokens",
                    "total_usage",
                  ]),
            ],
            dimensions: summary ? [] : ["generation_id", "model"],
            granularity: "hour",
            limit: 10000,
            time_range: {
              start: new Date(Math.floor(from / 1000) * 1000).toISOString(),
              end: new Date(Math.ceil(to / 1000) * 1000).toISOString(),
            },
          }),
        },
      );
      if (!response.ok) throw Error();
      return ((await response.json()) as { data: Page }).data;
    }
    next = await refreshWorkspace(prior, Date.now(), query);
    if (next.full === next.at) {
      try {
        next.difference = compareSummary(
          next.entries,
          await query(next.at - 30 * day, next.at, true),
        );
      } catch {
        next.difference = null;
      }
    }
  } catch {
    next = { ...prior, failed: true };
  }
  if (!current()) return;
  savePrivate(file, { ...next, version: config.version });
  return {
    configured: true,
    verified: !next.failed,
    generations: next.entries.length,
  };
}
