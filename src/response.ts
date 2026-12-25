import { lstatSync, readFileSync, writeFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { newTestFile, type Task } from "./policy.ts";
export function contextFiles(t: Task, cwd: string) {
  // Product reviewers have pinned read-only source access and the exact diff.
  if (t.work) return "";
  const folder = "packages/synthetic/src/";
  const sources = [
    ...t.paths.filter((p) => !newTestFile(p)),
    ...(t.reviewSources ?? []),
  ];
  const files =
    t.manual && (t.project === "tactus" || t.project === "honest-onions")
      ? sources.filter((p) => !t.create?.includes(p) && !p.startsWith("docs/"))
      : t.project === "tactus"
        ? [
            ...(t.kind === "review"
              ? [
                  "packages/db/src/uuid.ts",
                  "packages/synthetic/README.md",
                  folder + "testing/helpers.ts",
                  folder + "types.ts",
                  ...sources,
                  ...(sources.includes(folder + "validate.ts")
                    ? [folder + "validate.test.ts"]
                    : []),
                  ...(sources.includes(folder + "stages/rsvps.ts")
                    ? [folder + "participation.test.ts"]
                    : []),
                ]
              : []),
            ...[
              "generate.ts",
              "generate.test.ts",
              "pipeline.ts",
              "shape.ts",
              "random.ts",
              "validate.ts",
              "stages/context.ts",
              "stages/people.ts",
              "stages/structure.ts",
              "stages/schedule.ts",
              "stages/history.ts",
            ].map((f) => folder + f),
          ]
        : t.project === "honest-onions"
          ? [
              ...(t.kind === "review"
                ? [
                    ...new Set([
                      "packages/engines/src/core/index.ts",
                      ...sources,
                    ]),
                  ]
                : ["infra/deploy.sh", "docs/runbook.md"]),
            ]
          : t.kind === "audit" && t.base === "0".repeat(40)
            ? ["README.md"]
            : readdirSync(cwd).filter((p) => /^\w+\.py$/.test(p));
  let size = 0;
  return [...new Set(files)]
    .map((p) => {
      const f = join(cwd, p);
      if (!lstatSync(f).isFile()) throw Error("Missing regular source: " + p);
      const s = readFileSync(f, "utf8");
      size += s.length;
      if (size > 240000) throw Error("Source bundle too large");
      return "FILE " + p + "\n" + s;
    })
    .join("\n\n");
}
export function concreteFinding(
  t: Task,
  answer: {
    verdict: string;
    disposition: string;
    report: string;
    edits: unknown[];
  },
) {
  return (
    !!t.specialist &&
    t.specialist !== "challenge" &&
    answer.verdict === "changes" &&
    answer.disposition === "repair" &&
    typeof answer.report === "string" &&
    answer.report.trim().length >= 40 &&
    Array.isArray(answer.edits) &&
    answer.edits.length === 0
  );
}
export function accept(t: Task, cwd: string, dir: string, linux = false) {
  const answer = JSON.parse(readFileSync(join(dir, "answer.json"), "utf8"));
  const { verdict, edits, report } = answer;
  if (
    typeof report !== "string" ||
    (report.trim().length < 40 && !(t.planning && report.trim() === "[]")) ||
    !Array.isArray(edits)
  )
    throw Error("Incomplete worker result");
  writeFileSync(join(dir, "result.md"), report);
  if (
    t.kind === "review"
      ? !["approve", "changes"].includes(verdict)
      : verdict !== "complete" && !concreteFinding(t, answer)
  )
    throw Error("Worker reported a blocker. See result.md");
  if (t.kind !== "build" && edits.length)
    throw Error("Read-only task proposed edits");
  if (linux) {
    if (t.kind !== "build" || (!t.work && edits.length))
      throw Error("Expected edits only in the devcontainer");
    return;
  }
  if (t.kind === "build" && !edits.length) throw Error("No changes supplied");
  const map = new Map<string, string>();
  for (const { path, before, after } of edits) {
    if (
      !t.paths.includes(path) ||
      !/^\w+\.py$/.test(path) ||
      typeof before !== "string" ||
      !before ||
      typeof after !== "string" ||
      before === after
    )
      throw Error("Invalid or unapproved edit");
    const f = join(cwd, path);
    if (!lstatSync(f).isFile()) throw Error("Expected regular file");
    const s = (map.get(f) ?? readFileSync(f, "utf8")).replaceAll("\r\n", "\n");
    const pieces = s.split(before.replaceAll("\r\n", "\n"));
    if (pieces.length !== 2)
      throw Error("Edit did not match a unique source fragment");
    map.set(f, pieces.join(after.replaceAll("\r\n", "\n")));
  }
  for (const [f, s] of map) writeFileSync(f, s);
}
