import { execFileSync, spawnSync } from "node:child_process";
import { env } from "./host.ts";
import type { Task } from "./policy.ts";
import { bindFiles, testRename } from "./scope.ts";

// Check both the live export and reconstructed publication, including
// replay on a new base. A caller or name collision can appear in the meantime.
export function checkTestRename(
  t: Task,
  paths: string[],
  read: (path: string) => Buffer,
  cwd: string,
) {
  const move = testRename(t.project, t.paths, t.remove ?? []);
  if (!move) return;
  const { from, to } = move;
  const options = {
    cwd,
    env: env(),
    windowsHide: true,
    timeout: 30000,
    maxBuffer: 16000000,
  };
  const git = (...args: string[]) =>
    execFileSync("git", args, { ...options, stdio: "pipe" });
  const tree = git("ls-tree", "-rz", t.base).toString();
  bindFiles(
    t,
    [
      { path: from, before: "DELETE", after: "" },
      { path: to, before: "", after: "" },
    ],
    tree,
  );
  const bytes = git("cat-file", "blob", t.base + ":" + from);
  if (
    paths.length !== 2 ||
    !paths.includes(from) ||
    !paths.includes(to) ||
    !bytes.equals(read(to)) ||
    /\b__(?:file|name|loader|spec|module)__\b/.test(bytes.toString())
  )
    throw Error("Expected byte-identical location-independent test rename");
  const name = (path: string) => path.slice("tests/".length, -3);
  const refs = spawnSync(
    "git",
    ["grep", "-i", "-l", "-F", "-e", name(from), "-e", name(to), t.base, "--"],
    options,
  );
  if (refs.status !== 1 || refs.stderr.length)
    throw Error("Cannot establish caller-free test rename");
}

export function verifyTestNames(
  from: string,
  to: string,
  original: string,
  candidate: string,
) {
  function passed(log: string, file: string) {
    const ids = [
      ...log.matchAll(
        /^(tests\/[^\r\n]+?::[^\r\n]+?) PASSED(?:\s+\[\s*\d+%\])?\s*$/gm,
      ),
    ].map((m) => m[1]!);
    const count = [...log.matchAll(/\b([1-9]\d*) passed\b/g)];
    if (
      count.length !== 1 ||
      Number(count[0]![1]) !== ids.length ||
      !ids.some((id) => id.startsWith(file + "::")) ||
      new Set(ids).size !== ids.length ||
      /\b\d+ (?:deselected|failed|errors?|skipped|xfailed|xpassed)\b/.test(log)
    )
      throw Error("Missing passing test rename evidence");
    return ids;
  }
  const before = passed(original, from).map((id) =>
    id.startsWith(from + "::") ? to + id.slice(from.length) : id,
  );
  const after = passed(candidate, to);
  if (
    before.some((id) => id.startsWith(from + "::")) ||
    after.some((id) => id.startsWith(from + "::")) ||
    JSON.stringify(before.sort()) !== JSON.stringify(after.sort())
  )
    throw Error("Unexpected test rename coverage change");
  return after.length;
}
