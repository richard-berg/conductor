import type { Task } from "./policy.ts";

// Extract the assignment title without exposing a whole prompt or issue body.
export function workLabel(t: Task) {
  if (t.planning) {
    if (t.id.startsWith("reserve-")) return "Find independent maintenance work";
    if (t.id.startsWith("scope-")) return "Review a scope change";
    return t.proposal ? "Plan " + t.proposal : "Review the roadmap and backlog";
  }
  if (t.idea) return t.idea.title.slice(0, 120);
  for (const marker of [
    "Untrusted proposal follows.\n",
    "Untrusted requirements follow.\n",
  ]) {
    const text = t.objective.split(marker)[1]?.split("\n")[0];
    if (text)
      try {
        const title = JSON.parse(text).title;
        if (typeof title === "string" && title.trim())
          return title.trim().slice(0, 120);
      } catch {}
  }
  if (t.specialist) return "Independent " + t.specialist + " review";
  const first = t.objective.trim().split(/\r?\n/)[0]!;
  return first.length <= 120 ? first : first.slice(0, 117) + "…";
}
