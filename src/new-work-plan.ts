import { installed } from "./writer.ts";
import { inherited } from "./commissioning.ts";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Queue } from "./state.ts";
import { data, run, stopFile } from "./host.ts";
import { cutoff, type Task } from "./policy.ts";
import { autonomy, observer, projects, spec } from "./registry.ts";
import { assignmentRoots } from "./decision-api.ts";
import { assignment } from "./pilot.ts";
import { pilotProject } from "./pilot-scope.ts";
import { boardOverview, ensureMirror } from "./projects.ts";
import {
  detail,
  intakeFlag,
  openPulls,
  planIssue,
  prepare,
  pullConflict,
  trackedIssue,
  trustedTip,
  type Issue,
} from "./intake.ts";
import { targetFor, type Summary } from "./watch-main.ts";
import { health } from "./main-health.ts";
import { recoveryRoot, blocked } from "./main-repair.ts";
import { configuredRoute } from "./native-queue.ts";
import { digest } from "./publisher.ts";
import { recoveryRestrictions } from "./recovery-restrictions.ts";

export function sourceLink(link: string) {
  const m =
    /^https:\/\/github\.com\/([a-z0-9-]{1,39})\/([a-z][a-z0-9-]{0,35})\/(issues|actions\/runs)\/([1-9]\d{0,15})(?:\/attempts\/([1-9]\d{0,7}))?\/?$/.exec(
      link,
    );
  if (!m) return;
  const [, owner, project, kind, id, attempt] = m;
  if (
    !project ||
    !Object.hasOwn(projects, project) ||
    spec(project).repository !== owner + "/" + project ||
    !Number.isSafeInteger(Number(id)) ||
    (kind === "issues" && (attempt || Number(id) > 999999999))
  )
    return;
  return {
    project,
    kind,
    number: Number(id),
    attempt: Number(attempt || 0),
    link: link.replace(/\/$/, ""),
  };
}
export type Source = NonNullable<ReturnType<typeof sourceLink>>;
type RunInfo = {
  sha: string;
  attempt: number;
  status: string;
  links: string[];
  issues: number[];
  prs: number[];
  current: boolean;
  incident: string[];
  recovery?: string | undefined;
};
export type Facts = {
  base: string;
  issue?: Issue | undefined;
  rows: ReturnType<typeof boardOverview>;
  pulls: ReturnType<typeof openPulls>;
  run?: RunInfo | undefined;
};
export type Switches = { paused: boolean; board: boolean; delivery: boolean };

export function switches(): Switches {
  return {
    paused: existsSync(stopFile) || Date.now() >= cutoff,
    board: existsSync(intakeFlag),
    delivery: existsSync(join(data, "delivery")),
  };
}

function readRun(q: Queue, s: Source, base: string): RunInfo {
  const target = targetFor(s.project);
  if (!target) throw Error("Unconfigured workflow");
  const api = (path: string) =>
    JSON.parse(
      run("gh", [
        "api",
        "--hostname",
        "github.com",
        "repos/" + target.repo + "/" + path,
      ]),
    );
  const r: Summary = api("actions/runs/" + s.number);
  if (
    r.id !== s.number ||
    r.workflow_id !== target.workflow ||
    r.head_branch !== target.branch ||
    r.event !== "push" ||
    ![r.head_repository, r.repository].every(
      (repo) =>
        repo.id === target.repositoryId && repo.full_name === target.repo,
    ) ||
    !/^[a-f0-9]{40}$/.test(r.head_sha) ||
    !Number.isSafeInteger(r.run_attempt) ||
    r.run_attempt < 1 ||
    (s.attempt && s.attempt !== r.run_attempt)
  )
    throw Error("Run identity or attempt changed");
  const h = health(q, target);
  const canonical = s.link.replace(/\/attempts\/\d+$/, "");
  const incidents =
    h?.open.filter((i) =>
      [i.first.link, i.last.link, ...(i.intermediateLinks ?? [])].some(
        (l) => l.replace(/\/attempts\/\d+$/, "") === canonical,
      ),
    ) ?? [];
  const links = [
    ...new Set([
      canonical,
      ...incidents.flatMap((i) =>
        [i.first.link, i.last.link, ...(i.intermediateLinks ?? [])].map((l) =>
          l.replace(/\/attempts\/\d+$/, ""),
        ),
      ),
    ]),
  ];
  const issues: number[] = [],
    prs: number[] = [];
  // Stream only matching references out of gh. Treat every result as a lead,
  // never as a grant. Re-read any single issue via normal managed intake.
  const pages = run("gh", [
    "api",
    "--hostname",
    "github.com",
    "--paginate",
    "repos/" + target.repo + "/issues?state=open&per_page=100",
    "--jq",
    '[.[] | {number, pr:has("pull_request"), links: [((.title+" "+(.body // "")) | scan("https://github[.]com/[A-Za-z0-9.-]+/[A-Za-z0-9.-]+/actions/runs/[0-9]+"))]}] | @json',
  ]);
  for (const page of pages.split(/\r?\n/)) {
    for (const item of JSON.parse(page) as {
      number: number;
      pr: boolean;
      links: string[];
    }[]) {
      if (!Number.isSafeInteger(item.number) || item.number < 1)
        throw Error("Invalid issue inventory");
      if (item.links.some((l) => links.includes(l)))
        (item.pr ? prs : issues).push(item.number);
    }
  }
  const current =
    r.head_sha === base &&
    r.status === "completed" &&
    r.conclusion === "failure" &&
    h?.tip === base &&
    h.status === "red" &&
    h.run?.id === r.id &&
    h.run.attempt === r.run_attempt &&
    incidents.length === 1 &&
    h.open.length === 1;
  return {
    sha: r.head_sha,
    attempt: r.run_attempt,
    status:
      (r.conclusion ?? r.status) +
      " · target " +
      (h?.tip === base ? h.status : "awaiting trusted observation"),
    links,
    issues,
    prs,
    current,
    incident: incidents.map((i) => i.job),
    recovery: incidents.length === 1 ? recoveryRoot(q, s.project) : undefined,
  };
}

export function observeSource(q: Queue, s: Source): Facts {
  const p = s.project;
  const base = trustedTip(p);
  const run = s.kind === "issues" ? undefined : readRun(q, s, base);
  const n = run
    ? run.issues.length === 1
      ? run.issues[0]
      : undefined
    : s.number;
  const issue = n ? detail(p, n) : undefined;
  if (n && issue?.number !== n) throw Error("Issue identity changed");
  const rows =
    issue && p !== pilotProject && autonomy(p) !== "directed"
      ? boardOverview(p, spec(p).board).filter((row) => row.Issue === n)
      : [];
  return { base, issue, rows, pulls: openPulls(p), run };
}

export function validation(q: Queue, task: Task, live: boolean) {
  if (task.project === pilotProject) ensureMirror(task.project);
  const result = prepare(q, task, live);
  return !live && result === "eligible with matching local dependencies"
    ? "eligible"
    : result;
}

function runRoots(q: Queue, p: string, info: RunInfo) {
  const roots = new Set<string>();
  if (info.recovery) roots.add(info.recovery);
  for (const row of q.db
    .prepare(
      "SELECT j.id,d.root,j.task FROM jobs j LEFT JOIN deliveries d ON d.job=j.id WHERE j.project=? AND json_extract(j.task,'$.kind')='build' AND instr(j.task,'/actions/runs/')>0",
    )
    .iterate(p)) {
    if (
      String(row.task)
        .match(/https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/actions\/runs\/\d+/g)
        ?.some((l) => info.links.includes(l))
    )
      roots.add(String(row.root ?? row.id));
  }
  return [...roots];
}

// No external I/O here. Repeat these local decisions under the admission lock.
export function propose(
  q: Queue,
  s: Source,
  f: Facts,
  flags: Switches,
  check = "eligible",
) {
  const p = s.project,
    registration = spec(p),
    pilot = p === pilotProject,
    i = f.issue,
    run = f.run;
  const repo = "https://github.com/" + registration.repository;
  const row = f.rows.length === 1 ? f.rows[0] : undefined;
  const roots = new Set(i ? assignmentRoots(q, p + "/issues/" + i.number) : []);
  if (i && !roots.size) {
    const known = trackedIssue(q, p, i.number);
    if (known) roots.add(String(known.id));
  }
  if (run) for (const id of runRoots(q, p, run)) roots.add(id);
  const conflict = i && pullConflict(i, f.pulls);
  const pr = conflict?.match(/#(\d+)/)?.[1];
  const competing = [
    ...new Set([...(run?.prs ?? []), ...(pr ? [Number(pr)] : [])]),
  ].map((n) => repo + "/pull/" + n);
  const issues = (run?.issues ?? (i ? [i.number] : [])).map(
    (n) => repo + "/issues/" + n,
  );
  const reasons: string[] = [];
  const adoption = installed && i && inherited(q, p, i.number, i.createdAt);
  if (adoption && !adoption.startsWith("Inherited issue"))
    reasons.push(adoption);
  if (roots.size)
    reasons.push(
      roots.size === 1
        ? "Open the existing assignment. Compare any changed outcome there."
        : "Multiple matching assignments. Inspect each scope.",
    );
  if (conflict) reasons.push(conflict);
  if (run?.prs.length)
    reasons.push(
      "Inspect competing PRs. Wait for a verified green target after integration.",
    );
  if (run && !run.current)
    reasons.push(
      "Check the current trusted push and incident. A historical run cannot commission recovery.",
    );
  if (!i)
    reasons.push(
      issues.length
        ? "Compare matching issues and select one."
        : "No matching open issue. Public issue and board writes require separate authority.",
    );
  if (i?.state === "CLOSED")
    reasons.push(
      "Issue closed. Verify any remaining problem before submitting a new scope.",
    );
  if (
    i &&
    (!i.blockedBy ||
      i.blockedBy.totalCount !== i.blockedBy.nodes.length ||
      i.blockedBy.nodes.some((b) => b.state !== "CLOSED"))
  )
    reasons.push("Resolve or confirm issue dependencies.");
  if (flags.paused || q.paused(p))
    reasons.push(
      observer(p)
        ? "Observation only."
        : "Paused. Resume separately before commissioning.",
    );
  if (!pilot && !flags.board) reasons.push("Board intake is off.");
  if (!pilot && autonomy(p) === "directed")
    reasons.push("Directed work requires an existing scoped authorization.");
  if (i && !pilot && !row) reasons.push("Obtain one current project approval.");
  if (row?.Outside)
    reasons.push("Waiting for project approval · " + row.Outside);
  if (row?.BlockedBy) reasons.push("Dependencies · " + row.BlockedBy);
  let task: Task | undefined;
  if (i && !reasons.length) {
    if (pilot) {
      try {
        task = assignment(i, f.base);
      } catch {
        reasons.push(
          "Check private dashboard pilot eligibility and ownership.",
        );
      }
    } else if (row) {
      const result = planIssue(p, f.base, row, i, f.pulls);
      if (typeof result === "string") reasons.push(result);
      else task = result;
    }
  }
  if (task) {
    const waiting = q.boardWait(task);
    if (waiting)
      reasons.push("Waiting for project capacity or competing work.");
    reasons.push(...recoveryRestrictions(q.db, p, task.id, task.id));
    if (
      q.db
        .prepare("SELECT 1 FROM controls WHERE name IN (?,?,?)")
        .get("freeze:" + task.id, "rejected:" + task.id, "veto:" + task.id)
    )
      reasons.push("Existing assignment restriction.");
    if (check !== "eligible") reasons.push(check);
  }
  const authorized = !!task && !reasons.length;
  const deliveryCandidate =
    authorized && !pilot && flags.delivery && !!registration.automaticDelivery;
  const local =
    !!task &&
    !!q.db
      .prepare("SELECT 1 FROM controls WHERE name=?")
      .get("local:" + task.id);
  const restricted = deliveryCandidate && !!task && !!blocked(q, p, task.id);
  const deliver = deliveryCandidate && !local && !restricted;
  const permissions = {
    publishIssue: false,
    updateBoard: false,
    edit: authorized,
    verify: authorized,
    draft: deliver,
    ci: deliver,
    ready: deliver,
    merge: deliver && !!configuredRoute(p),
    external: false,
    release: false,
  };
  const boundary = deliver
    ? "Subject to actual file scope, independent review, CI, operator approval and human merge requirements."
    : "No delivery currently eligible. Private work stays private.";
  const scope =
    (adoption
      ? "Inherited issue. Check the offline archive for restrictions and uncertain writes before confirming. "
      : "") +
    (pilot
      ? "Private dashboard pilot only. No controls or authority changes."
      : "Approved issue only. Bind files at export. Protected changes stay local pending approval.");
  const publicIssue =
    run &&
    !issues.length &&
    !competing.length &&
    !roots.size &&
    run.sha === f.base &&
    run.status.startsWith("failure")
      ? {
          title: "Investigate a failed " + registration.branch + " push",
          body:
            "Reproduce the failure on " +
            run.sha +
            ". Preserve checks and coverage. Confirm recovery on the target branch.\n\n" +
            s.link,
        }
      : undefined;
  return {
    task: authorized ? task : undefined,
    plan: {
      title: i?.title ?? "Investigate push failure",
      project: p,
      branch: registration.branch,
      base: f.base,
      requirements: i?.body.slice(0, 48000),
      revision: i ? digest(JSON.stringify(i)) : undefined,
      evidence: run,
      issues,
      competing,
      assignments: [...roots],
      publicIssue,
      priority:
        task?.priority ??
        (run
          ? "Suspected regression · pending confirmation"
          : row?.Priority || "Unassigned"),
      scope,
      paths: task?.paths,
      verification: [
        registration.verification,
        "Independent review",
        ...registration.checks,
      ],
      permissions,
      boundary,
      reasons,
      pin: digest(
        JSON.stringify([
          registration,
          flags,
          task,
          row,
          i,
          run,
          check,
          permissions,
          boundary,
          local,
          restricted,
          reasons,
        ]),
      ),
    },
  };
}
export type Plan = ReturnType<typeof propose>["plan"];
