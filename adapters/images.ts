import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  writeFileSync,
  unlinkSync,
  rmdirSync,
} from "node:fs";
import { join } from "node:path";
import { data, env, run } from "../src/host.ts";
import { spec, type Entry } from "../src/registry.ts";

export function blob(project: string, sha: string, maxBuffer = 16000000) {
  if (!/^[a-f0-9]{40}$/.test(sha)) throw Error("Invalid Git blob");
  return execFileSync(
    "git",
    [
      "--git-dir=" + join(data, "repos", project + ".git"),
      "cat-file",
      "blob",
      sha,
    ],
    {
      env: env(),
      timeout: 30000,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer,
    },
  );
}
export function regular(tree: string, path: string) {
  const entry = tree
    .split("\0")
    .find((line) => line.slice(line.indexOf("\t") + 1) === path);
  if (!entry) return;
  const sha = /^100(?:644|755) blob ([a-f0-9]{40})\t/.exec(entry)?.[1];
  if (!sha) throw Error("Expected a regular file: " + path);
  return sha;
}
// Only named dependency manifests enter the build. No checkout, local
// package-manager credentials, install hooks or repository Dockerfiles.
export function installPlan(
  p: Entry,
  tree: string,
  read: (sha: string) => Buffer,
) {
  if (p.legacy)
    throw Error("Use validation/build.ps1 for existing image profiles");
  const inputs = new Map<string, Buffer>();
  const add = (name: string, optional = false) => {
    const sha = regular(tree, name);
    if (!sha) {
      if (!optional) throw Error("Missing " + name);
      return;
    }
    const bytes = read(sha);
    inputs.set(name, bytes);
    return bytes;
  };
  let recipe: string;
  if (p.adapter === "python") {
    add("requirements.txt", true);
    add("requirements-dev.txt", true);
    const args = [...inputs.keys()].map((k) => "-r " + k).join(" ");
    recipe =
      "FROM python:3.13-slim\nENV PYTHONDONTWRITEBYTECODE=1 PIP_DISABLE_PIP_VERSION_CHECK=1\nRUN apt-get update && apt-get install -y --no-install-recommends git && rm -rf /var/lib/apt/lists/* && git --version\nWORKDIR /deps\n" +
      (args
        ? "COPY " +
          [...inputs.keys()].join(" ") +
          " ./\nRUN python -m pip install --only-binary=:all: --no-cache-dir " +
          args +
          "\n"
        : "") +
      (p.verification === "pytest"
        ? "RUN --network=none python -m pytest --version\n"
        : "");
  } else {
    const pkg = JSON.parse(add("package.json")!.toString("utf8"));
    if (pkg.workspaces || regular(tree, "pnpm-workspace.yaml"))
      throw Error("Workspace layout needs a reviewed installation adapter");
    const self = p.verification === "conductor-check";
    if (self && add(".node-version")!.toString().trim() !== "24.21.0")
      throw Error("Review the Conductor Node version before changing the image");
    const pnpm = self || p.verification.startsWith("pnpm-");
    const lock = pnpm ? "pnpm-lock.yaml" : "package-lock.json";
    add(lock);
    const version = /^pnpm@(\d+\.\d+\.\d+)(?:\+sha\d+\.[0-9a-f]+)?$/.exec(
      pkg.packageManager,
    )?.[1];
    if (pnpm && !version) throw Error("Pin pnpm in packageManager");
    recipe =
      (self
        ? "FROM node:24.21.0-bookworm@sha256:3d27e5c11e5786e309ec3e03f93ae536eb36e6e5eb3714d5eb3300a36157add0\n"
        : "FROM node:26-bookworm@sha256:46b1474ea201f33d5e7e48161021d9951de265d886ec0e638ebfb430ac3e84be\n") +
      (pnpm
        ? "RUN npm install --global --ignore-scripts --no-audit --no-fund pnpm@" +
          version +
          "\n"
        : "") +
      "WORKDIR /deps\nRUN chown node:node /deps && python3 --version && git --version\nCOPY --chown=node:node package.json " +
      lock +
      " ./\nUSER node\nRUN " +
      (pnpm
        ? "pnpm install --frozen-lockfile --ignore-scripts"
        : "npm ci --ignore-scripts --no-audit --no-fund") +
      " && mkdir -p node_modules && chmod -R a+rX node_modules\n";
  }
  recipe += "WORKDIR /source\nENV HOME=/tmp\nUSER nobody\n";
  const hash = createHash("sha256").update(
    JSON.stringify([p.repository, p.verification, recipe]),
  );
  for (const [name, bytes] of inputs)
    hash.update(name).update(createHash("sha256").update(bytes).digest());
  return { recipe, inputs, digest: hash.digest("hex") };
}
export function imageKey(project: string, tree: string) {
  return (
    "image:" +
    project +
    ":" +
    installPlan(spec(project), tree, (sha) => blob(project, sha)).digest
  );
}
export function buildImage(project: string, base: string, tree: string) {
  const plan = installPlan(spec(project), tree, (sha) => blob(project, sha));
  const parent = join(data, "images");
  mkdirSync(parent, { recursive: true });
  const dir = mkdtempSync(join(parent, "build-"));
  const tag = "conductor-" + project + ":" + base;
  const files: string[] = [];
  try {
    for (const [name, bytes] of [
      ...plan.inputs,
      ["Dockerfile", Buffer.from(plan.recipe)] as const,
    ]) {
      const path = join(dir, name);
      writeFileSync(path, bytes, { flag: "wx" });
      files.push(path);
    }
    run("docker", ["build", "--tag", tag, dir], dir, 900000);
    return {
      tag,
      digest: plan.digest,
      id: run("docker", ["image", "inspect", "--format", "{{.Id}}", tag]),
    };
  } finally {
    for (const path of files) unlinkSync(path);
    rmdirSync(dir);
  }
}
