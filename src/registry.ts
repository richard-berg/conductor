// Trusted host policy. Repository content and planner output cannot add projects or grants.
export type Area = {
  key: string;
  source: string;
  test: string;
  coverageOnly?: boolean;
};

const python = (
  key: string,
  source: string,
  test: string,
  coverageOnly = false,
) => ({
  key,
  source: source + ".py",
  test: "test_" + test + ".py",
  coverageOnly,
});

export type Autonomy = "directed" | "managed" | "autonomous";
type Entry = {
  autonomy?: Autonomy;
  productGoal?: string;
  folder: string;
  board: number;
  mode: "observe" | "active";
  runner: "engines" | "synthetic" | "python";
  minimumTests: number;
  checks: string[];
  areas: Area[];
  watch: string[];
  focus: string;
  sources: RegExp[];
  automaticDelivery: boolean;
};
const watched = {
  "honest-onions": ["infra/deploy.sh", "docs/runbook.md"],
  tactus: ["packages/synthetic/src/"],
  "cantori-attendance": [".py"],
  "monday-to-azure": [".py"],
};
const focus = {
  "honest-onions":
    "Review deployment script and runbook for inconsistencies and missing failure-handling guidance. Read the supplied domain skill first. No operational actions or code changes.",
  tactus:
    "Read the domain skill first. Review synthetic generator determinism, runtime and test reliability. No changes.",
  "monday-to-azure":
    "Review roster reconciliation for data loss and duplicate updates. Use synthetic examples only.",
  "cantori-attendance":
    "Review correctness of reports and duplicate notifications. Use synthetic examples only.",
};
const pyChecks = ["typecheck", "lint", "test"];
function define(entry: Entry) {
  if (
    (entry.autonomy === "autonomous" && !entry.productGoal?.trim()) ||
    !entry.checks.length ||
    new Set(entry.checks).size !== entry.checks.length ||
    !/^[a-zA-Z0-9_][\w.-]*$/.test(entry.folder) ||
    !Number.isSafeInteger(entry.board) ||
    entry.board < 0 ||
    (entry.runner === "python" &&
      !(Number.isSafeInteger(entry.minimumTests) && entry.minimumTests > 0)) ||
    new Set(entry.areas.map((a) => a.key)).size !== entry.areas.length ||
    entry.areas.some((a) => !/^[-a-z0-9]+$/.test(a.key)) ||
    (entry.mode === "observe" && entry.automaticDelivery)
  )
    throw Error("Invalid project configuration for " + entry.folder);
  return entry;
}
export const projects = {
  "honest-onions": define({
    folder: "honest-onions",
    board: 2,
    mode: "active",
    runner: "engines",
    minimumTests: 0,
    automaticDelivery: true,
    checks: [
      "typecheck",
      "lint",
      "test",
      "fixtures",
      "format",
      "action-pins",
      "docker",
    ],
    areas: [
      "core/allergens",
      "core/amounts",
      "core/diff",
      "core/entities",
      "core/equipment",
      "core/expand",
      "core/graph",
      "core/interface-diff",
      "core/library",
      "core/merge",
      "core/order",
      "core/version",
      "render/index",
      "scale/index",
      "schedule/cooks",
      "schedule/fmt",
      "schedule/stations",
      "schedule/text",
    ].map((s) => {
      const key = s.replace("/", "-");
      return {
        key,
        source: "packages/engines/src/" + s + ".ts",
        test: "packages/engines/test/contract-" + key + ".test.ts",
      };
    }),
    sources: [
      /^packages\/engines\/src\/(core|render|scale|schedule)\/[a-z][a-z-]*\.ts$/,
      /^packages\/engines\/src\/lint\/index\.ts$/,
      /^apps\/api\/src\/routes\/cooks\.ts$/,
    ],
    watch: watched["honest-onions"],
    focus: focus["honest-onions"],
  }),
  tactus: define({
    folder: "tactus",
    board: 1,
    mode: "active",
    runner: "synthetic",
    minimumTests: 0,
    automaticDelivery: true,
    checks: [
      "typecheck",
      "lint",
      "test",
      "format",
      "action-pins",
      "migrations",
    ],
    areas: [
      "calendar",
      "random",
      "shape",
      "generate",
      "validate",
      "stages/rsvps",
    ].map((s) => {
      const key = s.replace("/", "-");
      return {
        key,
        source: "packages/synthetic/src/" + s + ".ts",
        test: "packages/synthetic/src/contract-" + key + ".test.ts",
      };
    }),
    sources: [
      /^packages\/synthetic\/src\/(random|validate|generate|shape|calendar|stages\/rsvps)\.ts$/,
    ],
    watch: watched.tactus,
    focus: focus.tactus,
  }),
  "monday-to-azure": define({
    folder: "MondaySync",
    board: 0,
    mode: "active",
    runner: "python",
    minimumTests: 30,
    automaticDelivery: true,
    checks: pyChecks,
    areas: [
      python("directory", "msgraph_fns", "end_to_end", true),
      python("webhook-tests", "setup_webhooks", "setup_webhooks", true),
    ],
    sources: [/^\w+\.py$/],
    watch: watched["monday-to-azure"],
    focus: focus["monday-to-azure"],
  }),
  "cantori-attendance": define({
    folder: "cantori-attendance",
    board: 0,
    mode: "active",
    runner: "python",
    minimumTests: 40,
    automaticDelivery: true,
    checks: pyChecks,
    areas: [
      python("preview", "preview_report", "preview_report"),
      python("upcoming", "looking_ahead_report", "looking_ahead_report"),
      python("attendance", "attendance_report", "attendance_report", true),
      python("parser", "choirgenius", "choirgenius", true),
    ],
    sources: [/^\w+\.py$/],
    watch: watched["cantori-attendance"],
    focus: focus["cantori-attendance"],
  }),
};
export type Project = keyof typeof projects;
export const projectNames = Object.keys(projects) as Project[];
for (const name of projectNames) {
  if (!/^[a-z][a-z0-9-]{0,35}$/.test(name)) throw Error("Invalid project key");
}
export function autonomy(project: Project): Autonomy {
  return projects[project].autonomy ?? "managed";
}
export const pythonProject = (project: Project) =>
  projects[project].runner === "python";
export const observer = (project: string) =>
  !Object.hasOwn(projects, project) ||
  projects[project as Project].mode !== "active";
