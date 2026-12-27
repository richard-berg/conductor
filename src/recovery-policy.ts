import { createHash } from "node:crypto";
import {
  closeSync,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { autonomy, projectNames, spec } from "./registry.ts";
import type { RetestPolicy } from "./retest.ts";
import { targetFor } from "./watch-main.ts";
import {
  boundState,
  data,
  installed,
  root,
  selectedRelease,
} from "./writer.ts";

export type Grant = {
  signal: string;
  paths: string[];
  expires: number;
  job?: string;
  assignment?: string;
  tip?: string;
  identity?: string;
};
export type Authority = {
  protect: boolean;
  repair?: Grant;
  retest?: RetestPolicy & { expires?: number };
};
type Enrollment = {
  identity: string;
  repair?: Grant;
  retest?: RetestPolicy & { expires: number };
};
const limit = 65536;
function requireValid(value: unknown): asserts value {
  if (!value) throw Error("Invalid local recovery policy");
}
function fields(
  value: unknown,
  required: string[],
  optional: string[] = [],
): asserts value is Record<string, unknown> {
  requireValid(value && typeof value === "object" && !Array.isArray(value));
  requireValid(
    required.every((key) => Object.hasOwn(value, key)) &&
      Object.keys(value).every(
        (key) => required.includes(key) || optional.includes(key),
      ),
  );
}
function expiry(value: unknown): asserts value is number {
  requireValid(
    typeof value === "number" &&
      Number.isSafeInteger(value) &&
      value > 0 &&
      value <= 8640000000000000,
  );
}
function identity(project: string) {
  requireValid(projectNames.includes(project));
  const entry = spec(project),
    target = targetFor(project);
  requireValid(
    target &&
      target.project === project &&
      entry.mode === "active" &&
      entry.automaticDelivery &&
      autonomy(project) !== "directed" &&
      project !== "conductor",
  );
  return {
    project,
    repo: target.repo,
    repositoryId: target.repositoryId,
    branch: target.branch,
    workflow: target.workflow,
  };
}
function sourcePath(path: unknown, project: string): path is string {
  if (
    typeof path !== "string" ||
    path.length > 200 ||
    !/^(?:[A-Za-z0-9_][A-Za-z0-9_-]*\/)*[A-Za-z0-9_][A-Za-z0-9_-]*(?:\.(?:test|spec))?\.(?:ts|tsx|js|py)$/.test(
      path,
    )
  )
    return false;
  if (
    path
      .split("/")
      .some((part) =>
        /^(?:con|prn|aux|nul|com\d|lpt\d|node_modules|vendor|dist|build|coverage|scripts|workflows|actions)(?:\.|$)/i.test(
          part,
        ),
      )
  )
    return false;
  if (spec(project).adapter === "python")
    return (
      path.endsWith(".py") &&
      !/(?:^|\/)(?:setup|conftest|sitecustomize|usercustomize)\.py$/i.test(path)
    );
  return (
    /^(?:(?:apps|packages)\/[A-Za-z0-9_][A-Za-z0-9_-]*\/)?(?:src|test|tests)\//.test(
      path,
    ) && !path.endsWith(".py")
  );
}
function parse(raw: string) {
  requireValid(Buffer.byteLength(raw) <= limit);
  const value: unknown = JSON.parse(raw);
  // Require ordinary JSON spellings. A duplicate key, escape alias or
  // rounded number must not silently become a different authorization.
  requireValid(
    !raw.includes("\\") &&
      raw.replace(/("[^"]*")|[\t\r\n ]+/g, "$1") === JSON.stringify(value),
  );
  fields(value, ["version", "projects"]);
  requireValid(
    value.version === 1 &&
      Array.isArray(value.projects) &&
      value.projects.length <= projectNames.length,
  );
  const entries = new Map<string, Enrollment>();
  for (const item of value.projects as unknown[]) {
    fields(
      item,
      ["project", "repo", "repositoryId", "branch", "workflow"],
      ["repair", "retest"],
    );
    const project = item.project;
    requireValid(typeof project === "string" && !entries.has(project));
    const expected = identity(project);
    requireValid(
      Object.entries(expected).every(([key, field]) => item[key] === field),
    );
    const binding = createHash("sha256")
      .update(JSON.stringify(expected))
      .digest("hex");
    const entry: Enrollment = { identity: binding };
    if (Object.hasOwn(item, "repair")) {
      const grant = item.repair;
      fields(
        grant,
        ["job", "tip", "signal", "paths", "expires"],
        ["assignment"],
      );
      const assignment = grant.assignment;
      requireValid(
        assignment === undefined ||
          (typeof assignment === "string" &&
            /^[a-z0-9][a-z0-9-]{0,119}$/.test(assignment) &&
            !assignment.startsWith("main-fix-")),
      );
      expiry(grant.expires);
      requireValid(
        typeof grant.job === "string" &&
          targetFor(project)!.jobs.includes(grant.job) &&
          typeof grant.tip === "string" &&
          /^[a-f0-9]{40}$/.test(grant.tip) &&
          typeof grant.signal === "string" &&
          /^[a-f0-9]{64}$/.test(grant.signal) &&
          Array.isArray(grant.paths) &&
          grant.paths.length > 0 &&
          grant.paths.length <= 4 &&
          grant.paths.every((path: unknown) => sourcePath(path, project)),
      );
      const paths: string[] = [...grant.paths];
      requireValid(
        new Set(paths.map((path) => path.toLowerCase())).size === paths.length,
      );
      Object.freeze(paths);
      entry.repair = Object.freeze({
        identity: binding,
        job: grant.job,
        ...(assignment !== undefined && { assignment }),
        tip: grant.tip,
        signal: grant.signal,
        paths,
        expires: grant.expires,
      });
    }
    if (Object.hasOwn(item, "retest")) {
      const grant = item.retest;
      fields(grant, ["managed", "operatorUpdates", "expires"]);
      expiry(grant.expires);
      requireValid(
        typeof grant.managed === "boolean" &&
          typeof grant.operatorUpdates === "boolean" &&
          (grant.managed || grant.operatorUpdates),
      );
      entry.retest = Object.freeze({
        managed: grant.managed,
        operatorUpdates: grant.operatorUpdates,
        expires: grant.expires,
      });
    }
    requireValid(entry.repair || entry.retest);
    entries.set(project, Object.freeze(entry));
  }
  return entries;
}

// One immutable snapshot per cycle. Re-reading can withdraw authority only.
// A failed read or replacement invalidates the remainder of this cycle.
export function recoveryCycle(
  read: () => string | undefined,
  clock: () => number,
) {
  let initial: string | undefined;
  let entries = new Map<string, Enrollment>();
  // Expiry is independent for each grant. A clock rollback cannot restore
  // any permission that expired at an already observed instant.
  let observed = 0;
  const observeTime = () => {
    const now = clock();
    requireValid(Number.isSafeInteger(now) && now >= 0);
    observed = Math.max(observed, now);
    return observed;
  };
  try {
    initial = read();
    if (initial !== undefined) {
      entries = parse(initial);
      observeTime();
    }
  } catch {
    entries.clear();
  }
  let withdrawn = false;
  return (project: string): Authority | undefined => {
    if (withdrawn || !entries.size) return;
    try {
      requireValid(read() === initial);
      const now = observeTime();
      const entry = entries.get(project);
      if (!entry) return;
      requireValid(
        createHash("sha256")
          .update(JSON.stringify(identity(project)))
          .digest("hex") === entry.identity,
      );
      const repair =
        entry.repair && entry.repair.expires > now ? entry.repair : undefined;
      const retest =
        entry.retest && entry.retest.expires > now ? entry.retest : undefined;
      if (repair || retest)
        return Object.freeze({
          protect: true,
          ...(repair && { repair }),
          ...(retest && { retest }),
        });
    } catch {
      withdrawn = true;
    }
  };
}

function localPolicy() {
  requireValid(isAbsolute(data) && boundState(data));
  const directory = realpathSync.native(data);
  const outside = relative(realpathSync.native(root), directory);
  requireValid(
    outside === ".." || outside.startsWith(".." + sep) || isAbsolute(outside),
  );
  requireValid(
    directory === data &&
      (process.platform !== "win32" || /^[A-Za-z]:\\/.test(directory)),
  );
  for (let part = directory; ; part = dirname(part)) {
    const stat = lstatSync(part);
    requireValid(stat.isDirectory() && !stat.isSymbolicLink());
    if (part === dirname(part)) break;
  }
  const file = join(directory, "recovery-policy.json");
  const before = lstatSync(file, { bigint: true });
  requireValid(
    before.isFile() &&
      before.nlink === 1n &&
      before.size > 0n &&
      before.size <= BigInt(limit) &&
      realpathSync.native(file) === file,
  );
  if (process.platform !== "win32") {
    const parent = lstatSync(directory);
    requireValid(
      process.getuid &&
        before.uid === BigInt(process.getuid()) &&
        parent.uid === process.getuid() &&
        (before.mode & 0o077n) === 0n &&
        (parent.mode & 0o022) === 0,
    );
  }
  const fd = openSync(file, "r");
  try {
    const same = (stat: typeof before) =>
      stat.isFile() &&
      stat.nlink === 1n &&
      stat.dev === before.dev &&
      stat.ino === before.ino &&
      stat.size === before.size &&
      stat.ctimeNs === before.ctimeNs &&
      stat.mtimeNs === before.mtimeNs;
    requireValid(same(fstatSync(fd, { bigint: true })));
    const bytes = Buffer.alloc(Number(before.size) + 1);
    const count = readSync(fd, bytes, 0, bytes.length, 0);
    requireValid(
      count === Number(before.size) &&
        same(fstatSync(fd, { bigint: true })) &&
        same(lstatSync(file, { bigint: true })),
    );
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      bytes.subarray(0, count),
    );
  } finally {
    closeSync(fd);
  }
}

// Supervisor children execute one command per process. Never resolve a
// checkout-relative file, candidate environment variable or caller path.
let selected: ReturnType<typeof recoveryCycle> | undefined;
export function installedRecovery(project: string) {
  if (!installed) return;
  if (!selected) {
    const release = selectedRelease();
    selected = recoveryCycle(
      () =>
        release && selectedRelease() === release ? localPolicy() : undefined,
      Date.now,
    );
  }
  return selected(project);
}
