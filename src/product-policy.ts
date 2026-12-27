import { createHash } from "node:crypto";
import type { Finding } from "./benefit.ts";
import type { Task } from "./policy.ts";
import { identities } from "./repository-identity.ts";
import { spec } from "./registry.ts";
import type { Queue } from "./state.ts";
import { decisionHistory, type Entry } from "./decision-history.ts";

export const fingerprint = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
// Keep policy and recovery on the same requirements pin.
export function decisionScope(t: Task, root: string) {
  const registration = spec(t.project);
  const policy = fingerprint(registration);
  const issue = t.issue ?? t.brief?.issue ?? null;
  const requirements =
    t.boardDigest ?? t.brief?.hash ?? fingerprint([t.objective, t.paths]);
  const scope = fingerprint([
    registration.repository,
    registration.branch,
    root,
    issue,
    requirements,
    policy,
  ]);
  return { policy, issue, requirements, scope };
}

export function questionApplies(
  entry: Entry,
  scope: string,
  bindings: ReturnType<typeof requirementBindings>,
) {
  if (entry.event.scope === scope) return true;
  if (
    entry.event.outcome !== "resolved" ||
    !entry.binding ||
    !entry.topic.requirement
  )
    return false;
  const key = fingerprint(entry.topic.requirement.trim());
  return bindings.some(
    (b) =>
      b.binding === entry.binding ||
      (!!b.prefix && fingerprint([b.prefix, key]) === entry.binding),
  );
}

export function repositoryKey(project: string) {
  const id = identities[project]?.[0];
  return id ? "github:" + id : "registered:" + spec(project).repository;
}

// Host fields only. A title, source location, branch name or keyword is
// never a behavior identifier. Preserve the actual evidence for comparison.
export type Scope = {
  repository: string;
  branch: string;
  behavior: string;
  audience: string;
  workflow: string;
  requirements: string;
  evidence: string;
  implementation: string;
  publicBody?: string;
};
export function findingBody(item: Finding) {
  const b = item.benefit;
  return [
    "Observed",
    b.observed,
    "Evidence",
    b.evidence,
    "Expected behavior",
    b.contract,
    "Impact",
    b.gain,
    "Verify",
    item.acceptance,
  ]
    .map((s, i) => (i % 2 ? s : "### " + s))
    .join("\n\n");
}
export function findingScope(project: string, item: Finding): Scope {
  const b = item.benefit;
  return {
    repository: repositoryKey(project),
    branch: spec(project).branch,
    behavior: b.behavior,
    audience: b.audience + " · " + b.users,
    workflow: b.workflow,
    requirements: JSON.stringify([
      b.contract,
      b.intent,
      b.loss,
      item.acceptance,
    ]),
    publicBody: findingBody(item),
    evidence: JSON.stringify([b.observed, b.evidence, b.sensitive]),
    implementation:
      typeof b.implementation === "string" ? b.implementation.trim() : "",
  };
}

// Read only the envelope constructed by planIssue. Never parse directives
// out of the requirement text. Retitling an issue leaves its body intact.
export function requirementText(t: Task) {
  if (t.idea) return t.idea.body;
  if (t.work === "issue" && !t.finding && t.boardDigest) {
    const payload = t.objective.slice(t.objective.indexOf("\n") + 1);
    if (createHash("sha256").update(payload).digest("hex") === t.boardDigest) {
      const issue = JSON.parse(payload);
      if (issue.number === t.issue && typeof issue.body === "string")
        return issue.body as string;
    }
  }
  return t.objective;
}
// Bind every answer to the complete ordered requirements at recording time.
// A prefix proof can carry an answer across standalone additive tasks only.
// Editing, removing or reordering any previously bound paragraph breaks it.
export function requirementBindings(
  t: Task,
): { key: string; binding: string; prefix?: string }[] {
  const { repository, ...policy } = spec(t.project);
  let pin = fingerprint([
    "requirements-v2",
    repositoryKey(t.project),
    policy,
    t.issue ?? t.brief?.issue ?? t.id,
  ]);
  const paragraphs = requirementText(t)
    .replaceAll("\r\n", "\n")
    .split(/\n\s*\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  const prefixes = paragraphs.map((s) => {
    pin = fingerprint([pin, s]);
    return pin;
  });
  const lastConstraint = paragraphs.findLastIndex(
    (s) =>
      !/^Add [\p{L}\p{N} -]+\.$/u.test(s) ||
      /\b(?:access|allow|audience|authorization|disclosure|everyone|external|internal|operators?|permissions?|public|recipients?|roles?|sharing|users?|visibility|instead|only|unless|without|except|must|may)\b/i.test(
        s,
      ),
  );
  return paragraphs.flatMap((s, i) => {
    if (s.length < 10 || s.length > 1000) return [];
    const key = fingerprint(s);
    return [
      {
        key,
        binding: fingerprint([pin, key]),
        ...(i >= lastConstraint && i < paragraphs.length - 1
          ? { prefix: prefixes[i]! }
          : {}),
      },
    ];
  });
}
export function taskScope(q: Queue, t: Task, patch?: string | null): Scope {
  if (t.finding) {
    const row = q.db
      .prepare("SELECT plan FROM proposals WHERE project=? AND id=?")
      .get(t.project, t.finding);
    if (row) return findingScope(t.project, JSON.parse(String(row.plan)).item);
  }
  const body = requirementText(t).replaceAll("\r\n", "\n").trim();
  return {
    repository: repositoryKey(t.project),
    branch: spec(t.project).branch,
    behavior: "requirements:" + fingerprint([body, t.brief?.hash]),
    audience: "As specified in the complete requirements",
    workflow: t.idea?.goal ?? t.work ?? "directed",
    requirements: body,
    evidence: t.brief?.hash ?? "",
    implementation: patch ? "patch:" + patch : "",
  };
}

export type ProductRecord = {
  protocol: 1;
  id: string;
  release: string;
  actor: number;
  surface: "dashboard" | "cli";
  recorded: number;
  project: string;
  target: string;
  source: string;
  revision: string;
  scope: Scope;
  action: "reject" | "decline" | "reconsider" | "resolve" | "defer" | "reopen";
  rationale: string;
  supersedes: string | null;
  topic?: string;
  change?: string;
  followUp?: number;
  affected: string[];
  pins: { root: string; revision: string; previous?: string }[];
  next: string;
};

export function productHistory(q: Queue, project?: string): ProductRecord[] {
  if (!q.hasTable("product_records_v1")) return [];
  const rows = project
    ? q.db
        .prepare(
          "SELECT record FROM product_records_v1 WHERE repository=? ORDER BY rowid DESC",
        )
        .all(repositoryKey(project))
    : q.db
        .prepare("SELECT record FROM product_records_v1 ORDER BY rowid DESC")
        .all();
  return rows.map((r) => JSON.parse(String(r.record)));
}
export function activeProducts(q: Queue, project: string) {
  const history = productHistory(q, project);
  const retired = new Set(
    history.filter((r) => r.action !== "reopen").map((r) => r.supersedes),
  );
  // A reopen supersedes the answer on its own assignment. Preserve the
  // original receipt and follow-up until every affected assignment reopens.
  const reopened = new Set(
    history
      .filter((r) => r.action === "reopen" && r.supersedes)
      .map((r) => r.supersedes + ":" + r.target),
  );
  return history.filter(
    (r) =>
      !retired.has(r.id) &&
      r.scope.branch === spec(project).branch &&
      (!r.topic ||
        (r.action !== "resolve" && r.action !== "defer") ||
        r.affected.some((root) => !reopened.has(r.id + ":" + root))),
  );
}

// Normalize complete finding identifiers, never titles or free-text keywords.
// An alias still has to pass every structured scope and implementation check.
function behaviorKey(value: string) {
  return value
    .toLowerCase()
    .replace(/[ _]+/g, "-")
    .replace(
      /^(?:restore|recover|retain|preserve|keep|remember|persist|maintain)-/,
      "preserve-",
    )
    .replace(/^(?:remove|delete|erase|discard|clear)-/, "remove-")
    .replace(
      /-(?:selected|chosen|picked)-(?:entries|items|records|rows)(?=-|$)/g,
      "-selection",
    );
}
function behaviorRelation(before: Scope, scope: Scope) {
  if (before.behavior === scope.behavior) return "same";
  if (!before.publicBody || !scope.publicBody) return;
  const a = behaviorKey(before.behavior),
    b = behaviorKey(scope.behavior);
  if (a === b) return "alias";
  if (
    (a.startsWith("preserve-") && b.startsWith("remove-")) ||
    (b.startsWith("preserve-") && a.startsWith("remove-"))
  )
    return;
  if (
    before.requirements === scope.requirements &&
    before.evidence === scope.evidence &&
    before.audience === scope.audience &&
    before.workflow === scope.workflow
  )
    return "ambiguous";
}
export function compareScope(
  record: Pick<ProductRecord, "action" | "scope" | "id">,
  scope: Scope,
) {
  const before = record.scope;
  if (
    !["reject", "decline"].includes(record.action) ||
    before.repository !== scope.repository ||
    before.branch !== scope.branch
  )
    return;
  const relation = behaviorRelation(before, scope);
  if (!relation) {
    // The board copy contains no method or audience metadata. The complete
    // public contract is sufficient to fence it but not to infer a method.
    if (
      before.publicBody === scope.requirements ||
      scope.publicBody === before.requirements
    )
      return {
        id: record.id,
        state: record.action === "reject" ? "suppressed" : "review",
        reason: "Exact public requirements from the prior proposal",
      };
    return;
  }
  if (
    record.action === "decline" &&
    before.implementation.startsWith("patch:") &&
    before.implementation !== scope.implementation
  )
    return;
  const changes = (
    ["audience", "workflow", "requirements", "evidence"] as const
  ).filter((k) => before[k] !== scope[k]);
  if (changes.length)
    return {
      id: record.id,
      state: "review",
      reason: "Same behavior, changed " + changes.join(", "),
    };
  if (record.action === "decline" && !scope.implementation)
    return {
      id: record.id,
      state: "review",
      reason: "Missing implementation for the same behavior",
    };
  if (
    record.action === "decline" &&
    before.implementation !== scope.implementation
  )
    return;
  if (relation === "ambiguous")
    return {
      id: record.id,
      state: "review",
      reason:
        "Different behavior identifier with identical audience, workflow, requirements and evidence",
    };
  return {
    id: record.id,
    state: "suppressed",
    reason:
      (relation === "alias"
        ? "Equivalent behavior identifiers"
        : "Same behavior") +
      ", audience, workflow, requirements and evidence" +
      (record.action === "decline"
        ? " and declined implementation"
        : " under rejected proposal"),
  };
}
export function productMatch(q: Queue, project: string, scope: Scope) {
  const matches = activeProducts(q, project).map((r) => {
    if (
      r.action === "resolve" &&
      !r.topic &&
      r.scope.behavior === scope.behavior
    ) {
      const equivalent = compareScope({ ...r, action: "reject" }, scope);
      return equivalent?.state === "suppressed"
        ? {
            id: r.id,
            state: "settled",
            reason: "Equivalent private product question already answered",
          }
        : equivalent;
    }
    return compareScope(r, scope);
  });
  return (
    matches.find((m) => m?.state === "suppressed") ??
    matches.find((m) => m?.state === "settled") ??
    matches.find(Boolean)
  );
}
export function priorFinding(q: Queue, project: string, item: Finding) {
  if (!item.benefit) return;
  const scope = findingScope(project, item);
  return productHistory(q, project).find(
    (r) =>
      r.scope.branch === scope.branch && !!behaviorRelation(r.scope, scope),
  );
}
export function findingMatch(q: Queue, project: string, item: Finding) {
  return productMatch(q, project, findingScope(project, item));
}
export function productRoot(q: Queue, t: Task) {
  const job = t.subject ?? t.parent ?? t.id;
  return String(
    q.db
      .prepare("SELECT root FROM deliveries WHERE job=? AND project=?")
      .get(job, t.project)?.root ?? job,
  );
}

// Enforce negative policy independently of the display projection. A
// reconsideration affects future intake only. A retired attempt stays fenced.
export function productHold(q: Queue, t: Task, root = productRoot(q, t)) {
  if (t.kind === "audit" && !t.specialist) return;
  if (q.hasTable("product_records_v1")) {
    if (
      q.db
        .prepare("SELECT 1 FROM controls WHERE name=?")
        .get("rejected:" + root)
    )
      return "Rejected assignment. Inspect the private product decision.";
    const patch = q.db
      .prepare("SELECT digest FROM deliveries WHERE root=? AND project=?")
      .get(root, t.project)?.digest;
    const match = productMatch(
      q,
      t.project,
      taskScope(q, t, typeof patch === "string" ? patch : null),
    );
    if (match) return "Product decision " + match.id + " · " + match.reason;
  }
  const questions = decisionHistory(q, t.project, root).current.filter(
    (e) => e.event.reason === "product-question",
  );
  if (!questions.length) return;
  const job = t.subject ?? t.parent;
  const build: Task = job
    ? JSON.parse(
        String(
          q.db
            .prepare("SELECT task FROM jobs WHERE id=? AND project=?")
            .get(job, t.project)?.task ?? "null",
        ),
      )
    : t;
  if (!build) return "Unconfirmed product scope";
  const { scope } = decisionScope(build, root);
  const bindings = requirementBindings(build);
  if (
    questions.some(
      (e) =>
        e.event.outcome !== "resolved" || !questionApplies(e, scope, bindings),
    )
  )
    return "Pending or changed product question";
}
