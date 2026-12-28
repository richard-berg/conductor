import { projectNames, spec, sessionAliases } from "./registry.ts";
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { env, root, data } from "./host.ts";
import { serviceHome } from "./host-paths.ts";
import { scan, type Source, type Point } from "./session-reader.ts";
import { scanCodex } from "./codex-sessions.ts";
import type { Workspace } from "./openrouter.ts";

const image =
  "sha256:98f9bb5782a822b7a796239bc6f7d3d649566e92eaa07bdd0ba0abbd7539b634";
const cache = join(data, "session-usage.json");
const local = process.platform === "linux" ? "Linux" : "Windows";
function sessionHome() {
  if (local === "Windows") return homedir();
  const home = serviceHome(process.env);
  if (!home) throw Error("Missing Linux service home");
  return home;
}
const inputs: { location: string; source: Source | "Local Codex" }[] = [
  local,
  ...projectNames.filter((p) =>
    ["synthetic", "engines"].includes(spec(p).legacy ?? ""),
  ),
].flatMap((location) =>
  (["Claude Code", "Pi"] as const).map((source) => ({ location, source })),
);
inputs.push({ location: local, source: "Local Codex" });
type Input = (typeof inputs)[number];
type Snapshot = Record<
  string,
  {
    at: number;
    failed: boolean;
    fingerprint: string;
    entries: NonNullable<ReturnType<typeof scan>["entries"]>;
  }
>;
function readCache(): Snapshot {
  try {
    return JSON.parse(readFileSync(cache, "utf8"));
  } catch {
    return {};
  }
}
function collect(
  { location, source }: Input,
  prior: string,
): ReturnType<typeof scan> {
  if (source === "Local Codex")
    return scanCodex(
      join(sessionHome(), ".codex"),
      prior,
      Date.now(),
      sessionAliases,
    );
  const claude = source === "Claude Code",
    path = claude ? "projects" : "agent/sessions";
  if (location === local)
    return scan(
      join(sessionHome(), claude ? ".claude" : ".pi", path),
      source,
      "",
      prior,
      Date.now(),
      sessionAliases,
    );
  const volume = location + (claude ? "-claude-home" : "-pi-home");
  const options = {
    windowsHide: true,
    env: env(),
    timeout: 20000,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    stdio: "pipe",
  } as const;
  const info = execFileSync(
    "docker",
    ["volume", "inspect", "--format", "{{.Driver}} {{len .Options}}", volume],
    options,
  );
  if (info.trim() !== "local 0") throw Error("Unexpected volume");
  const code =
    readFileSync(join(root, "src/session-reader.ts"), "utf8") +
    "\nconsole.log(JSON.stringify(scan('/sessions'," +
    JSON.stringify(source) +
    "," +
    JSON.stringify(location) +
    "," +
    JSON.stringify(prior) +
    ")));";
  const result = execFileSync(
    "docker",
    [
      "run",
      "--rm",
      "--pull=never",
      "--network",
      "none",
      "--read-only",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      "--pids-limit",
      "32",
      "--memory",
      "512m",
      "--cpus",
      "1",
      "--user",
      "1000:1000",
      "-i",
      "--mount",
      "type=volume,src=" +
        volume +
        ",dst=/sessions,volume-subpath=" +
        path +
        ",readonly,volume-nocopy",
      "--entrypoint",
      "/usr/local/bin/node",
      image,
      "--input-type=module-typescript",
      "-",
    ],
    { ...options, input: code },
  );
  return JSON.parse(result);
}

export function collectSessions() {
  const snapshot = readCache();
  let verified = 0;
  for (const input of inputs) {
    const key = input.location + " · " + input.source,
      prev = snapshot[key];
    try {
      const { fingerprint, entries } = collect(input, prev?.fingerprint ?? "");
      snapshot[key] = {
        at: Date.now(),
        failed: false,
        fingerprint,
        entries: entries ?? prev!.entries,
      };
      verified++;
    } catch {
      snapshot[key] = {
        ...(prev ?? { at: 0, fingerprint: "", entries: [] }),
        failed: true,
      };
    }
  }
  const file = cache + "." + process.pid + ".tmp";
  writeFileSync(file, JSON.stringify(snapshot));
  renameSync(file, cache);
  return { verified, expected: inputs.length };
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
      source:
        Input["source"] | "Codex TUI" | "Codex Desktop" | "Unknown client";
      provider: string;
      project: string;
      model: string;
      environment: string;
      points: (Point | [...Point, number])[];
    }
  >();
  // Keep historical Windows counters distinct after migration. Only current
  // host inputs are collected or counted as current collection checks.
  const history =
    local === "Linux"
      ? inputs
          .filter(
            (i) => i.location === local && snapshot["Windows · " + i.source],
          )
          .map(({ source }) => ({ source, location: "Windows" }))
      : [];
  const checks = [...inputs, ...history].map(({ source, location }) => {
    const name = location + " · " + source,
      result = snapshot[name];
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
        location === local || location === "Windows" ? location : "Devcontainer";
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
    return { name, at: result?.at ?? 0, failed: result?.failed ?? true };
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
    checks: checks.slice(0, inputs.length),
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
