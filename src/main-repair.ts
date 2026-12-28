import { recordOutcome } from "./outcomes.ts";
import { changedPaths, type ChangedFile } from "./github.ts";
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
  targetKey,
  type Evidence,
  type Incident,
  type Health,
} from "./main-health.ts";
import { targetFor } from "./watch-main.ts";
import { autonomy, spec, projectNames } from "./registry.ts";
import type { Task } from "./policy.ts";
import type { Queue } from "./state.ts";
import { github, type Endpoint } from "./publisher.ts";
import { trustedTip, prepare } from "./intake.ts";
import { operator } from "./discussion.ts";
import { unprovenRetryRoot } from "./preflight.ts";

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
type Recovery = {
  kind: "automatic" | "operator-assisted" | "external" | "unresolved";
  evidence: Evidence;
  root?: string;
  pr?: number;
};
type Competition = string | { reason: string; operatorPR?: number };
type Effort = {
  incident: string;
  reason: string;
  before?: Evidence;
  linkedJobs?: string[];
  operatorRoots?: string[];
  operatorPRs?: number[];
  recovery?: Recovery;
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
function assignmentPin(q: Queue, project: string, root: string) {
  return q.db
    .prepare("SELECT value FROM controls WHERE name=?")
    .get("main-assignment:" + project + ":" + root)?.value;
}
// Keep the proof requirement even after a successor replaces the live effort.
export function pinnedRepair(q: Queue, project: string, root: string) {
  return (
    root.startsWith("main-fix-") ||
    assignmentPin(q, project, root) !== undefined
  );
}
// The reservation walk checks each predecessor's persistent pin directly.
// An unprovable detached root inherits restrictions, never permission.
export function managedRepair(q: Queue, project: string, root: string) {
  return pinnedRepair(q, project, root) || unprovenRetryRoot(q, project, root);
}
function ownsRepair(q: Queue, project: string, e: Effort) {
  if (!e.root || unprovenRetryRoot(q, project, e.root)) return false;
  return e.root.startsWith("main-fix-")
    ? e.root === "main-fix-" + e.incident.slice(0, 24)
    : !!e.operatorRoots?.includes(e.root) &&
        assignmentPin(q, project, e.root) === e.incident;
}
export function recoveryRoot(q: Queue, project: string) {
  const e = effort(q, project);
  if (!e?.root || e.recovery || !ownsRepair(q, project, e)) return;
  const h = current(q, project);
  if (
    h?.status === "red" &&
    h.tip === e.tip &&
    h.open.length === 1 &&
    classify(h).kind === "regression" &&
    e.before?.link === h.open[0]!.last.link &&
    e.incident === incidentId(project, h.open[0]!) &&
    // A restored job may already have been repinned. Once a delivery
    // exists its current build, including a retry, owns the assignment.
    q.db
      .prepare(
        `SELECT 1 FROM jobs WHERE project=? AND json_extract(task,'$.base')=?
         AND id=coalesce((SELECT job FROM deliveries WHERE root=?),?)`,
      )
      .get(project, h.tip, e.root, e.root)
  )
    return e.root;
}

// Cached incident health cannot establish that main is still at the
// commissioned revision after checkout or guest provisioning.
export function checkRepairTip(
  q: Queue,
  t: Task,
  root: string,
  readTip = trustedTip,
) {
  if (!managedRepair(q, t.project, root)) return;
  const e = effort(q, t.project);
  if (e?.root !== root || e.tip !== t.base || readTip(t.project) !== t.base)
    throw Error("Main repair requires the authorized base");
}

// Call only for a known managed assignment. Losing its operator pin must
// never turn an in-progress repair into ordinary work.
export function requireRepairAuthority(q: Queue, t: Task, root: string) {
  if (
    !managedRepair(q, t.project, root) ||
    t.create?.length ||
    t.remove?.length
  )
    throw Error("Main repair no longer authorized. Reassess the incident");
  checkRepairPaths(q, t.project, root, t.paths, t.base);
}

// A remote tip lookup can outlast the grant. Keep the lookup outside
// SQLite transactions and check local authority again at commit.
export function requireLiveRepair(
  q: Queue,
  t: Task,
  root: string,
  readTip = trustedTip,
) {
  requireRepairAuthority(q, t, root);
  checkRepairTip(q, t, root, readTip);
  requireRepairAuthority(q, t, root);
}

// Capture the managed role before any slow work. A disappearing pin must
// revoke this verification, even if the delivery now owns another job.
export function repairVerification(
  q: Queue,
  t: Task,
  root: string,
  active: () => boolean,
  readTip = trustedTip,
) {
  if (!managedRepair(q, t.project, root)) return;
  return () => {
    if (!active() || q.paused(t.project)) throw Error("Main repair paused");
    requireLiveRepair(q, t, root, readTip);
    const owner = q.db
      .prepare("SELECT job FROM deliveries WHERE project=? AND root=?")
      .get(t.project, root);
    if (!active() || q.paused(t.project) || (owner?.job ?? root) !== t.id)
      throw Error("Main repair reservation changed");
  };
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
  const repair = managedRepair(q, project, root);
  if (!repair && !policy.protect) return false;
  const h = current(q, project);
  // Ordinary integration holds start on confirmed failure. Keep stricter
  // admission for projects explicitly enrolled in managed recovery.
  if (!h) return repair || !!explicit;
  if (!repair) return h.open.length > 0;
  const e = effort(q, project);
  return (
    !policy.protect ||
    h.at > now ||
    h.next <= now ||
    !policy.repair ||
    policy.repair.expires <= now ||
    policy.repair.assignment !==
      (root.startsWith("main-fix-") ? undefined : root) ||
    !matchesGrant(h, policy.repair, now) ||
    e?.grant !== hash(JSON.stringify(policy.repair)) ||
    recoveryRoot(q, project) !== root
  );
}
export function requireRepairProof(
  q: Queue,
  project: string,
  root: string,
  job: string,
  base: string,
  patch: string,
) {
  if (!managedRepair(q, project, root)) return;
  const e = effort(q, project);
  const row = q.db
    .prepare("SELECT value FROM controls WHERE name=?")
    .get("main-proof:" + job);
  const proof = row && JSON.parse(String(row.value));
  if (
    !proof ||
    proof.version !== 2 ||
    !e?.before ||
    !ownsRepair(q, project, e) ||
    e.root !== root ||
    e.tip !== base ||
    e.recovery ||
    proof.root !== root ||
    proof.project !== project ||
    proof.subject !== job ||
    proof.base !== base ||
    proof.patch !== patch ||
    !/^[a-f0-9]{64}$/.test(patch) ||
    proof.beforeStatus !== 1 ||
    proof.afterStatus !== 0 ||
    !/^[a-f0-9]{64}$/.test(proof.before) ||
    !/^[a-f0-9]{64}$/.test(proof.after) ||
    proof.before === proof.after ||
    typeof proof.source !== "string" ||
    !proof.source ||
    !q.db
      .prepare(
        "SELECT 1 FROM panel_results WHERE job=? AND subject=? AND role='challenge' AND decision='complete'",
      )
      .get(proof.job, job)
  )
    throw Error(
      "Managed repair lacks independent before/after evidence for this exact candidate",
    );
}
export function changesCoverage(paths: string[], patch: string) {
  const isFixture = (path: string) =>
    /(?:^|\/)(?:tests?|__tests__|test_[^/]+\.py)(?:\/|$)|\.(?:test|spec)\.[jt]sx?$/i.test(
      path,
    );
  const hasFixture = paths.some(isFixture);
  let fixture = hasFixture;
  let hunk = false;
  for (const line of patch.split("\n")) {
    if (line.startsWith("diff --git ")) {
      hunk = false;
      const path = paths.find((p) => line === `diff --git a/${p} b/${p}`);
      fixture = path === undefined ? hasFixture : isFixture(path);
    }
    if (line.startsWith("@@ ")) hunk = true;
    // A tracked test's filename is metadata. Never exempt a line inside a hunk.
    if (
      !hunk &&
      paths.some((p) => line === "--- a/" + p || line === "+++ b/" + p)
    )
      continue;
    // A passing case name cannot establish that its body still runs.
    // Reject changed control flow and comment delimiters in managed fixtures.
    if (
      fixture &&
      /^[+-].*(?:\b(?:return|break|continue|if|else|elif|switch|case|while|for|try|catch|except|finally|throw|raise|yield|function|def|lambda)\b|=>|&&|\|\||\?|\/\/|\/\*|\*\/|#)/.test(
        line,
      )
    )
      return true;
    if (
      /^[+-].*(?:\b(?:assert|expect|skip|todo|only|xfail|ignore|describe|it|test)\b|@ts-|eslint-disable)/i.test(
        line,
      )
    )
      return true;
  }
  return false;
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
  if (!managedRepair(q, project, root)) return;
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
  if (!managedRepair(q, project, root)) return;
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
export function classify(h: Health) {
  const result = (
    kind:
      | "infrastructure"
      | "flaky"
      | "prerequisites"
      | "ambiguous"
      | "pending"
      | "regression",
    reason: string,
  ) => ({ kind, reason });
  if (h.status === "unavailable")
    return result(
      "infrastructure",
      "Check GitHub access and CI availability before diagnosis",
    );
  if (h.status !== "red" || h.scanPage !== undefined)
    return result(
      "pending",
      "Wait for current push checks and earlier attempts",
    );
  if (h.open.length !== 1)
    return result(
      "ambiguous",
      "Separate independent failures and confirm intended behavior",
    );
  const i = h.open[0]!,
    run = h.run;
  if (i.barrier === "infrastructure" || run?.jobs[i.job] === "timed_out")
    return result(
      "infrastructure",
      "Inspect runner, service and timeout evidence before any code change",
    );
  if (i.barrier === "prerequisites")
    return result(
      "prerequisites",
      "Restore missing dependencies or environment prerequisites and verify the same revision",
    );
  if (
    i.barrier === "flaky" ||
    h.good === h.tip ||
    i.first.sha === h.good ||
    (h.good && i.bases?.includes(h.good))
  )
    return result(
      "flaky",
      "Conflicting results on unchanged code. Investigate nondeterminism before repair",
    );
  if (
    !h.goodEvidence ||
    h.goodEvidence.sha !== h.good ||
    !i.previousGreen ||
    i.previousGreen.link !== h.goodEvidence.link ||
    i.first.id <= h.goodEvidence.id
  )
    return result(
      "prerequisites",
      "Establish a verified earlier green baseline for this workflow",
    );
  const signal = run?.signals?.[i.job];
  if (
    !run ||
    run.event !== "push" ||
    run.sha !== h.tip ||
    run.id !== i.last.id ||
    run.attempt !== i.last.attempt ||
    run.jobs[i.job] !== "failure" ||
    i.last.sha !== h.tip ||
    h.evidence?.link !== i.last.link ||
    !signal ||
    !/^[a-f0-9]{64}$/.test(signal) ||
    i.key !== JSON.stringify([i.job, signal])
  )
    return result(
      "ambiguous",
      "Inspect missing or inconsistent source evidence and confirm intended behavior",
    );
  if (i.first.id >= i.last.id || i.first.sha === i.last.sha)
    return result(
      "pending",
      "Substantiate failure on a second independent push",
    );
  return result(
    "regression",
    "Matching failures on distinct pushes after verified green. Confirm intended behavior and exact repair scope",
  );
}
export function diagnosis(h: Health) {
  return classify(h).reason;
}

// A result is attributed only to the verified target commit. A merged
// delivery, a related issue or a matching path alone proves no recovery.
export function recordIntegration(
  q: Queue,
  e: {
    project: string;
    root: string;
    job: string;
    head: string;
    digest: string;
    base: string;
    pr: number;
  },
  sha: string,
) {
  const current = effort(q, e.project);
  if (
    !current ||
    current.recovery ||
    (current.root !== e.root && !current.operatorRoots?.includes(e.root))
  )
    return;
  q.db.prepare("INSERT OR REPLACE INTO controls VALUES(?,?)").run(
    "main-result:" + e.project + ":" + e.root,
    JSON.stringify({
      incident: current.incident,
      root: e.root,
      job: e.job,
      head: e.head,
      digest: e.digest,
      base: e.base,
      pr: e.pr,
      sha,
    }),
  );
}

function uncertainWrite(q: Queue, project: string, root: string, job: string) {
  return (
    !!q.db
      .prepare("SELECT 1 FROM controls WHERE name IN (?,?,?,?,?)")
      .get(
        "freeze:" + root,
        "ambiguous:" + job,
        "ambiguous-notice:" + root,
        "integration-investigate:" + job,
        "repair-sync:" + job,
      ) ||
    (q.hasTable("merge_entries") &&
      !!q.db
        .prepare("SELECT 1 FROM merge_entries WHERE project=? AND job=?")
        .get(project, job))
  );
}

function verifiedClosure(q: Queue, project: string, e: Effort, now: number) {
  const target = targetFor(project);
  if (!target) return;
  const h = health(q, target),
    run = h?.run;
  if (
    !h ||
    !h.goodEvidence ||
    h.goodEvidence.sha !== h.good ||
    h.scanPage !== undefined ||
    h.at > now ||
    h.next <= now ||
    !run ||
    run.event !== "push" ||
    run.workflow !== target.workflow ||
    run.sha !== h.tip ||
    !h.evidence ||
    h.evidence.sha !== h.tip ||
    h.evidence.id !== run.id ||
    h.evidence.attempt !== run.attempt ||
    (h.tipAttempt?.sha === h.tip &&
      (h.tipAttempt.id > run.id ||
        (h.tipAttempt.id === run.id && h.tipAttempt.attempt > run.attempt)))
  )
    return;
  const green = h.goodEvidence;
  if (h.status === "green") {
    if (
      h.open.length ||
      h.good !== h.tip ||
      h.evidence.link !== green.link ||
      green.id !== run.id ||
      green.attempt !== run.attempt ||
      (run.conclusion !== undefined && run.conclusion !== "success") ||
      !target.jobs.every((job) => run.jobs[job] === "success")
    )
      return;
  } else {
    // A fresh successor can corroborate a historical closure without ever
    // clearing the successor's hold. Only #15's recorded green is a boundary.
    if (
      h.status !== "red" ||
      !h.open.length ||
      !h.open.some(
        (i) =>
          i.last.link === h.evidence?.link &&
          (run.jobs[i.job] === "failure" || run.jobs[i.job] === "timed_out"),
      ) ||
      h.open.some(
        (i) =>
          incidentId(project, i) === e.incident ||
          i.previousGreen?.link !== green.link ||
          i.previousGreen.sha !== green.sha ||
          i.first.id < green.id ||
          (i.first.id === green.id && i.first.attempt <= green.attempt),
      )
    )
      return;
  }
  for (const row of q.db
    .prepare(
      "SELECT incident,recovery FROM incident_history WHERE target=? ORDER BY rowid DESC",
    )
    .iterate(targetKey(target))) {
    const incident: Incident = JSON.parse(String(row.incident));
    if (incidentId(project, incident) !== e.incident) continue;
    const recovery: Evidence = JSON.parse(String(row.recovery));
    if (
      recovery.id < incident.last.id ||
      (recovery.id === incident.last.id &&
        recovery.attempt <= incident.last.attempt) ||
      recovery.id > green.id ||
      recovery.at > h.at ||
      recovery.link !==
        `https://github.com/${target.repo}/actions/runs/${recovery.id}/attempts/${recovery.attempt}` ||
      (recovery.id === green.id &&
        (recovery.attempt > green.attempt || recovery.sha !== green.sha))
    )
      return;
    if (
      e.before &&
      (!incidentLinks(incident).has(e.before.link) || e.before.sha !== e.tip)
    )
      return;
    if (
      e.root &&
      (!e.tip ||
        !ownsRepair(q, project, e) ||
        !e.grant ||
        (!e.before && ![incident.first.sha, incident.last.sha].includes(e.tip)))
    )
      return;
    return {
      recovery,
      status: h.status,
      tip: h.tip,
      at: h.at,
      run: run.id,
      attempt: run.attempt,
    };
  }
}

// Retire only the local reservation. Leave the remote PR, branch, review
// evidence, operator controls and all potentially submitted writes intact.
function retireCI(
  q: Queue,
  project: string,
  e: Effort,
  recovery: Evidence,
  now: number,
) {
  if (!e.root || !e.tip) return;
  const d = q.db
    .prepare(
      `SELECT d.*,j.task,j.status FROM deliveries d JOIN jobs j ON j.id=d.job AND j.project=d.project
    WHERE d.project=? AND d.root=? AND d.stage='ci'`,
    )
    .get(project, e.root);
  if (
    !d ||
    !d.pr ||
    !d.head ||
    !d.tree ||
    !d.digest ||
    d.status !== "ready" ||
    uncertainWrite(q, project, e.root, String(d.job))
  )
    return;
  const task: Task = JSON.parse(String(d.task));
  if (
    task.kind !== "build" ||
    task.project !== project ||
    task.id !== d.job ||
    task.base !== e.tip
  )
    return;
  if (
    q.db
      .prepare(
        `UPDATE deliveries SET stage='held',updated=? WHERE project=? AND root=? AND job=? AND stage='ci' AND head=? AND tree=? AND digest=? AND pr=? AND updated=?`,
      )
      .run(
        now,
        project,
        e.root,
        task.id,
        d.head,
        d.tree,
        d.digest,
        d.pr,
        d.updated!,
      ).changes
  )
    q.notice(
      task.id,
      "Obsolete main repair held after verified target recovery " +
        recovery.link +
        ". Operator should inspect PR #" +
        d.pr +
        " before closing it. No GitHub write was made.",
    );
}

export function settleRecovery(
  q: Queue,
  project: string,
  now: number,
  api?: Endpoint,
) {
  if (q.paused(project)) return;
  const old = effort(q, project);
  if (!old) return;
  const closure = verifiedClosure(q, project, old, now);
  if (!closure) return;
  const { recovery } = closure;
  let operatorPR: number | undefined;
  let unknownPR = false;
  if (!old.recovery || old.recovery.kind === "unresolved") {
    for (const pr of old.operatorPRs ?? []) {
      if (!api) {
        unknownPR = true;
        continue;
      }
      try {
        const p = api<{
          number: number;
          user: { id: number };
          base: { ref: string; repo: { id: number; full_name: string } };
          merged: boolean;
          state: string;
          merge_commit_sha: string | null;
        }>("pulls/" + pr);
        const target = targetFor(project)!;
        if (
          p.number !== pr ||
          p.user.id !== operator ||
          p.base.ref !== target.branch ||
          p.base.repo.id !== target.repositoryId ||
          p.base.repo.full_name !== target.repo
        ) {
          unknownPR = true;
          continue;
        }
        if (
          p.merged &&
          p.state === "closed" &&
          p.merge_commit_sha === recovery.sha
        )
          operatorPR = pr;
      } catch {
        unknownPR = true;
      }
    }
  }
  q.tx(() => {
    if (
      q.paused(project) ||
      JSON.stringify(effort(q, project)) !== JSON.stringify(old) ||
      JSON.stringify(verifiedClosure(q, project, old, now)) !==
        JSON.stringify(closure)
    )
      return;
    retireCI(q, project, old, recovery, now);
    if (old.recovery && old.recovery.kind !== "unresolved") return;
    let outcome: Recovery = operatorPR
      ? { kind: "operator-assisted", evidence: recovery, pr: operatorPR }
      : { kind: unknownPR ? "unresolved" : "external", evidence: recovery };
    for (const root of new Set([
      ...(old.operatorRoots ?? []),
      ...(old.root ? [old.root] : []),
    ])) {
      const d = q.db
        .prepare("SELECT * FROM deliveries WHERE project=? AND root=?")
        .get(project, root);
      if (!d) continue;
      const row = q.db
        .prepare("SELECT value FROM controls WHERE name=?")
        .get("main-result:" + project + ":" + root);
      const receipt = row && JSON.parse(String(row.value));
      if (
        d.stage === "merged" &&
        receipt?.incident === old.incident &&
        receipt.root === root &&
        receipt.job === d.job &&
        receipt.head === d.head &&
        receipt.digest === d.digest &&
        receipt.pr === d.pr &&
        receipt.sha === recovery.sha &&
        (root !== old.root || receipt.base === old.tip)
      ) {
        const assisted =
          root !== old.root ||
          !!old.operatorRoots?.includes(root) ||
          !!q.db
            .prepare("SELECT 1 FROM controls WHERE name IN (?,?)")
            .get("human:" + root, "approved:" + root);
        outcome = {
          kind: assisted ? "operator-assisted" : "automatic",
          evidence: recovery,
          root,
          pr: Number(d.pr),
        };
        break;
      }
      if (
        !operatorPR &&
        (["merging", "publishing", "sync"].includes(String(d.stage)) ||
          uncertainWrite(q, project, root, String(d.job)) ||
          (d.stage === "merged" && !receipt))
      )
        outcome = { kind: "unresolved", evidence: recovery };
    }
    if (JSON.stringify(old.recovery) === JSON.stringify(outcome)) return;
    const reason =
      "Verified recovery on " +
      recovery.sha +
      " · " +
      outcome.kind +
      " · " +
      recovery.link;
    const value = JSON.stringify({ ...old, recovery: outcome, reason });
    q.db
      .prepare("INSERT OR REPLACE INTO controls VALUES(?,?)")
      .run("main-recovery:" + project + ":" + old.incident, value);
    q.db
      .prepare("UPDATE controls SET value=? WHERE name=?")
      .run(value, "main-effort:" + project);
    q.event("main-" + project, reason);
    if (
      old.root &&
      !old.recovery &&
      !old.reason.startsWith("Verified recovery") &&
      closure.status === "green" &&
      old.tip !== closure.tip
    )
      recordOutcome(q.db, old.root, {
        kind: "objective",
        code: "target-green",
        link: old.incident,
        candidate: closure.tip,
        actor: "external",
      });
  });
}

function selectedAssignment(
  q: Queue,
  project: string,
  g: Grant,
  i: Incident,
  tip: string,
) {
  const id = g.assignment;
  if (
    !id ||
    managedRepair(q, project, id) ||
    uncertainWrite(q, project, id, id)
  )
    return;
  const row = q.db
    .prepare(
      `SELECT task FROM jobs WHERE project=? AND id=? AND status='queued'
    AND NOT EXISTS(SELECT 1 FROM deliveries WHERE root=? OR job=?)
    AND NOT EXISTS(SELECT 1 FROM controls WHERE name IN (?,?))`,
    )
    .get(project, id, id, id, "local:" + id, "superseded:" + id);
  if (!row) return;
  const t: Task = JSON.parse(String(row.task));
  const links = incidentLinks(i);
  if (
    t.id !== id ||
    t.project !== project ||
    t.kind !== "build" ||
    t.work !== "goal" ||
    t.base !== tip ||
    t.publish !== true ||
    t.parent ||
    t.subject ||
    t.create?.length ||
    !t.paths.length ||
    t.paths.some((p) => !g.paths.includes(p)) ||
    !t.objective.match(runReference)?.some((url) => links.has(url))
  )
    return;
  return t;
}

export function coordinate(
  q: Queue,
  project: string,
  policy: Authority,
  now: number,
  existing: (g: Grant) => Competition | undefined,
  eligible: (t: Task) => boolean,
  api?: Endpoint,
  authorized: () => boolean = () => true,
) {
  if (!policy.protect || q.paused(project) || !authorized()) return;
  const h = current(q, project);
  const i = h?.open[0];
  if (!h) return;
  if (!i) {
    if (h.status === "green") settleRecovery(q, project, now, api);
    return;
  }
  const incident = incidentId(project, i),
    key = "main-effort:" + project;
  const previous = effort(q, project);
  if (previous && previous.incident !== incident) {
    settleRecovery(q, project, now, api);
    if (
      q.paused(project) ||
      JSON.stringify(current(q, project)) !== JSON.stringify(h)
    )
      return;
  }
  const old = effort(q, project);
  let reason = diagnosis(h);
  let task: Task | undefined;
  let operatorPR: number | undefined;
  const g = policy.repair;
  const priorOutstanding =
    old &&
    old.incident !== incident &&
    (old.recovery?.kind === "unresolved" ||
      (old.root &&
        (!old.recovery ||
          q.db
            .prepare(
              "SELECT 1 FROM deliveries WHERE project=? AND root=? AND stage IN ('ci','publishing','merging','sync')",
            )
            .get(project, old.root))));
  if (priorOutstanding) {
    // A different failure after integration cannot erase ownership of the
    // preceding effort or commission a second writer before recovery.
    q.tx(() => {
      if (
        q.paused(project) ||
        JSON.stringify(current(q, project)) !== JSON.stringify(h) ||
        JSON.stringify(effort(q, project)) !== JSON.stringify(old)
      )
        return;
      q.db.prepare("UPDATE controls SET value=? WHERE name=?").run(
        JSON.stringify({
          ...old,
          reason:
            "Operator must reconcile the previous recovery and any reserved write before starting another repair. Current push " +
            i.last.link,
        }),
        key,
      );
      for (const open of h.open)
        alertIncident(q, project, spec(project).branch, open);
    });
    return;
  }
  if (old?.incident === incident && old.root) {
    const delivery = q.db
      .prepare("SELECT stage FROM deliveries WHERE project=? AND root=?")
      .get(project, old.root);
    reason =
      delivery?.stage === "merged" && h.status === "red"
        ? "Post-merge target still failing. Operator must inspect " +
          i.last.link +
          " before any successor"
        : old.tip !== h.tip
          ? "Target moved. Inspect existing recovery before any successor"
          : classify(h).kind !== "regression" ||
              old.before?.link !== i.last.link
            ? "Reassess existing repair. " + diagnosis(h)
            : "Track repair through review, CI and verified push";
  } else if (
    g &&
    g.expires > now &&
    h.at <= now &&
    h.next > now &&
    classify(h).kind === "regression" &&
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
      if (prior) {
        reason = typeof prior === "string" ? prior : prior.reason;
        if (typeof prior !== "string") operatorPR = prior.operatorPR;
      } else {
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
        const selected =
          g.assignment === undefined
            ? candidate
            : selectedAssignment(q, project, g, i, h.tip);
        if (selected && eligible(selected)) {
          task = selected;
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
      !latest ||
      JSON.stringify(latest) !== JSON.stringify(h) ||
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
    if (JSON.stringify(prior) !== JSON.stringify(old)) return;
    const e: Effort =
      prior?.incident === incident ? prior : { incident, reason };
    if (operatorPR)
      e.operatorPRs = [...new Set([...(e.operatorPRs ?? []), operatorPR])];
    {
      // Exact evidence links establish an association, never a transfer of
      // publication authority. Scope overlap only excludes a second writer.
      // Match every failed run, including those replayed before the first coordination.
      // Keep linked jobs until they finish, but check paths against the current grant.
      const links = incidentLinks(i);
      const previous = new Set(e.linkedJobs);
      const linkedJobs: string[] = [];
      const roots = new Set(e.operatorRoots);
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
        .iterate(JSON.stringify(g?.paths ?? []), project)) {
        const id = String(job.id);
        const delivery = q.db
          .prepare("SELECT root FROM deliveries WHERE project=? AND job=?")
          .get(project, id);
        const root = String(delivery?.root ?? id);
        if (root === e.root || managedRepair(q, project, root)) continue;
        const linked =
          previous.has(id) ||
          String(job.task)
            .match(runReference)
            ?.some((url) => links.has(url));
        if (linked || roots.has(root)) {
          linkedJobs.push(id);
          roots.add(root);
        }
        if (linked && id === root && id === g?.assignment && task?.id === id)
          continue;
        if (linked || roots.has(root) || job.overlap) match ??= id;
      }
      e.linkedJobs = linkedJobs;
      e.operatorRoots = [...roots];
      if (!e.root && match !== undefined) {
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
        if (g?.assignment !== undefined) {
          if (
            task.id !== g.assignment ||
            !e.operatorRoots?.includes(task.id) ||
            JSON.stringify(selectedAssignment(q, project, g, i, h.tip)) !==
              JSON.stringify(task)
          )
            return;
          q.db
            .prepare("INSERT INTO controls VALUES(?,?)")
            .run("main-assignment:" + project + ":" + task.id, incident);
        } else q.add(task);
        e.root = task.id;
        e.tip = h.tip;
        e.before = i.last;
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
function competing(
  api: Endpoint,
  g: Grant,
  incident: Incident,
): Competition | undefined {
  const links = incidentLinks(incident);
  const items = api<
    {
      number: number;
      title: string;
      body: string | null;
      pull_request?: unknown;
      user?: { id: number };
    }[]
  >("issues?state=open&per_page=100");
  if (items.length >= 100)
    return "Complete issue and PR inventory before recovery";
  for (const item of items) {
    const text = item.title + " " + item.body;
    const linked = text.match(runReference)?.some((url) => links.has(url));
    const match =
      linked ||
      g.paths.some((p) => text.includes(p.split("/").at(-1)!)) ||
      /fix.*(?:broken main|main CI)/i.test(item.title);
    if (match) {
      const reason =
        "Inspect existing " +
        (item.pull_request ? "PR" : "issue") +
        " #" +
        item.number;
      if (
        linked &&
        item.pull_request &&
        item.user?.id === operator &&
        Number.isSafeInteger(item.number) &&
        item.number > 0
      )
        return { reason, operatorPR: item.number };
      return reason;
    }
    if (item.pull_request) {
      const files = api<ChangedFile[]>(
        "pulls/" + item.number + "/files?per_page=100",
      );
      if (
        files.length >= 100 ||
        files.flatMap(changedPaths).some((path) => g.paths.includes(path))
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
        (grant) => competing(io.api(project, allowed), grant, h.open[0]!),
        (task) => allowed() && io.eligible(task) && allowed(),
        io.api(project, allowed),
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
        inputs.api,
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
