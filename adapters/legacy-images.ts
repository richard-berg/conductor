import {
  isolatedEngine,
  pythonProject,
  type Project,
} from "../src/registry.ts";
import { fixtures } from "./engine.ts";
export function dependencyInputs(
  tree: string,
  project: Project = "honest-onions",
) {
  if (pythonProject(project)) {
    const entries = tree.split("\0");
    return ["requirements.txt", "requirements-dev.txt"]
      .map((name) => {
        const entry = entries.find((line) => line.endsWith("\t" + name));
        if (!entry || !/^100644 blob [0-9a-f]{40}\t/.test(entry))
          throw Error("Missing regular Python dependency file");
        return entry;
      })
      .join("\0");
  }
  return workspaceInputs(
    tree,
    isolatedEngine(project) ? Object.values(fixtures) : [],
  );
}

// Diagnostic comparison only. A pre-Garage tree is always a different
// install and can never supply a key for an image approval.
export function preGarageBase(project: Project, tree: string) {
  if (
    project !== "tactus" ||
    tree.split("\0").some((line) => line.endsWith("\t" + fixtures.garage))
  )
    return false;
  workspaceInputs(tree, [fixtures.postgres]);
  return true;
}

function workspaceInputs(tree: string, setup: string[]) {
  const fixtureInputs = new Set(setup);
  for (const path of setup) {
    for (let i = path.indexOf("/"); i >= 0; i = path.indexOf("/", i + 1))
      fixtureInputs.add(path.slice(0, i) + "/.gitattributes");
  }
  const inputs = tree
    .split("\0")
    .filter(
      (line) =>
        fixtureInputs.has(line.slice(line.indexOf("\t") + 1)) ||
        /\t(?:(?:apps|packages|tooling)\/[^/]+\/package\.json|package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|(?:(?:apps|packages|tooling)\/(?:[^/]+\/)?)?\.gitattributes)$/.test(
          line,
        ),
    );
  for (const name of [
    "package.json",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    ...setup,
  ])
    if (!inputs.some((l) => l.endsWith("\t" + name)))
      throw Error("Incomplete workspace");
  if (inputs.some((l) => !/^100(644|755) blob [0-9a-f]{40}\t/.test(l)))
    throw Error("Unexpected dependency entry");
  return inputs.join("\0");
}
