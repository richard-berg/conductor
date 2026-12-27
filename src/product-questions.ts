import type { Queue } from "./state.ts";
import type { Task } from "./policy.ts";
import { decision, type Context } from "./decision.ts";
import { decisionHistory, type Entry } from "./decision-history.ts";
import { observeDecision } from "./decision-recorder.ts";
import {
  activeProducts,
  productRoot,
  fingerprint,
  requirementBindings,
  decisionScope,
  questionReview,
  questionObservation,
  questionOpening,
  questionSubject,
  isRequirementAppend,
} from "./product-policy.ts";

// Only the supervisor's opening evidence contains the governing rule.
// Later operator rationales are private and cannot replace that evidence.
function latestOpenings(history: readonly Entry[]) {
  const latest = new Map<string, Entry>();
  for (const entry of history)
    if (
      entry.event.reason === "product-question" &&
      entry.event.outcome === "opened"
    )
      latest.set(questionSubject(entry.topic), entry);
  return latest;
}

// A structured request is evidence, never an answer. The host determines
// the assignment and source. An invalid request cannot roll back a veto.
export function workerQuestion(
  q: Queue,
  t: Task,
  input: unknown,
  context: Context,
) {
  if (!input || (!t.specialist && t.kind === "audit")) return;
  const root = productRoot(q, t);
  try {
    const view = decision(q, root, context);
    if (
      !view ||
      view.target.attempt !== (t.subject ?? t.parent ?? t.id) ||
      view.retired
    )
      return;
    const { key, behavior, audience, assumptions, requirement, rule } =
      input as Record<string, string>;
    if (
      typeof key !== "string" ||
      !/^[a-z0-9-]{1,60}$/.test(key) ||
      !behavior ||
      !audience ||
      !assumptions ||
      typeof rule !== "string" ||
      !rule.trim()
    )
      throw Error();
    const fields = {
      behavior,
      audience,
      assumptions,
      ...(requirement ? { requirement } : {}),
    };
    const prior = latestOpenings(view.history).get(questionSubject(fields));
    if (prior && prior.rationale === rule) {
      const question = view.questions.find((q) => q.key === prior.topic.key);
      if (question) {
        let repeat = question.state !== "scope changed";
        if (!repeat && t.kind === "build" && requirement) {
          const answer = view.history.find((e) => e.event.id === question.id);
          const bindings = view.requirementBindings.filter(
            (b) => b.key === fingerprint(requirement),
          );
          if (
            answer?.event.outcome === "resolved" &&
            answer.resolution &&
            bindings.length === 1 &&
            questionOpening(view.history, answer)?.event.id ===
              prior.event.id &&
            isRequirementAppend(t, answer)
          ) {
            // The host verifies a repeat against the current build and the
            // original supervisor evidence. This alone cannot settle a hold.
            q.db
              .prepare(
                "INSERT OR REPLACE INTO controls(name,value) VALUES(?,?)",
              )
              .run(
                ...questionObservation(
                  root,
                  question.id,
                  view.target.scope,
                  bindings[0]!.binding,
                  fields,
                  rule,
                ),
              );
            repeat = true;
          }
        }
        if (question.state === "resolved" && t.kind === "build")
          q.db.prepare("INSERT OR REPLACE INTO controls VALUES(?,?)").run(
            "product-observed:" + t.id,
            JSON.stringify({
              question: question.id,
              revision: view.target.scope,
              ended: view.updated,
            }),
          );
        if (repeat) {
          q.event(
            t.id,
            "Existing product question " + question.id + " · " + question.state,
          );
          return;
        }
        // A changed, unanswered question or a material edit needs a fresh
        // supervisor opening. Preserve the earlier journal and its restrictions.
      }
    }
    const distinct = view.history.some((h) => h.topic.key === key)
      ? key.slice(0, 43) +
        "-" +
        fingerprint([fields, rule, view.target.scope, prior?.event.id]).slice(
          0,
          16,
        )
      : key;
    const event = observeDecision(q, context, {
      id: fingerprint([root, t.id, distinct, fields, rule, view.target.scope]),
      root,
      revision: view.revision,
      topic: { key: distinct, ...fields },
      reason: "product-question",
      source: "/run-report/" + t.id,
      rationale: rule,
    });
    q.event(root, "Product question opened · " + event.id);
  } catch {
    q.event(
      t.id,
      "Unable to bind product question. Inspect the private worker report.",
    );
  }
}

// Only the changed requirement and scoped answer reach the worker. Never
// inject the receipt, operator rationale, source or an obsolete approval.
export function productContext(q: Queue, t: Task) {
  if (t.kind === "audit" && !t.specialist) return "";
  const root = productRoot(q, t);
  const job = t.subject ?? t.parent ?? t.id;
  const row = q.db
    .prepare("SELECT task FROM jobs WHERE id=? AND project=?")
    .get(job, t.project);
  if (!row) return "";
  const build: Task = JSON.parse(String(row.task));
  const journal = decisionHistory(q, t.project, root);
  const latest = latestOpenings(journal.history);
  const review = questionReview(
    decisionScope(build, root).scope,
    requirementBindings(build),
    {
      db: q.db,
      journal,
    },
  );
  const entries = review.questions.filter(
    (e) =>
      e.resolution &&
      latest.get(questionSubject(e.topic))?.topic.key === e.topic.key,
  );
  const issue = build.issue ?? build.brief?.issue;
  const obligations = issue
    ? activeProducts(q, t.project)
        .filter((r) => r.action === "defer" && r.followUp === issue)
        .map((r) => r.change)
    : [];
  if (!entries.length && !obligations.length) return "";
  const answers = entries.filter(review.applies).map((e) => ({
    topic: e.topic,
    answer: e.resolution!.change,
    followUp: e.resolution!.followUp,
  }));
  if (!answers.length && !obligations.length) return "";
  return (
    "Private product context only. Never publish this material. No grant, waiver or scope expansion. Recheck assumptions, outstanding obligations and current requirements. Block on conflict. " +
    JSON.stringify({ answers, obligations })
  );
}
