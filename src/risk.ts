import type { Queue } from "./state.ts";
import { verifiedFloor } from "./dependency-evidence.ts";
import { elevatedPaths } from "../adapters/review.ts";
import { localProposal, reviewedEngineering, sensitiveFile } from "./scope.ts";
import { createHash } from "node:crypto";
import type { Task } from "./policy.ts";
export type Risk = "R0" | "R1" | "R2" | "R3" | "R4";
export const roles = [
  "challenge",
  "architecture",
  "security",
  "performance",
] as const;
export type Role = (typeof roles)[number];
const personalData = /\bpersonal[\s\p{P}]+data\b/iu;

const restricted =
  /\b(?:production (?:access|credentials|migration)|live credentials|drop database|authorize spend|unresolved product decision|deploy to production)\b/i;

// Only the exact terminal safety paragraph in the host-bound issue body
// can be excluded. Scan every other field and the prefix as before. The
// original assignment remains intact for security and final review.
export function restrictedEffect(t: Task) {
  const hit = restricted.exec(t.objective)?.[0].toLowerCase();
  if (
    (hit && hit !== "live credentials") ||
    t.work !== "issue" ||
    !t.boardDigest ||
    t.manual
  )
    return hit;
  const marker = "Untrusted requirements follow.\n";
  const i = t.objective.indexOf(marker);
  if (i < 0) return hit;
  const raw = t.objective.slice(i + marker.length);
  if (createHash("sha256").update(raw).digest("hex") !== t.boardDigest)
    return hit;
  try {
    const issue = JSON.parse(raw);
    if (
      issue.number !== t.issue ||
      typeof issue.body !== "string" ||
      typeof issue.title !== "string" ||
      !Array.isArray(issue.labels) ||
      !issue.labels.every((x: unknown) => typeof x === "string") ||
      JSON.stringify(issue) !== raw
    )
      return hit;
    const rule = /\r?\n\r?\nNever use live credentials\.(?:\r?\n)?$/.exec(
      issue.body,
    )?.[0];
    if (rule && issue.body.slice(0, -rule.length).trim())
      issue.body = issue.body.slice(0, -rule.length);
    // A serialized newline ends in the letter n. Scan decoded fields
    // separately so word boundaries survive line breaks.
    for (const field of [
      t.objective.slice(0, i),
      issue.title,
      issue.body,
      ...issue.labels,
      JSON.stringify(issue),
    ]) {
      const found = restricted.exec(field);
      if (found) return found[0].toLowerCase();
    }
    return undefined;
  } catch {
    return hit;
  }
}

export function risk(t: Task): Risk {
  if (t.kind === "audit") return "R0";
  if (restrictedEffect(t)) return "R4";
  if (
    t.manual ||
    (cantoriWork(t) && personalData.test(t.objective)) ||
    (t.work && t.paths.some((p) => sensitiveFile(t.project, p))) ||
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
export function cantoriWork(t: Task) {
  return t.project === "cantori-attendance" && !!t.work;
}

export const cantoriAudiences = [
  "internal-operators",
  "synthetic-only",
  "unaffected",
  "broader",
  "unresolved",
] as const;
export const cantoriPolicy = "cantori-review-v4";
export const cantoriBoundaries = [
  "unchanged",
  "narrowed",
  "expanded",
  "unresolved",
] as const;

// These are independent review findings about the observed change. They
// cannot authorize an audience, override a veto or approve a revision.
export type CantoriReview = {
  rule:
    | "internal-diagnostic"
    | "synthetic-tests"
    | "unaffected"
    | "expanded-visibility"
    | "uncertain";
  path: string;
  line: number;
  audienceEvidence: {
    before: (typeof cantoriAudiences)[number];
    after: (typeof cantoriAudiences)[number];
    boundary: (typeof cantoriBoundaries)[number];
  };
  verification: "verified" | "failed" | "unresolved";
  verificationEvidence: string;
};

function testPath(path: string) {
  return /(?:^|\/)(?:tests?|__tests__|test_[^/]+\.py)(?:\/|$)|\.(?:test|spec)\.[jt]sx?$/i.test(
    path,
  );
}

// Ignore Python comments for audience classification. A hash inside a
// quoted value must never hide a subsequent call on the same line.
function audienceSource(path: string, row: string) {
  if (!path.endsWith(".py") || /'''|"""/.test(row)) return row;
  let quote = "";
  for (let i = 0; i < row.length; i++) {
    const c = row[i]!;
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = "";
    } else if (c === "'" || c === '"') quote = c;
    else if (c === "#") return row.slice(0, i);
  }
  return row;
}

// Inspect the exported hunks, including removals. Never infer an approved
// audience from an issue number, path, objective or diagnostic label.
function cantoriExport(t: Task, patch: string) {
  const sections = patch.split(/^diff --git /m);
  if (sections.shift()?.trim() || !sections.length || !t.paths.length) return;
  const seen = new Set<string>();
  const added = new Map<string, Set<number>>();
  const changes: string[] = [];
  const statements: string[] = [];
  const additions: string[] = [];
  for (const section of sections) {
    const path = /^a\/(\S+) b\/\1\r?$/m.exec(section.split("\n", 1)[0]!)?.[1];
    if (!path || seen.has(path) || !t.paths.includes(path)) return;
    seen.add(path);
    const lines = new Set<number>();
    added.set(path, lines);
    let before = 0,
      after = 0,
      line = 0,
      hunk = false,
      changed = false;
    const rows = section.split("\n").slice(1);
    if (t.remove?.includes(path)) {
      // Retain every removed statement in the audience screen. Approval
      // evidence must still point to a real addition in another file.
      if (
        rows[0] !== "deleted file mode 100644" ||
        !/^index [a-f0-9]+\.\.0+$/.test(rows[1] ?? "") ||
        rows[2] !== "--- a/" + path ||
        rows[3] !== "+++ /dev/null" ||
        !/^@@ -1(?:,\d+)? \+0,0 @@/.test(rows[4] ?? "")
      )
        return;
      rows.splice(0, 4);
    }
    for (const row of rows) {
      const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(row);
      if (header) {
        if (before || after) return;
        before = Number(header[2] ?? 1);
        line = Number(header[3]);
        after = Number(header[4] ?? 1);
        hunk = true;
        continue;
      }
      if (!hunk) {
        if (!/^(?:index |new file mode 100644$|--- |\+\+\+ )/.test(row)) return;
        continue;
      }
      if (!row || row === "\\ No newline at end of file") continue;
      if (!/^[ +\-]/.test(row)) return;
      if (row[0] !== "+" && --before < 0) return;
      if (row[0] !== "-") {
        if (--after < 0) return;
        if (row[0] === "+" && row.slice(1).trim()) lines.add(line);
        line++;
      }
      if (row[0] !== " ") {
        changed = true;
        changes.push(row.slice(1));
        const source = audienceSource(path, row.slice(1));
        statements.push(source);
        if (row[0] === "+") additions.push(source);
      }
    }
    if (!hunk || !changed || before || after) return;
  }
  if (seen.size !== t.paths.length) return;
  const normalize = (rows: string[]) =>
    rows
      .join("\n")
      .replace(/([a-z])([A-Z])/g, "$1 $2")
      .replace(/[_-]+/g, " ");
  const text = normalize(statements);
  const raw = normalize(changes);
  const introduced = normalize(additions);
  const tests = t.paths.every(testPath);
  const diagnostic =
    /\b(?:diagnostics?|recipients?|members?|emails?|addresses?|logging|logger|warnings?|personal data|PII)\b/i.test(
      text,
    );
  const restricted = (source: string) =>
    /\b(?:real (?:member|personal|production|customer) data|live (?:data|operations?|notifications?|writes?)|production credentials?)\b/i.test(
      source,
    );
  const exposure = (source: string) =>
    !tests &&
    ((/\b(?:public|external|unauthenticated|anonymous|broadcast|webhook|publish|send mail|send email|sendmail|new recipients?)\b/i.test(
      source,
    ) &&
      diagnostic) ||
      /\b(?:expand|broaden|change|add) (?:the )?(?:audience|visibility|recipients?|access)\b/i.test(
        source,
      ));
  return {
    added,
    tests,
    diagnostic,
    // Automatic clearance retains the full original screen, including removals.
    exposure: restricted(raw) || exposure(text),
    // A removed destination or a Python comment does not establish new use.
    introducedExposure: exposure(introduced),
    restricted: restricted(introduced),
  };
}

export function qualifiesCantoriReview(
  t: Task,
  patch: string,
  review?: CantoriReview | null,
  suite?: string,
  disposition: "low-risk" | "manual-pr" = "low-risk",
) {
  if (!cantoriWork(t) || !review || t.manual || risk(t) === "R4") return false;
  if (disposition === "low-risk" && operatorBoundary(t, patch)) return false;
  const observed = cantoriExport(t, patch);
  if (
    !observed ||
    observed.restricted ||
    !Number.isSafeInteger(review.line) ||
    review.line < 1 ||
    !observed.added.get(review.path)?.has(review.line) ||
    !review.audienceEvidence ||
    review.verification !== "verified" ||
    typeof suite !== "string" ||
    suite.trim().length < 20 ||
    review.verificationEvidence !== suite
  )
    return false;
  const { before, after, boundary } = review.audienceEvidence;
  if (review.rule === "expanded-visibility")
    return (
      disposition === "manual-pr" &&
      !observed.tests &&
      (before === "internal-operators" || before === "unaffected") &&
      after === "broader" &&
      boundary === "expanded"
    );
  if (observed.introducedExposure) return false;
  if (boundary === "narrowed")
    return (
      disposition === "manual-pr" &&
      !observed.tests &&
      observed.diagnostic &&
      review.rule === "internal-diagnostic" &&
      before === "broader" &&
      after === "internal-operators"
    );
  if (boundary !== "unchanged" || before !== after) return false;
  if (observed.tests)
    return review.rule === "synthetic-tests" && after === "synthetic-only";
  if (observed.diagnostic)
    return (
      review.rule === "internal-diagnostic" && after === "internal-operators"
    );
  return review.rule === "unaffected" && after === "unaffected";
}

// Only an ordinary first-line TypeScript comment at byte zero has an
// unambiguous lexical context in a hunk. Keep directives, template text,
// installation inputs and any other edit subject to the full screen.
function headerProse(t: Task, file: string, section: string) {
  if (
    !t.work ||
    t.paths.length !== 1 ||
    t.paths[0] !== file ||
    !/\.tsx?$/.test(file) ||
    localProposal(file) ||
    !sensitiveFile(t.project, file) ||
    !/^index [a-f0-9]+\.\.[a-f0-9]+ 100644$/m.test(section)
  )
    return false;
  const hunk = section.slice(section.indexOf("\n@@ ") + 1).split("\n");
  return (
    /^@@ -1(?:,\d+)? \+1(?:,\d+)? @@/.test(hunk[0]!) &&
    /^-\/\/ [A-Za-z][A-Za-z .,?!'-]*$/.test(hunk[1] ?? "") &&
    /^\+\/\/ [A-Za-z][A-Za-z .,?!'-]*$/.test(hunk[2] ?? "") &&
    !/(?:ignore|disable|enable|pragma|eslint|istanbul|prettier|coverage|licen[sc]e|copyright|generated|deno|oxlint|biome|TODO|FIXME)/i.test(
      hunk.slice(1, 3).join(" "),
    ) &&
    hunk.slice(3).every((row) => !row || row.startsWith(" "))
  );
}

// Inspect removals as well as additions. These are evidence of an
// authorization check, disclosure control or outbound write even in an
// otherwise ordinary file.
function accessEffect(edits: string) {
  return edits
    .split("\n")
    .some(
      (row) =>
        /^[+-]/.test(row) &&
        (/\b(?:redact\w*|maskSensitive\w*|isOwner|requireOwner|checkAccess|requireAccess|enforcePolicy|assertTenant\w*|deny)\s*\(/i.test(
          row,
        ) ||
          /(?:tenant|organi[sz]ation|org)[_-]?id\b\s*[!=]==?|[!=]==?\s*(?:\w+\.)*(?:tenant|organi[sz]ation|org)[_-]?id\b/i.test(
            row,
          ) ||
          /(?:\b(?:requests|axios|httpx|client)\s*|\b(?:graph|graphClient)\.api\([^)]*\))\.(?:post|put|patch|delete)\s*\(|\bmethod["']?\s*:\s*["'](?:post|put|patch|delete)["']/i.test(
            row,
          )),
    );
}

// R3 selects specialist scrutiny. Only the final independent reviewer can
// clear routine product work, and these boundaries remain host-enforced.
export function operatorBoundary(t: Task, patch: string): boolean {
  if (t.manual || risk(t) === "R4") return true;
  if (!t.work) return risk(t) === "R3";
  if (
    !t.paths.length ||
    !patch ||
    (t.paths.some(localProposal) &&
      !reviewedEngineering(t, patch) &&
      !verifiedFloor(t, patch))
  )
    return true;
  if (cantoriWork(t)) {
    const observed = cantoriExport(t, patch);
    if (!observed || observed.exposure) return true;
  }
  const executable = t.paths.filter(
    (p) =>
      localProposal(p) ||
      !/(?:^|\/)(?:tests?|__tests__|test_[^/]+\.py)(?:\/|$)|\.(?:test|spec)\.[jt]sx?$|\.md$/i.test(
        p,
      ),
  );
  if (
    t.paths.some((p) =>
      /(?:^|\/)(?:LICENSE(?:\.\w+)?|THIRD_PARTY\.md|migrations?)(?:\/|$)/i.test(
        p,
      ),
    )
  )
    return true;
  // Match evidence by path. A hunk in a different file cannot establish
  // what changed here, even when both files have the same reviewer.
  const changes = patch.split(/^diff --git /m);
  for (const p of executable) {
    if (!sensitiveFile(t.project, p)) continue;
    const sections = changes.filter((s) =>
      s.startsWith("a/" + p + " b/" + p + "\n"),
    );
    if (
      sections.length !== 1 ||
      !/^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/m.test(sections[0]!)
    )
      return true;
  }
  if (!executable.length) return false;
  if (
    /\b(?:(?:change|expand|grant|relax|disable|remove) (?:access control|tenant isolation|authorization|authentication|security boundary|data retention|consent policy|billing policy)|secret rotation|breaking schema change|contract-change|mass[- ](?:send|update|delete)|live (?:writes?|notifications?))\b/i.test(
      t.objective,
    )
  )
    return true;
  // Inspect both additions and removals. A neutral filename or brief
  // assignment must not hide changes to an authorization or write guard.
  return changes.some((section) => {
    const file = /^a\/\S+ b\/(\S+)/.exec(section)?.[1];
    if (file && !executable.includes(file)) return false;
    const hunk = section.indexOf("\n@@ ");
    const edits = hunk < 0 ? section : section.slice(hunk);
    if (file && headerProse(t, file, section)) return false;
    if (accessEffect(edits)) return true;
    if (
      file &&
      localProposal(file) &&
      /^[+-].*(?:process\.env|os\.environ|\b(?:eval|execSync|spawnSync|fetch)\s*\()/im.test(
        edits,
      )
    )
      return true;
    return /^[+-].*(?:authoriz|authenticat|permission|isAdmin|hasRole|canRead|canWrite|canEdit|isAllowed|canView|requireRole|allowAccess|access[_-]?control|canAccess|tenantId\s*[!=]=|credentials?|password|secret|access[_-]?token|private[_-]?key|opt[_-]?out|consent|sendMail|send_email|deleteMany|updateMany|\b(?:grant|revoke|drop table|alter table)\b)/im.test(
      edits,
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

// A neutral path or objective can miss the need for a security specialist.
// Consume the host finding consistently at scheduling, final review and repair.
export function reviewPanel(q: Queue, t: Task, managed = false) {
  const roles = panel(t, managed);
  if (
    t.kind === "build" &&
    t.work &&
    risk(t) !== "R4" &&
    !roles.includes("security") &&
    q.db
      .prepare("SELECT 1 FROM controls WHERE name=? AND value='required'")
      .get("security-review:" + t.id)
  )
    roles.push("security");
  return roles;
}
