import { spec } from "./registry.ts";
import { changedPaths, type ChangedFile } from "./github.ts";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { maintenance } from "./registry.ts";
import { data, run } from "./host.ts";
import { projects, type Project, type Task } from "./policy.ts";
import type { Queue } from "./state.ts";

export function matches(project: Project, file: string) {
  return spec(project).watch.some((s) =>
    s === ".py"
      ? /^\w+\.py$/.test(file)
      : s.endsWith("/")
        ? file.startsWith(s)
        : file === s,
  );
}
export function watchedChange(
  project: Project,
  comparison: { status: string; files: ChangedFile[] },
) {
  if (
    comparison.status !== "ahead" ||
    !Array.isArray(comparison.files) ||
    comparison.files.length >= 300
  )
    throw Error("Incomplete comparison");
  return comparison.files
    .flatMap(changedPaths)
    .some((path) => matches(project, path));
}
// Every new audit is bounded to trusted main and a fixed source bundle. No issue text becomes a command.
export function watch(q: Queue) {
  for (const project of Object.keys(projects) as Project[]) {
    if (q.paused(project) || maintenance(project) === "off") continue;
    const cursor = join(data, project + ".last");
    try {
      const base = existsSync(cursor)
        ? readFileSync(cursor, "utf8").trim()
        : run("git", [
            "--git-dir=" + join(data, "repos", project + ".git"),
            "rev-parse",
            "HEAD",
          ]);
      if (!/^[a-f0-9]{40}$/.test(base)) throw Error("Missing base");
      const endpoint = "repos/" + spec(project).repository;
      const tip = JSON.parse(
        run("gh", [
          "api",
          endpoint + "/commits/" + encodeURIComponent(spec(project).branch),
          "--jq",
          "{sha,author:.author.login,verified:.commit.verification.verified}",
        ]),
      );
      if (base === tip.sha) continue;
      if (
        !tip.verified ||
        tip.author !== "richard-berg" ||
        !/^[a-f0-9]{40}$/.test(tip.sha)
      ) {
        q.event(
          project,
          "Unsigned or unknown head, waiting for trusted revision",
        );
        continue;
      }
      if (
        q.db
          .prepare(
            "SELECT id FROM jobs WHERE project=? AND (status IN ('running','queued','review') OR started>?)",
          )
          .get(project, Date.now() - 86400000)
      )
        continue;
      const comparison = JSON.parse(
        run("gh", [
          "api",
          endpoint + "/compare/" + base + "..." + tip.sha,
          "--jq",
          "{status,files:[.files[] | {status,filename,previous_filename}]}",
        ]),
      );
      if (watchedChange(project, comparison)) {
        const task: Task = {
          id: "watch-" + project + "-" + tip.sha.slice(0, 16),
          project,
          kind: "audit",
          priority: 10,
          paths: [],
          base: tip.sha,
          objective: spec(project).focus,
        };
        q.add(task);
      }
      writeFileSync(cursor, tip.sha);
    } catch {
      q.event(
        project,
        "Watch failed. Check git cache and GitHub availability.",
      );
    }
  }
}
