import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { work } from "../src/projects.ts";
import { snapshots } from "../src/candidates.ts";
import { dependencyEvidence, floorChange } from "../src/dependency-evidence.ts";
import { operatorBoundary } from "../src/risk.ts";
import type { Task } from "../src/policy.ts";
const assignment: Task = {
  id: "feature",
  base: "a".repeat(40),
  kind: "build",
  project: "tactus",
  work: "issue",
  objective: "Update developer tools",
  priority: 1,
  boardDigest: "a".repeat(64),
  issue: 52,
  paths: [],
};

test("report the unchanged dependency graph on an exact snapshot without granting publication", (ctx) => {
  const id = "floor-" + randomUUID();
  const cwd = work(id);
  mkdirSync(cwd, { recursive: true });
  ctx.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "core.autocrlf=false", ...args], {
      cwd,
      encoding: "utf8",
      windowsHide: true,
    });
  git("init", "-q", "--template=");
  const manifest =
    JSON.stringify(
      {
        private: true,
        scripts: { test: "turbo run test" },
        devDependencies: { turbo: "^2.11.7" },
      },
      null,
      2,
    ) + "\n";
  const lock = `---
lockfileVersion: '9.0'

importers:

  .:
    devDependencies:
      turbo:
        specifier: ^2.11.7
        version: 2.11.17

packages:

  turbo@2.11.17:
    resolution: {integrity: sha512-${Buffer.alloc(64).toString("base64")}}
    hasBin: true

snapshots:

  turbo@2.11.17: {}
`;
  const write = (a: string, b: string) => {
    writeFileSync(join(cwd, "package.json"), a);
    writeFileSync(join(cwd, "pnpm-lock.yaml"), b);
  };
  write(manifest, lock);
  git("add", "package.json", "pnpm-lock.yaml");
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-qm",
    "base",
  );
  const t = {
    ...assignment,
    id,
    base: git("rev-parse", "HEAD").trim(),
    objective: "Update developer tools",
    paths: ["package.json", "pnpm-lock.yaml"],
    create: [],
  };
  const next = manifest.replace("^2.11.7", "^2.11.17");
  const frozen = lock.replace("^2.11.7", "^2.11.17");
  write(next, frozen);
  const patch = git("diff", "--no-color");
  // Only the sealed patch and the pinned Git objects are evidence.
  write("untrusted", "untrusted");
  snapshots(t, false, cwd).save(patch);
  assert.match(
    dependencyEvidence(t, patch, cwd)[0]!,
    /turbo.*matches locked 2.11.17/,
  );
  assert.equal(operatorBoundary(t, patch), true);
  assert.match(dependencyEvidence(t, patch + "stale", cwd)[0]!, /No proof/);
  assert.match(
    dependencyEvidence(
      { ...t, paths: [...t.paths, "src/file.ts"] },
      patch,
      cwd,
    )[0]!,
    /No proof/,
  );
  for (const [m, l] of [
    [next.replace('"test":', '"postinstall":'), frozen],
    [next.replace("turbo run test", "echo passed"), frozen],
    [next.replace("devDependencies", "dependencies"), frozen],
    [next, lock],
    [next, frozen.replace("integrity:", "tarball:")],
    [next, frozen.replace("sha512-A", "sha512-B")],
    [next, frozen.replace("version: 2.11.17", "version: 2.11.11")],
    [next, frozen + "\nextra: true\n"],
    [next.replace("^2.11.17", "~2.11.17"), frozen],
  ] as const)
    assert.equal(floorChange(manifest, lock, m, l), undefined);
});
