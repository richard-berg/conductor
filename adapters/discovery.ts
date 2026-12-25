import { guideHash } from "../src/instructions.ts";
import { owner, validateConfig, type Entry } from "../src/registry.ts";
import { installPlan, regular } from "./images.ts";
export function propose(
  project: string,
  metadata: { branch: string; board: number; checks: string[]; tree: string },
  read: (sha: string) => Buffer,
) {
  const { branch, board, checks, tree } = metadata;
  const paths = tree
    .split("\0")
    .map((line) => line.slice(line.indexOf("\t") + 1));
  const decisions: string[] = [];
  const text = (name: string) => {
    const sha = regular(tree, name);
    return sha ? read(sha).toString("utf8") : "";
  };
  const manifest = text("package.json");
  const python = paths.some((p) => /\.py$/.test(p));
  const devcontainers = paths.filter((p) =>
    /^(?:\.devcontainer(?:\/[^/]+)?\/devcontainer\.json|\.devcontainer\.json|Dockerfile)$/.test(
      p,
    ),
  );
  const workflows = paths.filter((p) =>
    /^\.github\/workflows\/[^/]+\.ya?ml$/.test(p),
  );
  const docs = paths.filter((p) =>
    /^(?:AGENTS|README|ROADMAP|CONTRIBUTING|docs\/(?:roadmap|technical-design|product-requirements))\.md$/i.test(
      p,
    ),
  );
  let verification: Entry["verification"];
  if (manifest) {
    const pkg = JSON.parse(manifest);
    if (python)
      decisions.push("Mixed Python and Node sources. Confirm the test suite.");
    const pnpm = !!regular(tree, "pnpm-lock.yaml");
    const npm = !!regular(tree, "package-lock.json");
    if (pnpm === npm)
      throw Error("Choose a single supported lockfile (npm or pnpm).");
    const script = ["verify", "test"].find(
      (k) => typeof pkg.scripts?.[k] === "string" && pkg.scripts[k].trim(),
    );
    if (!script)
      throw Error("No root verify or test script. Review the test adapter.");
    verification = ((pnpm ? "pnpm-" : "npm-") +
      script) as Entry["verification"];
  } else if (python) {
    const pytest =
      paths.some((p) => /(^|\/)(pytest\.ini|conftest\.py)$/.test(p)) ||
      ["requirements-dev.txt", "requirements.txt", "pyproject.toml"].some((p) =>
        /\bpytest\b/.test(text(p)),
      );
    verification = pytest ? "pytest" : "unittest";
    if (
      paths.includes("pyproject.toml") &&
      !paths.some((p) => /^requirements(?:-dev)?\.txt$/.test(p))
    )
      decisions.push(
        "Review Python dependencies. Only requirements files are installed.",
      );
  } else throw Error("No supported Python or Node test suite detected.");
  const guidance = docs
    .filter((p) =>
      /^(AGENTS|ROADMAP|docs\/(?:roadmap|product-requirements))\.md$/i.test(p),
    )
    .map((path) => {
      const raw = text(path);
      if (!raw.trim() || Buffer.byteLength(raw) > 240000)
        throw Error("Review empty or oversized guide " + path);
      return { path, sha256: [guideHash(raw)] };
    });
  const registration = validateConfig(project, {
    repository: owner + "/" + project,
    branch,
    folder: project,
    board,
    checks,
    mode: "observe",
    autonomy: "managed",
    automaticDelivery: false,
    adapter: manifest ? "typescript" : "python",
    minimumTests: manifest ? 0 : 1,
    verification,
    guidance,
    watch: [],
    focus:
      "Review correctness, regressions and test coverage against the project requirements.",
  });
  const plan = installPlan(registration, tree, read);
  return {
    registration,
    docs,
    workflows,
    devcontainers,
    installInputs: [...plan.inputs.keys()],
    decisions,
  };
}
