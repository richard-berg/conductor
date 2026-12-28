import { createHash } from "node:crypto";
import { spec, isolatedEngine, type Project } from "../src/registry.ts";
import { creates, type Task } from "../src/policy.ts";

export type CandidateScope = { task: Task; paths: string[] };

// Historical verifier receipts retain their original named-file requirement.
// The current verifier uses the actual host export instead of text in the issue.
function namedTests(task: Task, tests: string[]) {
  if (
    task.project !== "honest-onions" ||
    task.work !== "issue" ||
    !task.issue ||
    !task.boardDigest ||
    !task.create
  )
    return;
  const requirement = task.objective.slice(task.objective.indexOf("\n") + 1);
  if (
    createHash("sha256").update(requirement).digest("hex") !== task.boardDigest
  )
    return;
  let issue;
  try {
    issue = JSON.parse(requirement);
  } catch {
    return false;
  }
  if (issue?.number !== task.issue || typeof issue.body !== "string") return;
  const names = new Set(issue.body.split(/[\s`"'()[\]{},:;]|\.(?=\s|$)/));
  return tests.every(
    (p) => task.paths.includes(p) && names.has(p) && /\.test\.tsx?$/.test(p),
  );
}

// The clean guest has tracked modifications followed by untracked files.
// The host determines both membership and creation status from the pinned
// tree. The notice prompts review and cannot confer edit permission.
function currentEvidence(prefix: string[], scope?: CandidateScope) {
  const notice = prefix.findIndex((line) =>
    line.startsWith("GOLDEN FILES CHANGED"),
  );
  if (!scope) return notice < 0 ? "" : undefined;
  const { task, paths } = scope;
  if (
    task.project !== "honest-onions" ||
    paths.some((p) => !task.paths.includes(p)) ||
    new Set(paths).size !== paths.length
  )
    return;
  const tracked: string[] = [],
    added: string[] = [];
  for (const path of paths) {
    const fresh = creates(task, path);
    if (
      /^(fixtures|packages\/reference-data)\//.test(path) ||
      (!fresh && /^(apps|packages)\/[^/]+\/test\//.test(path))
    ) {
      (fresh ? added : tracked).push(path);
    }
  }
  const files = [...tracked.sort(), ...added.sort()];
  if (!files.length) return notice < 0 ? "" : undefined;
  if (
    !task.work ||
    !task.create ||
    notice < 0 ||
    prefix[notice] !==
      "GOLDEN FILES CHANGED (vs origin/main). Check changed expectations against the domain contract:" ||
    prefix.length !== notice + files.length + 2 ||
    prefix.at(-1) !== ""
  )
    return;
  for (const [i, path] of files.entries()) {
    const row = prefix[notice + 1 + i];
    if (
      i < tracked.length
        ? row !== "  M " + path
        : row !== "  ? " + path && row !== "  A " + path
    )
      return;
  }
  return (
    " Check that the changes to " +
    files.join(", ") +
    " preserve the domain contract and meaningful coverage."
  );
}

function goldenEvidence(prefix: string[], scope?: CandidateScope) {
  if (
    scope?.paths.some((p) => /^(fixtures|packages\/reference-data)\//.test(p))
  )
    return;
  const tests = scope?.paths.filter(
    (p) => /^(apps|packages)\/[^/]+\/test\//.test(p) && !creates(scope.task, p),
  );
  const notice = prefix.findIndex((line) =>
    line.startsWith("GOLDEN FILES CHANGED"),
  );
  if (notice < 0) return tests?.length ? undefined : "";
  if (!scope || !tests?.length || !namedTests(scope.task, tests)) return;
  const expected = [
    "GOLDEN FILES CHANGED (vs origin/main). The brief's Files list must name each one; if it doesn't, undo the change and stop:",
    ...tests.map((path) => "  M " + path),
    "",
  ];
  if (
    prefix.length !== notice + expected.length ||
    !expected.every((line, index) => prefix[notice + index] === line)
  )
    return;
  return (
    " Check that the changes to " +
    tests.join(", ") +
    " preserve every test contract."
  );
}

export function workspaceEvidence(
  project: Project,
  log: string,
  scope?: CandidateScope,
) {
  const tactus = isolatedEngine(project);
  const steps = tactus
    ? ["landed migrations unchanged", "typecheck", "lint", "test", "format"]
    : [
        "typecheck",
        "lint",
        "test",
        "fixtures (hon check)",
        "build (apps)",
        "format",
        "action pins",
      ];
  const lines = log.trim().split(/\r\n|[\r\n\u2028\u2029]/);
  const current =
    project === "honest-onions" &&
    lines.at(-1) === "verify: all checks passed (no source formatting).";
  const success = tactus
    ? "verify: all checks passed (changed since origin/main)."
    : "verify: all checks passed (CI's set, nothing written).";
  if (
    (!current && lines.at(-1) !== success) ||
    !steps.every(
      (name, i) => lines.at(i - steps.length - 1) === "PASS  " + name,
    ) ||
    /^FAIL /m.test(log)
  )
    return;
  const golden = (current ? currentEvidence : goldenEvidence)(
    lines.slice(0, -steps.length - 1),
    project === "honest-onions" ? scope : undefined,
  );
  if (golden === undefined) return;
  if (tactus)
    return (
      "Fresh offline pnpm verify passed for changed packages and dependents with a private Docker engine. Checks included " +
      steps.join(", ") +
      "."
    );
  return (
    "Fresh offline pnpm verify --all passed. Checks included " +
    steps.join(", ") +
    "." +
    golden
  );
}
export function challengePath(t: Task) {
  if (t.work && isolatedEngine(t.project)) {
    const pkg = t.paths.find((p) =>
      /^(apps|packages)\/[^/]+\/src\/.*\.tsx?$/.test(p),
    );
    if (pkg)
      return (
        pkg.split("/").slice(0, 2).join("/") +
        "/src/conductor-challenge.test.ts"
      );
  }
  if (isolatedEngine(t.project)) {
    const folder = t.paths.some((p) => p.startsWith("packages/db/"))
      ? "packages/db"
      : t.paths.some((p) => p.startsWith("apps/api/"))
        ? "apps/api"
        : (t.paths
            .find((p) => p.startsWith("packages/"))
            ?.split("/")
            .slice(0, 2)
            .join("/") ?? "packages/synthetic");
    return folder + "/src/conductor-challenge.test.ts";
  }
  if (spec(t.project).legacy === "engines")
    return (
      (t.paths.some((p) => p.startsWith("apps/api"))
        ? "apps/api"
        : "packages/engines") + "/test/conductor-challenge.test.ts"
    );
  return spec(t.project).adapter === "python"
    ? "test_conductor_challenge.py"
    : "conductor-challenge.test.ts";
}
export function workspaceChallenge(b: Task, file: string) {
  const pkg = file.split("/")[1];
  return [
    "timeout",
    "120",
    "env",
    "NO_COLOR=1",
    "pnpm",
    ...(isolatedEngine(b.project) ? ["--filter", "@tactus/" + pkg] : []),
    "exec",
    "vitest",
    "run",
    ...(pkg === "db" ? ["--config", "../../vitest.config.ts"] : []),
    isolatedEngine(b.project) ? file.split("/").slice(2).join("/") : file,
  ];
}

export function proposalChecks(paths: string[]) {
  const commands: string[][] = [];
  if (paths.some((p) => p.startsWith("infra/") && /\.(tf|tofu|hcl)$/.test(p)))
    commands.push([
      "node_modules/.bin/tofu",
      "fmt",
      "-check",
      "-recursive",
      "infra",
    ]);
  const configs = paths.filter((p) => /\.(json|ya?ml)$/.test(p));
  if (configs.length)
    commands.push([
      "node",
      "-e",
      `const fs = require("node:fs");
for (const file of process.argv.slice(1)) {
  const raw = fs.readFileSync(file, "utf8");
  const yaml = file.endsWith(".json") ? undefined : require("/deps/node_modules/.pnpm/yaml@2.9.1/node_modules/yaml");
  if (file === "pnpm-lock.yaml") {
    const docs = yaml.parseAllDocuments(raw);
    if (!docs.length) throw Error("Invalid pnpm-lock.yaml: empty stream");
    for (const [index, doc] of docs.entries()) {
      if (doc.errors.length) throw doc.errors[0];
      const value = doc.toJS();
      const version = value?.lockfileVersion;
      const validVersion = typeof version === "string" ? version.trim() : Number.isFinite(version);
      if (!validVersion || Array.isArray(value))
        throw Error("Invalid pnpm-lock.yaml document " + (index + 1) + ": expected lockfileVersion");
    }
  } else {
    const value = file.endsWith(".json") ? JSON.parse(raw) : yaml.parse(raw);
    if (!value || typeof value !== "object" ||
        (file.endsWith(".yaml") && file.startsWith("deploy/compose/") && !value.services))
      throw Error("Invalid configuration");
  }
  console.log(file + " parsed");
}`,
      ...configs,
    ]);
  return commands;
}
