import { elevatedPaths } from "../adapters/review.ts";
import { localProposal, sensitiveFile } from "./scope.ts";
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
    (t.work &&
      t.paths.some((p) =>
        sensitiveFile(t.project, p, !!t.create?.includes(p)),
      )) ||
    (t.work &&
      /\b(?:sensitive[- ]data|security|auth|credentials?|secrets?|permissions?|authorization|authentication|privacy|PII|personal data|access control|tenant|billing|migration|infrastructure|deployment|dependency|dependencies|contract-change)\b/i.test(
        t.objective,
      )) ||
    elevatedPaths(t.paths) ||
    /\b(?:migration|sensitive-data|authorization|authentication|secret rotation|access control|schema change|personal data|tenant isolation|security boundary)\b/i.test(
      t.objective,
    )
  )
    return "R3";
  if (t.paths.some((p) => !p.endsWith(".test.ts")) || t.paths.length > 1)
    return "R2";
  return "R1";
}
// R3 selects specialist scrutiny. Only the final independent reviewer can
// clear routine product work, and these boundaries remain host-enforced.
export function operatorBoundary(t: Task, patch: string): boolean {
  if (t.manual || risk(t) === "R4") return true;
  if (!t.work) return risk(t) === "R3";
  if (!t.paths.length || t.paths.some(localProposal)) return true;
  const executable = t.paths.filter(
    (p) =>
      !/(?:^|\/)(?:tests?|__tests__|test_[^/]+\.py)(?:\/|$)|\.(?:test|spec)\.[jt]sx?$|\.md$/i.test(
        p,
      ),
  );
  if (
    t.paths.some((p) =>
      /(?:^|\/)(?:LICENSE(?:\.\w+)?|THIRD_PARTY\.md|migrations?)(?:\/|$)/i.test(
        p,
      ),
    ) ||
    executable.some((p) =>
      /(?:^|[\/_.-])(?:auth\w*|security|permission\w*|access[-_]?control|identity|sessions?|credentials?|secrets?|privacy|tenants?|billing|payments?|roles?|password\w*|oauth\w*|tokens?|schema)(?:[\/_.-]|$)|^packages\/audience\/|\/go-live-gates\.ts$/i.test(
        p,
      ),
    )
  )
    return true;
  if (!executable.length) return false;
  if (
    /\b(?:access control|tenant isolation|authorization|authentication|secret rotation|credential handling|security boundary|schema change|data retention|consent policy|billing policy|contract-change|mass[- ](?:send|update|delete)|live (?:writes?|notifications?))\b/i.test(
      t.objective,
    )
  )
    return true;
  // Inspect both additions and removals. A neutral filename or brief
  // assignment must not hide changes to an authorization or write guard.
  const changes = patch.split(/^diff --git /m);
  return changes.some((section) => {
    const file = /^a\/\S+ b\/(\S+)/.exec(section)?.[1];
    if (file && !executable.includes(file)) return false;
    return /^[+-](?![+-]).*(?:authoriz|authenticat|permission|isAdmin|hasRole|access[_-]?control|canAccess|tenantId\s*[!=]=|credentials?|password|secret|access[_-]?token|private[_-]?key|opt[_-]?out|consent|sendMail|send_email|deleteMany|updateMany|\b(?:grant|revoke|drop table|alter table)\b)/im.test(
      section,
    );
  });
}
export function panel(t: Task, managed = false): Role[] {
  if (t.kind !== "build" || risk(t) === "R4") return [];
  const result: Role[] = [];
  if (
    managed ||
    t.id.startsWith("main-fix-") ||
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
// Applies across processes and includes verification and replay.
export const jobLimit = 20;

function boardAssignment(t: Task) {
  return (
    t.work === "issue" &&
    (t.kind === "build" || t.kind === "review") &&
    !t.manual &&
    !t.brief &&
    t.issue !== undefined &&
    Number.isSafeInteger(t.issue) &&
    t.issue > 0 &&
    /^[a-f0-9]{64}$/.test(t.boardDigest ?? "")
  );
}

// Board workers have private checkouts and engines. Overlap is resolved at
// integration, even when both assignments have already bound the same files.
export function parallelBoard(a: Task, b: Task) {
  return (
    a.project === b.project &&
    a.base === b.base &&
    a.issue !== b.issue &&
    boardAssignment(a) &&
    boardAssignment(b)
  );
}

export function projectWait(t: Task, peers: Task[]) {
  if (peers.some((other) => conflicts(t, other)))
    return "Waiting for overlapping work";
  if (t.kind === "build" && boardAssignment(t)) {
    // A build in review and its independent reviewer reserve one assignment.
    const issues = new Set(
      peers
        .filter((p) => p.project === t.project && boardAssignment(p))
        .map((p) => p.issue),
    );
    if (issues.size >= jobLimit) return "Project build limit";
  }
}

export function conflicts(a: Task, b: Task) {
  if (a.project !== b.project) return false;
  if (a.specialist || b.specialist || a.planning || b.planning) return false;
  if (a.kind === "audit" || b.kind === "audit") return true;
  if (a.work || b.work) return !parallelBoard(a, b);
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
