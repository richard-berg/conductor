import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env, data } from "./host.ts";
import type { Task } from "./policy.ts";

// Local commits are immutable evidence, never a grant to publish. The host
// constructs a tree from exactly the exported paths without staging unrelated
// files, running hooks, moving HEAD or trusting a worker's Git configuration.
type Pin = Pick<Task, "project" | "id" | "base">;
export function snapshots(
  t: Pin,
  partial = false,
  cwd = join(data, "repos", t.project + ".git"),
) {
  if (!/^[a-z0-9-]{1,90}$/.test(t.id) || !/^[a-f0-9]{40}$/.test(t.base))
    throw Error("Invalid snapshot identity");
  const ref = "refs/conductor/" + (partial ? "partial" : "builds") + "/" + t.id;
  const identity = {
    GIT_AUTHOR_NAME: "Conductor",
    GIT_AUTHOR_EMAIL: "conductor@localhost",
    GIT_COMMITTER_NAME: "Conductor",
    GIT_COMMITTER_EMAIL: "conductor@localhost",
  };
  const git = (args: string[], input?: string, index?: string) =>
    execFileSync("git", args, {
      cwd,
      windowsHide: true,
      encoding: "utf8",
      input,
      env: {
        ...env(),
        ...identity,
        ...(index ? { GIT_INDEX_FILE: index } : {}),
      },
      maxBuffer: 8000000,
      stdio: "pipe",
    });
  const diff = (oid: string) => {
    if (git(["rev-parse", oid + "^"]).trim() !== t.base)
      throw Error("Snapshot base mismatch");
    return git([
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--no-color",
      "--no-renames",
      "--abbrev=7",
      t.base,
      oid,
      "--",
    ]);
  };
  const resolveCommit = () =>
    git(["rev-parse", "--verify", ref + "^{commit}"]).trim();
  function read(expectedTree?: string) {
    const commit = resolveCommit();
    if (
      expectedTree !== undefined &&
      git(["rev-parse", commit + "^{tree}"]).trim() !== expectedTree
    )
      throw Error("Snapshot tree mismatch");
    return diff(commit);
  }
  function saveExport(bytes: string) {
    if (!bytes) throw Error("Empty snapshot");
    const dir = mkdtempSync(join(tmpdir(), "conductor-snapshot-"));
    try {
      const index = join(dir, "index");
      git(["read-tree", t.base], undefined, index);
      git(["apply", "--cached", "--whitespace=nowarn", "-"], bytes, index);
      const tree = git(["write-tree"], undefined, index).trim();
      const commit = git([
        "commit-tree",
        tree,
        "-p",
        t.base,
        "-m",
        partial
          ? "Preserve incomplete work"
          : "Record candidate for verification",
      ]).trim();
      const patch = diff(commit);
      if (patch !== bytes) throw Error("Git snapshot differs from export");
      try {
        git(["update-ref", ref, commit, "0".repeat(40)]);
      } catch (error) {
        const existing = inspect();
        if (existing.patch !== bytes) throw error;
        return { ...existing, base: t.base, created: false };
      }
      // A ref read can confirm creation, but cannot supply the original identity.
      if (resolveCommit() !== commit)
        throw Error("Snapshot changed during export");
      return { commit, tree, patch, base: t.base, created: true };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  // Resolve the ref once so the displayed identity and diff describe one commit.
  function inspect() {
    const commit = resolveCommit();
    const tree = git(["rev-parse", commit + "^{tree}"]).trim();
    return { commit, tree, patch: diff(commit) };
  }
  const save = (bytes: string) => saveExport(bytes).commit;
  return { save, saveExport, read, ref, inspect };
}

export type SnapshotExport = ReturnType<
  ReturnType<typeof snapshots>["saveExport"]
>;
