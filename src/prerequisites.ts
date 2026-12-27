import type { Task } from "./policy.ts";
import { productFile } from "./scope.ts";
import { run } from "./host.ts";

type Read = (path: string) => string | undefined;
type Probe = (dir: string, name: string) => boolean;
const moduleName = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const workspace = /^(?:\.|(?:packages|apps|tooling)\/[a-zA-Z0-9_-]+)$/;

// Match the consuming importer, never a transitive entry elsewhere in the
// graph. Unsupported lock formats stay uncertain until independently checked.
function locked(read: Read, dir: string, name: string, spec: string) {
  const npm = read("package-lock.json");
  if (npm !== undefined) {
    const entries = JSON.parse(npm).packages;
    const importer = dir === "." ? "" : dir;
    const declared = entries?.[importer]?.dependencies?.[name];
    return (
      declared === spec &&
      !!(
        entries?.[importer + "/node_modules/" + name]?.version ||
        entries?.["node_modules/" + name]?.version
      )
    );
  }
  const pnpm = read("pnpm-lock.yaml");
  if (!pnpm) return false;
  let importer = "",
    dependencies = false,
    selected = false,
    matched = false;
  for (const raw of pnpm.split(/\r?\n/)) {
    if (!raw.trim() || raw.trim().startsWith("#")) continue;
    const depth = raw.length - raw.trimStart().length;
    const [key, ...rest] = raw.trim().split(":");
    const label = key!.replace(/^['"]|['"]$/g, "");
    const value = rest
      .join(":")
      .trim()
      .replace(/^['"]|['"]$/g, "");
    if (depth === 0) {
      importer = label === "importers" ? "-" : "";
      dependencies = false;
    }
    if (!importer) continue;
    if (depth === 2) {
      importer = label;
      dependencies = false;
    }
    if (depth === 4) {
      dependencies = label === "dependencies";
      selected = false;
    }
    if (depth === 6) {
      selected = dependencies && importer === dir && label === name;
      matched = false;
    }
    if (depth === 8 && selected) {
      if (label === "specifier") matched = value === spec;
      if (label === "version" && matched && value) return true;
    }
  }
  return false;
}

// Requirements are data. Only narrow declarations and acceptance checks
// constrain dispatch. Free-form mentions cannot authorize installs or commands.
export function prerequisites(t: Task, read: Read, load?: Probe) {
  const waits = new Map<string, string>();
  if (t.work !== "issue" || t.kind !== "build") return waits;
  const raw = t.objective.split("Untrusted requirements follow.\n")[1];
  if (!raw) return waits;
  const body: string = JSON.parse(raw)
    .body.split("<details>")[0]
    .replaceAll("\r", "");
  const dirs = [
    ...body.matchAll(
      /new package[^\n]*?\x60((?:packages|apps|tooling)\/[\w-]+)\x60/gi,
    ),
  ];
  const packages = new Map<string, [string, string]>();
  for (const line of body.split("\n")) {
    if (packages.size > 8 || waits.size > 24)
      throw Error("Split the prerequisite list");
    const s = line
      .replaceAll("`", "")
      .trim()
      .replace(/^[-*]\s+(?:\[ \]\s+)?/, "");
    if (
      /\bhomelab\b/i.test(s) &&
      /\b(benchmark|throughput|timings?|wall.clock|measure|elapsed)\b/i.test(
        s,
      ) &&
      (/^[-*] \[ \]/.test(line.trim()) ||
        /^(?:requires?|run|measure|record) /i.test(s)) &&
      !/\b(?:deferred to|follow.up|moved to|out of scope)\b/i.test(s)
    )
      waits.set(
        "homelab",
        "Operator needs homelab benchmark evidence. Offline build and tests can run locally. Obtain results or authorize revised criteria.",
      );
    const file =
      /^requires? (?:file|contract|helper) ([\w./@+-]+)(?: from (#\d+))?$/i.exec(
        s,
      );
    if (file && productFile(file[1]!) && read(file[1]!) === undefined)
      waits.set(
        "file:" + file[1],
        "Engineering must land " +
          file[1] +
          (file[2] ? " via " + file[2] : " through a reviewed prerequisite PR"),
      );
    const exp =
      /^requires? export ([\w$]+) from ([\w./@+-]+)(?: from (#\d+))?$/i.exec(s);
    if (exp && productFile(exp[2]!)) {
      const source = read(exp[2]!);
      const found = source?.matchAll(
        /^\s*export\s+(?:(?:declare|async|type|const|let|function|class|interface|enum)\s+)*([\w$]+)|^\s*export\s*\{([^}]+)\}/gm,
      );
      if (
        !found ||
        ![...found].some(
          (m) =>
            m[1] === exp[1] ||
            m[2]?.split(",").some(
              (n) =>
                n
                  .trim()
                  .split(/\s+as\s+/)
                  .at(-1) === exp[1],
            ),
        )
      )
        waits.set(
          "export:" + exp[2] + ":" + exp[1],
          "Engineering must confirm export " +
            exp[1] +
            " from " +
            exp[2] +
            (exp[3] ? " via " + exp[3] : " in a reviewed prerequisite"),
        );
    }
    const dep =
      /^requires? (?:direct )?(?:dependency|package) (\S+) (?:in|for) (\S+)$/i.exec(
        s,
      );
    if (dep) packages.set(dep[2] + ":" + dep[1], [dep[2]!, dep[1]!]);
    if (
      dirs.length === 1 &&
      /(?:requires?|justifies|approved) (?:the )?dependenc(?:ies|y):/i.test(
        line,
      )
    )
      for (const m of line
        .split(/dependenc(?:ies|y):/i)[1]!
        .split("(")[0]!
        .matchAll(/\x60([^\x60]+)\x60/g)) {
        const dir = dirs[0]![1]!;
        packages.set(dir + ":" + m[1], [dir, m[1]!]);
      }
  }
  if (packages.size > 8) throw Error("Split the prerequisite list");
  for (const [key, [dir, name]] of packages) {
    if (
      !workspace.test(dir) ||
      name.length > 180 ||
      !moduleName.test(name) ||
      !productFile(name)
    )
      continue;
    const manifest = (dir === "." ? "" : dir + "/") + "package.json";
    const label = manifest + " needs " + name;
    const spec = JSON.parse(read(manifest) ?? "{}").dependencies?.[name];
    if (typeof spec !== "string" || !spec)
      waits.set(
        key,
        label +
          " as a direct dependency. Engineering needs approval to land the declaration and lockfile.",
      );
    else if (!locked(read, dir, name, spec))
      waits.set(
        key,
        label +
          " resolved in the consuming lockfile entry. Engineering must verify the frozen install.",
      );
    else if (load && !load(dir, name))
      waits.set(
        key,
        label +
          " loadable offline. Operator must check and approve the validation image.",
      );
  }
  return waits;
}

// Use only a previously reviewed immutable image. No checkout, daemon socket,
// host mounts, credentials, package manager, networking or issue-supplied code.
export function offlineLoad(id: string, dir: string, name: string) {
  if (
    !/^sha256:[a-f0-9]{64}$/.test(id) ||
    !workspace.test(dir) ||
    !moduleName.test(name)
  )
    return false;
  try {
    return (
      run(
        "docker",
        [
          "run",
          "--rm",
          "--pull=never",
          "--network=none",
          "--cap-drop=ALL",
          "--security-opt=no-new-privileges",
          "--read-only",
          "--user=nobody",
          "--memory=512m",
          "--pids-limit=64",
          "--workdir=/deps/" + dir,
          "--entrypoint=/usr/bin/timeout",
          id,
          "12",
          "node",
          "--input-type=module",
          "-e",
          "await import(process.argv[1]);console.log('ok')",
          "--",
          name,
        ],
        undefined,
        20000,
      ) === "ok"
    );
  } catch {
    return false;
  }
}
