import { operator } from "./identity.ts";
import type { Incident } from "./main-health.ts";
import type { Route } from "./native-queue.ts";
import type { Check, Endpoint } from "./publisher.ts";
import {
  admissionChecks,
  organizationQueue,
  queueProblem,
  type QueueRule,
} from "./queue-policy.ts";
import { spec } from "./registry.ts";
import { evidence, type Summary, type targetFor } from "./watch-main.ts";

type Source = NonNullable<ReturnType<typeof targetFor>>;
type Repo = { id: number; full_name: string };
export type Pull = {
  changed_files: number;
  number: number;
  state: string;
  draft: boolean;
  mergeable: boolean | null;
  mergeable_state: string;
  merge_commit_sha: string | null;
  user: { id: number };
  base: { ref: string; sha: string; repo: Repo };
  head: { sha: string; ref: string; repo: Repo };
};
type Workflow = Summary & {
  pull_requests: {
    number: number;
    head: { sha: string };
    base: { sha: string; ref: string };
  }[];
};
type Commit = {
  sha: string;
  tree: { sha: string };
  parents: { sha: string }[];
};
const sha = /^[a-f0-9]{40}$/;
const valid = (n: number) => Number.isSafeInteger(n) && n > 0;
const same = (r: Repo, t: Source) =>
  r?.id === t.repositoryId && r.full_name === t.repo;

export function trusted(p: Pull, t: Source) {
  return (
    valid(p.number) &&
    p.state === "open" &&
    typeof p.draft === "boolean" &&
    same(p.head?.repo, t) &&
    same(p.base.repo, t) &&
    p.base.ref === t.branch &&
    sha.test(p.base.sha) &&
    sha.test(p.head.sha) &&
    !!p.head.ref &&
    p.head.ref !== t.branch
  );
}

export function openPulls(api: Endpoint, t: Source) {
  const path =
    "pulls?state=open&base=" + encodeURIComponent(t.branch) + "&per_page=100";
  const pulls = new Map<number, Pull>();
  for (let page = 1; ; page++) {
    const list = api<Pull[]>(path + (page === 1 ? "" : "&page=" + page));
    const before = pulls.size;
    for (const pull of list) pulls.set(pull.number, pull);
    if (list.length < 100) return pulls;
    if (pulls.size === before) throw Error("Incomplete PR inventory");
  }
}

// Most scans need only one request. A busy repository can bury an older
// failure, so narrow by the exact head when the shared page is full.
export function workflows(api: Endpoint, t: Source, exactHead?: string) {
  const path =
    "actions/workflows/" + t.workflow + "/runs?event=pull_request&per_page=100";
  const read = (suffix: string) =>
    api<{ workflow_runs: Workflow[] }>(path + suffix).workflow_runs;
  const recent = read(exactHead ? "&head_sha=" + exactHead : "");
  return (p: Pull, tip: string) => {
    const head = p.head.sha;
    const rows =
      exactHead || recent.length < 100 ? recent : read("&head_sha=" + head);
    const matches = rows
      .filter(
        (r) =>
          r.event === "pull_request" &&
          r.workflow_id === t.workflow &&
          same(r.repository, t) &&
          same(r.head_repository, t) &&
          valid(r.id) &&
          valid(r.run_attempt) &&
          r.head_sha === head,
      )
      .sort((a, b) => b.id - a.id || b.run_attempt - a.run_attempt);
    let fresh: Workflow | undefined;
    for (const run of matches) {
      const refs = run.pull_requests?.filter((x) => x.number === p.number);
      if (!run.pull_requests?.length) return;
      if (!refs?.length) continue;
      const base = refs[0]!.base.sha;
      if (
        !sha.test(base) ||
        refs.some(
          (x) =>
            x.head.sha !== head ||
            x.base.ref !== t.branch ||
            x.base.sha !== base,
        )
      )
        return;
      if (base !== tip) return { fresh, prior: { run, base } };
      fresh ??= run;
    }
    return { fresh };
  };
}

export function inherited(
  t: Source,
  checks: string[],
  api: Endpoint,
  summary: Summary,
  candidates: Incident[],
) {
  if (summary.status !== "completed" || summary.conclusion !== "failure")
    return;
  // The health reader intentionally selects configured jobs. A PR run
  // can also contain a separate failure outside that set.
  const read = <T,>(path: string) => {
    const page = api<T>(path);
    if (path.includes("/jobs?")) {
      const { jobs } = page as { jobs: { name: string; conclusion: string }[] };
      if (
        jobs.some(
          (j) =>
            !checks.includes(j.name) &&
            !["success", "neutral", "skipped"].includes(j.conclusion),
        )
      )
        throw Error("Independent PR failure");
    }
    return page;
  };
  const run = evidence({ ...t, jobs: checks }, read, summary);
  const matches: Incident[] = [];
  for (const job of checks) {
    if (run.jobs[job] === "success") continue;
    const signal = run.signals?.[job];
    const incident = candidates.find(
      (i) => i.job === job && i.key === JSON.stringify([job, signal]),
    );
    if (run.jobs[job] !== "failure" || !signal || !incident) return;
    matches.push(incident);
  }
  if (matches.length) return matches;
}

export const awaitingCLA = "Await license/cla on the current PR head";

// Retesting needs enforced Actions contexts in either mode. Strict
// up-to-date protection is checked separately at managed admission.
export function rulesProblem(
  api: Endpoint,
  project: string,
  queue: Route,
  head: string,
) {
  const { branch } = spec(project);
  const checks = admissionChecks(project);
  const rules = api<QueueRule[]>(
    "rules/branches/" + encodeURIComponent(branch),
  );
  if (rules.some((r) => r.type === "merge_queue") !== (queue.mode === "native"))
    return "Reconcile queue mode with target rules before refreshing";
  const org = organizationQueue(project);
  if (org) {
    const problem = queueProblem(project, queue.mode, rules);
    if (problem) return problem;
  }
  const required = rules
    .filter((r) => r.type === "required_status_checks")
    .flatMap((r) => r.parameters?.required_status_checks ?? []);
  // GitHub exposes CLA Assistant as a commit status, not an Actions job.
  // Only the verified organization routes can have this separate context.
  if (org) {
    const cla = required.filter((c) => c.context === "license/cla");
    if (cla.length !== 1 || cla[0]?.integration_id !== undefined)
      return "Verify license/cla provider on " + branch;
  }
  if (
    !checks.length ||
    checks.some(
      (name) =>
        !required.some(
          (c) => c.context === name && c.integration_id === 15368,
        ) ||
        (queue.mode === "native" && !queue.groupChecks.includes(name)),
    ) ||
    required.some(
      (c) =>
        !(org && c.context === "license/cla") &&
        (!checks.includes(c.context) || c.integration_id !== 15368),
    )
  )
    return "Verify required Actions checks and provider on " + branch;
  if (org) {
    const page = api<{
      sha: string;
      total_count: number;
      statuses: { id: number; context: string; state: string }[];
    }>("commits/" + head + "/status?per_page=100");
    const cla = page.statuses.filter((c) => c.context === "license/cla");
    if (
      page.sha !== head ||
      page.total_count !== page.statuses.length ||
      cla.length > 1
    )
      return "Inspect incomplete or conflicting CLA evidence";
    const current = cla[0];
    if (!current || current.state === "pending") return awaitingCLA;
    if (!valid(current.id) || current.state !== "success")
      return "Verify license/cla on the current PR head";
    // The combined status identifies the current result but omits its writer.
    // CLA Assistant publishes through the operator's OAuth authorization.
    const latest = api<
      {
        id: number;
        context: string;
        state: string;
        creator?: { id: number; type: string };
      }[]
    >("commits/" + head + "/statuses?per_page=100").find(
      (s) => s.context === "license/cla",
    );
    if (
      latest?.id !== current.id ||
      latest.state !== "success" ||
      latest.creator?.id !== operator ||
      latest.creator.type !== "User"
    )
      return "Inspect license/cla writer or changed status";
  }
}

// Green names alone can come from a different workflow or a rerun of
// the stale pair. GitHub must expose the jobs of this particular attempt
// as its current required checks on this head.
export function counted(api: Endpoint, checks: string[], run: Summary) {
  const attempt = api<{
    total_count: number;
    jobs: {
      id: number;
      name: string;
      run_id: number;
      run_attempt: number;
      head_sha: string;
      status?: string;
      conclusion: string;
    }[];
  }>(
    "actions/runs/" +
      run.id +
      "/attempts/" +
      run.run_attempt +
      "/jobs?per_page=100",
  );
  const page = api<{ total_count: number; check_runs: Check[] }>(
    "commits/" + run.head_sha + "/check-runs?per_page=100",
  );
  return (
    checks.length > 0 &&
    attempt.total_count === attempt.jobs.length &&
    page.total_count === page.check_runs.length &&
    checks.every((name) => {
      const jobs = attempt.jobs.filter((j) => j.name === name);
      const job = jobs[0];
      const hits = page.check_runs.filter((c) => c.name === name);
      const hit = hits[0];
      return (
        jobs.length === 1 &&
        job &&
        valid(job.id) &&
        job.run_id === run.id &&
        job.run_attempt === run.run_attempt &&
        job.head_sha === run.head_sha &&
        (job.status === undefined || job.status === "completed") &&
        job.conclusion === "success" &&
        hits.length === 1 &&
        hit &&
        hit.id === job.id &&
        hit.head_sha === run.head_sha &&
        hit.app.id === 15368 &&
        hit.status === "completed" &&
        hit.conclusion === "success"
      );
    })
  );
}

// Tactus runs E2E alongside ordinary CI. The other required jobs belong
// to a separate PR workflow. Check both attempts on the recovered pair.
export function recoveryChecks(
  api: Endpoint,
  t: Source,
  p: Pull,
  tip: string,
  run: Summary,
) {
  const required = admissionChecks(t.project);
  if (t.repo !== "tactus-project/tactus") return counted(api, required, run);
  const security = required.filter(
    (name) => name.startsWith("codeql (") || name === "dependency-review",
  );
  const ci = required.filter((name) => !security.includes(name));
  if (!counted(api, ci, run)) return false;
  const latest = () =>
    workflows(api, { ...t, workflow: 465238041 }, p.head.sha)(p, tip)?.fresh;
  const scan = latest();
  if (!scan) return false;
  if (scan.status !== "completed") return "pending" as const;
  if (scan.conclusion !== "success" || !counted(api, security, scan))
    return false;
  const confirmed = latest();
  return (
    confirmed?.id === scan.id &&
    confirmed.run_attempt === scan.run_attempt &&
    confirmed.status === "completed" &&
    confirmed.conclusion === "success"
  );
}

export function safeDiff(api: Endpoint, p: Pull) {
  const files = api<{ filename: string; previous_filename?: string }[]>(
    "pulls/" + p.number + "/files?per_page=100",
  );
  return (
    files.length > 0 &&
    files.length === p.changed_files &&
    files.every(
      (f) =>
        !!f.filename &&
        [f.filename, f.previous_filename ?? ""].every(
          (name) =>
            !/^(?:\.github\/(?:workflows|actions)\/|(?:.*\/)?action\.ya?ml$)/i.test(
              name,
            ),
        ),
    )
  );
}

// Pin GitHub's prospective merge tree before requesting an update. The
// branch update itself reverses the order of the two parents.
export function combinedTree(api: Endpoint, p: Pull, tip: string) {
  const id = p.merge_commit_sha;
  if (!id || !sha.test(id)) return;
  const merge = api<Commit>("git/commits/" + id);
  if (
    merge.sha === id &&
    merge.parents.length === 2 &&
    merge.parents[0]?.sha === tip &&
    merge.parents[1]?.sha === p.head.sha &&
    sha.test(merge.tree.sha)
  )
    return merge.tree.sha;
}

export function confirmed(
  api: Endpoint,
  head: string,
  original: string,
  tip: string,
  tree: string,
) {
  const commit = api<Commit>("git/commits/" + head);
  return (
    commit.sha === head &&
    commit.parents.length === 2 &&
    commit.parents[0]?.sha === original &&
    commit.parents[1]?.sha === tip &&
    commit.tree.sha === tree
  );
}
