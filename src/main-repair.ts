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

import {
  installedRecovery,
  type Authority,
  type Grant,
} from "./recovery-policy.ts";
import { route } from "./native-queue.ts";
export type { Authority } from "./recovery-policy.ts";
export function authority(project: string): Authority {
  return (
    installedRecovery(project) ?? {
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
  const explicit = policy ?? installedRecovery(project);
  policy = explicit ?? {
    protect: spec(project).automaticDelivery && !!targetFor(project),
  };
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
    !matchesGrant(h, policy.repair, now) ||
    e?.grant !== hash(JSON.stringify(policy.repair)) ||
    recoveryRoot(q, project) !== root
  );
}
function matchesGrant(h: Health, grant: Grant, now: number) {
  // Simulated grants predate installation bindings.
  if (!grant.identity) return true;
  const incident = h.open[0];
  return (
    !!incident &&
    h.status === "red" &&
    h.open.length === 1 &&
    h.scanPage === undefined &&
    h.next >= now &&
    h.tip === grant.tip &&
    incident.job === grant.job &&
    incident.last.sha === h.tip &&
    incident.key === JSON.stringify([incident.job, grant.signal]) &&
    h.run?.sha === h.tip &&
    h.run.id === incident.last.id &&
    h.run.attempt === incident.last.attempt &&
    h.run.jobs[incident.job] === "failure" &&
    h.run.signals?.[incident.job] === grant.signal
  );
}
export function checkRepairPaths(
  q: Queue,
  project: string,
  root: string,
  paths: string[],
  base?: string,
) {
  if (!root.startsWith("main-fix-")) return;
  const policy = authority(project),
    grant = policy.repair;
  if (
    !grant ||
    blocked(q, project, root, policy) ||
    (base !== undefined && grant.tip !== base) ||
    !paths.length ||
    paths.some((path) => !grant.paths.includes(path))
  )
    throw Error("Main repair permission or scope changed. Inspect incident");
}
export function checkRepair(
  q: Queue,
  project: string,
  root: string,
  paths: string[],
  patch: string,
) {
  if (!root.startsWith("main-fix-")) return;
  checkRepairPaths(q, project, root, paths);
  checkRepairPatch(paths, patch);
}

// A test repair may supply one missing static output for an existing port.
// Require the complete small fixture literal in unchanged hunk context.
// Reject other shapes for inspection, including edits to existing values.
function fixtureHunk(path: string, body: string) {
  const [range, ...lines] = body.split("\n");
  if (lines.at(-1) === "") lines.pop();
  const hunk = /^@@ -([1-9]\d*),([1-9]\d*) \+\1,([1-9]\d*) @@(?: .*)?$/.exec(
    range ?? "",
  );
  if (
    !hunk ||
    Number(hunk[2]) !== lines.length - 1 ||
    Number(hunk[3]) !== lines.length
  )
    return false;
  const added = lines.findIndex((line) => line.startsWith("+"));
  if (
    added < 2 ||
    added + 1 >= lines.length ||
    lines.some((line, index) => index !== added && !line.startsWith(" "))
  )
    return false;
  const literal = lines
    .slice(added - 2, added + 2)
    .map((line) => line.slice(1).replace(/^[ \t]+|[ \t]+$/g, ""))
    .join("\n");
  if (path.endsWith(".py"))
    return /^[A-Za-z_]\w* = \{\n"ports": \["([A-Za-z]\w{0,63})"\],\n"outputs": \{"\1": "[A-Za-z0-9_-]{1,128}"\},\n\}$/.test(
      literal,
    );
  return /^const [A-Za-z_]\w* = \{\nports: \["([A-Za-z]\w{0,63})"\],\noutputs: \{ \1: "[A-Za-z0-9_-]{1,128}" \},\n\};$/.test(
    literal,
  );
}

// Pure content validation confers no permission. checkRepair independently
// checks the live grant and incident before calling this validator.
export function checkRepairPatch(paths: string[], patch: string) {
  const reject = () => {
    throw Error("Main repair scope or coverage changed. Inspect incident");
  };
  if (!patch || patch.length > 12000 || /[\0\r\u2028\u2029]/.test(patch))
    reject();
  const headers = new Set<string>();
  let fixtureSeen = false;
  for (const section of patch.split(/\n(?=diff --git )/)) {
    const header =
      /^diff --git a\/(\S+) b\/\1\nindex [a-f0-9]+\.\.[a-f0-9]+ 100644\n--- a\/\1\n\+\+\+ b\/\1\n/.exec(
        section,
      );
    if (!header) return reject();
    const path = header[1]!;
    if (!paths.includes(path) || headers.has(path)) reject();
    headers.add(path);
    const changes = section.slice(header[0].length);
    const testFile =
      /(?:^|[\/_.-])(?:tests?|specs?|fixtures?)(?:[\/_.-]|$)/i.test(path) ||
      /(?:^|\/)test[^/]*\.py$/i.test(path) ||
      /(?:Test|Spec|Fixture)s?\.|(?:^|\/)(?:test|spec|fixture)[A-Z]/.test(path);
    if (testFile) {
      if (fixtureSeen || !fixtureHunk(path, changes)) reject();
      fixtureSeen = true;
    }
    if (
      !changes.startsWith("@@ ") ||
      !/^[+-]/m.test(changes) ||
      /^[+-].*(?:\b(?:assert|expect|skip|todo|only|xfail|ignore|describe|it|test)\b|@ts-|eslint-disable)/im.test(
        changes,
      )
    )
      reject();
  }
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
  authorized: () => boolean = () => true,
) {
  if (!policy.protect || q.paused(project) || !authorized()) return;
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
    matchesGrant(h, g, now) &&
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
          paths: [...g.paths],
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
    if (
      latest?.at !== h.at ||
      latest.tip !== h.tip ||
      q.paused(project) ||
      !authorized() ||
      (task &&
        g &&
        (!matchesGrant(latest, g, now) ||
          latest.open.length !== 1 ||
          incidentId(project, latest.open[0]!) !== incident))
    )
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
        if (!authorized() || q.paused(project)) return;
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
type RecoveryIO = {
  resolve: (project: string) => Authority | undefined;
  clock: () => number;
  api: (project: string, active: () => boolean) => Endpoint;
  eligible: (task: Task) => boolean;
};
// Both production and qualification exercise the same dispatch and final
// authorization checks. There are no live defaults for injected dependencies.
export function dispatchRecovery(
  q: Queue,
  active: () => boolean,
  io: RecoveryIO,
) {
  for (const project of projectNames) {
    if (!active()) return;
    const policy = io.resolve(project);
    if (!policy?.protect || q.paused(project)) continue;
    const h = current(q, project);
    if (!h) continue;
    const permitted = (kind: "repair" | "retest") => {
      const grant = policy[kind];
      if (!active() || q.paused(project) || !grant) return false;
      const live = io.resolve(project);
      const now = io.clock();
      const latest = current(q, project);
      return (
        !!live?.protect &&
        live[kind] === grant &&
        Number.isSafeInteger(now) &&
        now >= 0 &&
        typeof grant.expires === "number" &&
        Number.isSafeInteger(grant.expires) &&
        grant.expires > now &&
        !!latest &&
        latest.at === h.at &&
        latest.tip === h.tip &&
        latest.status === h.status &&
        latest.scanPage === undefined &&
        Number.isSafeInteger(latest.next) &&
        latest.next >= now &&
        (kind !== "repair" || h.status !== "red" || h.next >= now)
      );
    };
    try {
      if (policy.retest && h.status === "green") {
        const allowed = () => permitted("retest");
        if (allowed())
          checkRecovered(q, project, policy.retest, allowed, {
            api: io.api(project, allowed),
            queue: route(project),
            clock: io.clock,
          });
      }
      if (!policy.repair) continue;
      const allowed = () => permitted("repair");
      if (!allowed()) continue;
      coordinate(
        q,
        project,
        policy,
        io.clock(),
        (grant) =>
          competing(io.api(project, allowed), grant, h.open[0]!.first.link),
        (task) => allowed() && io.eligible(task) && allowed(),
        allowed,
      );
    } catch {
      q.event(
        "main-" + project,
        "Check incident policy and recovery prerequisites",
      );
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
  if (!offline)
    return dispatchRecovery(q, active, {
      resolve: installedRecovery,
      clock: Date.now,
      api: github,
      eligible: (task) =>
        trustedTip(task.project) === task.base &&
        prepare(q, task, true) === "eligible",
    });
  for (const project of projectNames) {
    const inputs = offline(project);
    if (!inputs?.protect || !active()) continue;
    const policy: Authority = { protect: true, retest: inputs.retest };
    const h = current(q, project);
    if (!h) continue;
    if (policy.retest && h.status === "green")
      checkRecovered(q, project, policy.retest, active, inputs);
    try {
      coordinate(
        q,
        project,
        policy,
        inputs.clock(),
        () => undefined,
        () => false,
        active,
      );
    } catch {
      q.event(
        "main-" + project,
        "Check incident policy and recovery prerequisites",
      );
    }
  }
}
