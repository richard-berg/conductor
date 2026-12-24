import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { data, run } from "./host.ts";
import { projects, type Project, type Task } from "./policy.ts";
import type { Queue } from "./state.ts";

const scope: Record<Project, string[]> = {
  "honest-onions": ["infra/deploy.sh", "docs/runbook.md"],
  tactus: ["packages/synthetic/src/"],
  "cantori-attendance": [".py"],
  "monday-to-azure": [".py"],
};
export function matches(project: Project, file: string) {
  return scope[project].some((s) =>
    s === ".py"
      ? /^\w+\.py$/.test(file)
      : s.endsWith("/")
        ? file.startsWith(s)
        : file === s,
  );
}
const focus: Record<Project, string> = {
  "honest-onions":
    "Review deployment script and runbook for inconsistencies and missing failure-handling guidance. Read the supplied domain skill first. No operational actions or code changes.",
  tactus:
    "Read the domain skill first. Review synthetic generator determinism, runtime and test reliability. No changes.",
  "monday-to-azure":
    "Review roster reconciliation for data loss and duplicate updates. Use synthetic examples only.",
  "cantori-attendance":
    "Review correctness of reports and duplicate notifications. Use synthetic examples only.",
};
// Every new audit is bounded to trusted main and a fixed source bundle. No issue text becomes a command.
export function watch(q: Queue) {
  for (const project of Object.keys(projects) as Project[]) {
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
      const endpoint = "repos/richard-berg/" + project;
      const tip = JSON.parse(
        run("gh", [
          "api",
          endpoint + "/commits/main",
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
          "{status,files:[.files[].filename]}",
        ]),
      );
      if (
        comparison.status !== "ahead" ||
        !Array.isArray(comparison.files) ||
        comparison.files.length >= 300
      )
        throw Error("Incomplete comparison");
      if (comparison.files.some((file: string) => matches(project, file))) {
        const task: Task = {
          id: "watch-" + project + "-" + tip.sha.slice(0, 16),
          project,
          kind: "audit",
          priority: 10,
          paths: [],
          base: tip.sha,
          objective: focus[project],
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
