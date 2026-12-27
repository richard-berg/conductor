import { readFileSync } from "node:fs";
import { join } from "node:path";
import { projectNames, spec, autonomy, maintenance } from "./registry.ts";

const fields = [
  "mode",
  "autonomy",
  "automaticDelivery",
  "maintenance",
  "board",
] as const;
export function policyMatrix() {
  return projectNames.map((name) => {
    const p = spec(name);
    return {
      name,
      mode: p.mode,
      autonomy: autonomy(name),
      automaticDelivery: p.automaticDelivery,
      board: p.board,
      choice:
        p.maintenance ??
        (p.mode === "active" && autonomy(name) !== "directed"
          ? "pending"
          : "outside rollout"),
      maintenance: maintenance(name),
    };
  });
}
type Release = { version: string; source?: { commit: string; dirty: boolean } };
export function compareRollout(
  state: { version: string; commit?: string; projects: unknown[] },
  selected: string,
  release: Release,
  expected: string,
) {
  const errors: string[] = [];
  if (state.version !== selected || release.version !== selected)
    errors.push("Selected and running versions differ");
  if (
    !/^[a-f0-9]{40}$/.test(expected) ||
    state.commit !== expected ||
    release.source?.commit !== expected ||
    release.source.dirty !== false
  )
    errors.push("Clean release at the expected commit is unconfirmed");
  const remaining = new Map(policyMatrix().map((row) => [row.name, row]));
  for (const entry of state.projects) {
    const row = entry as Record<string, unknown> | null;
    const name = row?.name;
    const expected = typeof name === "string" ? remaining.get(name) : undefined;
    if (!row || !expected) {
      errors.push("Unexpected, duplicate or unidentified dashboard project");
      continue;
    }
    remaining.delete(expected.name);
    for (const field of fields)
      if (row[field] !== expected[field])
        errors.push(expected.name + " · " + field);
  }
  for (const name of remaining.keys()) errors.push(name + " · missing project");
  return errors;
}

// Compare a known release to the local dashboard. Never print the full
// response, job contents, release paths or other private operator data.
async function live(expected: string) {
  const local = process.env.LOCALAPPDATA;
  if (!local || !/^[a-f0-9]{40}$/.test(expected))
    throw Error("Expected a local installation and full commit SHA");
  const base = join(local, "Conductor");
  const selected = () => readFileSync(join(base, "current.txt"), "utf8").trim();
  const version = selected();
  if (!/^\d{8}-\d{6}-[a-f0-9]{8}$/.test(version))
    throw Error("Invalid release version");
  const release = JSON.parse(
    readFileSync(join(base, "releases", version, "release.json"), "utf8"),
  );
  const response = await fetch("http://127.0.0.1:43127/state?minutes=60", {
    redirect: "error",
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw Error("Dashboard unavailable");
  const state = await response.json();
  if (selected() !== version)
    throw Error("Release changed during verification");
  const errors = compareRollout(state, version, release, expected);
  console.log("Selected release", version);
  if (errors.length) {
    console.error("Unverified policy fields or release", errors);
    process.exitCode = 1;
  } else console.log("Dashboard policy matches", expected);
}
if (import.meta.main) {
  console.table(policyMatrix());
  const args = process.argv.slice(2);
  if (args.length === 2 && args[0] === "--live") await live(args[1]!);
  else if (args.length)
    throw Error("Usage: node src/maintenance-rollout.ts [--live COMMIT]");
}
