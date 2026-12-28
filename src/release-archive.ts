import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const inputs: readonly string[] = Object.freeze([
  ".node-version",
  "package.json",
  "pnpm-lock.yaml",
  "tsconfig.json",
  ".github/workflows/check.yml",
]);
const paths = [
  ...inputs,
  "src",
  "projects",
  "adapters",
  "validation",
  "test",
  "instructions/README.md",
  "result.schema.json",
  "AGENTS.md",
];
const root = join(import.meta.dirname, "..");

// Read raw blobs in the trusted repository. No candidate checkout, filters,
// export attributes, submodules, symlinks or candidate-supplied tar paths.
export function exportRelease(
  folder: string,
  commit: string,
  git: (args: string[], input?: string) => Buffer,
  pinned: string | ((name: string) => Buffer),
) {
  if (!/^[0-9a-f]{40}$/.test(commit)) throw Error("Invalid release commit");
  // Compare raw objects on both sides, independent of checkout filters and EOLs.
  const trusted = pinned;
  if (
    typeof trusted !== "function" &&
    (typeof trusted !== "string" ||
      !/^[0-9a-f]{40}$/.test(trusted) ||
      trusted === commit)
  )
    throw Error("Invalid release tools revision");
  const readPin =
    typeof trusted === "function"
      ? trusted
      : (name: string) => git(["cat-file", "blob", trusted + ":" + name]);
  const entries = git(["ls-tree", "-rz", commit, "--", ...paths])
    .toString("utf8")
    .split("\0")
    .filter(Boolean)
    .map((row) => {
      const m = /^100(?:644|755) blob ([a-f0-9]{40})\t([a-zA-Z0-9._/-]+)$/.exec(
        row,
      );
      const name = m?.[2];
      if (
        !name ||
        !m ||
        !(
          paths.includes(name) ||
          /^(src|projects|adapters|validation|test)\//.test(name)
        ) ||
        name
          .split("/")
          .some(
            (p) =>
              !p ||
              p.endsWith(".") ||
              /^(?:\.git|node_modules)$/i.test(p) ||
              /^(?:con|nul|aux|prn|com\d|lpt\d)(?:\.|$)/i.test(p),
          )
      )
        throw Error("Unsafe release tree entry");
      return { id: m[1]!, name };
    });
  const names = new Set(entries.map(({ name }) => name.toLowerCase()));
  if (
    entries.length !== names.size ||
    inputs.some((p) => !entries.some(({ name }) => name === p))
  )
    throw Error("Incomplete or ambiguous release tree");
  const bytes = git(
    ["cat-file", "--batch"],
    entries.map((e) => e.id + "\n").join(""),
  );
  let offset = 0;
  for (const { id, name } of entries) {
    const end = bytes.indexOf(10, offset);
    const header = bytes.toString("ascii", offset, end);
    const size = Number(header.split(" ")[2]);
    if (
      end < 0 ||
      header !== id + " blob " + size ||
      !Number.isSafeInteger(size) ||
      size < 0 ||
      bytes[end + 1 + size] !== 10
    )
      throw Error("Incomplete release blob");
    const content = bytes.subarray(end + 1, end + 1 + size);
    offset = end + size + 2;
    if (inputs.includes(name) && !content.equals(readPin(name)))
      throw Error("Review changed verification input separately: " + name);
    if (name === ".github/workflows/check.yml") continue;
    const file = join(folder, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content, { flag: "wx" });
  }
  if (offset !== bytes.length) throw Error("Unexpected release blobs");
}

if (import.meta.main)
  exportRelease(
    process.argv[2]!,
    process.argv[3]!,
    (args, input) =>
      execFileSync("git", ["--no-replace-objects", ...args], {
        cwd: root,
        input,
        maxBuffer: 64 * 1024 * 1024,
        windowsHide: true,
      }),
    process.argv[4]!,
  );
