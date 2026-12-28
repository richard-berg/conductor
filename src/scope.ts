import { productSensitive } from "../adapters/review.ts";
import { journal, migrationSQL } from "../adapters/migrations.ts";
import { autonomy, maintenance, spec, type Project } from "./registry.ts";
import type { Task } from "./policy.ts";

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
    : source === "maintenance"
      ? maintenance(project) === "automatic"
      : source !== "issue" || level !== "directed";
}

// Only host-assigned origins count. Older reserve prompts mixed product
// planning with maintenance, so they cannot be reused as product-only scans.
export function maintenanceBlock(t: Task, root?: string) {
  if (
    t.work === "maintenance" ||
    (!t.work &&
      !t.manual &&
      !t.boardDigest &&
      !t.proposal &&
      [t.id, t.subject, t.parent, t.lineage, root].some(
        (id) =>
          id?.startsWith("contract-" + t.project + "-") ||
          (id && /^maintenance-[a-f0-9]{30}(?:-|$)/.test(id)),
      ))
  ) {
    if (
      t.finding &&
      (t.specialist || t.boardDigest) &&
      discoveryAllowed(t.project, t.work)
    )
      return;
    // Pre-migration assignments have no confirmed finding-to-issue binding.
    // A later opt-in cannot supply that missing evidence.
    return maintenance(t.project) === "automatic"
      ? "Maintenance requires a confirmed issue"
      : "Unsolicited maintenance is not authorized";
  }
  if (t.kind === "audit" && !t.specialist && !t.proposal) {
    if (t.planning && t.id.startsWith("product-plan-"))
      return discoveryAllowed(t.project, "initiative")
        ? undefined
        : "Product mandate changed";
    if (
      (t.id.startsWith("watch-") ||
        (t.planning && /^(reserve|strategy)-/.test(t.id))) &&
      maintenance(t.project) === "off"
    )
      return "Proactive maintenance is off";
  }
}

// Posting even a draft can execute repository code. Keep these inputs offline
// through final review. Only reviewedEngineering can clear the routine subset.
export function localProposal(path: string) {
  return (
    /(^|\/)(?:\.github|\.agents|\.claude|\.pi|\.codex|\.devcontainer|\.gitmodules|\.gitattributes|AGENTS\.md|CLAUDE\.md|CODEOWNERS|scripts|tooling|\.husky|\.circleci|\.gitlab-ci\.yml|renovate\.json|package\.json|(?:pnpm-lock|pnpm-workspace|yarn\.lock|package-lock|requirements|pyproject|pipfile|uv\.lock|poetry\.lock)[^/]*|Dockerfile[^/]*|\.dockerignore|infra|deploy|compose[^/]*\.ya?ml|[^/]+\.config\.[^/]+)(\/|$)/i.test(
      path,
    ) || /\.(?:tf|tofu|tfvars|hcl)$/i.test(path)
  );
}
// A changed package description or a same-package Python patch update is
// distinguishable from a new install source or hook. Accept only complete,
// canonical lines. Escapes, multiline fields and new files need separate review.
function routineManifest(path: string, section: string) {
  if (!/^index [a-f0-9]+\.\.[a-f0-9]+ 100644$/m.test(section)) return false;
  const hunk = section.indexOf("\n@@ ");
  if (hunk < 0) return false;
  const rows = section
    .slice(hunk)
    .split("\n")
    .filter((row) => /^[+-]/.test(row));
  if (!rows.length) return false;
  if (/(^|\/)package\.json$/.test(path)) {
    // Prove the top-level location from the opening brace and all preceding
    // members. Indentation alone cannot distinguish a script named description.
    const [header, open, ...body] = section.slice(hunk + 1).split("\n");
    if (!/^@@ -1(?:,\d+)? \+1(?:,\d+)? @@/.test(header!) || open !== " {")
      return false;
    const prefix = body.slice(
      0,
      body.findLastIndex((row) => /^[+-]/.test(row)) + 1,
    );
    return (
      prefix.length > 0 &&
      prefix.every((row) =>
        row[0] === " "
          ? /^   "[\w-]+": (?:"[^"\\]*"|true|false|null),$/.test(row)
          : /^[+-]  "(?:description|homepage)": "[^"\\]*",?$/.test(row),
      )
    );
  }
  if (!/^requirements(?:-dev)?\.txt$/.test(path)) return false;
  const old = new Map<string, number>();
  const seen = new Set<string>();
  for (const row of rows) {
    const m =
      /^[+-]([a-zA-Z0-9][a-zA-Z0-9_.-]*==(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.)(0|[1-9]\d*)$/.exec(
        row,
      );
    if (!m || !Number.isSafeInteger(Number(m[2]))) return false;
    const key = m[1]!;
    if (row[0] === "-") {
      if (seen.has(key)) return false;
      seen.add(key);
      old.set(key, Number(m[2]));
    } else {
      const previous = old.get(key);
      if (previous === undefined || Number(m[2]) <= previous) return false;
      old.delete(key);
    }
  }
  return !old.size;
}

// Only canonical Git diffs from the host's sealed, verified export enter
// here. A single unrecognized input keeps the entire proposal local.
export function reviewedEngineering(t: Task, patch: string) {
  if (!t.work || t.manual || t.project === "conductor") return false;
  const remaining = new Set(t.paths.filter(localProposal));
  if (!remaining.size) return false;
  const sections = patch.split(/^diff --git /m);
  if (sections.shift() !== "") return false;
  for (const section of sections) {
    const path = /^a\/(\S+) b\/\1\n/.exec(section)?.[1];
    if (!path || !t.paths.includes(path)) return false;
    if (!localProposal(path)) continue;
    if (
      !remaining.delete(path) ||
      !/^@@ /m.test(section) ||
      /^(?:deleted file|old|new) mode /m.test(section)
    )
      return false;
    if (
      /^\.github\/(?:ISSUE_TEMPLATE\/[\w.-]+\.(?:md|ya?ml)|pull_request_template\.md)$/.test(
        path,
      )
    )
      continue;
    // Verification code needs independent evidence, including changes to
    // the checks themselves. Never include workflows, release or policy files.
    if (
      /^(?:scripts|tooling)\/[\w/-]+\.(?:test\.)?(?:[cm]?[jt]s|py)$/.test(
        path,
      ) &&
      !/(?:deploy|release|publish|secret|auth|permission|install|credential|bootstrap|policy|guard|workflow|action|security)/i.test(
        path,
      )
    )
      continue;
    if (/^(?:eslint|vitest|prettier)\.config\.[cm]?[jt]s$/.test(path)) continue;
    if (!routineManifest(path, section)) return false;
  }
  return !remaining.size;
}
export function sensitiveFile(project: Project, p: string) {
  return (
    localProposal(p) ||
    /(?:^|[\/_.-])(?:auth\w*|security|permission\w*|access[-_]?control|identity|sessions?|credentials?|secrets?|privacy|tenant\w*|migrations?|sensitive|billing|payments?|roles?|password\w*|oauth\w*|tokens?|webhooks?|schema)(?:[\/_.-]|$)/i.test(
      p,
    ) ||
    productSensitive(project, p)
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
  const tactus = t.project === "tactus";
  const entries = new Map<string, string>();
  for (const line of tree.split("\0")) {
    const path = line.split("\t")[1];
    if (path) {
      const key = path.toLowerCase();
      if (
        tactus &&
        key === journal &&
        entries.has(key) &&
        paths.includes(journal)
      )
        throw Error("Ambiguous pinned migration journal");
      entries.set(key, line);
    }
  }
  const create: string[] = [];
  for (const p of paths) {
    const line = entries.get(p.toLowerCase());
    if (line === undefined) create.push(p);
    else if (!line.startsWith("100644 blob ") || !line.endsWith("\t" + p))
      throw Error("Expected pinned regular file");
    if (tactus && p.toLowerCase() === journal) {
      // Provisional only. The host checks the append against the base blob
      // once it has the exported bytes, independently of the worker report.
      if (
        p !== journal ||
        !line ||
        !/^100644 blob [0-9a-f]{40}\t/.test(line) ||
        !paths.some(migrationSQL)
      )
        throw Error("Expected the pinned Tactus journal and new SQL files");
    } else if (line && /(^|\/)migrations?\//i.test(p))
      throw Error("Landed migrations are immutable");
  }
  if (
    tactus &&
    entries.has(journal) &&
    paths.some(migrationSQL) &&
    !paths.includes(journal)
  )
    throw Error("Missing Tactus migration journal append");
  return { ...t, paths, create };
}
