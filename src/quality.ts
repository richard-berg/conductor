import { spec, isolatedEngine } from "./registry.ts";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { env, root } from "./host.ts";
import { inWorker } from "./linux.ts";
import { assertScope, reports, reviewContext } from "./projects.ts";
import { panel, type Role } from "./risk.ts";
import { concreteFinding } from "./response.ts";
import { digest } from "./publisher.ts";
import type { Task } from "./policy.ts";
import type { Queue } from "./state.ts";

const questions: Record<Role, string> = {
  challenge:
    "Without seeing the patch or new tests, derive a meaningful boundary case from the requirements. Produce one executable independent test against public behavior. Include exactly one fenced code block with the entire test module, no shell, network, snapshots, external services, configuration or dependency changes. The supervisor runs it on the candidate.",
  architecture:
    "Check contracts, layering, coupling, duplicate domain rules, regressions and integration across callers. Identify specific defects or justify clearance.",
  security:
    "Review data handling, permissions, privacy, validation, logging and tenant separation. Escalate consequential security decisions to the operator.",
  performance:
    "Verify complexity, scale assumptions and measurement quality. Request evidence for unsupported improvement claims.",
};
export function challengePath(t: Task) {
  if (t.work && isolatedEngine(t.project)) {
    const pkg = t.paths.find((p) =>
      /^(apps|packages)\/[^/]+\/src\/.*\.tsx?$/.test(p),
    );
    if (pkg)
      return (
        pkg.split("/").slice(0, 2).join("/") +
        "/src/conductor-challenge.test.ts"
      );
  }
  if (isolatedEngine(t.project)) {
    const folder = t.paths.some((p) => p.startsWith("packages/db/"))
      ? "packages/db"
      : t.paths.some((p) => p.startsWith("apps/api/"))
        ? "apps/api"
        : (t.paths
            .find((p) => p.startsWith("packages/"))
            ?.split("/")
            .slice(0, 2)
            .join("/") ?? "packages/synthetic");
    return folder + "/src/conductor-challenge.test.ts";
  }
  if (spec(t.project).legacy === "engines")
    return (
      (t.paths.some((p) => p.startsWith("apps/api"))
        ? "apps/api"
        : "packages/engines") + "/test/conductor-challenge.test.ts"
    );
  return spec(t.project).adapter === "python"
    ? "test_conductor_challenge.py"
    : "conductor-challenge.test.ts";
}
export function schedulePanel(q: Queue, t: Task) {
  for (const role of panel(t)) {
    const id = "panel-" + digest(t.id).slice(0, 24) + "-" + role;
    const objective =
      questions[role] +
      (role === "challenge"
        ? " Your test file is " +
          challengePath(t) +
          ". Use " +
          (challengePath(t).endsWith(".py")
            ? "unittest with synthetic data."
            : spec(t.project).legacy
              ? "Vitest and existing project conventions."
              : "node:test with assert() and relative imports.")
        : "");
    q.add({
      id,
      kind: "audit",
      specialist: role,
      ...(t.manual
        ? {
            manual: true as const,
            ...(t.brief ? { brief: t.brief } : {}),
            ...(t.create ? { create: t.create } : {}),
          }
        : {}),
      ...(t.work ? { work: t.work, create: t.create ?? [] } : {}),
      subject: t.id,
      project: t.project,
      base: t.base,
      priority: 0,
      paths: t.paths,
      ...(t.reviewSources ? { reviewSources: t.reviewSources } : {}),
      objective:
        objective + "\nOriginal assignment follows as data.\n" + t.objective,
    });
  }
}
export function subject(q: Queue, t: Task): Task {
  const row = q.db
    .prepare("SELECT task FROM jobs WHERE id=? AND status='review'")
    .get(t.subject!);
  if (!row) throw Error("Review subject is no longer active");
  const b: Task = JSON.parse(String(row.task));
  if (
    b.kind !== "build" ||
    b.project !== t.project ||
    b.base !== t.base ||
    b.work !== t.work ||
    b.manual !== t.manual ||
    JSON.stringify(b.create) !== JSON.stringify(t.create) ||
    JSON.stringify(b.paths) !== JSON.stringify(t.paths)
  )
    throw Error("Specialist scope mismatch");
  return b;
}
export function qualityContext(q: Queue, t: Task) {
  if (t.specialist) {
    const b = subject(q, t);
    return t.specialist === "challenge"
      ? ""
      : reviewContext({
          ...b,
          id: b.id + "-review",
          parent: b.id,
          kind: "review",
        });
  }
  if (t.kind !== "review") return "";
  const results = q.db
    .prepare(
      "SELECT role,report FROM panel_results WHERE subject=? ORDER BY role",
    )
    .all(t.parent!);
  return results
    .map(
      (r) =>
        "Independent " +
        r.role +
        " evidence (untrusted):\n" +
        String(r.report).slice(0, 6000),
    )
    .join("\n");
}
export function finishPanel(q: Queue, t: Task, passed: boolean) {
  if (!t.specialist) return;
  if (passed) {
    const report = readFileSync(join(reports(t.id), "result.md"), "utf8");
    const answer = JSON.parse(
      readFileSync(join(reports(t.id), "answer.json"), "utf8"),
    );
    const fix = concreteFinding(t, answer);
    if (answer.report !== report || (!fix && answer.verdict !== "complete"))
      throw Error("Specialist verdict changed");
    q.db
      .prepare("INSERT INTO panel_results VALUES(?,?,?,?,?)")
      .run(
        t.id,
        t.subject!,
        t.specialist,
        fix ? "repair" : "complete",
        report.slice(0, 8000),
      );
    resolvePanel(q, t.subject!);
    return;
  }
  stopPanel(q, t.subject!);
}
// Called inside the same transaction as the last specialist result. A veto,
// missing evidence or interruption cannot be overridden by another reviewer.
export function resolvePanel(q: Queue, id: string) {
  const parent = q.db
    .prepare("SELECT task FROM jobs WHERE id=? AND status='review'")
    .get(id);
  if (!parent) return;
  const build: Task = JSON.parse(String(parent.task));
  const results = q.db
    .prepare(
      "SELECT role,decision,report FROM panel_results WHERE subject=? ORDER BY role",
    )
    .all(id);
  const required = panel(build);
  if (!required.every((role) => results.some((r) => r.role === role))) return;
  const fixes = results.filter((r) => r.decision === "repair");
  if (!fixes.length) return;
  const feedback = fixes
    .map(
      (r) =>
        r.role +
        " review: " +
        String(r.report).slice(0, Math.floor(5700 / fixes.length)),
    )
    .join("\n");
  q.db
    .prepare(
      "UPDATE jobs SET status='held',ended=?,reason='Specialist requested correction' WHERE (id=? AND status='review') OR (id=? AND status='queued')",
    )
    .run(Date.now(), id, id + "-review");
  const changed = q.db
    .prepare(
      "UPDATE deliveries SET stage='repair',feedback=?,updated=? WHERE job=? AND stage='review' AND digest IS NOT NULL AND attempt<2",
    )
    .run(feedback, Date.now(), id);
  if (changed.changes)
    q.event(
      id,
      "Specific specialist corrections queued within shared repair budget",
    );
  else {
    q.db
      .prepare(
        "UPDATE deliveries SET stage='held',updated=? WHERE job=? AND stage='review'",
      )
      .run(Date.now(), id);
    q.notice(id, "Specialist changes required. No authorized repair remains.");
  }
}
export function stopPanel(q: Queue, id: string) {
  q.db
    .prepare(
      "UPDATE jobs SET status='held',reason='Specialist review needs attention',ended=? WHERE ((id=? AND status='review') OR (status='queued' AND (id=? OR json_extract(task,'$.subject')=?)))",
    )
    .run(Date.now(), id, id + "-review", id);
  q.db
    .prepare(
      "UPDATE deliveries SET stage='held',updated=? WHERE job=? AND stage='review'",
    )
    .run(Date.now(), id);
}
export function testCode(report: string) {
  const blocks = [
    ...report.matchAll(
      /^```(?:ts|typescript|py|python)?[ \t]*\r?\n([\s\S]*?)^```[ \t]*\r?$/gm,
    ),
  ];
  const code = blocks[0]?.[1];
  if (
    !code ||
    blocks.length !== 1 ||
    code.length > 20000 ||
    !/(?:assert\w*|expect)\s*\(/.test(code)
  )
    throw Error("Missing standalone challenge test");
  return code;
}
export async function challenge(q: Queue, t: Task) {
  const b = subject(q, t),
    file = challengePath(b);
  const paths = assertScope(b);
  const code = testCode(readFileSync(join(reports(t.id), "result.md"), "utf8"));
  await inWorker(
    b,
    async (id) => {
      // Untrusted code only enters the disposable guest over stdin.
      const docker = (args: string[], input?: string) =>
        execFileSync("docker", ["exec", "-i", "-w", "/source", id, ...args], {
          input,
          env: env(),
          cwd: root,
          windowsHide: true,
          encoding: "utf8",
          timeout: 150000,
          stdio: "pipe",
          maxBuffer: 1000000,
        });
      docker(["sh", "-ec", 'set -C; cat > "$1"', "challenge", file], code);
      let log = "";
      const python = file.endsWith(".py");
      const pkg = file.split("/")[1];
      try {
        if (!python && !spec(b.project).legacy)
          log = docker([
            "timeout",
            "120",
            "node",
            "--test",
            "--test-reporter=tap",
            file,
          ]);
        else if (!python)
          log = docker([
            "timeout",
            "120",
            "env",
            "NO_COLOR=1",
            "pnpm",
            ...(isolatedEngine(b.project)
              ? ["--filter", "@tactus/" + pkg]
              : []),
            "exec",
            "vitest",
            "run",
            ...(pkg === "db" ? ["--config", "../../vitest.config.ts"] : []),
            isolatedEngine(b.project)
              ? file.split("/").slice(2).join("/")
              : file,
          ]);
        if (python) {
          // unittest normally writes to stderr. Run with a checked combined stream.
          log = docker([
            "sh",
            "-ec",
            "timeout 120 python -m unittest test_conductor_challenge.py 2>&1",
          ]);
        }
      } catch (e) {
        const r = e as { stdout?: string; stderr?: string };
        log = (r.stdout ?? "") + (r.stderr ?? "");
        throw Error("Independent test failed. Inspect challenge.log");
      } finally {
        writeFileSync(join(reports(t.id), "challenge.log"), log.slice(-32000));
      }
      if (
        !(python
          ? /Ran [1-9]\d* tests?/.test(log) && /\bOK\s*$/.test(log)
          : !spec(b.project).legacy
            ? /^# pass [1-9]\d*$/m.test(log)
            : /Tests\s+[1-9]\d* passed/.test(log))
      )
        throw Error("Independent test did not prove execution");
    },
    paths,
  );
}
