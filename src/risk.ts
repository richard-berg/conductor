import { sensitiveFile } from "./scope.ts";
import type { Task } from "./policy.ts";
export type Risk = "R0" | "R1" | "R2" | "R3" | "R4";
export const roles = [
  "challenge",
  "architecture",
  "security",
  "performance",
] as const;
export type Role = (typeof roles)[number];
export function risk(t: Task): Risk {
  if (t.kind === "audit") return "R0";
  if (
    /\b(?:production (?:access|credentials|migration)|live credentials|drop database|authorize spend|unresolved product decision|deploy to production)\b/i.test(
      t.objective,
    )
  )
    return "R4";
  if (
    t.manual ||
    t.human ||
    (t.work &&
      t.paths.some((p) =>
        sensitiveFile(t.project, p, !!t.create?.includes(p)),
      )) ||
    (t.work &&
      /\b(?:sensitive[- ]data|security|auth|credentials?|secrets?|permissions?|authorization|authentication|privacy|PII|personal data|access control|tenant|billing|migration|infrastructure|deployment|dependency|dependencies|contract-change)\b/i.test(
        t.objective,
      )) ||
    t.paths.some((p) =>
      /^(?:infra\/|apps\/api\/src|packages\/audience\/|compose\.ya?ml|(?:msgraph_fns|function_app|monday_fns|fake_cloud|setup_webhooks)\.py$)/.test(
        p,
      ),
    ) ||
    /\b(?:migration|sensitive-data|authorization|authentication|secret rotation|access control|schema change|personal data|tenant isolation|security boundary)\b/i.test(
      t.objective,
    )
  )
    return "R3";
  if (t.paths.some((p) => !p.endsWith(".test.ts")) || t.paths.length > 1)
    return "R2";
  return "R1";
}
export function panel(t: Task): Role[] {
  if (t.kind !== "build" || risk(t) === "R4") return [];
  const result: Role[] = [];
  if (
    t.paths.some(
      (p) =>
        /\.(?:py|tsx?)$/.test(p) &&
        !p.endsWith(".test.ts") &&
        !/^test_/.test(p) &&
        !p.startsWith("scripts/"),
    )
  )
    result.push("challenge");
  if (risk(t) >= "R2") result.push("architecture");
  if (risk(t) >= "R3") result.push("security");
  if (
    /\b(?:benchmark|performance|faster|throughput|scalability|latency|optimi[sz]\w*)\b/i.test(
      t.objective,
    )
  )
    result.push("performance");
  return result;
}
// Shared state, contracts, and dependency changes serialize. Separate leaf
// implementations may overlap. Never infer independence from job IDs.
export function conflicts(a: Task, b: Task) {
  if (a.project !== b.project) return false;
  if (a.specialist || b.specialist || a.planning || b.planning) return false;
  if (a.kind === "audit" || b.kind === "audit") return true;
  if (a.work || b.work) return true;
  if (a.base !== b.base || risk(a) >= "R3" || risk(b) >= "R3") return true;
  const files = (t: Task) => [...t.paths, ...(t.reviewSources ?? [])];
  if (!files(a).length || !files(b).length) return true;
  if (files(a).some((p) => files(b).includes(p))) return true;
  // Tests live in shared directories. Their read sets select the real domain.
  const areas = (t: Task) =>
    new Set(
      files(t)
        .filter((p) => !p.endsWith(".test.ts"))
        .map((p) => p.replace(/\/[^/]+$/, "")),
    );
  if ([...areas(a)].some((area) => areas(b).has(area))) return true;
  if (
    [...files(a), ...files(b)].some((p) =>
      /\/core\/|\/schema\/|\/generate\.ts$/.test(p),
    )
  )
    return true;
  return false;
}
