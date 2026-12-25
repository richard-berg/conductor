import { spec, isolatedEngine, type Project } from "../src/registry.ts";
import type { Task } from "../src/policy.ts";
export function workspaceEvidence(project: Project, log: string) {
  const tactus = isolatedEngine(project);
  const steps = tactus
    ? ["landed migrations unchanged", "typecheck", "lint", "test", "format"]
    : [
        "typecheck",
        "lint",
        "test",
        "fixtures (hon check)",
        "build (apps)",
        "format",
        "action pins",
      ];
  const lines = log.trim().split(/\r?\n/);
  const success = tactus
    ? "verify: all checks passed (changed since origin/main)."
    : "verify: all checks passed (CI's set, nothing written).";
  if (
    lines.at(-1) !== success ||
    !steps.every(
      (name, i) => lines.at(i - steps.length - 1) === "PASS  " + name,
    ) ||
    /^(?:FAIL |GOLDEN FILES CHANGED)/m.test(log)
  )
    return;
  if (tactus)
    return (
      "Fresh offline pnpm verify passed for changed packages and dependents with a private Docker engine. Checks included " +
      steps.join(", ") +
      "."
    );
  return (
    "Fresh offline pnpm verify --all passed. Checks included " +
    steps.join(", ") +
    "."
  );
}
export function challengePath(t: Task) {
  if (t.work && isolatedEngine(t.project)) {
    const pkg = t.paths.find((p) =>
      /^(apps|packages)\/[^/]+\/src\/.*\.tsx?$/.test(p),
    );
    if (pkg)
      return (
        pkg.split("/").slice(0, 2).join("/") +
        "/src/conductor-challenge.test.ts"
      );
  }
  if (isolatedEngine(t.project)) {
    const folder = t.paths.some((p) => p.startsWith("packages/db/"))
      ? "packages/db"
      : t.paths.some((p) => p.startsWith("apps/api/"))
        ? "apps/api"
        : (t.paths
            .find((p) => p.startsWith("packages/"))
            ?.split("/")
            .slice(0, 2)
            .join("/") ?? "packages/synthetic");
    return folder + "/src/conductor-challenge.test.ts";
  }
  if (spec(t.project).legacy === "engines")
    return (
      (t.paths.some((p) => p.startsWith("apps/api"))
        ? "apps/api"
        : "packages/engines") + "/test/conductor-challenge.test.ts"
    );
  return spec(t.project).adapter === "python"
    ? "test_conductor_challenge.py"
    : "conductor-challenge.test.ts";
}
export function workspaceChallenge(b: Task, file: string) {
  const pkg = file.split("/")[1];
  return [
    "timeout",
    "120",
    "env",
    "NO_COLOR=1",
    "pnpm",
    ...(isolatedEngine(b.project) ? ["--filter", "@tactus/" + pkg] : []),
    "exec",
    "vitest",
    "run",
    ...(pkg === "db" ? ["--config", "../../vitest.config.ts"] : []),
    isolatedEngine(b.project) ? file.split("/").slice(2).join("/") : file,
  ];
}

export function proposalChecks(paths: string[]) {
  const commands: string[][] = [];
  if (paths.some((p) => p.startsWith("infra/") && /\.(tf|tofu|hcl)$/.test(p)))
    commands.push([
      "node_modules/.bin/tofu",
      "fmt",
      "-check",
      "-recursive",
      "infra",
    ]);
  const configs = paths.filter((p) => /\.(json|ya?ml)$/.test(p));
  if (configs.length)
    commands.push([
      "node",
      "-e",
      `const fs=require("node:fs"),yaml=require("/deps/node_modules/.pnpm/yaml@2.9.1/node_modules/yaml");for(const file of process.argv.slice(1)){const raw=fs.readFileSync(file,"utf8");const value=file.endsWith(".json")?JSON.parse(raw):yaml.parse(raw);if(!value||typeof value!=="object"||file.endsWith(".yaml")&&file.startsWith("deploy/compose/")&&!value.services)throw Error("Invalid configuration");console.log(file+" parsed")}`,
      ...configs,
    ]);
  return commands;
}
