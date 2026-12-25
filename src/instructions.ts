import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Task } from "./policy.ts";

// These digests identify the pre-migration files, independent of checkout EOL.
// Never silently replace new product rules with a stale copy. Once both repos
// publish the scoped files, drop the corresponding compatibility entries.
const legacy = {
  tactus: "5afd7b8b5faaf373335fcb81d5497b760b4a55510cacc5b8b229327961865698",
  "honest-onions":
    "91b4a0eff4df7baba585465c8cef1947ea0c95f4cd434ed9010dbf653ae2f618",
  "honest-onions-domain":
    "c8d0b79990affa367fd72e93d104918c935b2833a7c2726781c3ac477ca5f15c",
  "honest-onions-engine":
    "b6ff8d1d3ae38af8102466ab85434630e9484ece73bf5f68742df38322eb0f28",
  "honest-onions-tests":
    "d387a61a23116b14c42ad0d567294a4635c3c3b75ee1c074807b0ed87995f40c",
};
const unchanged = {
  "monday-to-azure":
    "40194590ae80ed354cfbcaa687cabd9e8328b2581df235ca75c143c65191fe77",
  "cantori-attendance":
    "4929dbd85d24c2ac584bfba6954dcbaaa3c1cbb666cfb9a73f8e4b5cd92f56cc",
  "tactus-domain":
    "513a79757f00726b8ee6f8f0a6dfa1b7d0facc7c575c209348b2428a1c5eba64",
  "tactus-tests":
    "bd1514be309bfa85ee50dfd09c64c189cd9f0b4ea5f547a01adb99045cdd2b2b",
};
type Guide = keyof typeof legacy | keyof typeof unchanged;
function unchangedGuide(name: Guide): name is keyof typeof unchanged {
  return Object.hasOwn(unchanged, name);
}
function readGuide(cwd: string, name: Guide) {
  const file =
    name === "tactus" ||
    name === "honest-onions" ||
    name === "monday-to-azure" ||
    name === "cantori-attendance"
      ? "AGENTS.md"
      : ".agents/skills/" + name + "/SKILL.md";
  const path = join(cwd, file);
  if (!lstatSync(path).isFile()) throw Error("Missing regular guide: " + file);
  const raw = readFileSync(path, "utf8").replaceAll("\r\n", "\n");
  const hash = createHash("sha256").update(raw).digest("hex");
  if (unchangedGuide(name)) {
    if (
      hash === unchanged[name] ||
      (name === "tactus-tests" &&
        hash ===
          "ba8df83372f32f1ccb3e53b1da7e0c4d67bb53e7ca35588789a39eec201ee79c")
    )
      return raw;
  } else {
    const scoped = readFileSync(
      join(import.meta.dirname, "..", "instructions", name + ".md"),
      "utf8",
    ).replaceAll("\r\n", "\n");
    if (
      hash === legacy[name] ||
      raw === scoped ||
      (name === "tactus" &&
        hash ===
          "571df1cef8b2adce6c99496050fd83a847d1cfa2b0c41220cea0096281b7a7a0")
    )
      return scoped;
  }
  throw Error("Review changed product guidance before dispatch: " + file);
}

export function productGuidance(
  { project, kind, base }: Pick<Task, "project" | "kind" | "base">,
  cwd: string,
) {
  if (project === "monday-to-azure" || project === "cantori-attendance") {
    // The authentication diagnostic supplies only a random README marker.
    if (kind === "audit" && base === "0".repeat(40)) return "";
    return "PRODUCT GUIDE " + project + "\n" + readGuide(cwd, project);
  }
  if (project !== "honest-onions" && project !== "tactus")
    throw Error("Review and pin product guidance before activation");
  const names: Guide[] = [project, `${project}-domain`];
  if (kind !== "audit") {
    if (project === "honest-onions") names.push("honest-onions-engine");
    names.push(`${project}-tests`);
  }
  return names
    .map((name) => "PRODUCT GUIDE " + name + "\n" + readGuide(cwd, name))
    .join("\n\n");
}
