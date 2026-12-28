import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Queue } from "../src/state.ts";
import { reviewPin, saveReview, type Input } from "../src/review-history.ts";
import { digest } from "../src/publisher.ts";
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

test("only the sealed root dev floor with matching independent reviews qualifies for publication", async (ctx) => {
  const id = "floor-" + randomUUID();
  const root = work(id);
  const cwd = join(root, "data", "repos", "tactus.git");
  mkdirSync(cwd, { recursive: true });
  ctx.after(() => rmSync(root, { recursive: true, force: true }));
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
        packageManager: "pnpm@12.11.2",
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
    configDependencies: {}
    packageManagerDependencies:
      pnpm:
        specifier: 12.11.2
        version: 12.11.2

packages:

  pnpm@12.11.2:
    resolution: {integrity: sha512-${Buffer.alloc(64).toString("base64")}}

snapshots:

  pnpm@12.11.2: {}

---
lockfileVersion: '9.0'

settings:
  autoInstallPeers: true
  excludeLinksFromLockfile: false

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
  // Run the real screening path against a private host mirror.
  for (const entry of [
    "src",
    "adapters",
    "projects",
    "package.json",
    "result.schema.json",
  ])
    cpSync(join(import.meta.dirname, "..", entry), join(root, entry), {
      recursive: true,
    });
  const {
    onOutcome,
    flow,
    safeCI,
    requiresHuman,
  }: typeof import("../src/delivery.ts") = await import(
    pathToFileURL(join(root, "src", "delivery.ts")).href
  );
  for (const mode of ["complete", "no security", "veto", "stale patch"]) {
    const q = new Queue(":memory:");
    try {
      const bytes = mode === "stale patch" ? patch + "stale" : patch;
      q.add(t);
      onOutcome(q, t, "review", bytes, undefined, true);
      assert.ok(!safeCI(q, t, id, digest(bytes)));
      const pin = reviewPin(q, t);
      const decision = {
        revision: pin.revision,
        action: "final-review" as const,
        reason: "no blockers",
        blockers: [],
        followUps: [],
        advice: [],
        dismissed: [],
      };
      const expert: Input = {
        role: "architecture",
        job: "arch",
        verdict: "complete",
        disposition: "operator",
        findings: [],
        resolved: [],
      };
      const panel = [expert];
      if (mode !== "no security")
        panel.push({ ...expert, role: "security", job: "security" });
      saveReview(q, pin, "panel", panel, decision);
      const review: Task = {
        ...t,
        kind: "review",
        parent: id,
        id: id + "-review",
      };
      saveReview(
        q,
        pin,
        "review",
        [
          {
            ...expert,
            job: review.id,
            role: "review",
            verdict: "approve",
            disposition: "low-risk",
          },
        ],
        decision,
      );
      if (mode === "veto")
        q.db
          .prepare("INSERT INTO controls VALUES(?,?)")
          .run("human:" + id, "required");
      onOutcome(
        q,
        review,
        "ready",
        "",
        {
          verdict: "approve",
          disposition: "low-risk",
          report: "Verified",
          publication: {
            title: "Raise the development tool minimum",
            summary: "Align the minimum with the current locked patch.",
            verification:
              "Verified the same dependencies and successful workspace checks.",
          },
        },
        true,
      );
      assert.equal(
        flow(q, t)?.stage,
        mode === "complete" ? "publish" : "local",
        mode,
      );
      assert.equal(safeCI(q, t, id, digest(bytes)), mode === "complete");
      assert.equal(requiresHuman(q, t, id), mode !== "complete");
      assert.ok(!safeCI(q, { ...t, base: "b".repeat(40) }, id, digest(bytes)));
    } finally {
      q.db.close();
    }
  }
  assert.ok(operatorBoundary({ ...t, manual: true }, patch));
  assert.match(dependencyEvidence(t, patch + "stale", cwd)[0]!, /No proof/);
  assert.match(
    dependencyEvidence(
      { ...t, paths: [...t.paths, "src/file.ts"] },
      patch,
      cwd,
    )[0]!,
    /No proof/,
  );
  // Even unchanged misleading metadata on both sides must not qualify.
  for (const invalid of [
    lock.replace("  turbo@2.11.17: {}", "  turbo@2.11.17-other: {}"),
    lock.replace(
      "  turbo@2.11.17: {}",
      "  turbo@2.11.17: {}\n  'turbo@2.11.17': {}",
    ),
    lock.replace("    hasBin: true", "    resolution: {tarball: file:other}"),
    lock.replace(
      "      turbo:",
      "      turbo:\n        specifier: ^2.11.1\n        version: 2.11.1\n      turbo:",
    ),
    lock.replace("      turbo:", "      turbo: &alias"),
    lock.replace(
      "    devDependencies:",
      "    other: |\n      devDependencies:",
    ),
    lock.replace(
      "  .:\n    devDependencies:",
      "  apps/site:\n    devDependencies:",
    ),
    lock.replace(
      "        version: 2.11.17",
      "        version: 2.11.17(peer@1.0.0)",
    ),
    lock.replace("        version: 2.11.17", "        version: 2.11.18"),
    lock.replace("        version: 12.11.2", "        version: 12.11.3"),
    lock + "\n---\nextra: true\n",
  ])
    assert.equal(
      floorChange(
        manifest,
        invalid,
        next,
        invalid.replace("^2.11.7", "^2.11.17"),
      ),
      undefined,
    );
  assert.equal(
    floorChange(
      manifest.replace("true", "false"),
      lock,
      next.replace("true", "false"),
      frozen,
    ),
    undefined,
  );
  for (const [m, l] of [
    [next.replace('"test":', '"postinstall":'), frozen],
    [next.replace("turbo run test", "echo passed"), frozen],
    [next.replace("devDependencies", "dependencies"), frozen],
    [next, lock],
    [next, frozen.replaceAll("integrity:", "tarball:")],
    [next, frozen.replaceAll("sha512-A", "sha512-B")],
    [next, frozen.replace("version: 2.11.17", "version: 2.11.11")],
    [next, frozen + "\nextra: true\n"],
    [next.replace("^2.11.17", "~2.11.17"), frozen],
  ] as const)
    assert.equal(floorChange(manifest, lock, m, l), undefined);
});
