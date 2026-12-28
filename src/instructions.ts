import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Task } from "./policy.ts";
import { spec, type Guide } from "./registry.ts";

export const guideHash = (s: string) =>
  createHash("sha256").update(s.replaceAll("\r\n", "\n")).digest("hex");

export function checkedGuide(g: Guide, text: string) {
  const raw = text.replaceAll("\r\n", "\n");
  if (!g.sha256.includes(guideHash(raw)))
    throw Error("Review changed product guidance before dispatch: " + g.path);
  return raw;
}
export function productGuidance(
  { project, kind, base }: Pick<Task, "project" | "kind" | "base">,
  cwd: string,
) {
  const config = spec(project);
  if (
    config.adapter === "python" &&
    kind === "audit" &&
    base === "0".repeat(40)
  )
    return "";
  return config.guidance
    .filter((g) => !g.implementationOnly || kind !== "audit")
    .map((g) => {
      let path = cwd;
      for (const part of g.path.split("/")) {
        path = join(path, part);
        if (lstatSync(path).isSymbolicLink())
          throw Error("Unexpected guidance link");
      }
      if (!lstatSync(path).isFile() || lstatSync(path).size > 240000)
        throw Error("Expected regular guide");
      const name =
        g.path === "AGENTS.md"
          ? project
          : (/^\.agents\/skills\/([^/]+)\/SKILL\.md$/.exec(g.path)?.[1] ??
            g.path);
      return (
        "PRODUCT GUIDE " +
        name +
        "\n" +
        checkedGuide(g, readFileSync(path, "utf8"))
      );
    })
    .join("\n\n");
}
