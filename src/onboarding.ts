import { autonomy, projects, type Project } from "./registry.ts";
import { githubReport } from "./github.ts";
import { boardQueue } from "./projects.ts";
import { prepare, trustedTip } from "./intake.ts";
import type { Queue } from "./state.ts";

// Inspect prerequisites without queuing work, tagging images or changing GitHub.
export function projectCheck(q: Queue, project: Project) {
  const spec = projects[project]!,
    failures: string[] = [];
  const result = {
    project,
    mode: spec.mode,
    autonomy: autonomy(project),
    paused: q.paused(project),
    adapter: spec.adapter,
    verification: spec.verification,
    automaticDelivery: spec.automaticDelivery,
    base: "",
    boardItems: 0,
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
  if (autonomy(project) !== "directed")
    try {
      result.boardItems = boardQueue(project, spec.board).length;
    } catch {
      failures.push("Cannot read project board");
    }
  try {
    const base = trustedTip(project);
    result.base = base;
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
