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

// Only planner-created goal assignments carry the operator's proposal ID.
// Other goals include onboarding trials and host-reserved main repairs.
export function permitsRemoval(t: Task) {
  return (
    !!t.work &&
    (t.work !== "goal" ||
      (typeof t.proposal === "string" &&
        /^[a-z][a-z0-9-]{1,36}$/.test(t.proposal) &&
        ![t.id, t.parent, t.subject, t.lineage].some((id) =>
          id?.startsWith("main-fix-"),
        )))
  );
}

// A deletion can retire ordinary product code or documentation. Keep executable
// controls, tests, data contracts and migrations outside this authority even if
// a future delivery policy permits routine edits to them.
export function removableProductFile(project: Project, path: string) {
  return (
    project !== "conductor" &&
    autonomy(project) !== "directed" &&
    productFile(path) &&
    /^(?:(?:(?:apps|packages)\/[^/]+\/)?src\/.+\.(?:py|[jt]sx?|css)|docs\/.+\.md|[a-zA-Z_]\w*\.py)$/.test(
      path,
    ) &&
    !/(?:^|\/)\.|(?:^|[\/_.-])(?:tests?|testing|__tests__|specs?|conftest|fake_cloud|setup_webhooks|fixtures?|snapshots?|migrations?|licen[cs]es?|third_party|legal|runbook|operator-guide|roadmap|protocol|codeowners|decisions?|adr|contracts?|requirements|technical-design|domain-model|canonical|deployment|bootstrap|release|install|verify|preflight|secrets?|credentials?|governance|review|agents|claude|setup|deploy|ci|infra|scripts|tooling|config|guidance|guard|acl|access|redact(?:ion)?|polic(?:y|ies))(?=[\/_.-]|$)/i.test(
      path,
    ) &&
    !sensitiveFile(project, path)
  );
}

// A rename is a whole two-file assignment. Test deletion by itself never
// qualifies. Bind creation and original type separately against the Git tree.
export function testRename(
  project: Project,
  paths: string[],
  remove: string[],
) {
  if (
    project !== "beancount-household" ||
    autonomy(project) === "directed" ||
    spec(project).verification !== "pytest" ||
    paths.length !== 2 ||
    remove.length !== 1 ||
    !paths.includes(remove[0]!) ||
    !paths.every(
      (path) =>
        /^tests\/test_[a-z][a-z0-9_]*\.py$/.test(path) &&
        !/(?:legal|licen[cs]e|migration|contract|guard|privacy|access|policy|protect|redact|secret|credential|security|safety|audit|auth|deploy|release|scan|conftest|sensitive)/i.test(
          path,
        ) &&
        !sensitiveFile(project, path),
    )
  )
    return;
  const from = remove[0]!,
    to = paths.find((p) => p !== from);
  if (to) return { from, to };
}

// Never derive authority, project, execution mode or creation flags from a
// worker. Edits in Linux name exports only. Actual contents come from save.ps1.
export function bindFiles(t: Task, edits: unknown, tree: string): Task {
  if (!t.work || t.kind !== "build" || !Array.isArray(edits))
    throw Error("Expected product build");
  const remove: string[] = [];
  const paths = edits.map((e) => {
    if (
      !e ||
      typeof e.path !== "string" ||
      (e.before !== "" && e.before !== "DELETE") ||
      e.after !== ""
    )
      throw Error("Expected export names only");
    if (e.before === "DELETE") remove.push(e.path);
    return e.path as string;
  });
  validateFiles(paths);
  const removalKeys = new Set(remove.map((p) => p.toLowerCase()));
  const tactus = t.project === "tactus";
  const move = testRename(t.project, paths, remove);
  const entries = new Map<string, string>();
  for (const line of tree.split("\0")) {
    const path = line.split("\t")[1];
    if (path) {
      const key = path.toLowerCase();
      // The recursive Git listing omits directory entries. Check each raw
      // path before case-folding can hide a file/directory alias.
      if (
        move &&
        (key === "tests" ||
          (key.startsWith("tests/") && !path.startsWith("tests/")) ||
          key === move.to ||
          key.startsWith(move.to + "/") ||
          key.startsWith(move.from + "/"))
      )
        throw Error("Ambiguous test rename");
      if (
        ((tactus && key === journal && paths.includes(journal)) ||
          removalKeys.has(key)) &&
        entries.has(key)
      )
        throw Error(
          removalKeys.has(key)
            ? "Ambiguous removal"
            : "Ambiguous pinned migration journal",
        );
      entries.set(key, line);
    }
  }
  const create: string[] = [];
  for (const p of paths) {
    const line = entries.get(p.toLowerCase());
    if (
      remove.includes(p) &&
      (!permitsRemoval(t) ||
        (!move && !removableProductFile(t.project, p)) ||
        !line ||
        !/^100644 blob [a-f0-9]{40}\t/.test(line))
    )
      throw Error("Expected an eligible tracked source for deletion");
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
  return {
    ...t,
    paths,
    create,
    ...(remove.length || t.remove ? { remove } : {}),
  };
}
