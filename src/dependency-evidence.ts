import { execFileSync } from "node:child_process";
import { env } from "./host.ts";
import type { Task } from "./policy.ts";
import { snapshots } from "./candidates.ts";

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

  // pnpm 12 writes a toolchain document before the workspace. Recognize
  // only its canonical root importer and an integrity-pinned exact version.
  const workspace = lock.slice(lock.lastIndexOf("\n---\n") + 1);
  if (!workspace.startsWith("---\nlockfileVersion: '9.0'\n")) return;
  const root = workspace.split("\nimporters:\n\n  .:\n    devDependencies:\n");
  if (root.length !== 2) return;
  const importer = root[1]!.split("\n\n")[0]!;
  const version = next.slice(1);
  const entry =
    "      " +
    name +
    ":\n        specifier: " +
    old +
    "\n        version: " +
    version;
  if (
    !("\n" + importer + "\n").includes("\n" + entry + "\n") ||
    lock.split(entry).length !== 2
  )
    return;
  const packages = workspace.split("\npackages:\n")[1]?.split("\nsnapshots:\n");
  if (!packages || packages.length !== 2) return;
  const key = "\n  " + name + "@" + version + ":";
  const resolution = packages[0]!.split(key + "\n")[1];
  if (
    resolution &&
    /^    resolution: \{integrity: sha512-[a-zA-Z0-9+/]{86}==\}\n/.test(
      resolution,
    ) &&
    packages[1]!.includes(key) &&
    lock.replace(entry, entry.replace(old, next)) === nextLock
  )
    return { name, old, next, version };
}

// Advisory only. The proposal stays private under the existing CI and
// approval rules even when the declarations are the only changes.
export function dependencyEvidence(t: Task, patch: string, cwd: string) {
  if (
    !t.work ||
    !["tactus", "honest-onions"].includes(t.project) ||
    !t.paths.includes("pnpm-lock.yaml")
  )
    return [];
  const unknown = [
    "Dependency inputs changed. No proof of unchanged resolution. Check installation effects independently.",
  ];
  if (
    t.paths.length !== 2 ||
    !t.paths.includes("package.json") ||
    t.create?.length ||
    t.remove?.length
  )
    return unknown;
  try {
    const sealed = snapshots(t, false, cwd).inspect();
    if (sealed.patch !== patch) return unknown;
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
      return unknown;
    const read = (tree: string, path: string) => {
      const bytes = git("cat-file", "blob", tree + ":" + path);
      if (!Buffer.from(bytes.toString()).equals(bytes))
        throw Error("Non UTF-8 input");
      return bytes.toString();
    };
    const observed = floorChange(
      read(t.base, "package.json"),
      read(t.base, "pnpm-lock.yaml"),
      read(sealed.tree, "package.json"),
      read(sealed.tree, "pnpm-lock.yaml"),
    );
    if (observed)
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
  } catch {
    /* Missing evidence cannot establish a routine change. */
  }
  return unknown;
}
