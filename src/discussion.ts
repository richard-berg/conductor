import { commandOnly } from "./legacy-input.ts";
import { author, operator } from "./identity.ts";
import {
  digest,
  inspect,
  type Target,
  type Endpoint,
  type Pull,
} from "./publisher.ts";
import type { Queue } from "./state.ts";
import {
  feedbackStopped,
  incompleteFeedback,
  observeFeedback,
} from "./product-feedback.ts";
import { prose } from "./publication.ts";
export { operator };
type Comment = {
  id: number;
  user: { id: number; login: string; type: string };
  body: string | null;
  created_at: string;
  updated_at?: string;
  submitted_at?: string;
  state?: string;
  commit_id?: string;
  original_commit_id?: string;
  path?: string;
  line?: number;
  original_line?: number;
  start_line?: number;
  original_start_line?: number;
  side?: string;
  start_side?: string;
  diff_hunk?: string;
  in_reply_to_id?: number;
  issue_url?: string;
  pull_request_url?: string;
  performed_via_github_app?: unknown;
  pull_request_review_id?: number;
};
export type Activity = { kind: string; c: Comment };
export function command({ kind, c }: Activity) {
  if (
    kind !== "issue" ||
    c.user.id !== operator ||
    c.user.type !== "User" ||
    c.user.login !== "richard-berg" ||
    c.performed_via_github_app ||
    c.created_at !== c.updated_at
  )
    return;
  return /^\/conductor (repair(?: \+1)?|review|hold|resume|approve|retry)$/.exec(
    c.body?.trim() ?? "",
  )?.[1];
}
export function activity(p: Pull, api: Endpoint, verifyEmpty = false) {
  if (
    verifyEmpty &&
    (!Number.isSafeInteger(p.comments) ||
      !Number.isSafeInteger(p.review_comments))
  )
    throw Error("Incomplete PR discussion");
  const list = (path: string, kind: string, count?: number) => {
    const rows = api<Comment[]>(path + "?per_page=100");
    if (
      rows.length >= 100 ||
      (count !== undefined &&
        rows.length !== count &&
        !(
          kind === "inline" &&
          rows.filter((c) => !pending.has(c.pull_request_review_id!)).length ===
            count
        )) ||
      new Set(rows.map((c) => c.id)).size !== rows.length
    )
      throw Error("Incomplete PR discussion");
    return rows.map((c) => ({ kind, c }));
  };
  const pending = new Set<number>();
  const reviews = list("pulls/" + p.number + "/reviews", "review");
  for (const { c } of reviews) if (c.state === "PENDING") pending.add(c.id);
  return [
    ...(verifyEmpty || p.comments
      ? list("issues/" + p.number + "/comments", "issue", p.comments)
      : []),
    ...(verifyEmpty || p.review_comments
      ? list("pulls/" + p.number + "/comments", "inline", p.review_comments)
      : []),
    ...reviews.filter(({ c }) => !pending.has(c.id)),
  ].filter(
    ({ kind, c }) =>
      kind !== "inline" || !pending.has(c.pull_request_review_id!),
  );
}
function hash(c: Comment) {
  return digest(
    JSON.stringify([
      c.user.id,
      c.user.login,
      c.user.type,
      c.body,
      c.state,
      c.original_commit_id ?? c.commit_id,
      c.path,
      c.created_at,
      c.submitted_at,
    ]),
  );
}
export function untracked(q: Queue, t: Target, items: Activity[]) {
  const known = q.db
    .prepare("SELECT kind,id,hash FROM discussion WHERE root=?")
    .all(t.root);
  const fresh = items.filter(({ kind, c }) => {
    const old = known.find((r) => r.kind === kind && r.id === c.id);
    if (old && old.hash !== hash(c)) throw Error("PR discussion edited");
    return !old;
  });
  if (items.length - fresh.length !== known.length)
    throw Error("PR discussion missing");
  return fresh;
}
export function record(
  q: Queue,
  t: Target,
  { kind, c }: Activity,
  outcome: string,
) {
  if (!Number.isSafeInteger(c.id) || !Number.isSafeInteger(c.user.id))
    throw Error("Invalid PR activity");
  q.db
    .prepare("INSERT INTO discussion VALUES(?,?,?,?,?,?,?,?)")
    .run(
      t.root,
      t.head,
      kind,
      c.id,
      c.user.id,
      hash(c),
      (c.body ?? "").slice(0, 4000),
      outcome,
    );
}
export function tracked(q: Queue, t: Target) {
  return (p: Pull, api: Endpoint) => {
    const strict = !!q.db
      .prepare("SELECT 1 FROM controls WHERE name IN (?,?)")
      .get("feedback-since:" + t.root, "feedback-incomplete:" + t.root);
    if (
      (strict
        ? refreshDiscussion(q, t, p, api)
        : untracked(q, t, activity(p, api))
      ).length
    )
      throw Error("Unprocessed GitHub feedback");
    if (feedbackStopped(q, t.root))
      throw Error("Operator correction requires reconciliation");
  };
}
// Compare the published contents, including edits and deletions, without
// saving comment text in the integration reservation. Page order is immaterial.
// Only ordinary issue comments have an admission cutoff. A command or
// a review (including an inline comment) still needs immediate inspection.
export function reviewDigest(items: Activity[]) {
  return discussionDigest(
    items.filter(({ kind, c }) => kind !== "issue" || commandOnly(c.body)),
  );
}

export function discussionDigest(items: Activity[]) {
  return digest(
    JSON.stringify(
      items
        .map(({ kind, c }) =>
          JSON.stringify([kind, c.id, c.updated_at, hash(c)]),
        )
        .sort(),
    ),
  );
}

export function refreshDiscussion(q: Queue, t: Target, p: Pull, api: Endpoint) {
  return inspectDiscussion(q, t, p, api).fresh;
}

export function inspectDiscussion(q: Queue, t: Target, p: Pull, api: Endpoint) {
  try {
    const items = activity(p, api, true);
    // Keep legacy command and App receipts under their original integrity
    // checks. Never promote a recorded historical item to a new instruction.
    const known = new Set(
      q.db
        .prepare("SELECT kind,id FROM discussion WHERE root=?")
        .all(t.root)
        .map((r) => r.kind + ":" + r.id),
    );
    const product = items.filter(
      (i) =>
        i.c.user.id === operator &&
        !(i.kind === "issue" && commandOnly(i.c.body)) &&
        !known.has(i.kind + ":" + i.c.id),
    );
    const fresh = untracked(
      q,
      t,
      items.filter((i) => !product.includes(i)),
    );
    observeFeedback(q, t, p, api, product, known);
    return { fresh, items };
  } catch (error) {
    incompleteFeedback(q, t.root);
    throw error;
  }
}
export function toggle(
  t: Target,
  api: Endpoint,
  draft: boolean,
  previousBase?: string,
) {
  const p = inspect(t, api, previousBase);
  changeDraft(p, api, draft);
}

// Call only after inspecting the owned revision and reserving the effect.
export function changeDraft(p: Pull, api: Endpoint, draft: boolean) {
  if (!p.node_id) throw Error("Missing PR node");
  if (draft) {
    if (!api.redraftAtHead)
      throw Error(
        "Head-bound draft conversion unavailable. Inspect the PR manually.",
      );
    const result = api.redraftAtHead(p.node_id, p.head.sha);
    if (result.isDraft !== true || result.headRefOid !== p.head.sha)
      throw Error("PR transition unconfirmed");
    return;
  }
  const action = "markPullRequestReadyForReview";
  const response = api<{
    data: Record<
      string,
      { pullRequest: { isDraft: boolean; headRefOid: string } }
    >;
  }>("graphql", "POST", {
    query:
      "mutation($id:ID!){" +
      action +
      "(input:{pullRequestId:$id}){pullRequest{isDraft headRefOid}}}",
    variables: { id: p.node_id },
  });
  const result = response.data[action]?.pullRequest;
  if (result?.isDraft !== draft || result.headRefOid !== p.head.sha)
    throw Error("PR transition unconfirmed");
}
export type Finding = { path: string; line: number; summary: string };
export function publicFindings(role: string, values: Finding[], patch: string) {
  if (!/^(architecture|security|performance|challenge|review)$/.test(role))
    throw Error("Unknown role");
  const lines = new Set<string>(),
    files = new Set<string>();
  let path = "",
    n = 0;
  for (const row of patch.split("\n")) {
    if (row.startsWith("diff --git ")) {
      path = "";
      n = 0;
    } else if (!n && row.startsWith("+++ b/")) {
      path = row.slice(6);
      files.add(path);
    } else if (row.startsWith("@@ ")) n = Number(/ \+(\d+)/.exec(row)?.[1]);
    else if (n && row.startsWith("+")) lines.add(path + ":" + n++);
    else if (n && row.startsWith(" ")) n++;
  }
  const safe = Array.isArray(values)
    ? values
        .filter(
          (v) =>
            v &&
            prose(v.summary, 25, 500) &&
            typeof v.path === "string" &&
            files.has(v.path) &&
            Number.isSafeInteger(v.line) &&
            v.line > 0 &&
            !/(?:^|[\s("'])\/[\w.-]+\/|[A-Za-z]:\/|\b(?:review is on hold|repair attempts?|repair budget|repairs? (?:used|remain)|waiting for ci)\b/i.test(
              v.summary,
            ),
        )
        .slice(0, 12)
    : [];
  return safe.map((v) => ({
    body:
      "**" +
      (role === "review" ? "Independent" : role) +
      " review**\n\n" +
      v.summary,
    ...(lines.has(v.path + ":" + v.line)
      ? { path: v.path, line: v.line, side: "RIGHT" }
      : {}),
  }));
}
type Note = ReturnType<typeof publicFindings>[number];
export function postReview(
  q: Queue,
  t: Target,
  api: Endpoint,
  summary: string,
  notes: Note[],
  expectedAuthor?: string,
) {
  if (!notes.length) return;
  inspect(t, api, undefined, expectedAuthor);
  const comments = notes.filter((n) => n.path);
  const body = [
    summary,
    ...notes.filter((n) => !n.path).map((n) => n.body),
  ].join("\n\n");
  const url = "pulls/" + t.pr + "/reviews";
  const review = api<Comment>(url, "POST", {
    commit_id: t.head,
    event: "COMMENT",
    body,
    ...(comments.length ? { comments } : {}),
  });
  const ours = (c: Comment) =>
    c.user.type === "Bot" &&
    c.user.login === (expectedAuthor ?? author()) &&
    c.commit_id === t.head;
  if (
    !ours(review) ||
    review.body?.replaceAll("\r\n", "\n") !== body ||
    review.state !== "COMMENTED"
  )
    throw Error("Review submission unconfirmed");
  const p = api<Pull>("pulls/" + t.pr);
  const items = activity(p, api).filter(({ kind, c }) =>
    kind === "review"
      ? c.id === review.id && c.body === review.body && c.state === review.state
      : kind === "inline" &&
        c.pull_request_review_id === review.id &&
        comments.some(
          (n) =>
            n.body === c.body?.replaceAll("\r\n", "\n") &&
            n.path === c.path &&
            n.line === c.line,
        ),
  );
  if (items.length !== 1 + comments.length || items.some(({ c }) => !ours(c)))
    throw Error("Incomplete submitted review");
  q.tx(() => {
    for (const item of items) record(q, t, item, "published");
  });
}
export function resolveAddressed(q: Queue, t: Target, api: Endpoint) {
  const ids = q.db
    .prepare(
      "SELECT id FROM discussion WHERE root=? AND head!=? AND kind='inline' AND outcome='published'",
    )
    .all(t.root, t.head);
  if (!ids.length) return;
  const p = inspect(t, api);
  type Thread = {
    id: string;
    isResolved: boolean;
    comments: { totalCount: number; nodes: { databaseId: number }[] };
  };
  const threads = api<{
    data: {
      node: {
        reviewThreads: { nodes: Thread[]; pageInfo: { hasNextPage: boolean } };
      };
    };
  }>("graphql", "POST", {
    query:
      "query($id:ID!){node(id:$id){... on PullRequest{reviewThreads(first:100){pageInfo{hasNextPage} nodes{id isResolved comments(first:1){totalCount nodes{databaseId}}}}}}}",
    variables: { id: p.node_id },
  }).data.node.reviewThreads;
  if (threads.pageInfo.hasNextPage) throw Error("Incomplete review threads");
  for (const thread of threads.nodes) {
    if (
      thread.isResolved ||
      thread.comments.totalCount !== 1 ||
      !ids.some((r) => r.id === thread.comments.nodes[0]?.databaseId)
    )
      continue;
    const r = api<{
      data: { resolveReviewThread: { thread: { isResolved: boolean } } };
    }>("graphql", "POST", {
      query:
        "mutation($id:ID!){resolveReviewThread(input:{threadId:$id}){thread{isResolved}}}",
      variables: { id: thread.id },
    });
    if (!r.data.resolveReviewThread.thread.isResolved)
      throw Error("Unconfirmed thread resolution");
  }
}

// Only edit a status created and recorded by this App for this exact head.
// Historical reviews, command authors and human replies are never edit targets.
export function writeStatus(q: Queue, t: Target, api: Endpoint, body: string) {
  if (!t.head || !t.pr || !t.discussion) throw Error("Expected tracked PR");
  const old = q.db
    .prepare(
      "SELECT id,actor,hash,body FROM discussion WHERE root=? AND head=? AND kind='issue' AND outcome='status'",
    )
    .get(t.root, t.head);
  if (String(old?.body ?? "").replaceAll("\r\n", "\n") === body) return;
  inspect(t, api);
  const item = api<Comment>(
    old ? "issues/comments/" + old.id : "issues/" + t.pr + "/comments",
    old ? "PATCH" : "POST",
    { body },
  );
  if (
    item.user.type !== "Bot" ||
    item.user.login !== author() ||
    item.body?.replaceAll("\r\n", "\n") !== body ||
    (old && (item.id !== old.id || item.user.id !== old.actor))
  )
    throw Error("PR status unconfirmed");
  if (!old) record(q, t, { kind: "issue", c: item }, "status");
  else if (
    !q.db
      .prepare(
        "UPDATE discussion SET hash=?,body=? WHERE root=? AND head=? AND kind='issue' AND outcome='status' AND id=? AND hash=?",
      )
      .run(hash(item), body, t.root, t.head, old.id!, old.hash!).changes
  )
    throw Error("PR status changed");
}
