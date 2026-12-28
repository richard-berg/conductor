import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { fixtureError, fixtures } from "./engine.ts";

// The pin scanner needs text, but export-subst can change even a comment.
// Keep the original bytes for both archive comparison and guest checksums.
export function fixtureChecksums(
  repo: string,
  base: string,
  env: NodeJS.ProcessEnv,
  tree?: string,
) {
  if (!repo || !/^[a-f0-9]{40}$/.test(base))
    throw Error("Expected a repository and reviewed commit");
  const options = { env, windowsHide: true, timeout: 30000, maxBuffer: 16000000 };
  const git = (...args: string[]) =>
    execFileSync("git", ["--git-dir=" + repo, ...args], {
      ...options,
      stdio: ["ignore", "pipe", "pipe"],
    });
  const paths = Object.values(fixtures);
  const blobs = new Map<string, Buffer>();
  const error = fixtureError(
    tree ?? git("ls-tree", "-rz", base, "--", ...paths).toString(),
    (path) => {
      const bytes = git("cat-file", "blob", base + ":" + path);
      blobs.set(path, bytes);
      return bytes.toString();
    },
  );
  if (error) return error;
  try {
    const input = git("archive", "--format=tar", base, "--", ...paths);
    for (const [path, bytes] of blobs) {
      // Read only these two fixed names to stdout, never onto the host.
      const exported = execFileSync("tar", ["-xOf", "-", path], {
        ...options,
        input,
        stdio: "pipe",
      });
      if (!bytes.equals(exported)) return "needs fixture archive review";
    }
  } catch {
    // An ignored file or ancestor can leave no member for tar to read.
    return "needs fixture archive review";
  }
  return [...blobs].map(
    ([path, bytes]) =>
      createHash("sha256").update(bytes).digest("hex") + "  " + path,
  );
}

if (import.meta.main) {
  const checksums = fixtureChecksums(
    process.argv[2]!,
    process.argv[3]!,
    process.env,
  );
  if (typeof checksums === "string") throw Error(checksums);
  console.log(checksums.join("\n"));
}
