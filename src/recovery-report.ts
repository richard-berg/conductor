import type { Queue } from "./state.ts";
import { projectNames } from "./registry.ts";

// Display evidence is never consulted for eligibility. Project the fixed
// vocabulary and counts only, even if an older report has additional fields.
export function recoveryLines(q: Queue) {
  const lines: string[] = [];
  for (const project of projectNames) {
    const raw = q.db
      .prepare("SELECT value FROM controls WHERE name=?")
      .get("recovery-summary:" + project);
    if (!raw) continue;
    try {
      const s = JSON.parse(String(raw.value));
      const pairs = [
        ["examined", s.examined],
        ["held", s.held],
        ["applicable", s.eligible],
        ["retired", s.retired],
        ["started", s.scheduled],
        ["skipped", s.skipped],
        ...(s.coverage
          ? ["before", "remaining", "external", "unaccounted", "added"].map(
              (k) => [k, s.coverage[k]],
            )
          : []),
        ...[
          "restricted",
          "prerequisite",
          "investigate",
          "decision",
          "unknown",
          "scheduled",
          "observe",
          "merged",
          "closed",
          "recheck",
        ].map((k) => [k, s.counts[k] ?? 0]),
      ];
      if (!pairs.every(([, n]) => Number.isSafeInteger(n) && n >= 0))
        throw Error();
      lines.push(
        "- " +
          project +
          " · " +
          pairs.map(([key, n]) => key + " " + n).join(" · "),
      );
    } catch {
      lines.push("- " + project + " · refresh recovery preview");
    }
  }
  return lines.length
    ? ["## Latest recovery preview by project", "", ...lines, ""]
    : [];
}
export function recoveryHint(
  q: Queue,
  id: string,
  updated: unknown,
  ended: unknown,
) {
  const get = (name: string) =>
    q.db.prepare("SELECT value FROM controls WHERE name=?").get(name + ":" + id)
      ?.value;
  const messages = [];
  const partial = get("partial");
  if (partial) {
    let state = "failed";
    try {
      state = JSON.parse(String(partial)).state;
    } catch {
      /* Legacy digest. */
    }
    messages.push(
      state === "partial"
        ? "Private unverified draft recorded. Recheck integrity before reuse."
        : state === "empty"
          ? "Worker reported no edits."
          : "Inspect draft capture before deciding whether to rebuild.",
    );
  }
  const raw = get("recovery-note");
  if (raw)
    try {
      const hint = JSON.parse(String(raw));
      if (
        (updated ?? null) === (hint.updated ?? null) &&
        (ended ?? null) === (hint.ended ?? null) &&
        typeof hint.action === "string" &&
        hint.action.length < 140
      ) {
        messages.push("Last recovery preview · " + hint.action + ".");
        if (
          hint.assessment?.request === "current" &&
          !hint.assessment.scheduled
        )
          messages.push(
            "Recovery requested for this scope. No successor scheduled.",
          );
        if (hint.assessment?.blockers?.includes("missing input"))
          messages.push("Engineering must verify the missing prerequisite.");
      }
    } catch {
      /* Keep the original blocker visible. */
    }
  return messages.join(" ");
}
