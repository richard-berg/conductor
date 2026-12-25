import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Queue } from "./state.ts";

const count = (n: unknown): n is number =>
  Number.isSafeInteger(n) && Number(n) >= 0;
type Breakdown = {
  input: number;
  output: number;
  cached: number | null;
  reasoning: number | null;
};
type Usage = { tokens: number; split: Breakdown | null };

// Codex reports cached input and reasoning output as subsets of the totals.
// If any turn lacks an optional counter, omit that counter for the whole job.
export function turnUsage() {
  let input = 0,
    output = 0,
    cached: number | null = 0,
    reasoning: number | null = 0,
    complete = true;
  return {
    add(u?: Record<string, unknown>) {
      if (!count(u?.input_tokens) || !count(u?.output_tokens)) {
        complete = false;
        return;
      }
      input += u.input_tokens;
      output += u.output_tokens;
      cached =
        cached !== null &&
        count(u.cached_input_tokens) &&
        u.cached_input_tokens <= u.input_tokens
          ? cached + u.cached_input_tokens
          : null;
      reasoning =
        reasoning !== null &&
        count(u.reasoning_output_tokens) &&
        u.reasoning_output_tokens <= u.output_tokens
          ? reasoning + u.reasoning_output_tokens
          : null;
    },
    result(): Usage {
      return {
        tokens: input + output,
        split:
          complete && input + output > 0
            ? { input, output, cached, reasoning }
            : null,
      };
    },
  };
}

// Each job has its own immutable run directory. A blocked or rejected answer
// can have real usage even when the job never returned tokens to the queue.
function readUsage(runs: string, job: string) {
  if (!/^[-a-z0-9]{1,80}$/.test(job)) return null;
  try {
    const file = join(runs, job, "usage.json");
    const { tokens, split, at, model } = JSON.parse(readFileSync(file, "utf8"));
    if (!count(tokens) || !tokens) return null;
    let details: Breakdown | null = null;
    if (
      count(split?.input) &&
      count(split?.output) &&
      split.input + split.output === tokens
    ) {
      const { input, output, cached, reasoning } = split;
      details = {
        input,
        output,
        cached: count(cached) && cached <= input ? cached : null,
        reasoning: count(reasoning) && reasoning <= output ? reasoning : null,
      };
    }
    return {
      tokens,
      split: details,
      model:
        typeof model === "string" && /^gpt-[a-z0-9.-]{1,60}$/.test(model)
          ? model
          : null,
      at: count(at) ? at : Math.floor(statSync(file).mtimeMs),
    };
  } catch {
    return null;
  }
}

export function activityReader(q: Queue, runs: string) {
  const cache = new Map<string, ReturnType<typeof readUsage>>();
  return (now = Date.now()) => {
    const since = now - 30 * 86400000;
    const rows = q.db
      .prepare(
        `SELECT id,project,lane,status,started,ended,tokens,
      coalesce(json_extract(task,'$.specialist'),CASE WHEN json_extract(task,'$.planning')
      THEN 'planner' ELSE json_extract(task,'$.kind') END) role,
      coalesce(json_extract(task,'$.brief.issue'),json_extract(task,'$.issue'),
       (SELECT coalesce(json_extract(b.task,'$.brief.issue'),json_extract(b.task,'$.issue')) FROM jobs b WHERE b.id=json_extract(jobs.task,'$.subject'))) issue,
      (SELECT d.pr FROM deliveries d WHERE d.project=jobs.project AND d.job=coalesce(json_extract(jobs.task,'$.subject'),json_extract(jobs.task,'$.parent'),jobs.id)) pr
      FROM jobs WHERE lane IS NOT NULL AND started IS NOT NULL AND
      (ended>=? OR (ended IS NULL AND started>=?))`,
      )
      .all(since, since);
    const active = new Set<string>();
    const jobs = [];
    for (const r of rows) {
      const job = String(r.id);
      active.add(job);
      const usage = cache.has(job) ? cache.get(job) : readUsage(runs, job);
      if (usage || r.ended != null) cache.set(job, usage ?? null);
      const tokens = usage?.tokens ?? r.tokens;
      const at =
        usage && count(r.ended)
          ? Math.min(usage.at, r.ended)
          : (usage?.at ?? r.ended);
      if (!count(at) || at < since || at > now || !count(tokens) || !tokens)
        continue;
      jobs.push({
        job,
        at,
        project: r.project,
        account: r.lane,
        role: r.role,
        status: r.status,
        issue: count(r.issue) ? r.issue : null,
        pr: count(r.pr) ? r.pr : null,
        tokens,
        model: usage?.model ?? null,
        split: usage?.split ?? null,
      });
    }
    for (const id of cache.keys()) if (!active.has(id)) cache.delete(id);
    return { now, jobs };
  };
}
