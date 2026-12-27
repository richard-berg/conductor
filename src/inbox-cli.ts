import { parseArgs } from "node:util";
import type { inbox, Category } from "./inbox.ts";
import { projects } from "./registry.ts";
import type { Queue } from "./state.ts";

export const inboxUsage = `inbox [all | current | history] [--project NAME] [--pr N] [--issue N] [--age DAYS] [--category decision|working|blocked|investigate|history] [--search TEXT] [--page N] [--limit N]
inbox ack ID                     Mark just this notice read
inbox ack-through ID             Mark every notice through ID read across all projects`;
const categories: Record<string, Category> = {
  decision: "Needs my decision",
  working: "Agents working",
  blocked: "Engineering blocked",
  investigate: "Investigate",
  history: "History",
};
function positive(raw: string) {
  if (!/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(Number(raw)))
    throw Error(inboxUsage);
  return Number(raw);
}
const origin = "http://127.0.0.1:43127";

export function inboxPage(
  rows: Awaited<ReturnType<typeof inbox>>,
  args: string[],
  now: number,
) {
  const { positionals, values } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      project: { type: "string" },
      pr: { type: "string" },
      issue: { type: "string" },
      age: { type: "string" },
      category: { type: "string" },
      search: { type: "string" },
      page: { type: "string" },
      limit: { type: "string" },
    },
  });
  const [mode = "unread"] = positionals;
  const page = positive(values.page ?? "1"),
    limit = positive(values.limit ?? "50"),
    issue = values.issue === undefined ? null : positive(values.issue),
    pr = values.pr === undefined ? null : positive(values.pr),
    age = values.age === undefined ? 0 : positive(values.age),
    category = values.category?.toLowerCase();
  if (
    positionals.length > 1 ||
    !["unread", "all", "current", "history"].includes(mode) ||
    limit > 500 ||
    !Number.isSafeInteger(page * limit) ||
    (category !== undefined && !Object.hasOwn(categories, category))
  )
    throw Error(inboxUsage);
  const search = values.search?.trim().toLowerCase() ?? "";
  const target =
    /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(issues|pull)\/(\d+)\/?(?:[?#].*)?$/.exec(
      search,
    );
  const results = [];
  for (const row of rows) {
    const hasPr = (n: number) =>
      row.pr === n || row.history.some((h) => h.pr === n);
    if (
      (values.project && row.project !== values.project) ||
      (issue && row.issue !== issue) ||
      (pr && !hasPr(pr)) ||
      (category && row.category !== categories[category]) ||
      (mode === "current" && row.category === "History") ||
      (target &&
        (projects[row.project]?.repository.toLowerCase() !== target[1] ||
          !(target[2] === "pull"
            ? hasPr(Number(target[3]))
            : row.issue === Number(target[3]))))
    )
      continue;
    const base = {
      project: row.project,
      issue: row.issue,
      pr: row.pr,
      category: row.category,
      item: row.id,
      title: row.title,
      stage: row.stage,
    };
    const contains = (value: unknown): boolean => {
      if (typeof value === "string" || typeof value === "number")
        return String(value).toLowerCase().includes(search);
      return (
        value !== null &&
        typeof value === "object" &&
        Object.values(value).some(contains)
      );
    };
    const matches = !!target || !search || Object.values(base).some(contains);
    const oldEnough = (at: number | null) =>
      !age || (at !== null && now - at >= age * 86400000);
    const link = origin + "/inbox#" + encodeURIComponent(row.id);
    if (mode === "current") {
      if (oldEnough(row.since) && (matches || contains(row)))
        results.push({
          ...base,
          at: row.since,
          link,
          next: row.next,
          schedule: row.schedule,
          unread: row.unread,
          impact: row.impact,
          observation: row.observation,
          blockers: row.blockers,
        });
      continue;
    }
    // History also searches private evidence without a recorded event time.
    if (mode === "history" && !age)
      for (const text of row.evidence)
        if (matches || text.toLowerCase().includes(search))
          results.push({ ...base, at: null, text, link });
    for (const h of row.history) {
      if (
        (mode !== "history" && !h.notice) ||
        (mode === "unread" && !h.unread) ||
        !oldEnough(h.at) ||
        (!matches && !h.text.toLowerCase().includes(search))
      )
        continue;
      results.push({
        ...base,
        ...h,
        link: h.notice ? origin + "/inbox#notice=" + h.notice : link,
      });
    }
  }
  results.sort((a, b) =>
    mode === "current"
      ? Number(("impact" in b ? b.impact : null) ?? -1) -
          Number(("impact" in a ? a.impact : null) ?? -1) ||
        (a.at ?? Infinity) - (b.at ?? Infinity)
      : (mode === "history" && (b.at ?? 0) - (a.at ?? 0)) ||
        Number(("notice" in b ? b.notice : 0) ?? 0) -
          Number(("notice" in a ? a.notice : 0) ?? 0),
  );
  return {
    mode,
    page,
    limit,
    total: results.length,
    items: results
      .slice((page - 1) * limit, page * limit)
      .map(({ at, ...r }) => ({
        ...r,
        time: at ? new Date(at).toISOString() : null,
      })),
  };
}

export function acknowledgement(args: string[]) {
  const [mode, value] = args;
  if (args.length !== 2 || (mode !== "ack" && mode !== "ack-through"))
    throw Error(inboxUsage);
  return { mode, id: positive(value!) };
}
type Selection = ReturnType<typeof acknowledgement>;
export function markRead(
  q: Queue,
  { mode, id }: Selection,
  selected: () => string | undefined,
) {
  return q.tx(() => {
    const release = selected();
    if (!release || !q.db.prepare("SELECT 1 FROM notices WHERE id=?").get(id))
      return;
    const { changes } = q.db
      .prepare(
        mode === "ack"
          ? "UPDATE notices SET seen=1 WHERE id=? AND seen=0"
          : "UPDATE notices SET seen=1 WHERE id<=? AND seen=0",
      )
      .run(id);
    return { protocol: 1, release, mode, id, marked: Number(changes) };
  });
}

// Installed queues are owned by the active release. No direct write fallback.
export async function acknowledgeLive({ mode, id }: Selection, send = fetch) {
  let submitted = false;
  try {
    const page = await send(origin + "/inbox", {
      redirect: "error",
      signal: AbortSignal.timeout(1500),
    });
    const token =
      page.ok && /nonce="([a-f0-9]{48})"/.exec(await page.text())?.[1];
    if (!token) throw Error();
    submitted = true;
    const result = await send(origin + "/api/v1/inbox/" + mode + "/" + id, {
      method: "POST",
      headers: { origin, "x-control": token, "x-protocol": "1" },
      redirect: "error",
      signal: AbortSignal.timeout(1800),
    });
    if ([403, 409].includes(result.status)) return;
    if (!result.ok) throw Error();
    const body = await result.json();
    if (
      body.protocol !== 1 ||
      body.mode !== mode ||
      body.id !== id ||
      !body.release ||
      !Number.isSafeInteger(body.marked)
    )
      throw Error();
    return body;
  } catch {
    throw Error(
      submitted
        ? "Read status unknown. Check the inbox before retrying."
        : "Nothing sent. Check the local dashboard.",
    );
  }
}
