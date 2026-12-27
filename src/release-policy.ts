import { isDeepStrictEqual } from "node:util";
import { evidence, targetFor, type Summary } from "./watch-main.ts";
import { owner } from "./repository-identity.ts";
import { author, operator } from "./identity.ts";
import { run } from "./host.ts";

type Read = <T>(path: string) => T;
const target = targetFor("conductor")!;
const sha = (s: string) => typeof s === "string" && /^[a-f0-9]{40}$/.test(s);
const positive = (n: number) => Number.isSafeInteger(n) && n > 0;

// Read only from the trusted checkout's pins and the host's GitHub client.
// An arbitrary successful check of the same name is insufficient.
type RunRef = { ref: string; sha: string; repo: { id: number } };
type RunSummary = Summary & {
  pull_requests?: { number: number; base: RunRef; head: RunRef }[];
};
function checkedRun(
  get: Read,
  head: string,
  context: "push" | { pr: number; base: string; headRef: string },
) {
  const event = context === "push" ? "push" : "pull_request";
  const page = get<{ total_count: number; workflow_runs: RunSummary[] }>(
    "actions/workflows/" +
      target.workflow +
      "/runs?event=" +
      event +
      "&head_sha=" +
      head +
      "&per_page=100",
  );
  const r = page.workflow_runs[0];
  if (
    page.total_count !== 1 ||
    page.workflow_runs.length !== 1 ||
    !r ||
    !positive(r.id) ||
    !positive(r.run_attempt) ||
    r.workflow_id !== target.workflow ||
    r.head_sha !== head ||
    r.event !== event ||
    (event === "push" && r.head_branch !== target.branch) ||
    [r.repository, r.head_repository].some(
      (repo) =>
        repo.id !== target.repositoryId || repo.full_name !== target.repo,
    ) ||
    r.status !== "completed" ||
    r.conclusion !== "success"
  )
    throw Error("Missing or ambiguous Conductor workflow run");
  if (context !== "push") {
    const links = r.pull_requests;
    const link = links?.[0];
    if (
      !Array.isArray(links) ||
      links.length !== 1 ||
      !link ||
      link.number !== context.pr ||
      link.base.ref !== target.branch ||
      link.base.sha !== context.base ||
      link.head.sha !== head ||
      typeof context.headRef !== "string" ||
      !context.headRef ||
      link.head.ref !== context.headRef ||
      r.head_branch !== context.headRef ||
      link.base.repo.id !== target.repositoryId ||
      link.head.repo.id !== target.repositoryId
    )
      throw Error("Missing or ambiguous workflow PR revision");
  }
  const { jobs } = evidence(target, get, r);
  if (!target.jobs.every((name) => jobs[name] === "success"))
    throw Error("Missing successful platform checks on the exact revision");
  return { run: r.id, attempt: r.run_attempt };
}

export function verifiedMain(commit: string, get: Read, publisher?: string) {
  const actor = get<{ id: number; login: string }>("user");
  if (actor.id !== operator || actor.login !== owner)
    throw Error("Operator identity required");
  const tip = get<{
    sha: string;
    author: { login: string };
    commit: { verification: { verified: boolean } };
  }>("commits/main");
  if (
    !sha(commit) ||
    tip.sha !== commit ||
    tip.commit.verification.verified !== true ||
    (tip.author.login !== owner &&
      (!publisher || tip.author.login !== publisher))
  )
    throw Error("Expected current verified Conductor main");
  return checkedRun(get, commit, "push");
}

type Revision = {
  repository: number;
  branch: string;
  pr: number;
  base: string;
  head: string;
  tree: string;
  patch: string;
};
type Trial = {
  revision: Revision;
  currentBase: string;
  builder: string;
  review: {
    revision: Revision;
    reviewer: string;
    verdict: string;
    disposition: string;
    unresolved: number;
  };
  // Complete tree comparison from the host, never a builder's edit list.
  changes: {
    path: string;
    beforeMode: string;
    afterMode: string;
    status: string;
  }[];
  scope: string[];
  complete: boolean;
  protected: boolean;
  verified: Revision;
};

// Shadow assessment only. There is deliberately no switch, grant, queue
// mutation, integration call or release permission here.
export function routineAssessment(trial: Trial, get: Read) {
  try {
    const { revision: r, review, changes } = trial;
    const path = "docs/timing-report.md";
    if (
      r.repository === target.repositoryId &&
      r.branch === target.branch &&
      positive(r.pr) &&
      sha(r.base) &&
      sha(r.head) &&
      r.base !== r.head &&
      r.base === trial.currentBase &&
      sha(r.tree) &&
      typeof r.patch === "string" &&
      /^[0-9a-f]{64}$/.test(r.patch) &&
      trial.protected === true &&
      trial.complete === true &&
      isDeepStrictEqual(trial.scope, [path]) &&
      isDeepStrictEqual(changes, [
        { path, status: "M", beforeMode: "100644", afterMode: "100644" },
      ]) &&
      isDeepStrictEqual(trial.verified, r) &&
      isDeepStrictEqual(review.revision, r) &&
      typeof trial.builder === "string" &&
      trial.builder.trim() &&
      typeof review.reviewer === "string" &&
      review.reviewer.trim() &&
      trial.builder.trim().toLowerCase() !==
        review.reviewer.trim().toLowerCase() &&
      review.verdict === "approve" &&
      review.disposition === "low-risk" &&
      review.unresolved === 0
    ) {
      type Ref = {
        sha: string;
        ref: string;
        repo: { id: number; full_name: string };
      };
      const pr = get<{
        number: number;
        base: Ref;
        head: Ref;
        draft: boolean;
        state: string;
        mergeable: boolean;
        mergeable_state: string;
      }>("pulls/" + r.pr);
      checkedRun(get, r.head, { pr: r.pr, base: r.base, headRef: pr.head.ref });
      if (
        pr.number === r.pr &&
        pr.state === "open" &&
        pr.draft === false &&
        pr.mergeable === true &&
        pr.mergeable_state === "clean" &&
        pr.base.ref === target.branch &&
        pr.base.sha === r.base &&
        pr.head.sha === r.head &&
        [pr.base, pr.head].every(
          (ref) =>
            ref.repo.id === target.repositoryId &&
            ref.repo.full_name === target.repo,
        ) &&
        get<{ sha: string }>("commits/main").sha === r.base
      )
        return "qualified";
    }
  } catch {
    // Incomplete, stale or unreadable evidence requires operator review.
  }
  return "operator";
}

if (import.meta.main) {
  const commit = process.argv[2]!;
  const result = verifiedMain(
    commit,
    (path) =>
      JSON.parse(
        run("gh", [
          "api",
          "--hostname",
          "github.com",
          path === "user" ? path : "repos/" + target.repo + "/" + path,
        ]),
      ),
    author(),
  );
  console.log(result.run + "/" + result.attempt);
}
