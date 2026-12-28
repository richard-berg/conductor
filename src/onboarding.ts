import { engineImages, treeAt, prepare, trustedTip } from "./intake.ts";
import {
  checkout,
  ensureMirror,
  work,
  reports,
  verifyBuild,
  reviewContext,
  boardQueue,
} from "./projects.ts";
import {
  registrations,
  spec,
  autonomy,
  maintenance,
  projects,
  type Project,
} from "./registry.ts";
import { discover, repositoryKey } from "../adapters/github.ts";
import { propose } from "../adapters/discovery.ts";
import { regular, blob } from "../adapters/images.ts";
import { suite } from "../adapters/execution.ts";
import { checkedGuide, productGuidance } from "./instructions.ts";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { data, root, run } from "./host.ts";
import type { Task } from "./policy.ts";
import { bindFiles } from "./scope.ts";
import { inWorker, exportWorker } from "./linux.ts";
import { candidate } from "./publisher.ts";
import { githubReport } from "./github.ts";
import type { Queue } from "./state.ts";

// Inspect prerequisites without queuing work, tagging images or changing GitHub.
export function projectCheck(q: Queue, project: Project) {
  const spec = projects[project]!,
    failures: string[] = [];
  const result = {
    project,
    mode: spec.mode,
    autonomy: autonomy(project),
    maintenance: maintenance(project),
    paused: q.paused(project),
    adapter: spec.adapter,
    verification: spec.verification,
    automaticDelivery: spec.automaticDelivery,
    base: "",
    boardItems: 0,
    image: "unknown",
    failures,
  };
  const rules = githubReport(project)[0];
  if (!rules) failures.push("Missing protection report");
  else {
    failures.push(...rules.failures);
    if (rules.manual && spec.automaticDelivery)
      failures.push("Human approval required on default branch");
  }
  if (autonomy(project) !== "directed")
    try {
      result.boardItems = boardQueue(project, spec.board).length;
    } catch {
      failures.push("Cannot read project board");
    }
  try {
    const base = trustedTip(project);
    result.base = base;
    // A checked-in registration can predate discovery on this host.
    ensureMirror(project);
    const tree = treeAt(project, base);
    for (const guide of spec.guidance) {
      const sha = regular(tree, guide.path);
      if (!sha) throw Error("Missing guidance: " + guide.path);
      checkedGuide(guide, blob(project, sha, 240000).toString("utf8"));
    }
    result.image = prepare(
      q,
      {
        project,
        base,
        kind: "audit",
        paths: [],
        id: "diagnostic",
        priority: 0,
        objective: "Check image",
      },
      false,
    );
    if (!result.image.startsWith("eligible")) failures.push(result.image);
  } catch (e) {
    failures.push(
      e instanceof Error
        ? e.message.split("\n")[0]!.slice(0, 160)
        : "Project verification failed",
    );
  }
  return result;
}

export async function trial(q: Queue, project: string, base: string) {
  const id = "trial-" + randomUUID();
  const task: Task = {
    id,
    project,
    base,
    objective: "Check offline candidate handling without publication",
    priority: 1,
    kind: "build",
    work: "goal",
    paths: [],
  };
  const file = id + ".md";
  const tree = treeAt(project, base);
  const t = bindFiles(task, [{ path: file, before: "", after: "" }], tree);
  if (!t.create?.includes(file)) throw Error("Trial path already exists");
  const ready = prepare(q, t, true);
  if (ready !== "eligible") throw Error(ready);
  const images = engineImages(q, t);
  mkdirSync(reports(id), { recursive: true });
  checkout(task);
  try {
    productGuidance(task, work(id));
    const exercise = async (worker: string) => {
      run("docker", [
        "exec",
        "-w",
        "/source",
        worker,
        "sh",
        "-ec",
        'test "$(id -u)" != 0 && test ! -e /var/run/docker.sock && set -C && echo trial > "$1"',
        "trial",
        file,
      ]);
      exportWorker(t, work(id), worker, undefined, images);
    };
    await inWorker(task, exercise, [], images);
    const diff = await verifyBuild(t, images);
    const review = reviewContext({
      ...t,
      id: id + "-review",
      parent: id,
      kind: "review",
    });
    if (!review.includes(diff) || candidate(t, diff).additions.length !== 1)
      throw Error("Trial review reconstruction failed");
    return {
      id,
      base,
      suite: suite(spec(project)),
      report: reports(id),
      result: "passed",
    };
  } finally {
    const dir = work(id);
    if (
      !/^trial-[0-9a-f-]{36}$/.test(id) ||
      dir !== join(data, "work", id) ||
      run("git", ["rev-parse", "HEAD"], dir) !== base
    )
      throw Error("Unexpected trial worktree");
    run("git", [
      "--git-dir=" + join(data, "repos", project + ".git"),
      "worktree",
      "remove",
      "--force",
      dir,
    ]);
  }
}
// A registered trial follows the reviewed slug exactly. Discovery still
// requires the configured personal owner, and must never silently redirect
// a former personal slug to its new organization.
export function onboardingProject(repository: string) {
  for (const [key, entry] of Object.entries(projects))
    if (entry.repository === repository) return key;
  const key = repositoryKey(repository);
  if (projects[key]) throw Error("Use the registered repository for " + key);
  return key;
}

export async function onboard(q: Queue, repository: string, flags: string[]) {
  const project = onboardingProject(repository);
  if (
    flags.length > 1 ||
    flags.some((f) => !["--preview", "--trial"].includes(f))
  )
    throw Error("Use onboard OWNER/PROJECT [--preview | --trial]");
  if (projects[project]) {
    const check = projectCheck(q, project);
    const result = { registered: true, registration: spec(project), check };
    if (!flags.includes("--trial")) return result;
    if (!check.image.startsWith("eligible"))
      throw Error(
        "Trial requires a verified tip and reviewed image. Run check-project " +
          project,
      );
    return { ...result, trial: await trial(q, project, check.base) };
  }
  if (flags.includes("--trial"))
    throw Error("Register the project and approve its image before trial");
  const metadata = discover(repository);
  const proposal = propose(project, metadata, (sha) => blob(project, sha));
  const decisions = [
    ...metadata.decisions,
    ...proposal.decisions,
    "Review guidance, dependencies and verification. Prepare and approve the image for the reviewed SHA.",
    "Run onboard " +
      repository +
      " --trial and resolve check-project failures before activation. Delivery remains separate.",
  ];
  const write = !flags.includes("--preview");
  if (write) {
    if (existsSync(join(root, "release.json")))
      throw Error("Register projects from the source checkout");
    if (Object.values(projects).some((p) => p.folder.toLowerCase() === project))
      throw Error("Duplicate project folder");
    writeFileSync(
      join(registrations, project + ".json"),
      JSON.stringify(proposal.registration, null, 2) + "\n",
      { flag: "wx" },
    );
  }
  return {
    ...proposal,
    registered: write,
    base: metadata.base,
    boards: metadata.boards,
    command: suite(proposal.registration),
    decisions,
  };
}
