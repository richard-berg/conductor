import type { Entry } from "../src/registry.ts";

export function suite(p: Entry) {
  switch (p.verification) {
    case "unittest":
    case "pytest":
      return ["python", "-m", p.verification];
    case "workspace-all":
      return ["pnpm", "verify", "--all"];
    case "workspace-changed":
      return ["pnpm", "verify"];
    default: {
      const [manager, script] = p.verification.split("-");
      return [manager!, "run", script!];
    }
  }
}
export function receipt(p: Entry) {
  return "Conductor observed exit 0 from " + suite(p).join(" ");
}
export function standardEvidence(p: Entry, log: string) {
  if (p.verification === "pytest") {
    const counts = [...log.matchAll(/\b([1-9]\d*) passed\b/g)];
    if (
      counts.length === 1 &&
      Number(counts[0]![1]) >= p.minimumTests &&
      !/\b\d+ (?:failed|errors?|skipped)\b/.test(log)
    )
      return "Offline pytest completed. " + counts[0]![0];
  } else if (
    p.adapter === "typescript" &&
    !p.legacy &&
    log.trimEnd().endsWith("\n" + receipt(p))
  )
    return receipt(p);
}
