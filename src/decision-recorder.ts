import { fingerprint as hash } from "./product-policy.ts";
import { denialNotice } from "./denials.ts";
import type { Queue } from "./state.ts";
import { decision, type Context } from "./decision.ts";
import {
  replay,
  type Topic,
  type Entry,
  type Outcome,
} from "./decision-history.ts";
import { digest } from "./publisher.ts";

type Request = {
  id: string;
  root: string;
  revision: string;
  source: string;
  rationale: string;
};
type Observation = Request & { topic: Topic; reason: Outcome["reason"] };
type Answer = Request & {
  previous: string;
  outcome: "resolved" | "reopened";
  resolution?: Entry["resolution"];
};

function valid(value: unknown, max: number) {
  return typeof value === "string" && !!value.trim() && value.length <= max;
}

// Supervisor-side producer. Keep the trusted observation port separate from
// operator input. Worker reports can only open questions.
function producer(q: Queue, context: () => Context, clock = Date.now) {
  function append(request: Observation | Answer, actor: Outcome["actor"]) {
    if (
      typeof request.id !== "string" ||
      !/^[a-z0-9-]{1,80}$/.test(request.id) ||
      !valid(request.source, 500) ||
      !valid(request.rationale, 2000)
    )
      throw Error("Invalid decision request");
    const fingerprint = digest(JSON.stringify([actor, request]));
    const write = () => {
      q.db.exec(`CREATE TABLE IF NOT EXISTS decision_events_v1(
        project TEXT NOT NULL, root TEXT NOT NULL, sequence INTEGER NOT NULL,
        id TEXT UNIQUE NOT NULL, fingerprint TEXT NOT NULL, record TEXT NOT NULL,
        PRIMARY KEY(project,root,sequence))`);
      const prior = q.db
        .prepare("SELECT fingerprint,record FROM decision_events_v1 WHERE id=?")
        .get(request.id);
      if (prior) {
        if (prior.fingerprint !== fingerprint)
          throw Error("Conflicting decision id");
        return (JSON.parse(String(prior.record)) as Entry).event;
      }
      const recorded = clock();
      const view = decision(q, request.root, context(), recorded);
      if (
        !view ||
        view.retired ||
        view.restrictions.includes("invalid-assignment") ||
        view.revision !== request.revision
      )
        throw Error("Stale decision target");
      const { target, history } = view;
      let topic: Topic,
        reason: Outcome["reason"],
        outcome: Outcome["outcome"],
        supersedes: string | null;
      if (actor === "supervisor" && "topic" in request) {
        const { key, behavior, audience, assumptions } = request.topic;
        if (
          typeof key !== "string" ||
          !/^[a-z0-9-]{1,80}$/.test(key) ||
          ![behavior, audience, assumptions].every((v) => valid(v, 500)) ||
          !["product-question", "merge-denied", "image-missing"].includes(
            request.reason,
          ) ||
          (request.reason === "merge-denied" && !target.pr)
        )
          throw Error("Invalid decision observation");
        const { requirement } = request.topic;
        if (requirement !== undefined && !valid(requirement, 1000))
          throw Error("Invalid requirement");
        topic = {
          key,
          behavior,
          audience,
          assumptions,
          ...(requirement ? { requirement } : {}),
        };
        reason = request.reason;
        outcome = "opened";
        supersedes = null;
      } else if (actor === "operator" && "previous" in request) {
        const previousEntry = history.find(
          (r) => r.event.id === request.previous,
        );
        if (
          !previousEntry ||
          !["resolved", "reopened"].includes(request.outcome)
        )
          throw Error("Unknown decision");
        topic = previousEntry.topic;
        reason = "product-question";
        outcome = request.outcome;
        supersedes = request.previous;
      } else throw Error("Invalid actor");
      const event: Outcome = {
        version: 1,
        id: request.id,
        project: target.project,
        root: target.root,
        sequence: history.length + 1,
        attempt: target.attempt,
        patch: view.candidate.patch,
        scope: target.scope,
        revision: view.revision,
        release: view.context.release,
        actor,
        reason,
        outcome,
        supersedes,
        occurred: recorded,
        recorded,
      };
      const requirementText = topic.requirement;
      const binding =
        requirementText &&
        view.requirementBindings.find((r) => r.key === hash(requirementText))
          ?.binding;
      if (requirementText && !binding && outcome === "opened")
        throw Error("Requirement is no longer present");
      const entry: Entry = {
        ...(binding ? { binding } : {}),
        ...("resolution" in request && request.resolution
          ? { resolution: request.resolution }
          : {}),
        event,
        topic,
        source: request.source,
        rationale: request.rationale,
      };
      replay([...history, entry]);
      q.db
        .prepare("INSERT INTO decision_events_v1 VALUES(?,?,?,?,?,?)")
        .run(
          event.project,
          event.root,
          event.sequence,
          event.id,
          fingerprint,
          JSON.stringify(entry),
        );
      if (reason === "merge-denied")
        denialNotice(
          q,
          target.root,
          event.id,
          "External merge denial on " +
            target.project +
            " PR #" +
            target.pr +
            ". Reconcile possible writes and verify fresh clearance in the originating system. No PR approval can override it.",
          recorded,
        );
      return event;
    };
    return q.db.isTransaction ? write() : q.tx(write);
  }
  return {
    observe: (request: Observation) => append(request, "supervisor"),
    answer: (request: Answer) => append(request, "operator"),
  };
}

export function decisionRecorder(
  q: Queue,
  controlToken: string,
  context: () => Context,
  clock = Date.now,
) {
  if (!/^[a-f0-9]{48}$/.test(controlToken))
    throw Error("Missing supervisor credential");
  const log = producer(q, context, clock);
  return {
    observe: log.observe,
    answer(token: string, request: Answer) {
      if (token !== controlToken) throw Error("Unauthenticated decision");
      return log.answer(request);
    },
  };
}
export function observeDecision(
  q: Queue,
  context: Context,
  request: Observation,
) {
  return producer(q, () => context).observe(request);
}
