import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

export const root = resolve(import.meta.dirname, "..");
const release = join(root, "release.json");
export const installed = !!lstatSync(release, { throwIfNoEntry: false });
export const data: string = installed
  ? JSON.parse(readFileSync(release, "utf8")).data
  : join(root, "data");

// Selection owns this binding. Never learn it from argv, the environment,
// a checkout's manifest or the first process that happens to open SQLite.
const binding = (folder: string) => join(folder, "supervisor-home.txt");
export const boundState = (folder: string) =>
  !!lstatSync(binding(folder), { throwIfNoEntry: false });
const same = (a: string, b: string) =>
  relative(realpathSync.native(a), realpathSync.native(b)) === "";

export function selectedRelease(): string | undefined {
  if (!installed) return;
  try {
    const owner = binding(data);
    if (!lstatSync(owner).isFile()) return;
    const home = readFileSync(owner, "utf8").trim();
    if (!isAbsolute(home) || !isAbsolute(data)) return;
    const version = readFileSync(join(home, "current.txt"), "utf8").trim();
    if (!/^\d{8}-\d{6}-[0-9a-f]{8}$/.test(version)) return;
    const folder = join(home, "releases", version);
    if (!lstatSync(folder).isDirectory() || !same(folder, root)) return;
    const inventory = JSON.parse(
      readFileSync(join(root, "inventory.json"), "utf8"),
    );
    const bytes = readFileSync(release);
    const manifest = JSON.parse(bytes.toString("utf8"));
    if (
      createHash("sha256").update(bytes).digest("hex") ===
        inventory["release.json"].toLowerCase() &&
      manifest.version === version &&
      manifest.data === data &&
      manifest.source?.dirty === false &&
      typeof manifest.source.commit === "string" &&
      /^[a-f0-9]{40}$/.test(manifest.source.commit)
    )
      return version;
  } catch {
    // Missing or inconsistent selection must also stop recovery and dispatch.
  }
}

export function admitWriter(path: string) {
  if (path === ":memory:") return path;
  const file = resolve(path);
  const folder = dirname(file);
  const refuse = () => {
    throw Error(
      "Use the selected Conductor release. Check the installation and current selection before retrying.",
    );
  };
  if (/^file:/i.test(path) || path.includes("\0")) refuse();
  const entry = lstatSync(file, { throwIfNoEntry: false });
  if (entry && (!entry.isFile() || entry.nlink !== 1)) refuse();
  // Isolated databases (including those in the staged test suite) do not
  // use the release's data directory. An installed host never bootstraps it.
  if (boundState(folder) || (installed && relative(data, folder) === "")) {
    if (!selectedRelease() || !same(folder, data)) refuse();
  }
  return file;
}
