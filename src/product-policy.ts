import { createHash } from "node:crypto";
import type { Finding } from "./benefit.ts";
import type { Task } from "./policy.ts";
import { identities } from "./repository-identity.ts";
import { spec } from "./registry.ts";
import { cantoriPolicy, cantoriWork } from "./risk.ts";
import type { Queue } from "./state.ts";
import { decisionHistory, type Entry, type Topic } from "./decision-history.ts";
import { operator } from "./identity.ts";

export const fingerprint = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
// Keep policy and recovery on the same requirements pin.
export function decisionScope(t: Task, root: string) {
  const registration = spec(t.project);
  const policy = fingerprint(
    cantoriWork(t) ? [registration, cantoriPolicy] : registration,
  );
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

export function questionSubject(topic: Omit<Topic, "key">) {
  return fingerprint([
    topic.behavior,
    topic.audience,
    topic.assumptions,
    topic.requirement,
  ]);
}

// An operator rationale cannot establish the original governing rule.
export function questionOpening(history: readonly Entry[], entry: Entry) {
  const openings = history.filter(
    (e) =>
      e.event.reason === "product-question" &&
      e.event.actor === "supervisor" &&
      e.event.outcome === "opened" &&
      e.event.project === entry.event.project &&
      e.event.root === entry.event.root &&
      e.event.sequence <= entry.event.sequence &&
      e.topic.key === entry.topic.key,
  );
  const opening = openings[0];
  if (
    openings.length !== 1 ||
    !opening?.rationale.trim() ||
    opening.event.scope !== entry.event.scope ||
    opening.binding !== entry.binding ||
    questionSubject(opening.topic) !== questionSubject(entry.topic)
  )
    return;
  return opening;
}

// A fresh observation of the original question is separate from the
// opening for an added requirement. Neither observation grants authority.
export function questionObservation(
  root: string,
  answer: string,
  scope: string,
  binding: string,
  topic: Omit<Topic, "key">,
  rule: string,
) {
  return [
    "product-observation:" + fingerprint([root, answer, scope]),
    fingerprint([binding, questionSubject(topic), rule]),
  ] as const;
}

type QuestionEvidence = {
  db: Queue["db"];
  journal: ReturnType<typeof decisionHistory>;
};

function answerPin(db: Queue["db"], entry: Entry) {
  const { event, resolution } = entry;
  if (
    event.actor !== "operator" ||
    event.outcome !== "resolved" ||
    !resolution ||
    !event.supersedes ||
    !db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='product_records_v1'",
      )
      .get()
  )
    return;
  const row = db
    .prepare(
      "SELECT record FROM product_records_v1 WHERE id=? AND repository=?",
    )
    .get(resolution.receipt, repositoryKey(event.project));
  if (!row) return;
  const record: ProductRecord = JSON.parse(String(row.record));
  if (
    record.protocol !== 1 ||
    record.actor !== operator ||
    record.id !== resolution.receipt ||
    record.project !== event.project ||
    record.scope.branch !== spec(event.project).branch ||
    !record.topic ||
    !["resolve", "defer"].includes(record.action) ||
    record.change !== resolution.change ||
    record.followUp !== resolution.followUp ||
    event.id !== fingerprint([record.id, event.root]) ||
    !record.affected.includes(event.root)
  )
    return;
  const pins = record.pins.filter((p) => p.root === event.root);
  const pin = pins[0];
  if (
    pins.length === 1 &&
    pin?.previous === event.supersedes &&
    pin.revision === event.revision
  )
    return pin;
}

type Bindings = ReturnType<typeof requirementBindings>;

// Local keys identify journal transitions. Only the original supervisor
// observations can establish equivalence across different scopes.
export function earlierEquivalent(
  history: readonly Entry[],
  earlier: Entry,
  later: Entry,
) {
  if (
    earlier.event.project !== later.event.project ||
    earlier.event.root !== later.event.root ||
    earlier.event.scope === later.event.scope ||
    questionSubject(earlier.topic) !== questionSubject(later.topic) ||
    !!earlier.topic.requirement !== !!earlier.binding ||
    !!later.topic.requirement !== !!later.binding
  )
    return false;
  const original = questionOpening(history, earlier);
  const replacement = questionOpening(history, later);
  return !!(
    original &&
    replacement &&
    replacement.event.sequence > earlier.event.sequence &&
    original.rationale === replacement.rationale
  );
}

function prefixEnd(bindings: Bindings, answer: Entry, bound: Bindings[number]) {
  const end = bindings.findIndex(
    (b) => !!b.prefix && fingerprint([b.prefix, bound.key]) === answer.binding,
  );
  return end > bindings.indexOf(bound) ? end : -1;
}

// A fresh opening can represent a repeated paragraph in an append proof.
// It cannot retire the old hold. That requires the authenticated answer on
// the replacement's own journal transition. Preserve the full journal.
export function questionReview(
  scope: string,
  bindings: Bindings,
  evidence: QuestionEvidence,
) {
  const { db, journal } = evidence;
  const all = journal.current.filter(
    (e) => e.event.reason === "product-question",
  );
  const retired = new Set<string>();
  const represented = new Set<string>();
  for (const later of all) {
    const current = later.event.scope === scope;
    if (!current && later.event.outcome !== "resolved") continue;
    const earlier = all.filter(
      (e) =>
        e.event.scope !== scope && earlierEquivalent(journal.history, e, later),
    );
    if (!earlier.length) continue;
    if (
      all.some(
        (e) =>
          e !== later &&
          e.event.scope === later.event.scope &&
          questionSubject(e.topic) === questionSubject(later.topic),
      )
    )
      continue;
    if (later.topic.requirement) {
      const key = fingerprint(later.topic.requirement);
      const matches = bindings.filter((b) => b.key === key);
      const bound = matches[0];
      if (
        matches.length !== 1 ||
        !bound ||
        (bound.binding !== later.binding &&
          (current || prefixEnd(bindings, later, bound) < 1))
      )
        continue;
    } else if (!current) continue;
    const authenticated = !!answerPin(db, later);
    if (!authenticated && !(current && later.event.outcome === "opened"))
      continue;
    for (const old of earlier) {
      if (
        old.event.outcome === "resolved" &&
        old.binding &&
        old.binding === later.binding
      )
        continue;
      represented.add(old.event.id);
      if (authenticated) retired.add(old.event.id);
    }
  }
  const questions = all.filter((e) => !retired.has(e.event.id));
  const proof = all.filter((e) => !represented.has(e.event.id));
  const applies = (entry: Entry) =>
    !retired.has(entry.event.id) &&
    appliesToScope(entry, scope, bindings, { db, journal, questions: proof });
  return { questions, applies };
}

export function questionApplies(
  entry: Entry,
  scope: string,
  bindings: Bindings,
  evidence?: QuestionEvidence,
) {
  return evidence
    ? questionReview(scope, bindings, evidence).applies(entry)
    : appliesToScope(entry, scope, bindings);
}

function appliesToScope(
  entry: Entry,
  scope: string,
  bindings: Bindings,
  evidence?: QuestionEvidence & { questions: Entry[] },
) {
  if (entry.event.scope === scope) return true;
  if (
    entry.event.outcome !== "resolved" ||
    !entry.binding ||
    !entry.topic.requirement
  )
    return false;
  const key = fingerprint(entry.topic.requirement);
  const matches = bindings.filter((b) => b.key === key);
  const bound = matches[0];
  if (matches.length !== 1 || !bound) return false;
  if (bound.binding === entry.binding) return true;
  if (!evidence || entry.event.reason !== "product-question") return false;

  // The old answer must cover the entire unchanged ordered prefix.
  // Every appended paragraph must be independently accounted for.
  const { db, journal } = evidence;
  function observedPrefix(
    answer: Entry,
    original: Entry,
    current: (typeof bindings)[number],
  ) {
    const end = prefixEnd(bindings, answer, current);
    if (end < 1) return -1;
    const [name, value] = questionObservation(
      answer.event.root,
      answer.event.id,
      scope,
      current.binding,
      original.topic,
      original.rationale,
    );
    return db.prepare("SELECT value FROM controls WHERE name=?").get(name)
      ?.value === value
      ? end
      : -1;
  }
  const opening = questionOpening(journal.history, entry);
  if (!opening || !answerPin(db, entry)) return false;
  const start = observedPrefix(entry, opening, bound);
  if (start < 1) return false;
  const { questions } = evidence;
  if (
    questions.some(
      (other) =>
        other.event.id !== entry.event.id &&
        (!other.topic.requirement ||
          other.topic.requirement === opening.topic.requirement ||
          identifierRelation(other.topic.behavior, opening.topic.behavior)),
    )
  )
    return false;
  // Each later receipt must retain every answer whose original prefix
  // ended before its paragraph. Questions introduced together share a boundary.
  const earlier = [{ id: entry.event.id, end: start }];
  return bindings.slice(start).every((added, offset) => {
    const candidates = questions.filter(
      (other) =>
        !!other.topic.requirement &&
        fingerprint(other.topic.requirement) === added.key,
    );
    const other = candidates[0];
    if (
      candidates.length !== 1 ||
      !other ||
      other.event.root !== entry.event.root ||
      other.event.project !== entry.event.project ||
      (other.event.scope === scope && other.binding !== added.binding)
    )
      return false;
    const independent = questionOpening(journal.history, other);
    if (
      !independent ||
      independent.event.id === opening.event.id ||
      independent.topic.audience !== opening.topic.audience ||
      independent.topic.assumptions !== opening.topic.assumptions ||
      questions.some(
        (q) =>
          q.event.id !== other.event.id &&
          identifierRelation(q.topic.behavior, independent.topic.behavior),
      )
    )
      return false;
    if (other.event.outcome === "opened") return other.event.scope === scope;
    const pin = answerPin(db, other);
    if (
      !pin ||
      earlier.some(
        ({ id, end }) => end <= start + offset && !pin.retained?.includes(id),
      )
    )
      return false;
    if (other.event.scope === scope) return true;
    const end = observedPrefix(other, independent, added);
    if (end <= start + offset) return false;
    earlier.push({ id: other.event.id, end });
    return true;
  });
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
function orderedRequirements(t: Task) {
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
    const previous = pin;
    pin = fingerprint([pin, s]);
    return previous;
  });
  return { paragraphs, prefixes, pin };
}

// Distinguish an append from an edit when recording a repeat report.
// Even an unbindable addition must remain held until independently assessed.
export function isRequirementAppend(t: Task, answer: Entry) {
  const requirement = answer.topic.requirement;
  if (!requirement || !answer.binding) return false;
  const { paragraphs, prefixes } = orderedRequirements(t);
  const index = paragraphs.indexOf(requirement);
  const key = fingerprint(requirement);
  return (
    index >= 0 &&
    prefixes.some(
      (prefix, i) => i > index && fingerprint([prefix, key]) === answer.binding,
    )
  );
}

// Bind every answer to the complete ordered requirements at recording time.
// A prefix identifies a possible append boundary, never independence.
// Unbindable or repeated additions cannot establish a complete proof.
export function requirementBindings(
  t: Task,
): { key: string; binding: string; prefix?: string }[] {
  const { paragraphs, prefixes, pin } = orderedRequirements(t);
  const unique = new Set(paragraphs).size === paragraphs.length;
  const lastUnbound = paragraphs.findLastIndex(
    (s) => s.length < 10 || s.length > 1000,
  );
  return paragraphs.flatMap((s, i) => {
    if (s.length < 10 || s.length > 1000) return [];
    const key = fingerprint(s);
    return [
      {
        key,
        binding: fingerprint([pin, key]),
        ...(unique && i > 0 && i > lastUnbound ? { prefix: prefixes[i]! } : {}),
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
  pins: {
    root: string;
    revision: string;
    previous?: string;
    retained?: string[];
  }[];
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
function identifierRelation(left: string, right: string) {
  if (left === right) return "same";
  const a = behaviorKey(left.trim()),
    b = behaviorKey(right.trim());
  if (a === b) return "alias";
  const opposite = (keep: string, remove: string) =>
    keep.startsWith("preserve-") &&
    keep.length > "preserve-".length &&
    remove === "remove-" + keep.slice("preserve-".length);
  if (opposite(a, b) || opposite(b, a)) return "conflict";
}
function behaviorRelation(before: Scope, scope: Scope) {
  if (before.behavior === scope.behavior) return "same";
  if (!before.publicBody || !scope.publicBody) return;
  const relation = identifierRelation(before.behavior, scope.behavior);
  // Opposite directions are neither aliases nor ambiguous duplicates.
  if (relation === "conflict") return;
  if (relation === "alias") return relation;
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
      !!behaviorRelation(r.scope, scope)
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
  const journal = decisionHistory(q, t.project, root);
  if (!journal.current.some((e) => e.event.reason === "product-question"))
    return;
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
  const { questions, applies } = questionReview(
    scope,
    requirementBindings(build),
    {
      db: q.db,
      journal,
    },
  );
  if (questions.some((e) => e.event.outcome !== "resolved" || !applies(e)))
    return "Pending or changed product question";
}
