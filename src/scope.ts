import { spec } from "./registry.ts";
import type { Task } from "./policy.ts";
import { autonomy, projects, type Project } from "./registry.ts";

// A worker may name regular UTF-8 product files only. The host resolves their
// type at the pinned revision. This grammar is also used at the guest boundary.
export function productFile(path: string) {
  if (
    typeof path !== "string" ||
    path.length > 200 ||
    path.startsWith("-") ||
    /^base\.txt(\/|$)/i.test(path)
  )
    return false;
  return path
    .split("/")
    .every(
      (part) =>
        /^[a-zA-Z0-9_.@+-]+$/.test(part) &&
        !part.endsWith(".") &&
        !/^(?:con|nul|aux|prn|com\d|lpt\d|\.git|git~\d|\.env|node_modules|\.ssh|\.aws|\.azure|\.venv|\.npmrc|\.pypirc|\.netrc)(\.|$)|\.(?:pem|pfx|key|p12|tfstate)$/i.test(
          part,
        ),
    );
}

export function validateFiles(paths: string[]) {
  if (!paths.length || paths.length > 100 || paths.some((p) => !productFile(p)))
    throw Error("Invalid product file list");
  const seen = new Map<string, string>();
  for (const path of paths) {
    const parts = path.split("/");
    for (let i = 1; i <= parts.length; i++) {
      const name = parts.slice(0, i).join("/");
      const key = name.toLowerCase();
      const entry = i === parts.length ? name : name + "/";
      if (seen.has(key) && (seen.get(key) !== entry || i === parts.length))
        throw Error("Ambiguous product path");
      seen.set(key, entry);
    }
  }
}

export function discoveryAllowed(project: Project, source: Task["work"]) {
  const level = autonomy(project);
  return source === "initiative"
    ? level === "autonomous" && !!spec(project).productGoal?.trim()
    : source === "issue" || source === "maintenance"
      ? level !== "directed"
      : true;
}

// Publication itself can run workflows. Keep changes to CI execution, install
// inputs and governance local until safe execution has been established.
export function localProposal(path: string) {
  return (
    /(^|\/)(?:\.github|\.agents|\.claude|\.pi|\.codex|\.devcontainer|\.gitmodules|\.gitattributes|AGENTS\.md|CLAUDE\.md|CODEOWNERS|scripts|tooling|\.husky|\.circleci|\.gitlab-ci\.yml|renovate\.json|package\.json|(?:pnpm-lock|pnpm-workspace|yarn\.lock|package-lock|requirements|pyproject|pipfile|uv\.lock|poetry\.lock)[^/]*|Dockerfile[^/]*|\.dockerignore|infra|deploy|compose[^/]*\.ya?ml|[^/]+\.config\.[^/]+)(\/|$)/i.test(
      path,
    ) || /\.(?:tf|tofu|tfvars|hcl)$/i.test(path)
  );
}
export function sensitiveFile(project: Project, p: string, created: boolean) {
  return (
    localProposal(p) ||
    /(?:^|[\/_.-])(?:auth\w*|security|permission\w*|access[-_]?control|identity|sessions?|credentials?|secrets?|privacy|tenant\w*|migrations?|sensitive|billing|payments?|roles?|password\w*|oauth\w*|tokens?|webhooks?|schema)(?:[\/_.-]|$)/i.test(
      p,
    ) ||
    /^(?:msgraph_fns|function_app|monday_fns|fake_cloud|setup_webhooks)\.py$/i.test(
      p,
    ) ||
    (project === "tactus" &&
      /^(?:packages\/(?:audience|db)\/|apps\/api\/src\/|packages\/commands\/src\/people\/go-live-gates\.ts|docs\/(?:technical-design\.md|product-requirements\.md|decisions\/))/i.test(
        p,
      )) ||
    (project === "honest-onions" &&
      (/^(?:fixtures\/|docs\/|packages\/reference-data\/|packages\/recipe-schema\/src\/(?:canonical|schema)\.ts|(?:.*\/)?(?:LICENSE|THIRD_PARTY\.md)$)/i.test(
        p,
      ) ||
        (!created && /^(?:apps|packages)\/[^/]+\/test\//i.test(p))))
  );
}

// Never derive authority, project, execution mode or creation flags from a
// worker. Edits in Linux name exports only. Actual contents come from save.ps1.
export function bindFiles(t: Task, edits: unknown, tree: string): Task {
  if (!t.work || t.kind !== "build" || !Array.isArray(edits))
    throw Error("Expected product build");
  const paths = edits.map((e) => {
    if (!e || typeof e.path !== "string" || e.before !== "" || e.after !== "")
      throw Error("Expected export names only");
    return e.path as string;
  });
  validateFiles(paths);
  const entries = new Map<string, string>();
  for (const line of tree.split("\0")) {
    const path = line.split("\t")[1];
    if (path) entries.set(path.toLowerCase(), line);
  }
  const create: string[] = [];
  for (const p of paths) {
    const line = entries.get(p.toLowerCase());
    if (!line) create.push(p);
    else if (!line.startsWith("100644 blob ") || !line.endsWith("\t" + p))
      throw Error("Expected pinned regular file");
    if (!create.includes(p) && /(^|\/)migrations?\//i.test(p))
      throw Error("Landed migrations are immutable");
  }
  return { ...t, paths, create };
}
