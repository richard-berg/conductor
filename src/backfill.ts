import { requireClear, guardedWrites } from "./denials.ts";
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { replayPatch } from "./replay.ts";
import { managedRepair } from "./main-repair.ts";
import { engineImages, prepare, trustedTip } from "./intake.ts";
import { env } from "./host.ts";
import { work, checkout, verifyBuild, reports } from "./projects.ts";
import { publisherApp } from "./identity.ts";
import { operator, publicFindings } from "./discussion.ts";

import {
  sealedPatch,
  digest,
  github,
  guards,
  inspect,
  publish,
} from "./publisher.ts";
import { publication, type Publication } from "./publication.ts";
import type { Task } from "./policy.ts";
import type { Queue } from "./state.ts";
import {
  eligible,
  control,
  save,
  flow,
  validatePatch,
  gate,
  revision,
  stage,
  target,
  reportBlockers,
  ciBlocks,
} from "./delivery.ts";
// Explicitly selected historical changes only. Never schedule a model turn
// or spend a repair during a backfill, even when main has a content conflict.
export async function recheckHeld(q: Queue, id: string, active: () => boolean) {
  const row = q.db
    .prepare(
      "SELECT j.task FROM jobs j JOIN deliveries d ON d.job=j.id WHERE j.id=? AND j.status='held' AND d.stage='held' AND d.digest IS NOT NULL AND d.pr IS NULL AND d.head IS NULL AND d.tree IS NULL AND j.reason IN ('Specialist requested correction','Specialist review needs attention','Reverified specialist hold')",
    )
    .get(id);
  if (!row) throw Error("Expected a held specialist review");
  const old: Task = JSON.parse(String(row.task)),
    f = flow(q, old)!;
  if (
    !active() ||
    q.paused(old.project) ||
    managedRepair(q, old.project, f.root) ||
    !eligible(q, old, f) ||
    control(q, "ambiguous:" + id) ||
    q.db
      .prepare(
        "SELECT 1 FROM events WHERE job=? AND (detail LIKE '%Inspect conductor/%' OR detail LIKE 'Interrupted GitHub write%')",
      )
      .get(id)
  )
    throw Error("Ineligible backfill");
  const patch = sealedPatch(old, f.digest!);
  validatePatch(old, patch);
  const base = trustedTip(old.project);
  gate({ ...old, base }, f);
  if (old.base === base) return old.id;
  const { refreshed } = await import("./reconcile.ts");
  const t = refreshed(old, base);
  const ready = prepare(q, t, true);
  if (ready !== "eligible") throw Error(ready);
  const replay = replayPatch(old, t, patch, work(old.id));
  if (replay.files.length)
    throw Error("Conflicting draft: " + replay.files.join(", "));
  let hash = "";
  await q.reverify(
    t.id,
    async () => {
      checkout(t);
      mkdirSync(reports(t.id), { recursive: true });
      execFileSync("git", ["apply", "--whitespace=error", "-"], {
        cwd: work(t.id),
        env: env(),
        input: replay.patch,
        stdio: "pipe",
        windowsHide: true,
      });
      hash = digest(await verifyBuild(t, engineImages(q, t)));
      gate(t, { ...f, job: t.id });
      if (!active() || q.paused(t.project)) throw Error("Backfill paused");
    },
    () => {
      if (
        !q.db
          .prepare(
            "UPDATE deliveries SET job=?,digest=?,updated=? WHERE job=? AND stage='held' AND digest=? AND updated=? AND pr IS NULL",
          )
          .run(t.id, hash, Date.now(), old.id, f.digest, f.updated).changes
      )
        throw Error("Backfill ownership changed");
      // Bind only the verified output to this refreshed task. A historical
      // hold has no new dispatch intent, and existing evidence must survive.
      q.db
        .prepare("INSERT INTO controls VALUES(?,?)")
        .run(
          "export:" + t.id,
          JSON.stringify({ task: digest(JSON.stringify(t)), patch: hash }),
        );
      q.db
        .prepare("INSERT INTO integrations VALUES(?,?,?,?)")
        .run(t.id, old.id, f.digest, "replay");
      save(
        q,
        "historical:" + t.id,
        control(q, "historical:" + old.id) ?? old.id,
      );
      q.db
        .prepare(
          "UPDATE jobs SET status='held',reason='Reverified specialist hold' WHERE id=?",
        )
        .run(t.id);
    },
    () => {
      q.add(t);
      q.db.prepare("UPDATE jobs SET status='held' WHERE id=?").run(t.id);
    },
  );
  return t.id;
}
export function openHeld(
  q: Queue,
  id: string,
  input: {
    digest: string;
    copy: Publication;
    findings: { role: string; items: import("./discussion.ts").Finding[] }[];
  },
  active: () => boolean,
) {
  const row = q.db
    .prepare(
      "SELECT task FROM jobs WHERE id=? AND status='held' AND reason IN ('Specialist requested correction','Specialist review needs attention','Reverified specialist hold')",
    )
    .get(id);
  if (!row) throw Error("Expected a verified hold");
  const t: Task = JSON.parse(String(row.task)),
    f = flow(q, t);
  if (
    !f ||
    managedRepair(q, t.project, f.root) ||
    f.stage !== "held" ||
    f.head ||
    f.pr ||
    f.tree ||
    !f.digest ||
    f.digest !== input.digest ||
    !eligible(q, t, f) ||
    control(q, "ambiguous:" + id) ||
    control(q, "backfill:" + f.root) ||
    ciBlocks(q).some((x) => x.project === t.project) ||
    t.work === "initiative"
  )
    throw Error("Ineligible backfill");
  const api = github(t.project, () => active() && !q.paused(t.project));
  if (
    q.db
      .prepare(
        "SELECT 1 FROM events WHERE job=? AND (detail LIKE '%Inspect conductor/%' OR detail LIKE 'Interrupted GitHub write%')",
      )
      .get(id)
  )
    throw Error("Unconfirmed prior write");
  const patch = sealedPatch(t, f.digest),
    change = validatePatch(t, patch);
  const copy = publication(input.copy);
  const source = control(q, "historical:" + id) ?? id;
  const roles = q.db
    .prepare(
      "SELECT role FROM panel_results WHERE subject=? AND decision='repair'",
    )
    .all(source)
    .map((r) => r.role);
  if (
    input.findings.some((r) => !roles.includes(r.role)) ||
    roles.some((role) => !input.findings.some((r) => r.role === role))
  )
    throw Error("Review attribution mismatch");
  const notes = input.findings.flatMap((r) =>
    publicFindings(r.role, r.items, patch),
  );
  if (!publisherApp() || api<{ id: number }>("user").id !== operator)
    throw Error("Publisher unavailable");
  guards(t.project);
  gate(t, f);
  if (trustedTip(t.project) !== t.base) throw Error("Main advanced");
  const dest = { ...target(q, t, f), copy };
  api.prepareWrite?.();
  q.tx(() => {
    requireClear(q, f.project, f.root, "publishDraft");
    save(q, "publication:" + f.root, JSON.stringify(copy));
    q.db
      .prepare("INSERT INTO controls VALUES(?,?)")
      .run("backfill:" + f.root, id);
    stage(q, f, "publishing");
  });
  try {
    const result = publish(
      dest,
      change,
      guardedWrites(q, f, "publishDraft", api),
    );
    const now = { ...f, ...result, stage: "publishing" };
    q.tx(() => {
      q.db
        .prepare("UPDATE deliveries SET pr=?,tree=?,head=? WHERE job=?")
        .run(result.pr, result.tree, result.head, id);
      revision(q, t, now);
    });
    const live = target(q, t, now);
    reportBlockers(q, t, now, live, api, patch, notes);
    inspect(live, api);
    stage(q, now, "held", "Historical draft opened. Review still on hold.");
    return result;
  } catch (e) {
    save(q, "ambiguous:" + id, "yes");
    stage(
      q,
      { ...f, stage: "publishing" },
      "held",
      "Inspect GitHub before recovery",
    );
    throw e;
  }
}
