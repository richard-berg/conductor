import { currentAlert } from "./inbox.ts";
import type { IncomingHttpHeaders } from "node:http";
import type { Queue } from "./state.ts";
import { decision, type Context } from "./decision.ts";
import { assignmentRoots } from "./decision-api.ts";
import { spec } from "./registry.ts";
import { receiptTransaction } from "./project-control.ts";
import { digest } from "./publisher.ts";
import {
  denialNotice,
  denialState,
  effects,
  reasons,
  remedy,
  issueObservation,
  type Effect,
  type DenialEvent,
  type Reason,
  type Pin,
} from "./denials.ts";

const protocol = 1;
const rootPattern = /^[-a-z0-9]{1,80}$/;
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const hash = /^[a-f0-9]{64}$/;
type Offer = Pick<DenialEvent, "id" | "operation" | "reason" | "supersedes"> & {
  label: string;
};
const error = (status: number, message: string) => ({
  status,
  body: { protocol, error: message },
});

function subject(q: Queue, root: string, context: Context, now: number) {
  const v = decision(q, root, context, now);
  if (v) {
    const { target: t, candidate: c } = v;
    const task = q.db
      .prepare("SELECT json_extract(task,'$.work') work FROM jobs WHERE id=?")
      .get(t.attempt)!;
    const initiative =
      task.work === "initiative" &&
      !q.db.prepare("SELECT 1 FROM controls WHERE name=?").get("idea:" + root);
    const pin: Pin = {
      project: t.project,
      root,
      attempt: t.attempt,
      pr: t.pr,
      base: c.base,
      head: t.deliveryHead,
      tree: t.deliveryTree,
      patch: c.patch,
      scope: t.scope,
    };
    const operations: Effect[] = ["publishDraft"];
    if (t.pr && t.deliveryHead) operations.push("ready", "merge");
    if (initiative) operations.push("publishIssue");
    const reconcile =
      v.blockers.some((b) => b.id === "reconcile") ||
      !!q.db
        .prepare("SELECT 1 FROM controls WHERE name=?")
        .get("ambiguous-notice:" + root);
    return {
      pin,
      revision: digest(JSON.stringify([v.revision, initiative])),
      stage: v.stage,
      denials: v.denials,
      operations,
      retired: v.retired,
      observation: undefined,
      stop: reconcile
        ? "Reconcile the outstanding write before recording clearance."
        : v.restrictions.includes("invalid-assignment") ||
            (t.pr && !c.recorded) ||
            ["unavailable", "changed", "closed"].includes(String(v.pull?.state))
          ? "Refresh assignment and PR evidence before recording clearance."
          : "",
    };
  }
  if (!/^finding-[a-f0-9]{30}$/.test(root)) return;
  const row = q.db
    .prepare("SELECT project,base,plan,state FROM proposals WHERE id=?")
    .get(root);
  if (!row || !/^[a-f0-9]{40}$/.test(String(row.base))) return;
  const project = String(row.project),
    stage = String(row.state);
  const pin: Pin = {
    project,
    root,
    attempt: root,
    pr: null,
    base: String(row.base),
    head: null,
    tree: null,
    patch: null,
    scope: digest(String(row.plan)),
  };
  const observation = issueObservation(q, root);
  const denials = denialState(q, project, root);
  const revision = digest(
    JSON.stringify([
      context,
      pin,
      stage,
      denials,
      observation,
      spec(project),
      q.paused(project),
    ]),
  );
  const retired = !["awaiting issue", "filing"].includes(stage);
  const stop =
    stage === "filing"
      ? "Issue creation is unconfirmed. Identify the original issue or keep filing on hold. Absence cannot authorize another write."
      : !observation ||
          observation.incident !== denials.open[0]?.id ||
          observation.at < (denials.open[0]?.at ?? now) ||
          observation.at > now ||
          now - observation.at > 300000 ||
          observation.state === "unavailable"
        ? "Wait for a fresh read-only issue search. No retry is authorized."
        : observation.state !== "none"
          ? "Inspect possible matches before considering further filing. Do not create a duplicate."
          : "";
  return {
    pin,
    stage,
    denials,
    revision,
    operations: ["publishIssue" as const],
    observation,
    retired,
    stop,
  };
}

function preview(q: Queue, root: string, context: Context, now: number) {
  const s = subject(q, root, context, now);
  if (!s) return;
  const { pin, revision, denials, operations, observation, stage } = s;
  const offers: Offer[] = [];
  function offer(
    operation: Effect,
    reason: Reason,
    supersedes: string | null,
    label: string,
  ) {
    const id = digest(
      JSON.stringify([
        "external-denial",
        protocol,
        pin,
        revision,
        operation,
        reason,
        supersedes,
      ]),
    );
    offers.push({ id, operation, reason, supersedes, label });
  }
  if (!s.retired)
    for (const op of operations) {
      const open = denials.open.filter((e) => e.operation === op);
      if (!open.length) {
        for (const reason of Object.keys(reasons) as Reason[]) {
          if (reason === "duplicate" && op !== "publishIssue") continue;
          offer(
            op,
            reason,
            null,
            "Report external reviewer denial · " +
              effects[op] +
              " · " +
              reasons[reason],
          );
        }
      } else if (!s.stop)
        for (const incident of open)
          offer(
            op,
            incident.reason,
            incident.id,
            "I just verified external clearance for this exact revision and confirmed there is no pending or successful prior write to repeat · " +
              effects[op] +
              " · " +
              incident.id,
          );
    }
  const message = s.retired
    ? "Retired. Inspect history only."
    : denials.open.length
      ? s.stop
      : "";
  return {
    protocol,
    release: context.release,
    pin,
    revision,
    stage,
    denials,
    observation,
    message,
    offers,
    issued: now,
    summary: [
      spec(pin.project).repository +
        " · " +
        root +
        " · " +
        stage +
        " · " +
        context.release,
      (pin.pr ? "PR #" + pin.pr + " · " : "") +
        "Attempt or proposal " +
        pin.attempt,
      "Base " + pin.base,
      pin.head && "Head " + pin.head,
      pin.tree && "Tree " + pin.tree,
      pin.patch && "Patch " + pin.patch,
      "Scope " + pin.scope,
      ...denials.open.map(
        (e) =>
          effects[e.operation] +
          " · " +
          reasons[e.reason] +
          " · " +
          new Date(e.at).toISOString() +
          " · " +
          remedy(e.reason),
      ),
      observation &&
        "Issue search · " +
          observation.state +
          " " +
          observation.numbers.map((n) => "#" + n).join(", ") +
          " · " +
          new Date(observation.at).toISOString(),
      message,
      "Outside sessions are not monitored. PR reviews and comments cannot clear an external restriction. Report only an observed external refusal. A report blocks that operation. Recording fresh clearance removes only that incident. Existing authorized work may continue after normal checks. Neither action grants authority or queues work.",
    ]
      .filter(Boolean)
      .join("\n"),
  };
}
export type DenialPreview = NonNullable<ReturnType<typeof preview>>;

function lookup(q: Queue, key: string): DenialEvent | undefined {
  const row = q.db
    .prepare(
      "SELECT e.value FROM controls c JOIN controls e ON e.name=json_extract(c.value,'$.event') WHERE c.name=?",
    )
    .get("denial-receipt:" + key);
  if (row) return JSON.parse(String(row.value));
}

function submit(
  q: Queue,
  root: string,
  headers: IncomingHttpHeaders,
  context: () => Context | undefined,
  now: () => number,
) {
  const {
    "x-request": key,
    "x-source": source,
    "x-selection": selection,
    "x-issued": issued,
  } = headers;
  if (
    !rootPattern.test(root) ||
    headers["x-protocol"] !== "1" ||
    headers["transfer-encoding"] !== undefined ||
    (headers["content-length"] ?? "0") !== "0" ||
    typeof key !== "string" ||
    !uuid.test(key) ||
    (source !== "dashboard" && source !== "cli") ||
    typeof selection !== "string" ||
    !hash.test(selection) ||
    typeof issued !== "string" ||
    !/^\d{13}$/.test(issued)
  )
    return error(400, "Invalid v1 request. Refresh the denial preview.");
  return receiptTransaction(q, () => {
    const live = context();
    if (!live) return error(503, "Release unavailable.");
    const prior = lookup(q, key);
    if (prior)
      return prior.id === selection &&
        prior.root === root &&
        q.db
          .prepare(
            "SELECT 1 FROM controls WHERE name=? AND json_extract(value,'$.source')=?",
          )
          .get("denial-receipt:" + key, source)
        ? { status: 200, body: prior }
        : error(409, "Request key already used.");
    const at = now();
    const insert = q.db.prepare("INSERT INTO controls VALUES(?,?)");
    const event = "denial-event:" + root + ":" + selection;
    const link = JSON.stringify({ event, source, at });
    let receipt = lookup(q, selection);
    if (receipt && receipt.root !== root)
      return error(409, "Different target.");
    if (!receipt) {
      const view = preview(q, root, live, at);
      const chosen = view?.offers.find((o) => o.id === selection);
      if (
        !view ||
        !chosen ||
        at < Number(issued) ||
        at - Number(issued) > 300000 ||
        (chosen.supersedes &&
          headers["x-clearance"] !== "checked-and-reconciled")
      )
        return error(
          409,
          "Stale or unavailable selection. Refresh the target and repeat the external check.",
        );
      const { operation, reason, supersedes, id } = chosen;
      const next = supersedes
        ? "Recheck remaining gates. No new permission or work was issued."
        : remedy(reason);
      receipt = {
        ...view.pin,
        protocol,
        id,
        at,
        actor: "operator",
        reviewer: "external (operator reported)",
        source,
        revision: view.revision,
        release: live.release,
        operation,
        reason,
        supersedes,
        outcome: supersedes ? "clearance checked" : "reported",
        next,
      };
      const record = JSON.stringify(receipt);
      insert.run(event, record);
      insert.run("denial-receipt:" + id, link);
      if (!supersedes) {
        const target =
          view.pin.project +
          (view.pin.pr ? " PR #" + view.pin.pr : "") +
          " · " +
          (view.pin.head ?? view.pin.patch ?? view.pin.base);
        denialNotice(
          q,
          root,
          id,
          "External reviewer denial · " +
            target +
            " · " +
            effects[operation] +
            " · " +
            reasons[reason] +
            " · " +
            next,
          at,
        );
      } else {
        q.db
          .prepare(
            "UPDATE notices SET seen=1 WHERE job=? AND id=(SELECT value FROM controls WHERE name=?)",
          )
          .run(root, "denial-notice:" + root + ":" + supersedes);
        // Retire the grouped alert only when clearance actually changed the handoff.
        const current = currentAlert(q, root, live, at);
        q.db
          .prepare(
            "UPDATE inbox_alerts SET current=0 WHERE item=? AND current=1 AND signature IS NOT ?",
          )
          .run(root, current ?? null);
        q.event(root, "External clearance checked · " + operation + " · " + id);
      }
    }
    insert.run("denial-receipt:" + key, link);
    return { status: 200, body: receipt };
  });
}

// Host and Origin are checked by the dashboard. Never accept a body, a
// client-supplied reason string, an external URL or a model's clearance.
export function denialResponse(
  q: Queue,
  selector: string,
  method: string,
  headers: IncomingHttpHeaders,
  nonce: string,
  origin: string,
  context: () => Context | undefined,
  now = Date.now,
) {
  if (
    !/^[a-f0-9]{48}$/.test(nonce) ||
    headers["x-control"] !== nonce ||
    (headers.origin !== undefined && headers.origin !== origin)
  )
    return error(403, "Unauthenticated.");
  if (method === "POST" && headers.origin === origin)
    return submit(q, selector, headers, context, now);
  if (method !== "GET") return error(403, "Use a local dashboard preview.");
  const live = context();
  if (!live) return error(503, "Release unavailable.");
  if (selector.startsWith("receipt/")) {
    const key = selector.slice(8);
    const receipt = (uuid.test(key) || hash.test(key)) && lookup(q, key);
    return receipt
      ? { status: 200, body: receipt }
      : error(404, "Unknown receipt.");
  }
  q.db.exec("BEGIN");
  try {
    const roots = assignmentRoots(q, selector);
    if (roots.length > 1)
      return { status: 409, body: { protocol, choices: roots } };
    const view = roots.length && preview(q, roots[0]!, live, now());
    return view
      ? { status: 200, body: view }
      : error(404, "No matching assignment or finding.");
  } finally {
    q.db.exec("ROLLBACK");
  }
}
