// Compatibility for fixed-path assignments recorded before product work
// selected its own files. These exceptions never apply to new registrations.
import type { Task } from "../src/policy.ts";
import {
  spec,
  pythonProject,
  isolatedEngine,
  type Project,
} from "../src/registry.ts";
import { historicalSource } from "./legacy.ts";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
export const cookRoute = "apps/api/src/routes/cooks.ts";
export function newTestFile(path: string) {
  return /^(packages\/(engines\/test|synthetic\/src)|apps\/api\/test)\/[a-z][a-z0-9-]*\.test\.ts$/.test(
    path,
  );
}
// Exact paths are granted by local operator manifests only. Nothing in a
// board description, worker response or planner output can opt into this.
export function manualSource(project: Project, path: string) {
  if (!spec(project).legacy) return false;
  if (
    typeof path !== "string" ||
    path.length > 155 ||
    path
      .split("/")
      .some(
        (part) =>
          !/^(?:[A-Za-z0-9_][A-Za-z0-9_.-]*|\.github|\.opentofu-version)$/.test(
            part,
          ) || /\.$|^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(part),
      )
  )
    return false;
  if (allowedSource(project, path)) return true;
  if (/^\.github\/workflows\/[a-z][a-z0-9_-]*\.ya?ml$/.test(path)) return true;
  if (pythonProject(project)) return /^requirements(?:-dev)?\.txt$/.test(path);
  if (
    /^(?:(?:packages|apps)\/[\w-]+\/)?package\.json$|^pnpm-lock\.yaml$/.test(
      path,
    )
  )
    return true;
  if (/^(?:packages|apps)\/[\w-]+\/(?:src|test)\/[\w./-]+\.tsx?$/.test(path))
    return !/(?:^|\/)(?:migrations|node_modules|generated)(?:\/|$)/.test(path);
  return (
    project === "tactus" &&
    /^(?:docs\/(?:domain-model|technical-design)\.md|(?:packages\/db|apps\/api)\/README\.md|scripts\/(?:infra|compose)[\w.-]*\.ts|deploy\/compose\/(?:README\.md|Caddyfile|garage\.toml|garage-init\.sh|web\/index\.html|compose(?:\.dev)?\.ya?ml)|infra\/(?:\.opentofu-version|README\.md|environments\.json|(?:modules|roots)\/[\w/-]+\/[\w.-]+\.(?:tf|tofu|tftest\.hcl)))$/.test(
      path,
    )
  );
}
export function allowedSource(project: Project, path: string) {
  if (
    typeof path !== "string" ||
    /(^|\/)(con|prn|aux|nul|com\d|lpt\d)\./i.test(path)
  )
    return false;
  const config = spec(project);
  if (historicalSource(config.legacy, path)) return true;
  return (
    newTestFile(path) &&
    (config.legacy === "synthetic"
      ? path.startsWith("packages/synthetic/src/")
      : config.legacy === "engines" &&
        (path.startsWith("packages/engines/test/") ||
          path.startsWith("apps/api/test/")))
  );
}
export function fixtureAllowed(t: Task) {
  return (
    (t.fixture === "cursor" && t.project === "monday-to-azure") ||
    (t.fixture === "response" && t.project === "cantori-attendance")
  );
}
export function historicalSiblings(t: Task) {
  const families =
    t.project === "honest-onions"
      ? [
          [
            "core/expand",
            "core/amounts",
            "scale/index",
            "render/index",
            "lint/index",
          ],
          ["core/order", "core/graph"],
          ["core/diff", "core/interface-diff"],
          [
            "schedule/index",
            "schedule/cooks",
            "schedule/fmt",
            "schedule/stations",
            "schedule/text",
          ],
        ].map((xs) => xs.map((x) => "packages/engines/src/" + x + ".ts"))
      : t.project === "tactus"
        ? [
            [
              "generate",
              "validate",
              "shape",
              "calendar",
              "random",
              "stages/rsvps",
            ].map((x) => "packages/synthetic/src/" + x + ".ts"),
          ]
        : [];
  return [
    ...new Set(
      families.filter((xs) => xs.some((x) => t.paths.includes(x))).flat(),
    ),
  ].filter((x) => !t.paths.includes(x));
}
export function historicalContext(t: Task, cwd: string) {
  if (!spec(t.project).legacy) return [];
  const folder = "packages/synthetic/src/";
  const sources = [
    ...t.paths.filter((p) => !newTestFile(p)),
    ...(t.reviewSources ?? []),
  ];
  const files =
    t.manual && (t.project === "tactus" || t.project === "honest-onions")
      ? sources.filter((p) => !t.create?.includes(p) && !p.startsWith("docs/"))
      : t.project === "tactus"
        ? [
            ...(t.kind === "review"
              ? [
                  "packages/db/src/uuid.ts",
                  "packages/synthetic/README.md",
                  folder + "testing/helpers.ts",
                  folder + "types.ts",
                  ...sources,
                  ...(sources.includes(folder + "validate.ts")
                    ? [folder + "validate.test.ts"]
                    : []),
                  ...(sources.includes(folder + "stages/rsvps.ts")
                    ? [folder + "participation.test.ts"]
                    : []),
                ]
              : []),
            ...[
              "generate.ts",
              "generate.test.ts",
              "pipeline.ts",
              "shape.ts",
              "random.ts",
              "validate.ts",
              "stages/context.ts",
              "stages/people.ts",
              "stages/structure.ts",
              "stages/schedule.ts",
              "stages/history.ts",
            ].map((f) => folder + f),
          ]
        : t.project === "honest-onions"
          ? [
              ...(t.kind === "review"
                ? [
                    ...new Set([
                      "packages/engines/src/core/index.ts",
                      ...sources,
                    ]),
                  ]
                : ["infra/deploy.sh", "docs/runbook.md"]),
            ]
          : t.kind === "audit" && t.base === "0".repeat(40)
            ? ["README.md"]
            : readdirSync(cwd).filter((p) => /^\w+\.py$/.test(p));
  return files;
}
export function assertFixture(fixture: "cursor" | "response", diff: string) {
  const [before, after] =
    fixture === "cursor"
      ? [
          '    return {"data": {"boards": [{"items_page": {"items": items}}]}}',
          '    return {"data": {"boards": [{"items_page": {"items": items, "cursor": None}}]}}',
        ]
      : [
          "    async def run_function(self, name: str, **kwargs) -> None:",
          "    async def run_function(self, name: str, **kwargs) -> func.HttpResponse | None:",
        ];
  const lines = diff.split("\n");
  const removed = lines.filter(
    (l) => l.startsWith("-") && !l.startsWith("--- "),
  );
  if (
    removed.length !== 1 ||
    removed[0] !== "-" + before ||
    lines[lines.indexOf(removed[0]) + 1] !== "+" + after
  )
    throw Error("Unapproved test helper replacement");
}
export function checkPythonChanges(stats: string, fixture?: Task["fixture"]) {
  for (const entry of stats.trimEnd().split("\n")) {
    const [, removed, path] = entry.split("\t");
    if (!path || !/^\w+\.py$/.test(path)) throw Error("Invalid Python change");
    if (path === "fake_cloud.py" || path === "setup_webhooks.py")
      throw Error(
        "Operator review required for Python service doubles and live setup tools",
      );
    if (
      path.startsWith("test_") &&
      removed !== "0" &&
      !(fixture && path === "test_end_to_end.py" && removed === "1")
    )
      throw Error("Automatic delivery allows only additions to Python tests");
  }
}

// Only the display helper and named engine imports may vary here. Reject
// nested blocks and unfamiliar syntax rather than expanding the route scope.
export function assertCookEdit(base: string, candidate: string) {
  function protectedText(s: string) {
    const file = s.replaceAll("\r\n", "\n").trim();
    const body =
      /(\nfunction edgeAmount\([^{}]*?\): string \| null \{)[^{}]*\n\}/;
    if (!body.test(file)) throw Error("Unexpected edgeAmount shape");
    return file
      .replace(body, "$1\n}")
      .replace(
        /^import \{[a-zA-Z0-9_,\s]+\} from "(@honestonions\/engines\/(?:core|render))";$/gm,
        "import $1",
      );
  }
  if (protectedText(base) !== protectedText(candidate))
    throw Error("Unexpected edit outside edgeAmount or its engine imports");
}
// Issue 49 adds a required CLI composition root. The local proposal can
// change only that sorted list, with formatter wrapping inside the array.
export function assertBootstrapRoots(before: string, after: string) {
  const original = "['instrument.ts', 'main.ts', 'worker.ts']";
  const array =
    /\[\s*'bin\/db-bootstrap\.ts',\s*'instrument\.ts',\s*'main\.ts',\s*'worker\.ts',?\s*\]/g;
  const norm = (s: string) => s.replaceAll("\r\n", "\n").trimEnd();
  if (
    before.split(original).length !== 2 ||
    after.match(array)?.length !== 1 ||
    norm(after.replace(array, original)) !== norm(before)
  )
    throw Error("Unexpected change to API structure tests");
}
export function checkHistoricalEdit(
  t: Task,
  paths: string[],
  cwd: string,
  git: (cwd: string, ...args: string[]) => string,
) {
  const structure = "apps/api/src/structure.test.ts";
  if (
    t.kind === "build" &&
    isolatedEngine(t.project) &&
    t.brief?.issue === 49 &&
    t.paths.includes(structure)
  ) {
    if (
      !t.manual ||
      t.publish ||
      !paths.includes(structure) ||
      !paths.includes("apps/api/src/bin/db-bootstrap.ts")
    )
      throw Error("Expected local CLI root proposal");
    assertBootstrapRoots(
      git(cwd, "show", t.base + ":" + structure),
      readFileSync(join(cwd, structure), "utf8"),
    );
  }
  if (!t.work && paths.includes(cookRoute))
    assertCookEdit(
      git(cwd, "show", t.base + ":" + cookRoute),
      readFileSync(join(cwd, cookRoute), "utf8"),
    );
}
export function baselineCommand(t: Task, tests: string[]) {
  return [
    "env",
    "NO_COLOR=1",
    "pnpm",
    ...(isolatedEngine(t.project) ? ["--filter", "@tactus/synthetic"] : []),
    "exec",
    "vitest",
    "run",
    "--reporter=dot",
    ...tests.map((p) =>
      isolatedEngine(t.project) ? p.slice("packages/synthetic/".length) : p,
    ),
  ];
}

export function historicalPrompt(t: Task) {
  return (
    "Use only the worker linux_shell tool in offline Linux /source. " +
    (t.manual && !pythonProject(t.project)
      ? "The operator authorizes only the listed files for mandatory review, including protected files when explicitly listed. Create exactly the designated new files: " +
        JSON.stringify(t.create ?? []) +
        ". Preserve all tests and assertions. No package installation, credential use, cloud operations, bootstrap on real resources, live infrastructure commands or deployments. Use pnpm verify in Linux and run targeted offline checks. State unverified assumptions and remaining operator steps. "
      : isolatedEngine(t.project)
        ? "Use the job's private Docker engine only through the repository checks. Only edit approved source files or create listed new tests. Never edit existing tests. Use targeted checks during development and pnpm verify for the finished candidate."
        : spec(t.project).legacy === "engines"
          ? "Only edit existing approved source files or create listed new tests. Never edit existing tests. Use targeted checks during development and pnpm verify for the finished candidate."
          : "Edit only existing approved files. Run python -m unittest and fix failures.") +
    " Return empty edits and verdict complete when done. Only these files may change and will be exported: " +
    t.paths.join(", ")
  );
}
