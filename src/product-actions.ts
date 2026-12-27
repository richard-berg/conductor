import type { Queue } from "./state.ts";
import type { Task } from "./policy.ts";
import { wakeIntake } from "./issues.ts";
import { workLabel } from "./work-label.ts";
import { operator } from "./identity.ts";
import { spec } from "./registry.ts";
import { decision, type Context, type DecisionView } from "./decision.ts";
import { decisionRecorder } from "./decision-recorder.ts";
import { assignmentRoots } from "./decision-api.ts";
import {
  activeProducts,
  compareScope,
  earlierEquivalent,
  findingScope,
  fingerprint,
  productHistory,
  productMatch,
  questionOpening,
  questionSubject,
  taskScope,
  type Scope,
  type ProductRecord,
} from "./product-policy.ts";

type Action = ProductRecord["action"];
type Pin = ProductRecord["pins"][number];
type Offer = {
  action: Action;
  label: string;
  selection: string;
  affected: Pin[];
  previous: string | null;
  topic?: string;
};
type Submission = {
  selection: string;
  rationale: string;
  change?: string;
  followUp?: number;
};
const proposal = /^finding-[a-f0-9]{30}$/;
const hex = /^[a-f0-9]{64}$/;
const validText = (s: unknown): s is string =>
  typeof s === "string" && !!s.trim() && s.length <= 2000;
function task(q: Queue, id: string): Task {
  return JSON.parse(
    String(q.db.prepare("SELECT task FROM jobs WHERE id=?").get(id)?.task),
  );
}
// Worker-local keys and event IDs identify records within one journal.
// Cross-assignment matching requires independently verified host evidence.
function peerQuestion(q: Queue, v: DecisionView, id: string) {
  const entry = v.history.find((e) => e.event.id === id);
  if (
    !entry ||
    !v.target.issue ||
    entry.event.scope !== v.target.scope ||
    entry.event.root !== v.target.root ||
    entry.event.project !== v.target.project
  )
    return;
  const opening = questionOpening(v.history, entry);
  if (!opening) return;
  const subject = questionSubject(opening.topic);
  const sameSubject = v.questions.filter((question) => {
    const current = v.history.find((e) => e.event.id === question.id);
    if (!current || questionSubject(current.topic) !== subject) return false;
    // A proven predecessor on another scope is historical for matching only.
    // Its hold remains until this fresh question receives a pinned answer.
    return !(
      question.state === "scope changed" &&
      earlierEquivalent(v.history, current, entry)
    );
  });
  if (sameSubject.length !== 1) return;
  const requirement = opening.topic.requirement;
  if (requirement) {
    const bindings = v.requirementBindings.filter(
      (b) => b.key === fingerprint(requirement),
    );
    if (
      !entry.binding ||
      bindings.length !== 1 ||
      bindings[0]!.binding !== entry.binding
    )
      return;
  } else if (entry.binding) return;
  return fingerprint([
    v.target.project,
    v.target.repository,
    v.target.branch,
    v.target.issue,
    v.target.paths,
    v.policy,
    taskScope(q, task(q, v.target.attempt)),
    subject,
    opening.rationale,
    entry.binding ?? null,
    entry.binding ? null : v.target.requirements,
  ]);
}

function retainedAnswers(v: DecisionView) {
  return v.questions.filter((question) => {
    if (question.state !== "resolved" || !question.requirementsChanged)
      return false;
    const entry = v.history.find((e) => e.event.id === question.id);
    return (
      !!entry?.binding &&
      !v.requirementBindings.some((b) => b.binding === entry.binding)
    );
  });
}
function mutable(v: DecisionView) {
  return (
    !v.retired &&
    !v.restrictions.includes("invalid-assignment") &&
    !v.blockers.some((b) => b.id === "reconcile") &&
    ["held", "queued", "waiting", "local"].includes(v.stage) &&
    !v.active.some((j) => ["verifying", "running"].includes(String(j.status)))
  );
}
function peers(q: Queue, project: string, context: Context, now: number) {
  const roots = q.db
    .prepare(
      `SELECT DISTINCT coalesce(d.root,j.id) AS root FROM jobs j
    LEFT JOIN deliveries d ON d.job=j.id WHERE j.project=? AND json_extract(j.task,'$.kind')='build'
    AND (d.stage IS NULL OR d.stage NOT IN ('merged','closed','superseded')) ORDER BY root`,
    )
    .all(project);
  return roots
    .map((r) => decision(q, String(r.root), context, now))
    .filter((v): v is DecisionView => !!v && !v.retired);
}

export function productPreview(
  q: Queue,
  root: string,
  context: Context,
  now = Date.now(),
) {
  const row = proposal.test(root)
    ? q.db.prepare("SELECT * FROM proposals WHERE id=?").get(root)
    : undefined;
  const v = row ? undefined : decision(q, root, context, now);
  if (!row && !v) return;
  const project = v?.target.project ?? String(row!.project);
  const plan = row && JSON.parse(String(row.plan));
  const build = v && task(q, v.target.attempt);
  if (row && (!plan?.item?.benefit || row.state === "discarded")) return;
  const scope = row
    ? findingScope(project, plan.item)
    : taskScope(q, build!, v?.candidate.patch);
  const revision =
    v?.revision ??
    fingerprint([
      row,
      context,
      spec(project),
      productHistory(q, project).find((r) => r.target === root)?.id,
    ]);
  const history = productHistory(q, project);
  const active = activeProducts(q, project);
  const prior = active.filter(
    (r) => r.target === root || r.affected.includes(root),
  );
  const match = productMatch(q, project, scope);
  const offers: Offer[] = [];
  const source = "/product#" + root;
  const participants =
    row || (v && mutable(v)) ? peers(q, project, context, now) : [];
  function offer(
    action: Action,
    label: string,
    affected: Pin[],
    previous: string | null = null,
    topic?: string,
  ) {
    const selection = fingerprint([
      project,
      root,
      scope,
      revision,
      action,
      affected,
      previous,
      topic,
      context.release,
    ]);
    offers.push({
      action,
      label,
      selection,
      affected,
      previous,
      ...(topic ? { topic } : {}),
    });
  }
  for (const r of prior)
    if (
      r.target === root &&
      (r.action === "reject" ||
        r.action === "decline" ||
        (r.action === "resolve" && !r.topic))
    )
      offer(
        "reconsider",
        "Reconsider " + r.id + " for future scans only",
        [],
        r.id,
      );
  const sourceOnly =
    !!row &&
    [
      "operator",
      "private",
      "awaiting issue",
      "filed",
      "linked",
      "closed",
      "reconsidered",
      "assigned",
    ].includes(String(row.state));
  if ((sourceOnly || (v && mutable(v))) && match?.state !== "suppressed") {
    for (const action of ["reject", "decline"] as const) {
      if (action === "decline" && !scope.implementation.trim()) continue;
      const same = (s: Scope) =>
        compareScope({ action, scope, id: "preview" }, s)?.state ===
        "suppressed";
      const affected: Pin[] = [];
      let busy = false;
      for (const other of participants) {
        if (
          !same(
            taskScope(q, task(q, other.target.attempt), other.candidate.patch),
          )
        )
          continue;
        if (!mutable(other)) busy = true;
        affected.push({ root: other.target.root, revision: other.revision });
      }
      for (const p of q.db
        .prepare(
          "SELECT * FROM proposals WHERE project=? AND id GLOB 'finding-*' AND state IN ('filing','operator','private','awaiting issue','filed','linked','reconsidered') ORDER BY id",
        )
        .all(project)) {
        if (!same(findingScope(project, JSON.parse(String(p.plan)).item)))
          continue;
        if (p.state === "filing") busy = true;
        affected.push({ root: String(p.id), revision: fingerprint(p) });
      }
      if (!busy && affected.length)
        offer(
          action,
          action === "reject"
            ? "Reject proposal across implementations and retire matching work"
            : "Decline only this implementation and retire matching work",
          affected,
        );
    }
    if (row?.state === "operator")
      offer(
        "resolve",
        "Record the product choice and keep the proposal private",
        [{ root, revision }],
      );
  }
  if (v && mutable(v)) {
    for (const question of v.questions) {
      const entry = v.history.find((r) => r.event.id === question.id)!;
      if (question.state !== "pending") {
        offer(
          "reopen",
          question.state === "scope changed"
            ? "Reassess " + question.key + " on the current requirements"
            : "Reopen " + question.key + " on this assignment only",
          [{ root, revision, previous: question.id }],
          entry.resolution?.receipt ?? null,
          question.key,
        );
        continue;
      }
      const affected: Pin[] = [];
      const identity = peerQuestion(q, v, question.id);
      const retained = retainedAnswers(v);
      for (const other of participants) {
        if (!mutable(other)) continue;
        const local = other.target.root === root;
        // An operator must inspect retained answers on their own assignment.
        if (
          !local &&
          (!identity ||
            other.target.issue !== v.target.issue ||
            retainedAnswers(other).length)
        )
          continue;
        const matches = other.questions.filter(
          (pending) =>
            pending.state === "pending" &&
            (local
              ? pending.id === question.id
              : peerQuestion(q, other, pending.id) === identity),
        );
        if (matches.length !== 1) continue;
        affected.push({
          root: other.target.root,
          revision: other.revision,
          previous: matches[0]!.id,
          ...(local && retained.length
            ? { retained: retained.map((r) => r.id) }
            : {}),
        });
      }
      const confirmation = retained.length
        ? " and confirm unchanged answers, audience and assumptions for " +
          retained.map((r) => r.key).join(", ")
        : "";
      if (!affected.some((p) => p.root === root)) continue;
      offer(
        "resolve",
        "Answer " + question.key + confirmation,
        affected,
        entry.resolution?.receipt ?? null,
        question.key,
      );
      offer(
        "defer",
        "Defer " + question.key + " to another issue" + confirmation,
        affected,
        entry.resolution?.receipt ?? null,
        question.key,
      );
    }
  }
  return {
    protocol: 1,
    release: context.release,
    target: root,
    source,
    revision,
    project,
    scope,
    match,
    title: plan?.item.title ?? workLabel(build!),
    issue: v?.target.issue ?? plan?.issue,
    pr: v?.target.pr,
    attempt: v?.target.attempt,
    candidate: v?.candidate,
    base: row?.base,
    state: v?.stage ?? row?.state,
    questions: v?.questions,
    journal: v?.history,
    blockers: v?.blockers,
    obligations: v?.obligations,
    history: history.filter(
      (r) =>
        r.target === root ||
        r.affected.includes(root) ||
        r.id === match?.id ||
        r.id === plan?.match?.id,
    ),
    offers,
  };
}

function retire(q: Queue, record: ProductRecord) {
  for (const id of record.affected) {
    if (proposal.test(id)) {
      q.db.prepare("UPDATE proposals SET state='rejected' WHERE id=?").run(id);
      q.db
        .prepare(
          "UPDATE notices SET seen=1 WHERE job=? AND detail NOT LIKE 'Check GitHub issue filing%'",
        )
        .run(id);
    } else {
      q.db
        .prepare("INSERT INTO controls(name,value) VALUES(?,?)")
        .run("rejected:" + id, record.id);
      const job =
        q.db.prepare("SELECT job FROM deliveries WHERE root=?").get(id)?.job ??
        id;
      const held = q.db
        .prepare(
          `UPDATE jobs SET status='held',ended=?,reason='Product rejection' WHERE project=?
        AND (id=? OR json_extract(task,'$.parent')=? OR json_extract(task,'$.subject')=?)
        AND status IN ('queued','waiting','review') RETURNING id`,
        )
        .all(record.recorded, record.project, job, job, job);
      for (const h of held) q.record(String(h.id), "held");
    }
    q.event(id, "Product " + record.action + " · " + record.id);
  }
}

function lookup(q: Queue, key: string) {
  if (!q.hasTable("product_requests_v1")) return;
  return q.db
    .prepare(
      "SELECT r.record,c.surface FROM product_requests_v1 c JOIN product_records_v1 r ON r.id=c.receipt WHERE c.key=? OR r.id=? LIMIT 1",
    )
    .get(key, key);
}

export function productActions(
  q: Queue,
  token: string,
  context: () => Context,
  clock = Date.now,
) {
  if (!/^[a-f0-9]{48}$/.test(token))
    throw Error("Missing supervisor credential");
  function inspect(selector: string) {
    q.db.exec("BEGIN");
    try {
      const current = context();
      if (!selector)
        return {
          protocol: 1,
          release: current.release,
          records: productHistory(q),
          sources: q.db
            .prepare(
              `SELECT project,id,state,json_extract(plan,'$.item.title') title FROM proposals WHERE id GLOB 'finding-*' AND json_valid(plan) ORDER BY created DESC`,
            )
            .all(),
        };
      const receipt = lookup(q, selector);
      if (receipt) return JSON.parse(String(receipt.record));
      const choices = assignmentRoots(q, selector);
      if (choices.length > 1)
        return { protocol: 1, release: current.release, choices };
      return choices[0] && productPreview(q, choices[0], current, clock());
    } finally {
      q.db.exec("ROLLBACK");
    }
  }
  function submit(
    auth: string,
    root: string,
    key: string,
    surface: ProductRecord["surface"],
    input: Submission,
  ) {
    if (
      auth !== token ||
      !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(key) ||
      !["dashboard", "cli"].includes(surface) ||
      !input ||
      !hex.test(input.selection) ||
      !validText(input.rationale) ||
      Object.keys(input).some(
        (k) => !["selection", "rationale", "change", "followUp"].includes(k),
      )
    )
      throw Error("Invalid product request");
    const id = fingerprint([
      root,
      input.selection,
      input.rationale,
      ...("change" in input ? [["change", input.change]] : []),
      ...("followUp" in input ? [["followUp", input.followUp]] : []),
    ]);
    return q.tx(() => {
      const current = context();
      q.db
        .exec(`CREATE TABLE IF NOT EXISTS product_records_v1(id TEXT PRIMARY KEY,repository TEXT NOT NULL,record TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS product_repository ON product_records_v1(repository);
      CREATE TABLE IF NOT EXISTS product_requests_v1(key TEXT PRIMARY KEY,receipt TEXT NOT NULL,surface TEXT NOT NULL)`);
      const retry = lookup(q, key);
      if (
        retry &&
        (JSON.parse(String(retry.record)).id !== id ||
          retry.surface !== surface)
      )
        throw Error("Conflicting retry key");
      const existing = retry ?? lookup(q, id);
      if (!retry)
        q.db
          .prepare("INSERT INTO product_requests_v1 VALUES(?,?,?)")
          .run(key, id, surface);
      if (existing) return JSON.parse(String(existing.record)) as ProductRecord;
      const recorded = clock();
      const preview = productPreview(q, root, current, recorded);
      const choice = preview?.offers.find(
        (o) => o.selection === input.selection,
      );
      if (!choice || !preview) throw Error("Stale product selection");
      const { action, affected, previous, topic } = choice;
      const { change, followUp } = input;
      if (
        (["resolve", "defer"].includes(action)
          ? !validText(change)
          : change !== undefined) ||
        (action === "defer"
          ? !followUp ||
            !Number.isSafeInteger(followUp) ||
            followUp < 1 ||
            followUp > 999999999 ||
            followUp === preview.issue
          : followUp !== undefined)
      )
        throw Error("Invalid decision details");
      const record: ProductRecord = {
        protocol: 1,
        id,
        actor: operator,
        surface,
        recorded,
        release: current.release,
        action,
        project: preview.project,
        target: root,
        source: preview.source,
        scope: preview.scope,
        revision: preview.revision,
        supersedes: previous,
        rationale: input.rationale,
        affected: affected.map((p) => p.root),
        pins: affected,
        ...(topic ? { topic } : {}),
        ...(change ? { change } : {}),
        ...(followUp ? { followUp } : {}),
        next: "Inspect remaining checks and authorizations. No work queued.",
      };
      if (action === "reject" || action === "decline") retire(q, record);
      else if (action === "reconsider") {
        q.db
          .prepare(
            "UPDATE proposals SET state='reconsidered' WHERE id=? AND state IN ('rejected','resolved')",
          )
          .run(root);
        q.event(root, "Reconsidered · " + id);
        record.next =
          "Review fresh evidence. No assignment or permission restored.";
      } else if (proposal.test(root)) {
        q.db
          .prepare(
            "UPDATE proposals SET state='resolved' WHERE id=? AND state='operator'",
          )
          .run(root);
        q.db.prepare("UPDATE notices SET seen=1 WHERE job=?").run(root);
        q.event(root, "Product choice recorded · " + id);
      } else {
        const log = decisionRecorder(
          q,
          token,
          () => current,
          () => recorded,
        );
        for (const pin of affected) {
          log.answer(auth, {
            id: fingerprint([id, pin.root]),
            root: pin.root,
            revision: pin.revision,
            previous: pin.previous!,
            outcome: action === "reopen" ? "reopened" : "resolved",
            source: record.source,
            rationale: record.rationale,
            ...(change
              ? {
                  resolution: {
                    receipt: id,
                    change,
                    ...(followUp ? { followUp } : {}),
                  },
                }
              : {}),
          });
          // Wake only an existing unexpired request. The scheduler still
          // verifies its scope, bytes, deadlines and independent gates.
          if (action !== "reopen") {
            const currentJob =
              q.db
                .prepare("SELECT job FROM deliveries WHERE root=?")
                .get(pin.root)?.job ?? pin.root;
            q.db
              .prepare(
                `UPDATE controls SET value=json_set(value,'$.due',?)
              WHERE name=? AND json_valid(value) AND json_extract(value,'$.until')>?
              AND json_extract(value,'$.requested')<=? AND json_extract(value,'$.due')>?`,
              )
              .run(
                recorded,
                "replace-wait:" + currentJob,
                recorded,
                recorded,
                recorded,
              );
          }
          q.event(pin.root, "Reassess policy and recovery · " + id);
        }
      }
      q.db
        .prepare("INSERT INTO product_records_v1 VALUES(?,?,?)")
        .run(id, record.scope.repository, JSON.stringify(record));
      wakeIntake(q, record.project);
      return record;
    });
  }
  return { inspect, submit };
}
