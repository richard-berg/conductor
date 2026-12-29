// Run as the developer inside the source environment. No provider requests,
// service credentials, repository discovery, container control or raw log export.
import {
  readFileSync,
  writeFileSync,
  renameSync,
  chmodSync,
  lstatSync,
} from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import {
  conductorHome,
  linuxCredentialDirectory,
  linuxServiceHome,
  privateFile,
} from "./host-paths.ts";
import { projectNames, sessionAliases } from "./registry.ts";
import { scan, valid, type Entry } from "./session-reader.ts";
import { scanCodex } from "./codex-sessions.ts";

export const clients = ["Claude Code", "Pi", "Local Codex"] as const;
export type Client = (typeof clients)[number];
export const drop = "/var/lib/conductor-usage";
export const label = /^[a-z][a-z0-9-]{0,31}$/;
export function quota(
  input:
    Record<string, { used_percentage: number; resets_at: number }> | undefined,
  at: number,
) {
  return (["five_hour", "seven_day"] as const).flatMap((k) => {
    const used = input?.[k]?.used_percentage,
      reset = input?.[k]?.resets_at;
    const hours = k === "five_hour" ? 5 : 168;
    if (
      used === undefined ||
      !Number.isFinite(used) ||
      used < 0 ||
      used > 100 ||
      !valid(reset) ||
      reset * 1000 <= at ||
      reset * 1000 > at + hours * 3600000 + 60000
    )
      return [];
    return [{ hours, used, reset }];
  });
}
export type Quota = { at: number; windows: ReturnType<typeof quota> };
function statusPath() {
  const folder = join(conductorHome()!, "usage");
  linuxCredentialDirectory(folder, true);
  return join(folder, "claude.json");
}

function publish(path: string, value: unknown, mode: number) {
  const temp = path + "." + randomUUID();
  writeFileSync(temp, JSON.stringify(value), { flag: "wx", mode: 0o600 });
  chmodSync(temp, mode);
  renameSync(temp, path);
}
export function captureStatus(raw: string, at = Date.now()) {
  const windows = quota(JSON.parse(raw)?.rate_limits, at);
  publish(statusPath(), { at, windows }, 0o600);
  return (
    windows.map((w) => w.hours + "h " + w.used + "% used").join(" · ") ||
    "Quota unavailable"
  );
}

export function exportUsage(project = "", now = Date.now()) {
  if (project && !projectNames.includes(project)) throw Error();
  const { home } = linuxServiceHome(process.env);
  const usage: Partial<Record<Client, Entry[]>> = {};
  for (const client of clients) {
    try {
      const result =
        client === "Local Codex"
          ? scanCodex(
              process.env.CODEX_HOME || join(home, ".codex"),
              "",
              now,
              sessionAliases,
            )
          : scan(
              client === "Pi"
                ? join(
                    process.env.PI_CODING_AGENT_DIR || join(home, ".pi/agent"),
                    "sessions",
                  )
                : join(
                    process.env.CLAUDE_CONFIG_DIR || join(home, ".claude"),
                    "projects",
                  ),
              client,
              project,
              "",
              now,
              sessionAliases,
            );
      usage[client] = result
        .entries!.filter((e) => e.point[0] <= now)
        .map((e) => (project ? { ...e, project } : e));
    } catch {
      /* Absent sources are unavailable, never zero usage. */
    }
  }
  let claude: Quota | undefined;
  try {
    const path = statusPath();
    if (privateFile(path)) {
      const row = JSON.parse(readFileSync(path, "utf8"));
      if (
        valid(row.at) &&
        row.at <= now &&
        now - row.at < 86400000 &&
        Array.isArray(row.windows)
      )
        claude = {
          at: row.at,
          windows: row.windows.map(
            ({ hours, used, reset }: Quota["windows"][number]) => ({
              hours,
              used,
              reset,
            }),
          ),
        };
    }
  } catch {
    /* Status line is optional. */
  }
  return { version: 1, at: now, usage, claude };
}

if (import.meta.main) {
  try {
    const [name, project, ...extra] = process.argv.slice(2);
    if (name === "--claude-status" && !project)
      console.log(captureStatus(readFileSync(0, "utf8")));
    else if (name === "--stdout" && !extra.length && !process.stdout.isTTY)
      process.stdout.write(JSON.stringify(exportUsage(project)));
    else if (name && label.test(name) && !extra.length) {
      const folder = join(drop, name),
        info = lstatSync(folder);
      if (
        !info.isDirectory() ||
        info.uid !== process.getuid?.() ||
        (info.mode & 0o2777) !== 0o2750
      )
        throw Error();
      publish(join(folder, "usage.json"), exportUsage(project), 0o640);
    } else throw Error();
  } catch {
    console.error(
      "Usage export failed. Check source, private drop and project.",
    );
    process.exitCode = 1;
  }
}
