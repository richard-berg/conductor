import type { Task } from "./policy.ts";
import { productFile } from "./scope.ts";
import { data, run } from "./host.ts";
import { spec as registration, projects } from "./registry.ts";
import { join } from "node:path";

type Link =
  | "complete"
  | "open"
  | "closed without merge"
  | "closed without completion"
  | "uncertain";
type Inputs = { files?: string[]; linked?: (n: number, pr: boolean) => Link };
type LinkedWork = {
  __typename: string;
  number: number;
  state: string;
  stateReason?: string;
  baseRefName?: string;
  mergeCommit?: { oid: string } | null;
};
export function linkedState(
  value: LinkedWork | undefined,
  n: number,
  pr: boolean,
  branch: string,
  landed: (oid: string) => boolean,
): Link {
  if (!value || value.number !== n) return "uncertain";
  if (value.__typename === "Issue" && !pr) {
    if (value.state === "OPEN") return "open";
    return value.state !== "CLOSED"
      ? "uncertain"
      : value.stateReason === "COMPLETED"
        ? "complete"
        : "closed without completion";
  }
  if (value.__typename !== "PullRequest") return "uncertain";
  if (value.state === "OPEN") return "open";
  if (value.state === "CLOSED") return "closed without merge";
  const commit = value.mergeCommit?.oid;
  if (
    value.state !== "MERGED" ||
    value.baseRefName !== branch ||
    !commit ||
    !/^[a-f0-9]{40}$/.test(commit)
  )
    return "uncertain";
  return landed(commit) ? "complete" : "uncertain";
}

// The issue can name only a number in its own repository. A PR merged
// elsewhere or absent from the pinned tree is never proof of availability.
export function linkedWork(t: Pick<Task, "project" | "base">, folder = data) {
  const cache = new Map<number, LinkedWork | null>();
  return (n: number, pr: boolean): Link => {
    if (
      !Number.isSafeInteger(n) ||
      n <= 0 ||
      !Object.hasOwn(projects, t.project)
    )
      return "uncertain";
    const { repository, branch } = registration(t.project);
    const [owner, repo] = repository.split("/");
    try {
      if (!cache.has(n)) {
        const query =
          "query($owner:String!,$repo:String!,$n:Int!){repository(owner:$owner,name:$repo){issueOrPullRequest(number:$n){__typename ... on Issue{number state stateReason} ... on PullRequest{number state baseRefName mergeCommit{oid}}}}}";
        const result = JSON.parse(
          run(
            "gh",
            [
              "api",
              "--hostname",
              "github.com",
              "graphql",
              "-f",
              "query=" + query,
              "-f",
              "owner=" + owner,
              "-f",
              "repo=" + repo,
              "-F",
              "n=" + n,
            ],
            undefined,
            10000,
          ),
        );
        cache.set(n, result.data.repository.issueOrPullRequest);
      }
      return linkedState(cache.get(n) ?? undefined, n, pr, branch, (oid) => {
        run(
          "git",
          ["merge-base", "--is-ancestor", oid, t.base],
          join(folder, "repos", t.project + ".git"),
        );
        return true;
      });
    } catch {
      cache.set(n, null);
      return "uncertain";
    }
  };
}

function entryPoint(name: string, read: Read, paths: string[]) {
  const manifests = paths.filter((p) =>
    /^(?:packages|apps|tooling)\/[\w-]+\/package\.json$/.test(p),
  );
  if (manifests.length > 64) return;
  let file: string | undefined;
  for (const path of manifests) {
    const pkg = JSON.parse(read(path) ?? "{}");
    if (pkg.name !== name) continue;
    if (file) return;
    const exp = pkg.exports?.["."] ?? pkg.exports ?? pkg.source ?? pkg.main;
    const relative =
      typeof exp === "string" ? exp : (exp?.import ?? exp?.default);
    if (typeof relative !== "string") return;
    file =
      path.slice(0, -"package.json".length) + relative.replace(/^\.\//, "");
    if (!productFile(file)) return;
  }
  return file;
}

function declarations(body: string) {
  const result: { s: string; line: string }[] = [];
  let section = false,
    fence = "";
  for (const raw of body.split("\n")) {
    const line = raw.trim();
    const marker = /^(\x60{3,}|~{3,})/.exec(line)?.[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker.startsWith(fence)) fence = "";
      continue;
    }
    if (fence) continue;
    if (/^#+\s/.test(line)) {
      section = /^#+\s+(?:prerequisites|dependencies|blockers)\s*:?\s*$/i.test(
        line,
      );
      continue;
    }
    if (/^[-*+]\s+\[x\]/i.test(line)) continue;
    let s = line
      .replace(/^[-*+]\s+(?:\[ \]\s+)?/, "")
      .replaceAll("\x60", "")
      .replaceAll("**", "")
      .replace(/[.;]\s*$/, "")
      .trim();
    if (section)
      s = s.replace(
        /^(?=(?:helper|file|contract|export|package|dependency)\b|(?:PR )?#\d)/i,
        "Requires ",
      );
    result.push({
      line,
      s: s
        .replace(
          /^(requires? (?:helper|file|contract|export|package|dependency)):\s*/i,
          "$1 ",
        )
        .replace(/\s+via (#\d+)$/i, " from $1"),
    });
  }
  return result;
}

function explicitInputs(
  lines: ReturnType<typeof declarations>,
  read: Read,
  inputs: Inputs,
  waits: Map<string, string>,
) {
  const links = new Map<number, boolean>();
  for (const { s } of lines) {
    if (waits.size > 24) throw Error("Split the prerequisite list");
    const link =
      /^(?:requires?|depends on|blocked by|prerequisites?):?\s+((?:(?:(?:pr|issue|contract) )?#[1-9]\d*(?:,\s*|\s+and\s+|$))+)$/.exec(
        s.toLowerCase(),
      );
    if (link) {
      for (const m of link[1]!.matchAll(/(pr )?#(\d+)/g)) {
        const n = Number(m[2]);
        links.set(n, !!m[1] || !!links.get(n));
      }
      continue;
    }
    const file =
      /^requires? (file|contract|helper) ([\w./@+-]+)(?: from (#\d+))?$/i.exec(
        s,
      );
    const exp =
      /^requires? export ([\w$]+) from ([\w./@+-]+)(?: from (#\d+))?$/i.exec(s);
    const match = file ?? exp;
    if (!match) {
      if (
        /^requires? (?:contract|helper|export|file)\b/i.test(s) ||
        /^(?:depends on|blocked by):?\s+.*#\d/i.test(s)
      )
        waits.set(
          "uncertain declaration",
          "Uncertain prerequisite. Engineering must confirm the named file, contract or linked work in the approved issue.",
        );
      continue;
    }
    const name = match[2]!,
      via = match[3]
        ? " via " + match[3]
        : " through a reviewed prerequisite PR";
    const key = exp ? "export:" + name + ":" + exp[1] : "file:" + name;
    if (!productFile(name)) {
      waits.set(
        key,
        "Uncertain prerequisite path. Engineering must confirm repository scope.",
      );
      continue;
    }
    const path =
      exp && moduleName.test(name) && !/\.[cm]?[jt]sx?$/.test(name)
        ? entryPoint(name, read, inputs.files ?? [])
        : name;
    if (!path) {
      waits.set(
        key,
        "Uncertain workspace entry point. Engineering must confirm export " +
          exp![1] +
          " from " +
          name +
          via,
      );
      continue;
    }
    const source = read(path);
    if (file) {
      if (source === undefined)
        waits.set(key, "Engineering must land " + path + via);
      else if (
        file[1]!.toLowerCase() === "contract" &&
        (!source.trim() ||
          /^\s*(?:#+\s*)?(?:status|decision)\s*:\s*(?:draft|proposed|tbd|pending|unresolved|open|rejected|superseded)\b/im.test(
            source.replaceAll("**", ""),
          ))
      ) {
        waits.set(
          key,
          "Contract " +
            path +
            " is unresolved. Operator must confirm the decision and engineering must land the agreed contract" +
            via,
        );
      }
      continue;
    }
    const found = source
      ?.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, "")
      .matchAll(
        /^\s*export\s+(?:(?:declare|async|type|const|let|function|class|interface|enum)\s+)*([\w$]+)|^\s*export\s*\{([^}]+)\}/gm,
      );
    if (
      !found ||
      ![...found].some(
        (m) =>
          m[1] === exp![1] ||
          m[2]?.split(",").some(
            (n) =>
              n
                .trim()
                .split(/\s+as\s+/)
                .at(-1) === exp![1],
          ),
      )
    ) {
      waits.set(
        key,
        (source === undefined
          ? "Missing " + path + ". "
          : "Uncertain export in " + path + ". ") +
          "Engineering must confirm export " +
          exp![1] +
          " from " +
          name +
          via,
      );
    }
  }
  if (links.size > 8) throw Error("Split the linked prerequisite list");
  for (const [n, pr] of links) {
    const state = inputs.linked?.(n, pr) ?? "uncertain";
    if (state !== "complete")
      waits.set(
        "link:" + n,
        "Prerequisite #" +
          n +
          " is " +
          state +
          ". Engineering must verify completion on the target or get approval to revise this dependency.",
      );
  }
}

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
export function prerequisites(
  t: Task,
  read: Read,
  load?: Probe,
  inputs: Inputs = {},
) {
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
  const lines = declarations(body);
  explicitInputs(lines, read, inputs, waits);
  for (const { line, s } of lines) {
    if (packages.size > 8 || waits.size > 24)
      throw Error("Split the prerequisite list");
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
    ) {
      waits.set(
        key,
        "Uncertain package or consumer. Engineering must confirm the dependency and workspace.",
      );
      continue;
    }
    const manifest = (dir === "." ? "" : dir + "/") + "package.json";
    const label = manifest + " needs " + name;
    const spec = JSON.parse(read(manifest) ?? "{}").dependencies?.[name];
    if (typeof spec !== "string" || !spec)
      waits.set(
        key,
        label +
          " as a direct dependency. Engineering must land the declaration and lockfile under approved dependency scope.",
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
