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
  const setup = isolatedEngine(project) ? Object.values(fixtures) : [];
  const inputs = tree
    .split("\0")
    .filter(
      (line) =>
        setup.some((path) => line.endsWith("\t" + path)) ||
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
