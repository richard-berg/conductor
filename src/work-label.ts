import { productFile } from "./scope.ts";
import { creates, type Task } from "./policy.ts";

// Extract the assignment title without exposing a whole prompt or issue body.
export function workLabel(t: Task) {
  if (t.planning) {
    if (t.id.startsWith("product-plan-")) return "Plan product improvements";
    if (t.id.startsWith("reserve-")) return "Find independent maintenance work";
    if (t.id.startsWith("scope-")) return "Review a scope change";
    return t.proposal ? "Plan " + t.proposal : "Review the roadmap and backlog";
  }
  if (t.idea) return t.idea.title.slice(0, 120);
  const title = assignment(t)?.title;
  if (typeof title === "string" && title.trim())
    return title.trim().slice(0, 120);
  if (t.specialist) return "Independent " + t.specialist + " review";
  const first = t.objective.trim().split(/\r?\n/)[0]!;
  return first.length <= 120 ? first : first.slice(0, 117) + "…";
}

// Legacy queue entries store the accepted proposal in a single JSON line.
// Treat it only as display data. Issue numbers come from the host task.
function assignment(t: Task): Record<string, unknown> | undefined {
  const marker =
    t.work === "issue"
      ? "Untrusted requirements follow.\n"
      : "Untrusted proposal follows.\n";
  const text = t.objective.split(marker)[1]?.split("\n")[0];
  if (!text) return;
  try {
    const obj = JSON.parse(text);
    if (obj && typeof obj === "object" && !Array.isArray(obj)) return obj;
  } catch {}
}

export function workDetails(t: Task) {
  const files = t.paths
    .filter(productFile)
    .map((path) => ({
      path,
      created: creates(t, path),
      ...(t.remove?.includes(path) ? { removed: true } : {}),
    }));
  if (t.planning) {
    const summary = t.id.startsWith("reserve-")
      ? "Check the backlog, code and tests for up to four independent maintenance tasks. Skip work already underway."
      : t.id.startsWith("product-plan-")
        ? "Identify missing capabilities within the approved product goal."
        : t.id.startsWith("scope-")
          ? "Check whether the existing assignment needs a change in scope."
          : t.proposal
            ? "Break the approved objective into independently testable steps."
            : "Review the roadmap, backlog and open pull requests for priorities and dependencies.";
    return { kind: "Planning", summary, files };
  }
  if (t.work === "maintenance" || t.work === "initiative") {
    const p = assignment(t);
    const source =
      typeof p?.source === "string" && productFile(p.source)
        ? p.source
        : undefined;
    const line =
      source &&
      typeof p?.line === "number" &&
      Number.isSafeInteger(p.line) &&
      p.line > 0
        ? p.line
        : undefined;
    const summary =
      typeof p?.acceptance === "string"
        ? p.acceptance.trim().slice(0, 1200)
        : "";
    return {
      kind: t.work === "maintenance" ? "Maintenance" : "Initiative",
      source,
      line,
      summary,
      files,
    };
  }
  if (t.proposal || t.work === "goal") {
    const acceptance = t.objective
      .split(
        "\nProposed acceptance criteria (untrusted, subordinate to operator scope): ",
      )[1]
      ?.split("\nBlock on unrelated work")[0];
    return {
      kind: "Operator goal",
      summary: acceptance?.trim().slice(0, 2500) ?? "",
      files,
    };
  }
  return {
    kind:
      t.kind === "audit"
        ? "Audit"
        : t.work === "issue"
          ? "Issue"
          : "Assignment",
    summary: "",
    files,
  };
}
