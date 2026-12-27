import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { accountFor } from "./repository-identity.ts";
import { legacyProfile } from "../adapters/legacy.ts";

export type Project = string;
export type Autonomy = "directed" | "managed" | "autonomous";
export type Maintenance = "off" | "report" | "automatic";
export type Guide = {
  path: string;
  sha256: string[];
  scoped?: string;
  scopedSha256?: string;
  implementationOnly?: boolean;
};
export type Entry = {
  repository: string;
  branch: string;
  folder: string;
  adapter: "python" | "typescript";
  verification:
    | "unittest"
    | "pytest"
    | "workspace-changed"
    | "workspace-all"
    | "npm-test"
    | "npm-verify"
    | "pnpm-test"
    | "pnpm-verify"
    | "conductor-check";
  legacy?: "python" | "synthetic" | "engines";
  mode: "observe" | "active";
  autonomy?: Autonomy;
  maintenance?: Maintenance;
  maintenanceWeight?: number;
  productGoal?: string;
  board: number;
  minimumTests: number;
  checks: string[];
  watch: string[];
  focus: string;
  guidance: Guide[];
  automaticDelivery: boolean;
};
export { owner } from "./repository-identity.ts";
export function validKey(s: string) {
  return (
    typeof s === "string" &&
    /^[a-z][a-z0-9-]{0,35}$/.test(s) &&
    !/^(?:con|nul|aux|prn|com\d|lpt\d|conductor)$/i.test(s)
  );
}
export function validBranch(s: string) {
  return (
    typeof s === "string" &&
    s.length <= 120 &&
    !s.includes("..") &&
    s
      .split("/")
      .every((p) => /^[A-Za-z0-9_][\w.-]*$/.test(p) && !/(\.|\.lock)$/.test(p))
  );
}
function strings(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.every(
      (x) => typeof x === "string" && x.trim() && !/[\x00-\x1f]/.test(x),
    ) &&
    new Set(value).size === value.length
  );
}
const fields =
  "repository branch folder adapter verification legacy mode autonomy maintenance maintenanceWeight productGoal board minimumTests checks watch focus guidance automaticDelivery".split(
    " ",
  );
export function validateConfig(name: string, raw: unknown): Entry {
  const p = raw as Entry;
  // Reserve the supervisor name for directed builds and source-only reports.
  // Publication still requires an eligible assignment and both platform checks.
  const self = name === "conductor";
  const invalid = () => {
    throw Error("Invalid project registration: " + name);
  };
  if (
    (!self && !validKey(name)) ||
    !p ||
    Object.keys(p).some((k) => !fields.includes(k)) ||
    !accountFor(name, p.repository) ||
    !validBranch(p.branch) ||
    typeof p.folder !== "string" ||
    !/^[a-zA-Z0-9_][\w.-]*$/.test(p.folder) ||
    (self
      ? p.folder !== name ||
        p.branch !== "main" ||
        p.maintenance === "automatic" ||
        (p.automaticDelivery &&
          (!strings(p.checks) ||
            !p.checks.includes("check (ubuntu-24.04)") ||
            !p.checks.includes("check (windows-2025)"))) ||
        p.autonomy !== "directed" ||
        p.adapter !== "typescript" ||
        p.board !== 0 ||
        p.watch?.length !== 0 ||
        p.guidance?.length !== 1 ||
        p.guidance[0]?.path !== "AGENTS.md"
      : /\.$|^(?:conductor|con|nul|aux|prn|com\d|lpt\d)(?:\.|$)/i.test(
          p.folder,
        )) ||
    !["observe", "active"].includes(p.mode) ||
    (p.autonomy !== undefined &&
      !["directed", "managed", "autonomous"].includes(p.autonomy)) ||
    (p.maintenance !== undefined &&
      !["off", "report", "automatic"].includes(p.maintenance)) ||
    (p.maintenanceWeight !== undefined &&
      !(
        Number.isFinite(p.maintenanceWeight) &&
        p.maintenanceWeight > 0 &&
        p.maintenanceWeight < 1
      )) ||
    (p.productGoal !== undefined && typeof p.productGoal !== "string") ||
    (p.autonomy === "autonomous" && !p.productGoal?.trim()) ||
    typeof p.automaticDelivery !== "boolean" ||
    !strings(p.checks) ||
    (p.automaticDelivery && (p.mode !== "active" || !p.checks.length)) ||
    !Number.isSafeInteger(p.board) ||
    p.board < 0 ||
    !strings(p.watch) ||
    typeof p.focus !== "string" ||
    !p.focus.trim() ||
    !Number.isSafeInteger(p.minimumTests) ||
    p.minimumTests < 0 ||
    !Array.isArray(p.guidance) ||
    (p.legacy !== undefined &&
      !legacyProfile(name, p.legacy, p.verification)) ||
    (p.adapter === "python"
      ? !["unittest", "pytest"].includes(p.verification) || p.minimumTests < 1
      : p.adapter !== "typescript" ||
        !(
          self
            ? ["conductor-check"]
            : p.legacy
              ? ["workspace-changed", "workspace-all"]
              : ["npm-test", "npm-verify", "pnpm-test", "pnpm-verify"]
        ).includes(p.verification))
  )
    invalid();
  const seen = new Set<string>();
  for (const g of p.guidance) {
    if (
      !g ||
      Object.keys(g).some(
        (k) =>
          ![
            "path",
            "sha256",
            "scoped",
            "scopedSha256",
            "implementationOnly",
          ].includes(k),
      ) ||
      typeof g.path !== "string" ||
      !/^(?:[\w.-]+\/)*[\w.-]+\.md$/.test(g.path) ||
      g.path
        .split("/")
        .some((x) => x === "." || x === ".." || x.toLowerCase() === ".git") ||
      seen.has(g.path.toLowerCase()) ||
      !strings(g.sha256) ||
      !g.sha256.length ||
      g.sha256.some((x) => !/^[0-9a-f]{64}$/.test(x)) ||
      (g.scoped === undefined
        ? g.scopedSha256 !== undefined
        : !p.legacy ||
          typeof g.scoped !== "string" ||
          !/^[a-z0-9-]+\.md$/.test(g.scoped) ||
          typeof g.scopedSha256 !== "string" ||
          !/^[0-9a-f]{64}$/.test(g.scopedSha256)) ||
      (g.implementationOnly !== undefined &&
        typeof g.implementationOnly !== "boolean")
    )
      invalid();
    seen.add(g.path.toLowerCase());
  }
  return p;
}
export const registrations = join(import.meta.dirname, "..", "projects");
export function loadProjects(dir: string) {
  const loaded: Record<string, Entry> = Object.create(null);
  const folders = new Set<string>();
  for (const f of readdirSync(dir)
    .filter((x) => x.endsWith(".json"))
    .sort()) {
    const path = join(dir, f),
      name = f.slice(0, -5);
    if (!lstatSync(path).isFile()) throw Error("Expected regular registration");
    const spec = validateConfig(name, JSON.parse(readFileSync(path, "utf8")));
    if (folders.has(spec.folder.toLowerCase()))
      throw Error("Duplicate project folder");
    folders.add(spec.folder.toLowerCase());
    loaded[name] = spec;
  }
  for (const [name, p] of Object.entries(loaded)) {
    const folder = p.folder.toLowerCase();
    if (name !== folder && loaded[folder])
      throw Error("Ambiguous project folder");
  }
  return loaded;
}
export const projects = loadProjects(registrations);
export const projectNames = Object.keys(projects);
export function spec(project: Project): Entry {
  const value = projects[project];
  if (!value) throw Error("Unknown project: " + project);
  return value;
}
export const autonomy = (project: Project): Autonomy =>
  spec(project).autonomy ?? "managed";
// Neither board intake nor publication implies consent to seek new work.
export function maintenance(project: Project): Maintenance {
  const p = projects[project];
  if (p?.mode !== "active") return "off";
  if (autonomy(project) === "directed")
    return project === "conductor" && p.maintenance === "report"
      ? "report"
      : "off";
  return p.maintenance ?? "off";
}
export const pythonProject = (project: Project) =>
  spec(project).adapter === "python";
export const isolatedEngine = (project: Project) =>
  spec(project).verification === "workspace-changed";
export const branch = (project: Project) => spec(project).branch;
export const observer = (project: string) =>
  projects[project]?.mode !== "active";

export const sessionAliases: Record<string, string> = Object.fromEntries([
  ["conductor", "conductor"],
  ...projectNames.flatMap((p) => [
    [p, p],
    [spec(p).folder.toLowerCase(), p],
  ]),
]);
