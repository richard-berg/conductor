import { recordOutcome } from "./outcomes.ts";
import {
  checkRecovered,
  type RetestInputs,
  type RetestPolicy,
} from "./retest.ts";
import { createHash } from "node:crypto";
import {
  health,
  incidentId,
  alertIncident,
  type Incident,
  type Health,
} from "./main-health.ts";
import { targetFor } from "./watch-main.ts";
import { autonomy, spec, projectNames } from "./registry.ts";
import type { Task } from "./policy.ts";
import type { Queue } from "./state.ts";
import { github, type Endpoint } from "./publisher.ts";
import { trustedTip, prepare } from "./intake.ts";

type Grant = { signal: string; paths: string[]; expires: number };
export type Authority = {
  protect: boolean;
  repair?: Grant;
  retest?: RetestPolicy;
};
// Repair and retest grants remain opt-in, independent of the integration hold.
const rollout: Record<string, Authority> = {};
export function authority(project: string): Authority {
  return (
    rollout[project] ?? {
      protect: spec(project).automaticDelivery && !!targetFor(project),
    }
  );
}
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
// Consume the full run and optional attempt numbers before comparing URLs.
const runReference =
  /https:\/\/github\.com\/[\w-]+\/[\w.-]+\/actions\/runs\/\d+(?:\/attempts\/\d+)?/g;
function incidentLinks(i: Incident) {
  const links = new Set<string>();
  for (const link of [
    i.first.link,
    i.last.link,
    ...(i.intermediateLinks ?? []),
  ]) {
    links.add(link);
    links.add(link.replace(/\/attempts\/\d+$/, ""));
  }
  return links;
}
type Effort = {
  incident: string;
  reason: string;
  linkedJobs?: string[];
  root?: string;
  tip?: string;
  grant?: string;
};
export function effort(q: Queue, project: string): Effort | undefined {
  const row = q.db
    .prepare("SELECT value FROM controls WHERE name=?")
    .get("main-effort:" + project);
  return row ? JSON.parse(String(row.value)) : undefined;
}
function current(q: Queue, project: string) {
  const target = targetFor(project);
  return target && health(q, target);
}
export function recoveryRoot(q: Queue, project: string) {
  const e = effort(q, project);
  if (!e?.root) return;
  const h = current(q, project);
  if (
    h?.status === "red" &&
    h.tip === e.tip &&
    h.open.length === 1 &&
    e.incident === incidentId(project, h.open[0]!)
  )
    return e.root;
}
export function blocked(
  q: Queue,
  project: string,
  root: string,
  policy?: Authority,
  now = Date.now(),
) {
  const explicit = policy ?? rollout[project];
  policy ??= authority(project);
  const repair = root.startsWith("main-fix-");
  if (!repair && !policy.protect) return false;
  const h = current(q, project);
  // Ordinary integration holds start on confirmed failure. Keep stricter
  // admission for projects explicitly enrolled in managed recovery.
  if (!h) return repair || !!explicit;
  if (!repair) return h.open.length > 0;
  const e = effort(q, project);
  return (
    !policy.protect ||
    !policy.repair ||
    policy.repair.expires <= now ||
    e?.grant !== hash(JSON.stringify(policy.repair)) ||
    recoveryRoot(q, project) !== root
  );
}
export function checkRepair(
  q: Queue,
  project: string,
  root: string,
  paths: string[],
  patch: string,
) {
  if (!root.startsWith("main-fix-")) return;
  const grant = authority(project).repair;
  if (
    !grant ||
    blocked(q, project, root) ||
    !paths.length ||
    paths.some((p) => !grant.paths.includes(p)) ||
    patch.length > 12000 ||
    /^[+-].*(?:\b(?:assert|expect|skip|todo|only|xfail|ignore|describe|it|test)\b|@ts-|eslint-disable)/im.test(
      patch,
    )
  )
    throw Error("Main repair scope or coverage changed. Inspect incident");
}
export function diagnosis(h: Health) {
  if (h.status === "unavailable")
    return "Check GitHub access and CI availability";
  if (h.status !== "red") return "Wait for current push checks";
  if (h.scanPage !== undefined) return "Wait for earlier push attempts";
  if (h.open.length !== 1)
    return "Separate independent failures before commissioning a repair";
  const i = h.open[0]!;
  if (!h.good || h.good === h.tip)
    return "Check for flaky results and establish a known good baseline";
  const signal = h.run?.signals?.[i.job];
  if (!signal || i.key !== JSON.stringify([i.job, signal]))
    return "Inspect CI infrastructure, prerequisites and missing source annotations";
  if (i.first.id === i.last.id || i.first.sha === i.last.sha)
    return "Substantiate failure on a second independent push";
  return "Review scope and authorize a minimal regression repair";
}

export function coordinate(
  q: Queue,
  project: string,
  policy: Authority,
  now: number,
  existing: (g: Grant) => string | undefined,
  eligible: (t: Task) => boolean,
) {
  if (!policy.protect || q.paused(project)) return;
  const h = current(q, project);
  const i = h?.open[0];
  if (!h) return;
  if (!i) {
    const old = effort(q, project);
    if (
      old &&
      h.status === "green" &&
      old.tip !== h.tip &&
      !old.reason.startsWith("Verified recovery")
    ) {
      const delivered =
        old.root &&
        q.db
          .prepare("SELECT 1 FROM deliveries WHERE root=? AND stage='merged'")
          .get(old.root);
      const reason =
        "Verified recovery on " +
        h.tip +
        " after " +
        (delivered ? "managed integration" : "external or operator action");
      q.tx(() => {
        if (
          q.db
            .prepare("UPDATE controls SET value=? WHERE name=? AND value=?")
            .run(
              JSON.stringify({ ...old, reason }),
              "main-effort:" + project,
              JSON.stringify(old),
            ).changes
        ) {
          q.event("main-" + project, reason);
          const latest = current(q, project);
          if (
            old.root &&
            h.run &&
            h.run.sha === h.tip &&
            h.good === h.tip &&
            latest?.at === h.at &&
            latest.tip === h.tip &&
            latest.status === "green" &&
            latest.run?.id === h.run.id &&
            latest.run.attempt === h.run.attempt
          ) {
            recordOutcome(q.db, old.root, {
              kind: "objective",
              code: "target-green",
              link: old.incident,
              candidate: h.tip,
              actor: "external",
            });
          }
        }
      });
    }
    return;
  }
  const incident = incidentId(project, i),
    key = "main-effort:" + project;
  const old = effort(q, project);
  let reason = diagnosis(h);
  let task: Task | undefined;
  const g = policy.repair;
  if (old?.incident === incident && old.root) {
    reason =
      old.tip !== h.tip
        ? "Target moved. Inspect existing recovery before any successor"
        : "Track repair through review, CI and verified push";
  } else if (
    g &&
    g.expires > now &&
    h.status === "red" &&
    h.scanPage === undefined &&
    h.open.length === 1 &&
    h.good &&
    h.good !== h.tip &&
    i.first.id !== i.last.id &&
    i.first.sha !== i.last.sha &&
    i.last.sha === h.tip &&
    h.run?.signals?.[i.job] === g.signal &&
    i.key === JSON.stringify([i.job, g.signal]) &&
    /^[a-f0-9]{64}$/.test(g.signal) &&
    g.paths.length &&
    autonomy(project) !== "directed" &&
    spec(project).automaticDelivery
  ) {
    try {
      const prior = existing(g);
      if (prior) reason = prior;
      else {
        const candidate: Task = {
          id: "main-fix-" + incident.slice(0, 24),
          project,
          base: h.tip,
          kind: "build",
          work: "goal",
          priority: -1,
          paths: g.paths,
          create: [],
          publish: true,
          objective:
            "Restore the failing " +
            i.job +
            " job on the verified target. Reproduce the failure before editing and show it passing afterwards. Make only the smallest correction within the authorized files. Preserve assertions, coverage, policies and checks. Block on ambiguous intent, missing prerequisites or infrastructure problems. Evidence " +
            i.last.link +
            " compared with " +
            h.good,
        };
        if (eligible(candidate)) {
          task = candidate;
          reason = "Track repair through review, CI and verified push";
        } else
          reason = "Check trusted tip, competing work and verification image";
      }
    } catch {
      reason =
        "Verify GitHub access, trusted base and prerequisites before repair";
    }
  }
  q.tx(() => {
    const latest = current(q, project);
    if (latest?.at !== h.at || latest.tip !== h.tip || q.paused(project))
      return;
    const prior = effort(q, project);
    const e: Effort =
      prior?.incident === incident ? prior : { incident, reason };
    if (!e.root && task) {
      // Match every failed run, including those replayed before the first coordination.
      // Keep linked jobs until they finish, but check paths against the current grant.
      const links = incidentLinks(i);
      const previous = new Set(e.linkedJobs);
      const linkedJobs: string[] = [];
      let match: string | undefined;
      for (const job of q.db
        .prepare(
          `SELECT id, task, EXISTS(
             SELECT 1 FROM json_each(jobs.task,'$.paths') p
             WHERE p.value COLLATE NOCASE IN (SELECT value FROM json_each(?))
           ) AS overlap
           FROM jobs WHERE project=? AND status NOT IN ('complete','closed')
           AND json_extract(task,'$.kind')='build'`,
        )
        .iterate(JSON.stringify(task.paths), project)) {
        const id = String(job.id);
        const linked =
          previous.has(id) ||
          String(job.task)
            .match(runReference)
            ?.some((url) => links.has(url));
        if (linked) linkedJobs.push(id);
        if (linked || job.overlap) match ??= id;
      }
      e.linkedJobs = linkedJobs;
      if (match !== undefined) {
        reason = "Inspect matching job " + match;
        task = undefined;
      }
    }
    if (!e.root && task) {
      // A queued product repair inherits paths as context until bindOutput
      // fixes its file list. Only a known disjoint scope can wait behind us.
      const conflict = q.db
        .prepare(
          `SELECT 1 FROM jobs WHERE project=? AND json_extract(task,'$.kind')='build'
           AND (status IN ('running','verifying','review')
             OR (status='queued' AND (
               coalesce(json_array_length(task,'$.paths'),0)=0
               OR (json_extract(task,'$.work') IS NOT NULL
                 AND EXISTS (SELECT 1 FROM deliveries WHERE job=jobs.id AND stage='repairing')
                 AND NOT EXISTS (SELECT 1 FROM controls WHERE name='binding:'||jobs.id))
             )))`,
        )
        .get(project);
      if (!conflict) {
        q.add(task);
        e.root = task.id;
        e.tip = h.tip;
        e.grant = hash(JSON.stringify(g));
      } else
        reason = "Check competing project writer before commissioning recovery";
    }
    e.reason = reason;
    q.db
      .prepare("INSERT OR REPLACE INTO controls VALUES(?,?)")
      .run(key, JSON.stringify(e));
    for (const open of h.open)
      alertIncident(q, project, spec(project).branch, open);
  });
}
function competing(api: Endpoint, g: Grant, link: string) {
  const items = api<
    {
      number: number;
      title: string;
      body: string | null;
      pull_request?: unknown;
    }[]
  >("issues?state=open&per_page=100");
  if (items.length >= 100)
    return "Complete issue and PR inventory before recovery";
  for (const item of items) {
    const text = item.title + " " + item.body;
    const match =
      text.includes(link) ||
      g.paths.some((p) => text.includes(p.split("/").at(-1)!)) ||
      /fix.*(?:broken main|main CI)/i.test(item.title);
    if (match)
      return (
        "Inspect existing " +
        (item.pull_request ? "PR" : "issue") +
        " #" +
        item.number
      );
    if (item.pull_request) {
      const files = api<{ filename: string }[]>(
        "pulls/" + item.number + "/files?per_page=100",
      );
      if (
        files.length >= 100 ||
        files.some((f) => g.paths.includes(f.filename))
      )
        return "Inspect competing PR #" + item.number;
    }
  }
}
// Offline qualification supplies the entire retest environment. It cannot
// select a live publisher, inherit rollout grants or commission a repair.
export function recoverTargets(
  q: Queue,
  active: () => boolean,
  offline?: (
    project: string,
  ) => (RetestInputs & { protect: boolean; retest: RetestPolicy }) | undefined,
) {
  for (const project of projectNames) {
    const inputs = offline?.(project);
    if (offline && !inputs) continue;
    const policy: Authority | undefined = inputs
      ? { protect: inputs.protect, retest: inputs.retest }
      : rollout[project];
    if (!policy?.protect || !active()) continue;
    const h = current(q, project);
    if (!h) continue;
    if (policy.retest && h.status === "green")
      checkRecovered(q, project, policy.retest, active, inputs);
    const api = inputs ? inputs.api : github(project, active);
    try {
      coordinate(
        q,
        project,
        policy,
        inputs ? inputs.clock() : Date.now(),
        (g) => competing(api, g, h.open[0]!.first.link),
        (t) =>
          trustedTip(project) === t.base &&
          prepare(q, t, true) === "eligible" &&
          active(),
      );
    } catch {
      q.event(
        "main-" + project,
        "Check incident policy and recovery prerequisites",
      );
    }
  }
}
