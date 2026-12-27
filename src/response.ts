import { lstatSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { historicalContext } from "../adapters/historical.ts";
import { type Task } from "./policy.ts";
export function contextFiles(t: Task, cwd: string) {
  // Product reviewers have pinned read-only source access and the exact diff.
  if (t.work) return "";
  const files = historicalContext(t, cwd);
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
export class WorkerBlocker extends Error {
  readonly edits: unknown;
  readonly question: unknown;
  constructor(edits: unknown, question?: unknown) {
    super("Worker reported a blocker. See result.md");
    this.question = question;
    this.edits = edits;
  }
}
export function accept(t: Task, cwd: string, dir: string, linux = false) {
  const answer = JSON.parse(readFileSync(join(dir, "answer.json"), "utf8"));
  const { verdict, edits, report } = answer;
  if (
    typeof report !== "string" ||
    (report.trim().length < 40 && !(t.planning && report.trim() === "[]"))
  )
    throw Error("Incomplete worker result");
  writeFileSync(join(dir, "result.md"), report);
  if (verdict === "blocked") throw new WorkerBlocker(edits, answer.question);
  if (!Array.isArray(edits)) throw Error("Incomplete worker result");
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
