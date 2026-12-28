import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

export const fixtures = {
  postgres: "packages/test-db/src/global-setup.ts",
  garage: "packages/object-store/src/fixtures/garage.ts",
};

export function enginePins(
  read = (name: string) =>
    readFileSync(
      join(import.meta.dirname, "../validation/engine", name),
      "utf8",
    ),
) {
  function pin(name: string) {
    const value = read(name + ".sha256").replace(/\r?\n$/, "");
    if (!/^[a-f0-9]{64}$/.test(value)) throw Error("Invalid " + name + " pin");
    return value;
  }
  const postgres = pin("postgres");
  const garage = pin("garage");
  const key = createHash("sha256")
    .update(postgres + ":" + garage)
    .digest("hex");
  return {
    postgres,
    garage,
    tag: "conductor-engine:pg-garage-" + key,
    postgresRef: "postgres:17-alpine@sha256:" + postgres,
    garageRef: "dxflrs/garage:v2.6.0@sha256:" + garage,
  };
}

// Review the exact quoted image literals without evaluating project code.
export function fixtureError(
  tree: string,
  read: (path: string) => string,
  pins = enginePins(),
) {
  const entries = tree.split("\0");
  for (const [name, path, ref] of [
    ["PostgreSQL", fixtures.postgres, pins.postgresRef],
    ["Garage", fixtures.garage, pins.garageRef],
  ] as const) {
    const entry = entries.find((line) => line.endsWith("\t" + path));
    if (!entry || !/^100(?:644|755) blob [a-f0-9]{40}\t/.test(entry))
      return "needs " + name + " pin review";
    const matches = read(path)
      .replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, "")
      .matchAll(/(['"`])((?:postgres|dxflrs\/garage):[^'"`\r\n]*)\1/g);
    const refs = [...matches].map((match) => match[2]);
    if (refs.length !== 1 || refs[0] !== ref)
      return "needs " + name + " pin review";
  }
}

// PowerShell build and launch use the same tag and references as intake.
if (import.meta.main) {
  const pins = enginePins();
  if (process.argv.length > 2) {
    const [repo, base] = process.argv.slice(2);
    if (!repo || !base || !/^[a-f0-9]{40}$/.test(base))
      throw Error("Expected a repository and reviewed commit");
    const git = (...args: string[]) =>
      execFileSync("git", ["--git-dir=" + repo, ...args], {
        encoding: "utf8",
        windowsHide: true,
      });
    const error = fixtureError(
      git("ls-tree", "-rz", base, "--", ...Object.values(fixtures)),
      (path) => git("show", base + ":" + path),
      pins,
    );
    if (error) throw Error(error);
  }
  console.log(JSON.stringify(pins));
}
