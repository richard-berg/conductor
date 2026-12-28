import {
  reviewHistory,
  panelDecision,
  storeInput,
  saveReview,
  finalPlan,
  type Answer,
} from "./review-history.ts";
import { isDeepStrictEqual, stripVTControlCharacters } from "node:util";
import {
  changesCoverage,
  managedRepair,
  requireLiveRepair,
  requireRepairAuthority,
} from "./main-repair.ts";
import { enabled as deliveryEnabled } from "./delivery.ts";
import { checkHarness, harnessRecord, type Run } from "./harness.ts";
import { snapshots } from "./candidates.ts";
import { assess } from "./repair-budget.ts";
import { challengePath, workspaceChallenge } from "../adapters/workspaces.ts";
export { challengePath } from "../adapters/workspaces.ts";
import {
  pythonChallenge,
  pythonChallengePassed,
} from "../adapters/execution.ts";
import { spec } from "./registry.ts";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join, basename } from "node:path";
import { env, root } from "./host.ts";
import { inWorker } from "./linux.ts";
import { engineImages } from "./intake.ts";
import {
  archiveInterrupted,
  assertScope,
  reports,
  reviewContext,
} from "./projects.ts";
import { reviewPanel, type Role } from "./risk.ts";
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
    "Review data handling, permissions, privacy, validation, logging and tenant separation. Inspect every changed installation or CI input, including indirect execution, package provenance, workflow privileges, verification strength and side effects before publication. Veto uncertain or unsafe execution. Escalate consequential security decisions to the operator.",
  performance:
    "Verify complexity, scale assumptions and measurement quality. Request evidence for unsupported improvement claims.",
};
function requiredPanel(q: Queue, t: Task) {
  const root = q.db
    .prepare("SELECT root FROM deliveries WHERE project=? AND job=?")
    .get(t.project, t.id)?.root;
  return reviewPanel(
    q,
    t,
    typeof root === "string" && managedRepair(q, t.project, root),
  );
}
export function schedulePanel(q: Queue, t: Task) {
  for (const role of requiredPanel(q, t)) {
    const id = "panel-" + digest(t.id).slice(0, 24) + "-" + role;
    const objective =
      questions[role] +
      (role === "challenge"
        ? " Your test file is " +
          challengePath(t) +
          ". Use " +
          (challengePath(t).endsWith(".py")
            ? "unittest with synthetic data. Only when checking an SDK field value whose spelling is determined by the pinned serializer, place the exact comment # SDK value lookup: use pinned serializer casing immediately above the direct self.assertEqual lookup. This permits one host-checked casing correction. Never opt in when spelling, field presence, or the serialization contract itself is under test or uncertain."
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
      ...(t.remove ? { remove: t.remove } : {}),
      ...(t.remove && t.proposal ? { proposal: t.proposal } : {}),
      ...(t.finding ? { finding: t.finding } : {}),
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
    JSON.stringify(b.remove) !== JSON.stringify(t.remove) ||
    (b.remove && b.proposal !== t.proposal) ||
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
      : [
          reviewHistory(q, b, false),
          reviewContext({
            ...b,
            id: b.id + "-review",
            parent: b.id,
            kind: "review",
          }),
        ].join("\n");
  }
  if (t.kind !== "review") return "";
  const results = q.db
    .prepare(
      "SELECT role,report FROM panel_results WHERE subject=? ORDER BY role",
    )
    .all(t.parent!);
  return [
    reviewHistory(q, { ...t, kind: "build", id: t.parent! }, true),
    results
      .map(
        (r) =>
          "Independent " +
          r.role +
          " evidence (untrusted):\n" +
          String(r.report).slice(0, 6000),
      )
      .join("\n"),
  ].join("\n");
}
export function finishPanel(
  q: Queue,
  t: Task,
  passed: boolean,
  dir = reports(t.id),
) {
  if (!t.specialist) return;
  if (passed) {
    const report = readFileSync(join(dir, "result.md"), "utf8");
    const answer = JSON.parse(readFileSync(join(dir, "answer.json"), "utf8"));
    const fix = concreteFinding(t, answer);
    storeInput(q, subject(q, t), t, answer);
    const audit =
      t.specialist === "challenge" ? harnessRecord(q, t.id) : undefined;
    if (
      audit &&
      (audit.result !== "corrected" ||
        audit.pin.subject !== t.subject ||
        audit.pin.base !== t.base ||
        audit.source !== testCode(report))
    )
      throw Error("Challenge remains unresolved");
    if (answer.report !== report || (!fix && answer.verdict !== "complete"))
      throw Error("Specialist verdict changed");
    q.db
      .prepare("INSERT INTO panel_results VALUES(?,?,?,?,?)")
      .run(
        t.id,
        t.subject!,
        t.specialist,
        fix ? "repair" : "complete",
        (
          (audit
            ? "Supervisor verified harness correction against the pinned base and candidate. Private diff follows.\n" +
              audit.diff +
              "\nOriginal challenge follows.\n"
            : "") + report
        ).slice(0, 8000),
      );
    if (fix)
      q.db
        .prepare("INSERT INTO controls VALUES(?,?)")
        .run("findings:" + t.id, JSON.stringify(answer.findings ?? []));
    resolvePanel(q, t.subject!);
    return;
  }
  const audit =
    t.specialist === "challenge" ? harnessRecord(q, t.id) : undefined;
  const reason =
    audit && audit.result !== "corrected"
      ? "Engineering review required. " + audit.reason
      : undefined;
  stopPanel(q, t.subject!, reason);
  if (
    reason &&
    !q.db
      .prepare("SELECT 1 FROM notices WHERE job=? AND detail=?")
      .get(t.subject!, reason)
  )
    q.notice(t.subject!, reason);
  return reason;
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
  const required = requiredPanel(q, build);
  if (!required.every((role) => results.some((r) => r.role === role))) return;
  const decision = panelDecision(q, build, required);
  if (decision?.action === "held") return holdReview(q, id, decision.reason);
  if (decision?.action === "adjudicate" || decision?.action === "final-review")
    return;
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
  const extension = !decision && assess(q, id, feedback, false);
  q.db
    .prepare(
      "UPDATE jobs SET status='held',ended=?,reason='Specialist requested correction' WHERE (id=? AND status='review') OR (id=? AND status='queued')",
    )
    .run(Date.now(), id, id + "-review");
  const changed = q.db
    .prepare(
      "UPDATE deliveries SET stage='repair',feedback=?,updated=? WHERE job=? AND stage='review' AND digest IS NOT NULL AND (attempt<2 OR ?=1)",
    )
    .run(feedback, Date.now(), id, Number(extension));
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
export function stopPanel(
  q: Queue,
  id: string,
  reason = "Specialist review needs attention",
) {
  q.db
    .prepare(
      "UPDATE jobs SET status='held',reason=?,ended=? WHERE ((id=? AND status='review') OR (status='queued' AND (id=? OR json_extract(task,'$.subject')=?)))",
    )
    .run(reason, Date.now(), id, id + "-review", id);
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
const negativeControl =
  /\b(?:AssertionError\b|expected |assertion failed\b|(?:Error|ValidationError):\s*declared port requires an output\b)/i;

// Tracked Vitest fixtures must retain every named case, including the case
// that failed during setup. Reject incomplete, duplicate or skipped results.
function vitestCases(log: string, fixture: string, failing: boolean) {
  try {
    const report = JSON.parse(log);
    if (report.success !== !failing || report.testResults?.length !== 1) return;
    const suite = report.testResults[0];
    if (suite.name !== "/source/" + fixture && suite.name !== fixture) return;
    const cases = new Set<string>();
    let failures = 0;
    if (!Array.isArray(suite.assertionResults)) return;
    for (const result of suite.assertionResults) {
      const name = result.fullName;
      if (typeof name !== "string" || !name.trim() || cases.has(name)) return;
      cases.add(name);
      if (result.status === "failed") {
        if (
          !failing ||
          !Array.isArray(result.failureMessages) ||
          !result.failureMessages.length ||
          !result.failureMessages.every(
            (message: unknown) =>
              typeof message === "string" && negativeControl.test(message),
          )
        )
          return;
        failures++;
      } else if (result.status !== "passed") return;
    }
    if (
      !cases.size ||
      failing !== failures > 0 ||
      report.numTotalTests !== cases.size ||
      report.numFailedTests !== failures ||
      report.numPassedTests !== cases.size - failures ||
      report.numPendingTests !== 0 ||
      report.numTodoTests !== 0
    )
      return;
    return cases;
  } catch {
    return;
  }
}

export function regressionPair(
  before: Run,
  after: Run,
  vitestFixture?: string,
) {
  if (before.status !== 1 || after.status !== 0) return false;
  const failed = stripVTControlCharacters(before.log);
  const passed = stripVTControlCharacters(after.log);
  if (
    /ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|SyntaxError|ImportError|ModuleNotFoundError|cannot find (?:module|package)|command not found|No test files found|failed to load|ECONNRESET|ENOTFOUND|service unavailable|no space left on device|\b(?:timed out|timeout exceeded|passed on retry)\b/i.test(
      failed + "\n" + passed,
    )
  )
    return false;
  if (vitestFixture !== undefined) {
    const prior = vitestCases(failed, vitestFixture, true);
    const current = vitestCases(passed, vitestFixture, false);
    return !!prior && !!current && isDeepStrictEqual(prior, current);
  }
  if (/^not ok \d+\b/m.test(failed))
    return (
      Number(/^# pass (\d+)$/m.exec(failed)?.[1]) +
        Number(/^# fail (\d+)$/m.exec(failed)?.[1]) ===
        Number(/^# pass (\d+)$/m.exec(passed)?.[1]) &&
      !/^# (?:skipped|todo|cancelled) [1-9]/m.test(failed) &&
      /^# fail [1-9]\d*$/m.test(failed) &&
      /ERR_ASSERTION|AssertionError|failureType: ['"]testCodeFailure['"]/.test(
        failed,
      ) &&
      /^# pass [1-9]\d*$/m.test(passed) &&
      /^# fail 0$/m.test(passed) &&
      !/^# (?:skipped|todo|cancelled) [1-9]/m.test(passed)
    );
  if (/Tests\s+[1-9]\d* failed/.test(failed)) {
    const summaries = (log: string) =>
      log
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => /^Tests\s/.test(line));
    const a = summaries(failed),
      b = summaries(passed);
    if (a.length !== 1 || b.length !== 1) return false;
    const prior =
      /^Tests\s+([1-9]\d*) failed(?:\s*\|\s*([1-9]\d*) passed)?(?:\s+\((\d+)\))?$/.exec(
        a[0]!,
      );
    const current = /^Tests\s+([1-9]\d*) passed(?:\s+\((\d+)\))?$/.exec(b[0]!);
    if (!prior || !current) return false;
    const total = Number(prior[1]) + Number(prior[2] ?? 0);
    return (
      Number.isSafeInteger(total) &&
      total === Number(current[1]) &&
      (!prior[3] || Number(prior[3]) === total) &&
      (!current[2] || Number(current[2]) === total) &&
      negativeControl.test(failed) &&
      !/\d+ (?:failed|skipped|todo)/.test(passed)
    );
  }
  return (
    /^FAIL: test/m.test(failed) &&
    /Ran ([1-9]\d*) tests?/.exec(failed)?.[1] ===
      /Ran ([1-9]\d*) tests?/.exec(passed)?.[1] &&
    /AssertionError/.test(failed) &&
    /FAILED \(failures=[1-9]\d*\)/.test(failed) &&
    /Ran [1-9]\d* tests?/.test(passed) &&
    /^OK\s*$/m.test(passed)
  );
}

export async function challenge(q: Queue, t: Task) {
  const b = subject(q, t),
    file = challengePath(b);
  const delivery = q.db
    .prepare("SELECT root FROM deliveries WHERE project=? AND job=?")
    .get(b.project, b.id);
  const owner = String(delivery?.root ?? b.id);
  const managed = managedRepair(q, b.project, owner);
  if (managed) requireRepairAuthority(q, b, owner);
  const paths = assertScope(b);
  const code = testCode(readFileSync(join(reports(t.id), "result.md"), "utf8"));
  const python = file.endsWith(".py");
  const images = engineImages(q, b);
  const launch = (
    side: "base" | "candidate",
    source: string,
    tracked?: string,
  ): Promise<Run> =>
    inWorker(
      // checkout(t) detached the specialist at the same project and base
      // checked by subject(). Only the build checkout contains the edits.
      side === "base" ? { ...b, id: t.id } : b,
      async (id) => {
        // A cold guest can finish provisioning after the grant expires.
        checkChallenge();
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
        const testFile = tracked ?? file;
        const structured = !!tracked && !python && spec(b.project).legacy;
        if (!tracked) {
          docker(
            ["sh", "-ec", 'set -C; cat > "$1"', "challenge", file],
            source,
          );
          // Copying can outlast the grant. Keep revocation outside the
          // catch that interprets a failed command as a test result.
          checkChallenge();
        }
        let log = "";

        try {
          if (!python && !spec(b.project).legacy)
            log = docker([
              "timeout",
              "120",
              "node",
              "--test",
              "--test-reporter=tap",
              testFile,
            ]);
          else if (!python) {
            const args = workspaceChallenge(b, testFile);
            log = docker(structured ? [...args, "--reporter=json"] : args);
          }
          if (python) log = docker(pythonChallenge(spec(b.project), testFile));
        } catch (e) {
          const r = e as {
            stdout?: string;
            stderr?: string;
            status?: number;
            code?: string;
            signal?: string;
          };
          if (structured) {
            if (
              r.code ||
              r.signal ||
              !r.stdout ||
              /cannot find (?:module|package)|timed out|command not found|failed to load|ECONNRESET|ENOTFOUND/i.test(
                r.stderr ?? "",
              )
            )
              return { status: null, log: "" };
            return { status: r.status ?? null, log: r.stdout };
          }
          return {
            status: r.status ?? null,
            log: ((r.stdout ?? "") + (r.stderr ?? "")).slice(-32000),
          };
        }
        return { status: 0, log: structured ? log : log.slice(-32000) };
      },
      side === "base" ? [] : paths,
      images,
    );
  const binding = () => {
    const live = subject(q, t);
    reviewContext({
      ...live,
      kind: "review",
      parent: live.id,
      id: live.id + "-review",
    });
    const candidate = snapshots(live).read();
    if (managed && changesCoverage(live.paths, candidate))
      throw Error(
        "Managed repair changes test execution or coverage. Inspect the fixture",
      );
    const patch = digest(candidate);
    const flow = q.db
      .prepare("SELECT root,project,digest,stage FROM deliveries WHERE job=?")
      .get(live.id);
    if (
      (managed &&
        (!flow || flow.root !== owner || flow.project !== b.project)) ||
      (flow && (flow.stage !== "review" || flow.digest !== patch))
    )
      throw Error("Challenge candidate changed");
    return { job: t.id, subject: live.id, base: live.base, patch };
  };
  const supported = python && spec(b.project).verification === "unittest";
  const pin = supported || managed ? binding() : undefined;
  const checkChallenge = () => {
    if (!managed) return;
    if (!deliveryEnabled() || !isDeepStrictEqual(pin, binding()))
      throw Error("Managed reproduction candidate or authority changed");
    requireLiveRepair(q, b, owner);
  };
  const execute = (...args: Parameters<typeof launch>) => {
    checkChallenge();
    return launch(...args);
  };
  const saved = harnessRecord(q, t.id);
  let pair:
    | { before: Run; after?: Run; source: string; vitestFixture?: string }
    | undefined;
  if (managed) {
    if (saved || !pin)
      throw Error("Managed repair needs a fresh independent reproduction");
    // A tracked fixture must execute from each checkout. Injecting the
    // candidate test into the base would erase the failure being measured.
    const fixtures = b.paths.filter((p) =>
      python
        ? /(?:^|\/)test_[^/]+\.py$/.test(p)
        : /\.(?:test|spec)\.tsx?$/.test(p),
    );
    if (fixtures.length > 1)
      throw Error("Ambiguous failing fixture. Inspect repair scope");
    const fixture = fixtures[0];
    const reservation = "main-probe:" + t.id;
    checkChallenge();
    if (
      !q.db
        .prepare("INSERT OR IGNORE INTO controls VALUES(?,?)")
        .run(reservation, JSON.stringify(pin)).changes
    )
      throw Error(
        "Managed reproduction already attempted. Inspect evidence before retry",
      );
    const before = await execute("base", code, fixture);
    if (before.status !== 1)
      throw Error(
        "Failure not reproduced on pinned base. Inspect prerequisites and intent",
      );
    pair = { before, source: fixture ?? digest(code) };
    if (fixture) {
      if (!python && spec(b.project).legacy) pair.vitestFixture = fixture;
      pair.after = await execute("candidate", code, fixture);
    }
  }
  const original = saved?.original ?? (await execute("candidate", code));
  writeFileSync(join(reports(t.id), "challenge.log"), original.log);
  const { log, status } = original;
  if (status !== 0) {
    if (pin && !managed) {
      const result = await checkHarness(
        q,
        pin,
        code,
        original,
        execute,
        binding,
      );
      if (result === "corrected") return;
      throw Error(harnessRecord(q, t.id)!.reason);
    }
    throw Error("Independent test failed. Inspect challenge.log");
  }
  if (
    !(python
      ? pythonChallengePassed(spec(b.project), log)
      : !spec(b.project).legacy
        ? /^# pass [1-9]\d*$/m.test(log)
        : /Tests\s+[1-9]\d* passed/.test(log))
  )
    throw Error("Independent test did not prove execution");
  if (managed && pair && pin) {
    const after = pair.after ?? original;
    if (!regressionPair(pair.before, after, pair.vitestFixture))
      throw Error(
        "Missing executed failing-before and passing-after evidence. Inspect fixture and assertions",
      );
    checkChallenge();
    q.tx(() => {
      if (!deliveryEnabled() || !isDeepStrictEqual(pin, binding()))
        throw Error("Managed reproduction candidate changed");
      requireRepairAuthority(q, b, owner);
      q.db.prepare("INSERT INTO controls VALUES(?,?)").run(
        "main-proof:" + b.id,
        JSON.stringify({
          ...pin,
          version: 2,
          root: owner,
          project: b.project,
          source: pair.source,
          before: digest(pair.before.log),
          after: digest(after.log),
          beforeStatus: pair.before.status,
          afterStatus: after.status,
        }),
      );
    });
  }
}
export function holdReview(q: Queue, id: string, reason: string) {
  const message =
    "Operator review required. " +
    reason +
    ". Inspect the independent evidence and decide whether to request a fresh review.";
  stopPanel(q, id, message);
  if (
    q.db
      .prepare("INSERT OR IGNORE INTO controls VALUES(?,?)")
      .run("review-hold:" + id, reason).changes
  )
    q.notice(id, message);
}

// A stalled panel uses the already required independent final reviewer.
// Only if the dispute begins at final review is one fresh read-only turn
// necessary. Preserve its predecessor before making the same slot claimable.
export function finishReview(
  q: Queue,
  t: Task,
  answer: Answer,
  plan: ReturnType<typeof finalPlan>,
  archive = archiveInterrupted,
) {
  if (!isDeepStrictEqual(plan, finalPlan(q, t, answer)))
    throw Error("Final review changed");
  const { pin, phase, input, decision } = plan;
  saveReview(q, pin, phase, [input], decision);
  if (decision.action === "held") {
    if (decision.reason === "confirmed budget limit" && phase === "adjudication") {
      stopPanel(q,pin.job,"Independent correction confirmed. Ordinary repairs exhausted.");
      q.notice(pin.job,"One more correction requires a local operator decision on these findings.");
      return true;
    }
    holdReview(q, pin.job, decision.reason);
    return true;
  }
  if (decision.action !== "adjudicate") return false;
  if (phase === "adjudication") throw Error("Adjudication already used");
  if (
    !q.db
      .prepare(
        "UPDATE jobs SET status='queued',lane=NULL,started=NULL,ended=NULL,reason=NULL WHERE id=? AND status='held' AND EXISTS(SELECT 1 FROM jobs WHERE id=? AND status='review')",
      )
      .run(t.id, pin.job).changes
  )
    throw Error("Lost independent review assignment");
  q.event(
    t.id,
    "Independent adjudication queued. Archived first review in " +
      basename(archive(t)),
  );
  return true;
}
