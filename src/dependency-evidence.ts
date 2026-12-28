import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { data, env } from "./host.ts";
import type { Task } from "./policy.ts";
import { snapshots } from "./candidates.ts";

// Recognize the two documents and root dev mapping emitted by these pnpm
// 12 workspaces. Reject ambiguous keys and unsupported layouts. The rest
// of the graph must be byte-identical, including the toolchain document.
function lockedDev(
  lock: string,
  manager: unknown,
  name: string,
  old: string,
  version: string,
) {
  if (typeof manager !== "string" || !/^pnpm@12\.\d+\.\d+$/.test(manager))
    return false;
  const pnpm = manager.slice(5);
  const documents = lock.split("\n---\n");
  const [tools, workspace] = documents;
  if (
    documents.length !== 2 ||
    !workspace ||
    !tools?.startsWith(
      "---\nlockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    configDependencies: {}\n    packageManagerDependencies:\n      pnpm:\n        specifier: " +
        pnpm +
        "\n        version: " +
        pnpm +
        "\n\npackages:\n",
    ) ||
    !tools.includes("\nsnapshots:\n")
  )
    return false;
  const prefix =
    /^lockfileVersion: '9\.0'\n\nsettings:\n  autoInstallPeers: true\n  excludeLinksFromLockfile: false\n\n(?:overrides:\n(?:  [a-z0-9-]+>[a-z0-9-]+: '-'\n)+\n)?importers:\n\n  \.:\n    devDependencies:\n/.exec(
      workspace,
    );
  if (!prefix) return false;
  const body = workspace.slice(prefix[0].length);
  if (body.match(/^\S.*$/gm)?.join("\n") !== "packages:\nsnapshots:")
    return false;

  const [importers, graph] = body.split("\npackages:\n");
  if (!importers || !graph) return false;
  const [packages, snapshots] = graph.split("\nsnapshots:\n");
  if (!packages || !snapshots) return false;
  const root = importers.replace(/\n$/, "").split("\n\n")[0]!;
  const lines = root.split("\n");
  const seen = new Set<string>();
  for (let i = 0; i < lines.length; i += 3) {
    const key = /^      (?:'(@[\w.-]+\/[\w.-]+)'|([a-z][\w.-]*)):$/.exec(
      lines[i]!,
    );
    const dependency = key?.[1] ?? key?.[2];
    if (
      !dependency ||
      seen.has(dependency) ||
      !/^        specifier: [~^a-zA-Z0-9][\w.:/*+-]*$/.test(
        lines[i + 1] ?? "",
      ) ||
      !/^        version: [a-z0-9][\w.:/@()+-]*$/.test(lines[i + 2] ?? "")
    )
      return false;
    seen.add(dependency);
    if (
      dependency === name &&
      (lines[i + 1] !== "        specifier: " + old ||
        lines[i + 2] !== "        version: " + version)
    )
      return false;
  }
  if (!seen.has(name)) return false;
  const rest = importers.slice(root.length).trimEnd();
  if (rest && !/^\n\n  [\w/-]+:\n/.test(rest)) return false;

  // Count unquoted and single-quoted keys together. Other forms stay local.
  const count = (section: string, expected: string) => {
    let matches = 0;
    for (const row of section.match(/^  \S.*$/gm) ?? []) {
      const key = /^  (?:'([^']+)'|([\w./@()+-]+)):(?: \{\})?$/.exec(row);
      if (!key) return;
      if ((key[1] ?? key[2]) === expected) matches++;
    }
    return matches;
  };
  const key = name + "@" + version;
  if (
    count(importers, ".") !== 0 ||
    count(packages, key) !== 1 ||
    count(snapshots, key) !== 1
  )
    return false;
  const record = packages
    .split("\n  " + key + ":\n")[1]
    ?.split(/\n(?=  \S)/)[0];
  return (
    !!record &&
    /^    resolution: \{integrity: sha512-[a-zA-Z0-9+/]{86}==\}(?:\n    hasBin: true)?\n?$/.test(
      record,
    )
  );
}

// Compare full files, never hunk indentation or the worker's account. A
// declaration can catch up to an existing resolution with no new package.
export function floorChange(
  manifest: string,
  lock: string,
  nextManifest: string,
  nextLock: string,
) {
  const before = JSON.parse(manifest);
  const after = JSON.parse(nextManifest);
  const canonical = (value: unknown) => JSON.stringify(value, null, 2) + "\n";
  if (
    before?.private !== true ||
    !before.devDependencies ||
    canonical(before) !== manifest ||
    canonical(after) !== nextManifest
  )
    return;
  const changes = Object.keys(before.devDependencies).filter(
    (name) => before.devDependencies[name] !== after?.devDependencies?.[name],
  );
  const name = changes[0];
  if (changes.length !== 1 || !name || !/^[a-z][a-z0-9-]*$/.test(name)) return;
  const old = before.devDependencies[name],
    next = after?.devDependencies?.[name];
  const range = /^([~^][1-9]\d{0,6}\.(?:0|[1-9]\d{0,6})\.)(0|[1-9]\d{0,6})$/;
  const a = typeof old === "string" && range.exec(old);
  const b = typeof next === "string" && range.exec(next);
  if (!a || !b || a[1] !== b[1] || Number(a[2]) >= Number(b[2])) return;
  before.devDependencies[name] = next;
  if (canonical(before) !== nextManifest) return;

  const version = next.slice(1);
  const entry =
    "      " +
    name +
    ":\n        specifier: " +
    old +
    "\n        version: " +
    version;
  if (
    lock.split(entry).length === 2 &&
    lock.replace(entry, entry.replace(old, next)) === nextLock &&
    lockedDev(lock, before.packageManager, name, old, version)
  )
    return { name, old, next, version };
}

export function verifiedFloor(
  t: Task,
  patch: string,
  cwd = join(data, "repos", t.project + ".git"),
) {
  if (
    !t.work ||
    t.manual ||
    !["tactus", "honest-onions"].includes(t.project) ||
    !t.paths.includes("pnpm-lock.yaml") ||
    t.paths.length !== 2 ||
    !t.paths.includes("package.json") ||
    t.create?.length ||
    t.remove?.length
  )
    return;
  try {
    const sealed = snapshots(t, false, cwd).inspect();
    if (sealed.patch !== patch) return;
    const git = (...args: string[]) =>
      execFileSync("git", args, {
        cwd,
        windowsHide: true,
        env: env(),
        stdio: "pipe",
        maxBuffer: 2000000,
      });
    const changes = git(
      "diff-tree",
      "--no-commit-id",
      "--no-renames",
      "-r",
      "--raw",
      t.base,
      sealed.tree,
    )
      .toString()
      .trimEnd()
      .split("\n");
    if (
      changes.length !== 2 ||
      !["package.json", "pnpm-lock.yaml"].every(
        (path, i) =>
          /^:100644 100644 [a-f0-9]{40} [a-f0-9]{40} M\t/.test(changes[i]!) &&
          changes[i]!.endsWith("\t" + path),
      )
    )
      return;
    const read = (tree: string, path: string) => {
      const bytes = git("cat-file", "blob", tree + ":" + path);
      if (!Buffer.from(bytes.toString()).equals(bytes))
        throw Error("Non UTF-8 input");
      return bytes.toString();
    };
    return floorChange(
      read(t.base, "package.json"),
      read(t.base, "pnpm-lock.yaml"),
      read(sealed.tree, "package.json"),
      read(sealed.tree, "pnpm-lock.yaml"),
    );
  } catch {
    /* Missing evidence cannot establish a routine change. */
  }
}

export function dependencyEvidence(t: Task, patch: string, cwd: string) {
  if (
    !t.work ||
    !["tactus", "honest-onions"].includes(t.project) ||
    !t.paths.includes("pnpm-lock.yaml")
  )
    return [];
  const observed = verifiedFloor(t, patch, cwd);
  if (!observed)
    return [
      "Dependency inputs changed. No proof of unchanged resolution. Check installation effects independently.",
    ];
  return [
    "Host comparison: " +
      observed.name +
      " root dev minimum " +
      observed.old +
      " to " +
      observed.next +
      " matches locked " +
      observed.version +
      ". Only the manifest and matching importer specifiers changed. Resolution, sources, integrity, scripts, permissions and verification commands are byte-for-byte unchanged. Check install and CI effects independently.",
  ];
}
