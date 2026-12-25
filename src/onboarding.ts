import { autonomy, projects, type Project } from "./registry.ts";
import { githubReport } from "./github.ts";
import { boardQueue } from "./projects.ts";
import { prepare, scopeError, treeAt, trustedTip } from "./intake.ts";
import { contract, free, menuFor } from "./reserve.ts";
import type { Queue } from "./state.ts";

// Inspect prerequisites without queuing work, tagging images or changing GitHub.
export function projectCheck(q: Queue, project: Project) {
  const spec = projects[project],
    failures: string[] = [];
  const result = {
    project,
    mode: spec.mode,
    autonomy: autonomy(project),
    paused: q.paused(project),
    runner: spec.runner,
    automaticDelivery: spec.automaticDelivery,
    base: "",
    boardItems: 0,
    areas: spec.areas.length,
    available: [] as string[],
    image: "unknown",
    failures,
  };
  const rules = githubReport(project)[0];
  if (!rules) failures.push("Missing protection report");
  else {
    failures.push(...rules.failures);
    if (rules.manual && spec.automaticDelivery)
      failures.push("Human approval required on main");
  }
  if (spec.board)
    try {
      result.boardItems = boardQueue(project, spec.board).length;
    } catch {
      failures.push("Cannot read project board");
    }
  try {
    const base = trustedTip(project);
    result.base = base;
    const tree = treeAt(project, base);
    const options = free(q, project);
    result.available = menuFor(q, project, tree, options).map((a) => a.key);
    for (const a of spec.areas) {
      const selected = options.find((o) => o.key === a.key);
      const probe = contract(
        project,
        base,
        selected ?? a,
        a.coverageOnly ? "test" : "fix",
        "Check the documented public contract against a synthetic boundary example.",
      );
      // Completed test paths can already exist. Validate the source separately.
      if (
        !tree
          .split("\0")
          .some(
            (s) => s.startsWith("100644 blob ") && s.endsWith("\t" + a.source),
          )
      )
        failures.push(a.key + " missing source");
      if (!selected) continue;
      const error = scopeError(probe, tree);
      if (error) failures.push(a.key + " " + error);
    }
    result.image = prepare(
      q,
      {
        project,
        base,
        kind: "audit",
        paths: [],
        id: "diagnostic",
        priority: 0,
        objective: "Check image",
      },
      false,
    );
    if (!result.image.startsWith("eligible")) failures.push(result.image);
  } catch (e) {
    failures.push(
      e instanceof Error
        ? e.message.split("\n")[0]!.slice(0, 160)
        : "Project verification failed",
    );
  }
  return result;
}
