// Developer-side session metadata parser. Never export raw lines or paths.
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

export const hash = (s: string) =>
  createHash("sha256").update(s).digest("hex").slice(0, 24);
export const valid = (n: unknown): n is number =>
  Number.isSafeInteger(n) && Number(n) >= 0;
export type Source = "Claude Code" | "Pi";
export type Point = [number, number, number, number | null, number | null];
export type Entry = {
  client?: "Codex TUI" | "Codex Desktop";
  key: string;
  job: string;
  model: string;
  provider: string;
  project: string;
  point: Point;
};
export function response(
  line: string,
  source: Source,
  project: string,
  session: string,
): Entry | null {
  let row;
  try {
    row = JSON.parse(line);
  } catch {
    return null;
  }
  const m = row?.message,
    u = m?.usage,
    claude = source === "Claude Code";
  const at = Date.parse(row?.timestamp),
    id = claude ? m?.id : m?.responseId || row?.id;
  if (
    m?.role !== "assistant" ||
    !u ||
    !valid(at) ||
    typeof id !== "string" ||
    !id ||
    typeof m.model !== "string" ||
    !/^~?[a-z0-9][a-z0-9._:/@-]{0,100}$/i.test(m.model)
  )
    return null;
  const fresh = claude ? u.input_tokens : u.input,
    output = claude ? u.output_tokens : u.output,
    read = claude ? u.cache_read_input_tokens : u.cacheRead,
    write = claude ? u.cache_creation_input_tokens : u.cacheWrite;
  if (![fresh, output, read ?? 0, write ?? 0].every(valid)) return null;
  const input = fresh + (read ?? 0) + (write ?? 0);
  if (!valid(input + output) || !(input + output)) return null;
  const reasoning = claude
    ? u.output_tokens_details?.reasoning_tokens
    : u.reasoning;
  const provider = claude
    ? "Anthropic"
    : m.provider === "openrouter"
      ? "OpenRouter"
      : m.provider === "deepseek"
        ? "DeepSeek"
        : "Other";
  return {
    key: hash(source + "|" + id),
    job: session,
    model: m.model,
    provider,
    project,
    point: [
      at,
      input,
      output,
      read ?? null,
      valid(reasoning) && reasoning <= output ? reasoning : null,
    ],
  };
}

export function sessionFiles(dir: string, since: number) {
  const files: { path: string; name: string; size: number; mtime: number }[] =
    [];

  function walk(path: string) {
    if (!lstatSync(path).isDirectory())
      throw Error("Expected a session directory");
    for (const f of readdirSync(path, { withFileTypes: true })) {
      const child = join(path, f.name);
      if (f.isDirectory()) walk(child);
      if (!f.isFile() || !f.name.endsWith(".jsonl")) continue;
      const stat = lstatSync(child);
      if (stat.isFile() && stat.mtimeMs >= since)
        files.push({
          path: child,
          name: relative(dir, child),
          size: stat.size,
          mtime: stat.mtimeMs,
        });
    }
  }
  walk(dir);
  return files;
}

// Only registered checkout names (including Start-Agent worktrees) can
// become labels. Never report an unrecognized directory from a session.
export function localProject(
  folder: string | undefined,
  aliases: Record<string, string>,
) {
  const name = folder?.toLowerCase().replace(/-[0-9a-f]{32}$/, "");
  return name && Object.hasOwn(aliases, name) ? aliases[name]! : "Other local";
}

function folderProject(folder: string, aliases: Record<string, string>) {
  const windows = /^(?:--)?c--code-([\w.-]+?)(?:--)?$/.exec(folder)?.[1];
  if (windows)
    return Object.hasOwn(aliases, windows) ? aliases[windows]! : "Other local";
  // Claude flattens /home/user/Code/repo to -home-user-Code-repo.
  // Pi wraps the same components in double hyphens.
  const path =
    folder.startsWith("--") && folder.endsWith("--")
      ? folder.slice(1, -2)
      : folder;
  const posix =
    /^-(?:home-\w[\w.-]{0,31}?-|root-)?code-([\w.-]+)$/.exec(path)?.[1];
  const session = /^-home-\w[\w.-]{0,31}?-[.-]conductor-sessions-([a-f0-9]{32})-([\w.-]+)-\1$/.exec(path);
  return localProject(posix ?? session?.[2], aliases);
}

export function scan(
  dir: string,
  source: Source,
  project: string,
  prior: string,
  now = Date.now(),
  aliases: Record<string, string> = {},
) {
  const since = now - 30 * 86400000;
  const files = sessionFiles(dir, since);
  const fingerprint = hash(JSON.stringify(["posix", files, aliases]));
  if (prior === fingerprint) return { fingerprint, entries: null };
  const entries = new Map<string, Entry>();
  for (const f of files) {
    const folder = f.name.split(/[\\/]/)[0]?.toLowerCase() ?? "";
    const name = project || folderProject(folder, aliases);
    const session = hash(f.name).slice(0, 12);
    for (const line of readFileSync(f.path, "utf8").split("\n")) {
      const entry = response(line, source, name, session);
      if (!entry || entry.point[0] < since) continue;
      // A single assistant response may surface once per content block.
      const prev = entries.get(entry.key);
      if (
        !prev ||
        entry.point[2] > prev.point[2] ||
        (entry.point[2] === prev.point[2] && entry.point[0] > prev.point[0])
      )
        entries.set(entry.key, entry);
    }
  }
  return { fingerprint, entries: [...entries.values()] };
}
