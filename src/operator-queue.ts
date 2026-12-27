import { readFileSync } from "node:fs";
import { join } from "node:path";

type Category = "Engineering" | "Decision" | "Investigation";
type Guidance = { category: Category; action: string; detail: string };
export type Handoff = Guidance & { stage: "held" | "local"; jobs: string[] };

// Private display notes only. Match the entire set of current builds and
// their disposition so an old decision never carries over to a new patch.
export function readHandoffs(data: string): Handoff[] {
  try {
    const notes: unknown = JSON.parse(
      readFileSync(join(data, "manifests", "operator-queue.json"), "utf8"),
    );
    if (!Array.isArray(notes)) return [];
    return notes.filter(
      (n) =>
        n &&
        ["Engineering", "Decision", "Investigation"].includes(n.category) &&
        ["held", "local"].includes(n.stage) &&
        Array.isArray(n.jobs) &&
        n.jobs.length &&
        new Set(n.jobs).size === n.jobs.length &&
        n.jobs.every(
          (id: unknown) =>
            typeof id === "string" && /^[-a-z0-9]{1,80}$/.test(id),
        ) &&
        typeof n.action === "string" &&
        n.action.trim() &&
        n.action.length <= 100 &&
        typeof n.detail === "string" &&
        n.detail.trim() &&
        n.detail.length <= 1200,
    );
  } catch {
    return [];
  }
}

export function guidance(
  stage: string,
  reason: string,
  pr: boolean,
  jobs: string[],
  notes: Handoff[],
): Guidance {
  const note = notes.find(
    (n) =>
      !pr &&
      n.stage === stage &&
      jobs.length === n.jobs.length &&
      jobs.every((id) => n.jobs.includes(id)),
  );
  if (note) return note;
  if (pr && /merge conflict|published branch conflict/i.test(reason))
    return {
      category: "Engineering",
      action: "Inspect the PR conflict and confirm branch ownership",
      detail:
        "Leave the published branch intact while Conductor holds this PR. Inspect the conflicting changes on GitHub. If the original head becomes mergeable again, inspect Assignment controls for an eligible retry.",
    };
  if (
    /operator review required|restricted work|no authorized repair|requires operator decision|reserved for operator|approval|veto/i.test(
      reason,
    )
  )
    return {
      category: "Decision",
      action: "Review scope and approval",
      detail:
        "Check the current requirements and review findings before authorizing any further work.",
    };
  if (stage === "local")
    return {
      category: "Decision",
      action: "Decide on publication",
      detail:
        "Check the reviewed patch and remaining verification against current main. Local work stays private until publication is authorized.",
    };
  if (/specialist/i.test(reason))
    return {
      category: "Engineering",
      action: "Resolve review findings",
      detail:
        "Inspect corrections and interrupted reviews on the current build. Recheck the patch on current main and repeat verification and independent review. Preserve any veto.",
    };
  if (
    stage === "image-wait" ||
    /validation image|image differs|dependency inputs/i.test(reason)
  )
    return {
      category: "Engineering",
      action: "Check validation inputs",
      detail:
        "Compare the pinned dependencies and validation image with the current build before retrying.",
    };
  if (pr || reason.startsWith("existing pull request"))
    return {
      category: "Investigation",
      action: "Inspect the pull request",
      detail:
        "Verify the issue link, branch, checks and unresolved feedback before resuming delivery.",
    };
  if (
    /verification|tests\.log|conflict|base changed|reconciliation held/i.test(
      reason,
    )
  )
    return {
      category: "Engineering",
      action: "Recheck the saved work",
      detail:
        "Inspect the failing checks and base revision. Reverify only an unchanged, eligible patch after fixing the cause. Changed work needs fresh review.",
    };
  if (stage === "ineligible")
    return {
      category: "Investigation",
      action: "Check intake requirements",
      detail:
        "Check the board status, executor, labels, ownership and competing work on GitHub.",
    };
  return {
    category: "Investigation",
    action: "Inspect the run report",
    detail:
      "Check the worker’s remaining blocker and verification evidence before deciding whether to repair the work or request a decision.",
  };
}
