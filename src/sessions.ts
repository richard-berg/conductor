import { projectNames } from "./registry.ts";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
} from "node:fs";
import { join } from "node:path";
import { data } from "./writer.ts";
import {
  conductorHome,
  linuxCredentialDirectory,
  privateFile,
} from "./host-paths.ts";
import { valid, type Point, type Entry } from "./session-reader.ts";
import {
  clients,
  drop,
  label,
  type Client,
  type Quota,
} from "./usage-export.ts";
import { savePrivate } from "./monitoring.ts";
import type { Workspace } from "./openrouter.ts";

const cache = join(data, "session-usage.json");
type Snapshot = Record<
  string,
  {
    at: number;
    failed: boolean;
    entries: Entry[];
    fingerprint: string;
    claude?: Quota;
    environment?: string;
  }
>;
function readCache(file = cache): Snapshot {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return {};
  }
}
function sources(): Record<string, number> {
  const folder = join(conductorHome()!, "monitor");
  linuxCredentialDirectory(folder);
  const path = join(folder, "sources.json");
  if (!privateFile(path)) throw Error();
  const config = JSON.parse(readFileSync(path, "utf8"));
  if (
    !config ||
    Array.isArray(config) ||
    typeof config !== "object" ||
    Object.keys(config).length > 20 ||
    Object.entries(config).some(
      ([name, uid]) =>
        !label.test(name) || !valid(uid) || !uid || uid === process.getuid?.(),
    )
  )
    throw Error();
  return config;
}

// The parent is administrator-owned. Open only the fixed report, never
// follow a link or block on a pipe supplied by a developer.
function report(folder: string, uid: number) {
  const dir = lstatSync(folder);
  if (!dir.isDirectory() || dir.uid !== uid || (dir.mode & 0o2777) !== 0o2750)
    throw Error();
  const fd = openSync(
    join(folder, "usage.json"),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.uid !== uid ||
      stat.gid !== dir.gid ||
      (stat.mode & 0o777) !== 0o640 ||
      stat.size > 16 * 1024 * 1024
    )
      throw Error();
    const buf = Buffer.alloc(stat.size);
    if (readSync(fd, buf) !== buf.length) throw Error();
    return JSON.parse(buf.toString("utf8"));
  } finally {
    closeSync(fd);
  }
}

function clean(e: Entry, source: Client, at: number): Entry {
  const { client, job, key, project, provider, model, point } = e;
  if (
    typeof key !== "string" ||
    !/^[a-f0-9]{24}$/.test(key) ||
    typeof job !== "string" ||
    !/^[a-f0-9]{12}$/.test(job) ||
    ![...projectNames, "Other local"].includes(project) ||
    typeof model !== "string" ||
    !(
      model === "Codex · unknown" ||
      /^~?[a-z0-9][a-z0-9._:/@-]{0,100}$/i.test(model)
    ) ||
    (source === "Local Codex"
      ? provider !== "OpenAI" ||
        !(client === "Codex TUI" || client === "Codex Desktop")
      : client !== undefined ||
        (source === "Pi"
          ? !["DeepSeek", "OpenRouter", "Other"].includes(provider)
          : provider !== "Anthropic")) ||
    !Array.isArray(point) ||
    point.length !== 5
  )
    throw Error();
  const [time, input, output, cached, reasoning] = point;
  if (
    !valid(time) ||
    time > at ||
    time < at - 30 * 86400000 ||
    !valid(input) ||
    !valid(output) ||
    !valid(input + output) ||
    (cached !== null && (!valid(cached) || cached > input)) ||
    (reasoning !== null && (!valid(reasoning) || reasoning > output))
  )
    throw Error();
  return {
    job,
    key,
    project,
    provider,
    model,
    point,
    ...(client ? { client } : {}),
  };
}
function checkedQuota(value: Quota | undefined, at: number) {
  if (
    !value ||
    !valid(value.at) ||
    value.at > at ||
    !Array.isArray(value.windows) ||
    value.windows.length > 2
  )
    return;
  const windows = value.windows.flatMap((w) => {
    const { hours, used, reset } = w;
    if (
      ![5, 168].includes(hours) ||
      !Number.isFinite(used) ||
      used < 0 ||
      used > 100 ||
      !valid(reset) ||
      reset * 1000 <= value.at ||
      reset * 1000 > value.at + hours * 3600000 + 60000
    )
      return [];
    return [{ hours, used, reset }];
  });
  if (windows.length) return { at: value.at, windows };
}
export function collectSessions(
  active = () => true,
  file = cache,
  root = drop,
  now = Date.now(),
  enrollment = sources,
) {
  const previous = readCache(file),
    snapshot: Snapshot = {};
  let config: Record<string, number>;
  try {
    config = enrollment();
  } catch {
    config = {};
  }
  for (const [name, uid] of Object.entries(config)) {
    if (!active()) return;
    let row;
    try {
      row = report(join(root, name), uid);
    } catch {
      /* retain last verified readings */
    }
    for (const client of clients) {
      const key = name + " · " + client;
      const prior =
        previous[key]?.fingerprint === String(uid) ? previous[key] : undefined;
      const fallback = prior ?? {
        at: 0,
        entries: [],
        fingerprint: String(uid),
        environment: name,
      };
      try {
        if (
          row?.version !== 1 ||
          !valid(row.at) ||
          row.at > now ||
          row.at < (prior?.at ?? 0)
        )
          throw Error();
        const claude =
          client === "Claude Code"
            ? checkedQuota(row.claude, row.at)
            : undefined;
        const items = row.usage?.[client];
        const value = {
          environment: name,
          fingerprint: String(uid),
          ...(claude ? { claude } : {}),
        };
        snapshot[key] = Array.isArray(items)
          ? {
              ...value,
              at: row.at,
              failed: false,
              entries: items.map((e) => clean(e, client, row.at)),
            }
          : { ...fallback, ...value, failed: true };
      } catch {
        snapshot[key] = { ...fallback, failed: true };
      }
    }
  }
  if (active()) savePrivate(file, snapshot);
}

export function sessionReport(
  snapshot = readCache(),
  now = Date.now(),
  workspace?: Workspace,
) {
  const remote = new Map(
    workspace?.entries
      .filter((e) => e.point[0] >= now - 30 * 86400000 && e.point[0] <= now)
      .map((e) => [e.key, e]),
  );
  const seen = new Set<string>();
  const runs = new Map<
    string,
    {
      job: string;
      source: Client | "Codex TUI" | "Codex Desktop" | "Unknown client";
      provider: string;
      project: string;
      model: string;
      environment: string;
      points: (Point | [...Point, number])[];
    }
  >();
  const names = Object.keys(snapshot);
  if (!names.length)
    for (const client of clients) names.push("Linux · " + client);
  const checks = names.map((name) => {
    const [location, source] = name.split(" · ") as [string, Client];
    const result = snapshot[name];
    for (const e of result?.entries ?? []) {
      if (
        seen.has(e.key) ||
        e.point[0] < now - 30 * 86400000 ||
        e.point[0] > now
      )
        continue;
      seen.add(e.key);
      // Use the provider's counters once. Retain the local client, session,
      // project and execution environment for matched Pi generations.
      const match = e.provider === "OpenRouter" ? remote.get(e.key) : undefined;
      if (match) remote.delete(e.key);
      const model = match?.model ?? e.model;
      const environment =
        result?.environment ??
        (location === "Linux" || location === "Windows"
          ? location
          : "Devcontainer");
      const client = e.client ?? source;
      const key = [name, client, e.job, e.provider, model, e.project].join("|");
      if (!runs.has(key))
        runs.set(key, {
          source: client,
          environment,
          provider: e.provider,
          job: e.job,
          model,
          project: e.project,
          points: [],
        });
      runs.get(key)!.points.push(match ? [...match.point, match.usd] : e.point);
    }
    return {
      name,
      at: result?.at ?? 0,
      failed: result?.failed ?? true,
      records: result?.entries.length ?? 0,
      claude: result?.claude,
    };
  });
  for (const e of remote.values()) {
    runs.set(e.key, {
      job: e.key.slice(0, 12),
      source: "Unknown client",
      provider: "OpenRouter",
      project: "Unattributed",
      model: e.model,
      environment: "Workspace only",
      points: [[...e.point, e.usd]],
    });
  }
  return {
    checks: checks.filter((c) => !c.name.startsWith("Windows · ")),
    enrolled: Object.values(snapshot).some((row) => !!row.environment),
    runs: [...runs.values()],
    workspace: workspace
      ? {
          at: workspace.at,
          failed: workspace.failed,
          full: workspace.full,
          difference: workspace.difference,
        }
      : null,
  };
}
