import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { run, data } from "./host.ts";
import { author } from "./identity.ts";
import { spec, projects } from "./registry.ts";
import { observe } from "./handoffs.ts";
import { inventory, type Item } from "./inventory.ts";
import { prerequisites, linkedWork } from "./prerequisites.ts";
import { digest } from "./publisher.ts";

type Pull = {
  number: number;
  state: string;
  isDraft: boolean;
  mergedAt: string | null;
  closedAt: string | null;
  author: { login: string; __typename: string; databaseId?: number };
  repository: { nameWithOwner: string };
  headRepository: { nameWithOwner: string };
  headRefName: string;
  headRefOid: string;
  baseRefName: string;
  baseRefOid: string;
  mergeable: string;
  commits: { nodes: { commit: { oid: string; tree: { oid: string } } }[] };
  mergeCommit: {
    oid: string;
    tree: { oid: string };
    parents: { nodes: { oid: string }[] };
  } | null;
};
type Issue = {
  state: string;
  number: number;
  title: string;
  body: string;
  labels: { totalCount: number; nodes: { name: string }[] };
  timelineItems?: {
    pageInfo: { hasPreviousPage: boolean };
    nodes: { source: Partial<Pull> }[];
  };
};
type Evidence = {
  state: string;
  tip?: string;
  pr?: number;
  sha?: string;
  at?: number;
  requirements?: string;
  revision?: string | undefined;
  inputs?: string;
  deferredBenchmark?: number | undefined;
};
const fields = `number state isDraft mergedAt closedAt author{login __typename ... on User{databaseId}} repository{nameWithOwner} headRepository{nameWithOwner} headRefName headRefOid baseRefName baseRefOid mergeable commits(last:1){nodes{commit{oid tree{oid}}}} mergeCommit{oid tree{oid} parents(first:2){nodes{oid}}}`;
const oid = /^[0-9a-f]{40}$/;

export function evidence(
  item: Item,
  tip: string,
  p?: Pull,
  i?: Issue,
  expected = author(),
  now = Date.now(),
  folder = data,
): Evidence {
  const d = item.delivery,
    { repository, branch } = spec(item.project);
  if (!oid.test(tip)) throw Error("Missing base");
  if (d?.pr) {
    if (!p || !d.head || !d.tree) throw Error("Missing identity");
    const a = p.author;
    const result = observe(
      {
        ...d,
        pr: d.pr,
        head: d.head,
        stage: "held",
        project: item.project,
        manual: 0,
        recorded: 0,
        legacy: item.legacy ?? null,
      },
      {
        number: p.number,
        user: {
          ...a,
          type: a.__typename,
          login:
            a.__typename === "Bot"
              ? a.login.replace(/(\[bot\])?$/, "[bot]")
              : a.login,
          ...(a.databaseId ? { id: a.databaseId } : {}),
        },
        head: {
          ref: p.headRefName,
          sha: p.headRefOid,
          repo: { full_name: p.headRepository?.nameWithOwner },
        },
        base: {
          ref: p.baseRefName,
          repo: { full_name: p.repository.nameWithOwner },
        },
        state: p.state === "MERGED" ? "closed" : p.state.toLowerCase(),
        merged: p.state === "MERGED",
        draft: p.isDraft,
        mergeable_state:
          p.mergeable === "CONFLICTING"
            ? "dirty"
            : p.mergeable === "MERGEABLE"
              ? "clean"
              : "unknown",
        merged_at: p.mergedAt,
        closed_at: p.closedAt,
        merge_commit_sha: p.mergeCommit?.oid ?? null,
      },
      expected,
      now,
    );
    const head = p.commits.nodes[0]?.commit;
    if (
      head?.oid !== d.head ||
      head.tree.oid !== d.tree ||
      (result.state === "merged" && p.mergeCommit?.tree.oid !== d.tree)
    )
      return { state: "changed", tip };
    if (
      result.state === "draft" &&
      item.origin === "issue" &&
      i?.number === item.issue &&
      i?.state === "OPEN" &&
      i.labels.nodes.length === i.labels.totalCount
    ) {
      const revision = digest(
        JSON.stringify({
          number: i.number,
          title: i.title,
          body: i.body,
          labels: i.labels.nodes.map((l) => l.name).sort(),
        }),
      );
      return {
        ...result,
        tip,
        pr: p.number,
        revision,
        requirements: revision === item.revision ? "same" : "revised",
      };
    }
    return { ...result, tip, pr: p.number };
  }
  if (!item.issue) return { state: "no PR", tip };
  if (i?.number !== item.issue) throw Error("Missing issue");
  if (
    i.state === "CLOSED" &&
    item.savedTree &&
    i.timelineItems &&
    !i.timelineItems.pageInfo.hasPreviousPage
  ) {
    const matches = i.timelineItems.nodes
      .map((r) => r.source)
      .filter(
        (r) =>
          r?.state === "MERGED" &&
          r.repository?.nameWithOwner === repository &&
          r.headRepository?.nameWithOwner === repository &&
          r.baseRefName === branch &&
          r.mergeCommit?.tree.oid === item.savedTree &&
          r.mergeCommit?.parents.nodes[0]?.oid === item.base &&
          oid.test(r.mergeCommit!.oid),
      );
    if (matches.length === 1) {
      const m = matches[0]!,
        at = Date.parse(m.mergedAt ?? "");
      if (m.number && at > 0 && at <= now + 60000)
        return {
          state: "merged",
          tip,
          pr: m.number,
          sha: m.mergeCommit!.oid,
          at,
        };
    }
  }
  if (i.state !== "OPEN") return { state: "issue closed", tip };
  const labels = i.labels.nodes.map((l) => l.name).sort();
  const hash = digest(
    JSON.stringify({ number: i.number, title: i.title, body: i.body, labels }),
  );
  let inputs = "unknown";
  if (item.origin === "issue") {
    const repo = join(folder, "repos", item.project + ".git");
    try {
      const files = new Set(
        run("git", ["ls-tree", "-rz", tip], repo)
          .split("\0")
          .filter((e) => e.startsWith("100644 blob "))
          .map((e) => e.split("\t")[1]),
      );
      const declared = prerequisites(
        {
          id: item.job,
          project: item.project,
          kind: "build",
          work: "issue",
          priority: 0,
          paths: [],
          base: tip,
          objective:
            "Untrusted requirements follow.\n" +
            JSON.stringify({ body: i.body }),
        },
        (path) =>
          files.has(path)
            ? run("git", ["show", tip + ":" + path], repo)
            : undefined,
        () => false,
        {
          files: [...files].filter((p): p is string => !!p),
          linked: linkedWork({ project: item.project, base: tip }, folder),
        },
      );
      inputs = declared.has("homelab")
        ? "external measurement"
        : [...declared.values()].some((s) => /uncertain/i.test(s))
          ? "uncertain input"
          : [...declared.values()].some((s) => s.includes("loadable offline"))
            ? "offline image check required"
            : declared.size
              ? "missing input"
              : "no declared wait";
    } catch {
      /* Never fetch or start an image from a preview. */
    }
  }
  return {
    state: "no PR",
    tip,
    inputs,
    // A follow-up is evidence of changed criteria only. Never use it as
    // authorization to resume work or mark the measurement complete.
    deferredBenchmark:
      Number(
        /\bhomelab benchmark (?:deferred|moved) to #([1-9]\d{0,8})\b/i.exec(
          i.body,
        )?.[1],
      ) || undefined,
    revision:
      labels.length === i.labels.totalCount && item.origin === "issue"
        ? hash
        : undefined,
    requirements:
      item.origin !== "issue" || labels.length !== i.labels.totalCount
        ? "unknown"
        : hash === item.revision
          ? "same"
          : "revised",
  };
}

export function github(items: Item[], active = () => true, folder = data) {
  const results = new Map<string, Evidence>();
  for (const project of new Set(items.map((i) => i.project))) {
    if (!Object.hasOwn(projects, project)) continue;
    const { repository, branch } = spec(project),
      [owner, name] = repository.split("/");
    const rows = items.filter(
      (i) =>
        i.project === project &&
        i.before === "held" &&
        (i.role === "build" || !!i.delivery?.pr),
    );
    for (let offset = 0; offset < rows.length && active(); offset += 12) {
      const batch = rows.slice(offset, offset + 12);
      const requests = batch.map(({ delivery, issue, savedTree }, k) => {
        const pr = delivery?.pr;
        if (pr && Number.isSafeInteger(pr))
          return `p${k}:pullRequest(number:${pr}){${fields}} ${issue && Number.isSafeInteger(issue) ? `i${k}:issue(number:${issue}){state number title body labels(first:100){totalCount nodes{name}}}` : ""}`;
        if (issue && Number.isSafeInteger(issue))
          return `i${k}:issue(number:${issue}){state number title body labels(first:100){totalCount nodes{name}} ${savedTree ? `timelineItems(last:60,itemTypes:[CROSS_REFERENCED_EVENT]){pageInfo{hasPreviousPage} nodes{... on CrossReferencedEvent{source{... on PullRequest{${fields}}}}}}` : ""}}`;
        return "";
      });
      const query = `{repository(owner:${JSON.stringify(owner)},name:${JSON.stringify(name)}){ref(qualifiedName:${JSON.stringify("refs/heads/" + branch)}){target{oid}} ${requests.join(" ")}}}`;
      try {
        const r = JSON.parse(
          run(
            "gh",
            [
              "api",
              "--hostname",
              "github.com",
              "graphql",
              "-f",
              "query=" + query,
            ],
            undefined,
            20000,
          ),
        ).data.repository;
        batch.forEach((item, k) => {
          try {
            results.set(
              item.root,
              evidence(
                item,
                r.ref.target.oid,
                r["p" + k],
                r["i" + k],
                author(),
                Date.now(),
                folder,
              ),
            );
          } catch {
            /* Missing evidence never implies closure. */
          }
        });
      } catch {
        /* A failed batch cannot block another project. */
      }
    }
  }
  return results;
}

function requestState(item: Item, remote: Evidence) {
  if (item.intent === "none" || item.intent === "expired") return item.intent;
  if (!item.authority || !remote.revision) return "unknown";
  return item.authority.revision === remote.revision
    ? "current"
    : "scope changed";
}

// A request covers only a recheck of its exact scope. Permission to
// execute still belongs to replaceBoard's live gate and transaction.
function assessment(
  item: Item,
  remote: Evidence,
  next: ReturnType<typeof proposal>,
) {
  const request = requestState(item, remote);
  const blockers = new Set(item.restrictions);
  if (remote.inputs && remote.inputs !== "no declared wait")
    blockers.add(remote.inputs);
  if (["unknown", "changed", "conflict", "issue closed"].includes(remote.state))
    blockers.add(remote.state);
  if (["expired", "unknown", "scope changed"].includes(request))
    blockers.add("request " + request);
  if (item.competing) blockers.add("competing work");
  if (item.blocker !== "unknown") blockers.add(item.blocker);
  if (item.findings) blockers.add("independent findings");
  const eligible = planKey(next);
  return {
    request,
    blockers: [...blockers].sort(),
    needsDecision: next.after === "decision",
    scheduled: item.scheduled || item.competing,
    operation: eligible ? next.after : "none",
    delivery: item.local ? "local" : item.human ? "human gate" : "unchanged",
    implementation:
      next.after === "recheck" ? "live checks required" : "no new authority",
  };
}
export function proposal(item: Item, remote: Evidence = { state: "unknown" }) {
  const plan = (
    after: string,
    owner: string,
    action: string,
    capability: string,
  ) => ({ after, owner, action, capability });
  if (item.scheduled || item.competing)
    return plan(
      "scheduled",
      "supervisor",
      "Observe existing operation",
      "activity",
    );
  if (
    item.restrictions.some(
      (reason) =>
        !["policy", "review-hold", "maintenance-hold"].includes(reason),
    )
  )
    return plan(
      "restricted",
      "operator",
      "Keep restrictions and inspect evidence",
      "policy",
    );
  if (item.before !== "held")
    return plan(
      "observe",
      "supervisor",
      "Leave current stage intact",
      "activity",
    );
  if (item.role !== "build" && !item.delivery?.pr)
    return plan(
      "investigate",
      "engineering",
      "Inspect interrupted work or review",
      "history",
    );
  if (
    item.delivery &&
    remote.at &&
    remote.pr &&
    ((remote.state === "merged" && remote.sha) ||
      (remote.state === "closed" && item.delivery.pr === remote.pr))
  )
    return plan(
      remote.state,
      "supervisor",
      "Retire obsolete delivery and retain reviews",
      "verified GitHub outcome",
    );
  if (item.restrictions.length)
    return plan(
      "restricted",
      "operator",
      item.restrictions.includes("review-hold")
        ? "Preserve independent review hold"
        : "Preserve maintenance policy",
      "policy",
    );
  if (["changed", "conflict", "issue closed"].includes(remote.state))
    return plan(
      "investigate",
      "engineering",
      "Inspect " + remote.state + " without touching the branch",
      "identity",
    );
  if (remote.state === "unknown")
    return plan(
      "unknown",
      "engineering",
      "Refresh remote evidence",
      "identity",
    );
  if (item.findings && item.request)
    return plan(
      "investigate",
      "engineering",
      "Preserve independent findings and check review status",
      "review",
    );
  const request = requestState(item, remote);
  if (request === "scope changed" || request === "expired")
    return plan(
      "decision",
      "operator",
      request === "expired"
        ? "Recovery expired. Review current scope before a new request"
        : "Requirements changed after authorization. Review the new scope",
      "revised assignment",
    );
  if (request === "unknown" && item.request)
    return plan(
      "unknown",
      "engineering",
      "Confirm the scope of the prior request before recovery",
      "revised assignment",
    );
  if (
    request === "current" &&
    item.intent === "pending" &&
    item.origin === "issue" &&
    item.request &&
    !item.delivery?.pr &&
    !["missing input", "uncertain input", "external measurement"].includes(
      remote.inputs ?? "",
    )
  )
    return plan(
      "recheck",
      "supervisor",
      "Validate pending receipt, scope and prerequisites",
      "revised assignment",
    );
  if (
    item.blocker === "prerequisite" ||
    (remote.inputs &&
      remote.inputs !== "unknown" &&
      remote.inputs !== "no declared wait")
  )
    return plan(
      "prerequisite",
      remote.inputs === "offline image check required"
        ? "image maintainer"
        : remote.inputs === "missing input" ||
            remote.inputs === "uncertain input"
          ? "engineering"
          : "operator",
      "Recheck " + (remote.inputs ?? "approved inputs and offline image"),
      "prerequisites",
    );
  if (request === "current" && item.intent === "backoff")
    return plan(
      "observe",
      "supervisor",
      "Wait for the next bounded prerequisite check",
      "revised assignment",
    );
  if (item.artifact === "unverified replay" && remote.state === "draft")
    return plan(
      "investigate",
      "engineering",
      "Inspect failed tests and run check-replay on the exact draft",
      "offline verification",
    );
  if (item.artifact === "unconfirmed replay")
    return plan(
      "investigate",
      "engineering",
      "Compare failed replay with recorded draft and verify missing evidence",
      "offline verification",
    );
  if (
    item.delivery?.pr &&
    remote.state === "draft" &&
    remote.requirements === "revised"
  )
    return plan(
      "decision",
      "operator",
      "Compare the revised issue with recover-board JOB --revise-draft. Preserve findings and review draft CI permission separately.",
      "revised assignment",
    );
  if (item.delivery?.pr)
    return plan(
      "investigate",
      "engineering",
      remote.tip !== item.base
        ? "Inspect stale draft and repair budget"
        : "Inspect PR checks and reviews",
      "draft repair",
    );

  if (item.artifact === "failed" || item.artifact === "missing or corrupt")
    return plan(
      "investigate",
      "engineering",
      "Inspect failed capture and preserve evidence",
      "partial capture",
    );
  if (
    item.artifact === "paths only" ||
    item.artifact === "empty" ||
    remote.requirements === "revised"
  )
    return plan(
      "decision",
      "operator",
      item.artifact === "partial"
        ? "Review revised scope before seeding"
        : "Review revised scope and authorize rebuild if needed",
      "revised assignment",
    );
  if (item.artifact === "sealed" || item.artifact === "exported")
    return plan(
      "decision",
      "operator",
      "Check verification and review authority before recovery",
      "unpublished replay",
    );
  // Only replace the generic intent prompt. A product answer is never a
  // recovery receipt, and neither outcome here is eligible for planKey.
  if (
    item.resolvedQuestions &&
    remote.state === "no PR" &&
    remote.requirements === "same" &&
    remote.revision === item.revision
  )
    return item.resolvedQuestions.imageMissing
      ? plan(
          "prerequisite",
          "image maintainer",
          "Check the missing validation image and pinned dependencies",
          "prerequisites",
        )
      : plan(
          "investigate",
          "engineering",
          "Product questions resolved for these requirements. Inspect the remaining worker blocker and recovery permissions",
          "history",
        );
  return plan(
    "decision",
    "operator",
    "Inspect original blocker and confirm intent",
    "history",
  );
}

export function planKey(row: { after: string }) {
  return ["closed", "merged", "recheck"].includes(row.after);
}
export function preview(items: Item[], read = github) {
  const evidence = read(items);
  const counts: Record<string, number> = {};
  const rows = items.map((item) => {
    const remote = evidence.get(item.root) ?? { state: "unknown" };
    const next = proposal(item, remote);
    counts[next.after] = (counts[next.after] ?? 0) + 1;
    return {
      ...item,
      remote,
      ...next,
      assessment: assessment(item, remote, next),
    };
  });
  return {
    token: digest(JSON.stringify(rows.filter(planKey))),
    examined: rows.length,
    held: rows.filter((r) => r.before === "held").length,
    counts,
    rows,
  };
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const folder = argv[0] === "--data" ? argv.splice(0, 2)[1] : data;
  if (
    !folder ||
    argv.length > 1 ||
    (argv[0] && !Object.hasOwn(projects, argv[0]))
  )
    throw Error("Expected [--data DIRECTORY] [PROJECT]");
  const db = new DatabaseSync(join(folder, "conductor.sqlite"), {
    readOnly: true,
  });
  db.exec("PRAGMA query_only=ON; BEGIN");
  const items = inventory(db, folder, argv[0]);
  db.close();
  console.log(
    JSON.stringify(
      preview(items, (rows) => github(rows, undefined, folder)),
      null,
      2,
    ),
  );
}
