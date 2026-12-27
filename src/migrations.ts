import { isUtf8 } from "node:buffer";
import { execFileSync } from "node:child_process";
import {
  checkJournalAppend,
  journal,
  migrationFile,
  migrationSQL,
} from "../adapters/migrations.ts";
import { env } from "./host.ts";
import type { Task } from "./policy.ts";
import { bindFiles } from "./scope.ts";

function migrationGit(cwd: string) {
  return (args: string[]) =>
    execFileSync("git", args, {
      cwd,
      env: env(),
      windowsHide: true,
      stdio: "pipe",
      maxBuffer: 16000000,
    });
}

// Rebind the actual export, including replay and recovered patches. Neither
// a stored create flag nor the mutable checkout establishes what landed.
function checkMigrationScope(
  t: Task,
  paths: string[],
  git: (args: string[]) => Buffer,
) {
  if (!t.work || t.project !== "tactus" || t.kind !== "build") return [];
  const files = paths.filter(migrationFile);
  const declared = t.paths.filter(migrationFile);
  if (!files.length && !declared.length) return [];
  if (
    files.length !== declared.length ||
    files.some((p) => !declared.includes(p))
  )
    throw Error("Incomplete Tactus migration export");
  const bound = bindFiles(
    t,
    files.map((path) => ({ path, before: "", after: "" })),
    git(["ls-tree", "-rz", t.base]).toString(),
  );
  if (files.some((p) => bound.create!.includes(p) !== !!t.create?.includes(p)))
    throw Error("Tactus migration scope changed");
  return files;
}

// Git omits an unmerged journal from the clean diff. Rebind its path too,
// but defer checking its bytes until the worker returns the resolution.
export function checkReplayMigrations(
  t: Task,
  paths: string[],
  read: (path: string) => Buffer,
  cwd: string,
  conflicts: string[],
) {
  if (!conflicts.includes(journal))
    return checkMigrationExport(t, paths, read, cwd);
  checkMigrationScope(t, [...paths, journal], migrationGit(cwd));
}

export function checkMigrationExport(
  t: Task,
  paths: string[],
  read: (path: string) => Buffer,
  cwd: string,
  git = migrationGit(cwd),
) {
  const files = checkMigrationScope(t, paths, git);
  const sql = files.filter(migrationSQL);
  if (!files.includes(journal) && !sql.length) return;
  if (!files.includes(journal))
    throw Error("Missing Tactus migration journal append");
  checkJournalAppend(
    git(["cat-file", "blob", t.base + ":" + journal]),
    read(journal),
    sql,
  );
  for (const path of sql) {
    const bytes = read(path);
    if (!bytes.length || bytes.includes(0) || !isUtf8(bytes))
      throw Error("Expected nonempty UTF-8 migration SQL");
  }
}
