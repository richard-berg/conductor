import {
  queueNotice,
  flow,
  control,
  save,
  target,
  revision,
  validatePatch,
} from "./delivery.ts";
import { operator, publisherApp } from "./identity.ts";
import {
  github,
  guards,
  inspect,
  sealedPatch,
  type Pull,
} from "./publisher.ts";
import { trustedTip } from "./intake.ts";
import { activity, record, tracked } from "./discussion.ts";
import type { Queue } from "./state.ts";
import type { Task } from "./policy.ts";

// Explicit, per-PR import. Existing comments are history only. Never infer
// permission to publish, re-run a model, convert a PR or merge from adoption.
export function migratePull(
  q: Queue,
  project: string,
  pr: number,
  active: () => boolean,
) {
  const row = q.db
    .prepare(
      `SELECT j.task FROM deliveries d JOIN jobs j ON j.id=d.job JOIN jobs r ON r.id=d.job||'-review'
 WHERE d.project=? AND d.pr=? AND d.stage='held' AND j.status='ready' AND r.status='ready'
 AND NOT EXISTS(SELECT 1 FROM revisions WHERE root=d.root)`,
    )
    .get(project, pr);
  if (!row || !publisherApp() || !Number.isSafeInteger(pr) || pr < 1)
    throw Error("Expected a reviewed, untracked PR");
  const t: Task = JSON.parse(String(row.task)),
    f = flow(q, t);
  if (
    !f ||
    t.project !== project ||
    f.project !== project ||
    f.pr !== pr ||
    !f.digest ||
    !f.tree ||
    !f.head ||
    !/^conductor\/[a-f0-9]{24}$/.test(f.branch) ||
    control(q, "ambiguous:" + t.id) ||
    control(q, "draft:" + f.root)
  )
    throw Error("Missing legacy binding");
  const allowed = () => active() && !q.paused(project);
  const api = github(project, allowed);
  if (api<{ id: number }>("user").id !== operator)
    throw Error("Operator session required");
  if (validatePatch(t, sealedPatch(t, f.digest)).tree !== f.tree)
    throw Error("Stored tree mismatch");
  guards(project);
  const tip = trustedTip(project);
  const p = api<Pull>("pulls/" + pr);
  const observed = activity(p, api);
  if (observed.some((x) => x.c.user.type !== "User"))
    throw Error("Unexpected automation in legacy discussion");
  const dest = {
    ...target(q, t, f),
    legacyOwner: true as const,
    base: tip,
    draft: p.draft,
    discussion: () => {},
  };
  inspect(dest, api, t.base);
  q.tx(() => {
    const current = flow(q, t);
    if (
      !allowed() ||
      current?.stage !== "held" ||
      current.updated !== f.updated ||
      current.head !== f.head ||
      current.digest !== f.digest ||
      current.pr !== pr ||
      current.branch !== f.branch
    )
      throw Error("Legacy hold changed");
    save(
      q,
      "legacy-owner:" + f.root,
      JSON.stringify([project, pr, f.branch, operator]),
    );
    revision(q, t, f);
    save(q, "draft:" + f.root, p.draft ? "yes" : "no");
    for (const item of observed) record(q, dest, item, "history");
    // Retain all manual gates, including an older hold without a human flag.
    save(q, "human:" + f.root, "required");
    queueNotice(
      q,
      f.root,
      "Conductor now tracks this PR. The original review is preserved and the merge stays manual. " +
        (t.base !== tip
          ? "Main has moved. Use /conductor review for fresh verification. "
          : "Use /conductor retry to recheck CI or /conductor review to request fresh verification. ") +
        f.attempt +
        " repairs used. Importing this PR does not start another repair.",
    );
    q.event(
      f.job,
      "Imported existing PR #" +
        pr +
        " for App coordination. Original approval and hold retained.",
    );
  });
  inspect({ ...dest, discussion: tracked(q, dest) }, api, t.base);
  return {
    project,
    pr,
    head: f.head,
    needsRefresh: t.base !== tip,
    conflict: p.mergeable === false,
  };
}
