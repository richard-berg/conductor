import test from "node:test";
import assert from "node:assert/strict";
import { bindFiles, validateFiles, discoveryAllowed } from "../src/scope.ts";
import { autonomy, projects } from "../src/registry.ts";
import { checkTask, creates, localOnly, type Task } from "../src/policy.ts";
import { risk, conflicts, panel, operatorBoundary } from "../src/risk.ts";
import { Queue } from "../src/state.ts";
import { schedulePanel } from "../src/quality.ts";
import { digest } from "../src/publisher.ts";
import { reviewPin, saveReview, type Input } from "../src/review-history.ts";
import {
  flow,
  onOutcome,
  requiresHuman,
  safeCI,
  eligible,
} from "../src/delivery.ts";
const assignment: Task = {
  id: "feature",
  base: "a".repeat(40),
  kind: "build",
  project: "tactus",
  work: "issue",
  objective: "Show a detail page",
  priority: 1,
  boardDigest: "a".repeat(64),
  issue: 52,
  paths: [],
};
function exportPaths(paths: string[], t = assignment, tree = "") {
  return bindFiles(
    t,
    paths.map((path) => ({ path, before: "", after: "" })),
    tree,
  );
}
test("host binds files across packages and distinguishes existing tests from additions", () => {
  const file = "apps/web/src/page.test.ts";
  const task = exportPaths(
    [file, "packages/common/src/util.ts", "docs/new.md"],
    assignment,
    "100644 blob " + assignment.base + "\t" + file + "\0",
  );
  checkTask(task);
  assert.ok(!creates(task, file));
  assert.ok(creates(task, "docs/new.md"));
  assert.equal(risk(task), "R2");
  assert.equal(localOnly(task), false);
  assert.ok(conflicts(assignment, task));
  assert.throws(() => checkTask({ ...task, manual: true }));
  assert.throws(() =>
    checkTask({
      ...assignment,
      kind: "review",
      parent: "feature",
      id: "feature-review",
    }),
  );
  assert.throws(() =>
    bindFiles(assignment, [{ path: file, before: "", after: "raw body" }], ""),
  );
  assert.throws(() =>
    exportPaths(
      [file],
      assignment,
      "120000 blob " + assignment.base + "\t" + file + "\0",
    ),
  );
  assert.throws(() =>
    exportPaths(
      ["db/migrations/a.sql"],
      assignment,
      "100644 blob " + assignment.base + "\tdb/migrations/a.sql\0",
    ),
  );
  const q = new Queue(":memory:");
  try {
    q.add(task);
    schedulePanel(q, task);
    for (const { task: raw } of q.db.prepare("SELECT task FROM jobs").all())
      checkTask(JSON.parse(String(raw)));
  } finally {
    q.db.close();
  }
});
test("reject traversal, git internals, secrets, aliases and collisions before copying", () => {
  for (const p of [
    "../src",
    "/etc/passwd",
    "C:/a",
    "dir//file",
    "api\\path",
    "-o",
    "tmp,foo",
    "foo/CON.txt",
    "x/.git/config",
    "GIT~1/hooks",
    "BASE.TXT",
    "named:stream",
    "secrets/.env.local",
    "abc.key",
    "node_modules/test.js",
  ])
    assert.throws(() => validateFiles([p]), p);
  for (const files of [
    [],
    ["a", "a"],
    ["dir/a", "Dir/b"],
    ["dir/a", "dir"],
    ["a", "A"],
  ])
    assert.throws(() => validateFiles(files));
});
test("sensitive work without a complete patch cannot earn clearance and CI inputs start local", () => {
  for (const file of [
    "apps/api/src/auth/login.ts",
    "packages/db/migrations/new.sql",
    "packages/audience/src/types.ts",
    "src/roles.ts",
  ]) {
    const t = exportPaths([file]);
    checkTask(t);
    assert.equal(risk(t), "R3");
    assert.ok(panel(t).includes("security"));
    assert.equal(localOnly(t), false);
    assert.equal(operatorBoundary(t, ""), true);
  }
  for (const file of [
    ".github/workflows/test.yml",
    "infra/main.tf",
    "apps/web/package.json",
    "deploy/compose/compose.yaml",
    "scripts/verify.ts",
    "AGENTS.md",
  ]) {
    const t = exportPaths([file]);
    checkTask(t);
    assert.equal(risk(t), "R3");
    assert.equal(localOnly(t), true);
    assert.equal(operatorBoundary(t, ""), true);
  }
  assert.throws(() =>
    checkTask({ ...assignment, objective: "Deploy to production" }),
  );
});
test("R3 keeps its specialist panel but routine work can earn digest-bound merge clearance", () => {
  for (const [path, line, human] of [
    ["apps/api/src/dates.ts", "+return normalize(date)", false],
    ["packages/db/src/facts.ts", "+return constraint.isPartial", false],
    [
      "packages/domain/src/auth.test.ts",
      "+expect(hasRole(actor)).toBe(false)",
      false,
    ],
    ["apps/api/src/dates.ts", "-if (!hasRole(actor)) return deny()", true],
    ["apps/api/src/dates.ts", "+await send_email(message)", true],
    ["apps/api/src/auth/login.ts", "+return hasRole(actor)", true],
  ] as const) {
    const q = new Queue(":memory:");
    try {
      const t = exportPaths([path], {
        ...assignment,
        objective: "Correct a tenant-specific date regression",
      });
      assert.ok(panel(t).includes("security"));
      q.add(t);
      onOutcome(
        q,
        t,
        "review",
        line.startsWith("-")
          ? changed(path, line.slice(1), "return result")
          : changed(path, "return previous", line.slice(1)),
        undefined,
        true,
      );
      assert.ok(requiresHuman(q, t, t.id));
      onOutcome(
        q,
        { ...t, kind: "review", id: t.id + "-review", parent: t.id },
        "ready",
        "",
        {
          verdict: "approve",
          disposition: "low-risk",
          report: "Verified",
          publication: {
            title: "Normalize event dates",
            summary:
              "Handle repeated midnight without shifting the event date.",
            verification: "Regression tests cover both timezone offsets.",
          },
        },
        true,
      );
      assert.equal(requiresHuman(q, t, t.id), human, path);
      q.db.prepare("UPDATE deliveries SET digest='different'").run();
      assert.ok(requiresHuman(q, t, t.id));
    } finally {
      q.db.close();
    }
  }
});
test("a reviewer can escalate ordinary work and a later repair cannot clear that decision", () => {
  const q = new Queue(":memory:");
  try {
    for (const [id, path, stage] of [
      ["ordinary", "src/ordinary.ts", "publish"],
      ["workflow", ".github/workflows/tests.yml", "local"],
    ] as const) {
      const t = exportPaths([path], { ...assignment, id });
      q.add(t);
      onOutcome(q, t, "review", "patch", undefined, true);
      onOutcome(
        q,
        { ...t, id: id + "-review", kind: "review", parent: id },
        "ready",
        "",
        {
          verdict: "approve",
          disposition: "manual-pr",
          report: "Needs human judgment",
          publication: {
            title: "Filter the event list",
            summary:
              "Users can narrow the list by name without changing the order of the events.",
            verification: "Tests cover filtering and clearing the search.",
          },
        },
        true,
      );
      assert.equal(flow(q, t)?.stage, stage);
      assert.ok(requiresHuman(q, assignment, id));
    }
  } finally {
    q.db.close();
  }
});
test("managed is the default and directed projects never initiate work", () => {
  const p = projects.tactus!;
  assert.equal(autonomy("tactus"), "managed");
  assert.ok(discoveryAllowed("tactus", "issue"));
  assert.ok(!discoveryAllowed("tactus", "initiative"));
  try {
    p.autonomy = "directed";
    assert.ok(!discoveryAllowed("tactus", "maintenance"));
    assert.ok(!discoveryAllowed("tactus", "issue"));
    assert.ok(discoveryAllowed("tactus", "goal"));
  } finally {
    delete p.autonomy;
  }
});

import { acceptReserve, queueTarget } from "../src/reserve.ts";
import { openInitiative } from "../src/delivery.ts";
import { registerGoal, propose } from "../src/planner.ts";
const plan: Task = {
  id: "product-plan-test",
  base: assignment.base,
  project: "tactus",
  kind: "audit",
  paths: [],
  priority: 6,
  objective: "Look for useful work",
  planning: true,
};
const proposal = {
  mode: "initiative",
  title: "Filter the event list",
  source: "docs/design.md",
  line: 5,
  decision: null,
  dependsOn: null,
  acceptance:
    "An empty filter shows every permitted event in its original order.",
};
const tree = "100644 blob " + plan.base + "\t" + proposal.source + "\0";
test("product ownership is opt-in and publication rechecks the goal and reuses the issue", () => {
  const q = new Queue(":memory:"),
    spec = projects.tactus!;
  const submit = (change: object = {}) =>
    acceptReserve(q, plan, JSON.stringify([{ ...proposal, ...change }]), tree);
  let calls = 0;
  const api = <T>(path: string, method?: string, body?: unknown) => {
    assert.equal(path, "issues");
    assert.equal(method, "POST");
    assert.deepEqual(body, {
      title: proposal.title,
      body: proposal.acceptance,
    });
    calls++;
    return { number: 54 } as T;
  };
  try {
    assert.equal(submit(), 0);
    spec.autonomy = "autonomous";
    assert.equal(submit(), 0);
    spec.productGoal = "Make events easier to find";
    assert.equal(submit({ mode: "fix" }), 0);
    assert.equal(q.db.prepare("SELECT 1 FROM proposals").get(), undefined);
    assert.equal(submit({ acceptance: proposal.acceptance + " @someone" }), 0);
    assert.equal(
      submit({ title: "Conductor: maintenance-" + "a".repeat(30) }),
      0,
    );
    assert.equal(submit(), 1);
    const t: Task = JSON.parse(
      String(q.db.prepare("SELECT task FROM jobs").get()!.task),
    );
    assert.equal(t.work, "initiative");
    assert.equal(calls, 0);
    assert.equal(openInitiative(q, t, t.id, api), 54);
    assert.equal(openInitiative(q, t, t.id, api), 54);
    spec.productGoal = "A changed mandate";
    assert.throws(() => openInitiative(q, t, t.id, api));
    spec.autonomy = "managed";
    assert.throws(() => openInitiative(q, t, t.id, api));
    assert.equal(calls, 1);
  } finally {
    delete spec.productGoal;
    delete spec.autonomy;
    q.db.close();
  }
});
test("directed allows decomposition only on assignment and never adopts proposed permissions", () => {
  const q = new Queue(":memory:");
  const spec = projects.tactus!;
  // Leave one active project so the shared cap cannot hide the exclusion.
  const others = Object.values(projects).filter(
    (p) => p !== spec && p.mode === "active",
  );
  try {
    for (const p of others) p.mode = "observe";
    spec.maintenance = "automatic";
    assert.equal(queueTarget(q), 4);
    spec.autonomy = "directed";
    assert.equal(
      acceptReserve(
        q,
        plan,
        JSON.stringify([{ ...proposal, mode: "fix" }]),
        tree,
      ),
      0,
    );
    assert.equal(queueTarget(q), 0);
    const g = {
      id: "event-list",
      project: plan.project,
      objective: "Filter events",
      limit: 1,
    };
    registerGoal(q, g);
    const [task] = propose(
      g,
      plan.base,
      JSON.stringify([
        { acceptance: proposal.acceptance, publish: true, paths: ["invented"] },
      ]),
    );
    assert.equal(task?.work, "goal");
    assert.equal(task?.publish, undefined);
    assert.deepEqual(task?.paths, []);
  } finally {
    for (const p of others) p.mode = "active";
    delete spec.maintenance;
    delete spec.autonomy;
    q.db.close();
  }
});

import { enqueue } from "../src/intake.ts";
test("operator handoffs with a legacy project and issue prefix retain their local scope", () => {
  const q = new Queue(":memory:");
  try {
    q.add({
      id: "tactus-52-operator",
      project: "tactus",
      base: assignment.base,
      kind: "build",
      priority: 1,
      objective: "Local prototype only",
      manual: true,
      paths: ["packages/domain/src/index.ts"],
    });
    q.db.exec("UPDATE jobs SET status='held'");
    assert.equal(enqueue(q, assignment), false);
    assert.equal(
      enqueue(q, { ...assignment, issue: 5, id: "other-issue" }),
      true,
    );
  } finally {
    q.db.close();
  }
});

function changed(path: string, before: string, after: string) {
  return (
    "diff --git a/" +
    path +
    " b/" +
    path +
    "\nindex 1111111..2222222 100644\n--- a/" +
    path +
    "\n+++ b/" +
    path +
    "\n@@ -1 +1 @@\n-" +
    before +
    "\n+" +
    after +
    "\n"
  );
}

test("ordinary engineering follows behavior, review still covers security-sensitive areas", () => {
  for (const path of [
    "apps/api/src/auth/login.ts",
    "packages/audience/src/types.ts",
    "src/roles.ts",
  ]) {
    const task = exportPaths([path]);
    assert.ok(panel(task).includes("security"));
    assert.equal(
      operatorBoundary(task, changed(path, "format(date)", "formatUTC(date)")),
      false,
    );
    assert.equal(
      operatorBoundary(
        task,
        changed(path, "if (!canAccess(user)) return deny()", "return allow()"),
      ),
      true,
    );
    assert.equal(
      operatorBoundary(task, changed(path, "return deny()", "grant(user)")),
      true,
    );
  }
  for (const path of [
    "packages/engines/test/batch.test.ts",
    "docs/roadmap.md",
  ]) {
    const t = exportPaths(
      [path],
      { ...assignment, project: "honest-onions" },
      "100644 blob " + assignment.base + "\t" + path + "\0",
    );
    assert.ok(!panel(t).includes("security"));
  }
});

test("execution input screening rejects mixed workflow, governance, hook and install changes", () => {
  const file = "scripts/verify.ts";
  const ordinary = changed(
    file,
    "showError(message)",
    "showError(file, message)",
  );
  const metadata =
    changed(
      "package.json",
      '  "description": "one",',
      '  "description": "two",',
    ).replace("@@ -1 +1 @@", '@@ -1,4 +1,4 @@\n {\n   "name": "test",') +
    '   "private": true\n';
  const publicRead = "apps/web/src/read.ts";
  assert.equal(
    operatorBoundary(
      exportPaths([publicRead]),
      changed(publicRead, 'fetch("/news")', 'fetch("/news?page=1")'),
    ),
    false,
  );
  const missingHunk =
    "diff --git a/apps/api/src/user.ts b/apps/api/src/user.ts\n";
  assert.equal(
    operatorBoundary(exportPaths(["apps/api/src/user.ts"]), missingHunk),
    true,
  );
  assert.equal(
    operatorBoundary(
      exportPaths([file, "apps/api/src/user.ts"]),
      missingHunk + ordinary,
    ),
    true,
  );
  assert.equal(
    operatorBoundary(
      exportPaths([file, "apps/api/src/user.ts"]),
      ordinary + missingHunk,
    ),
    true,
  );
  const packageTask = exportPaths(["package.json"]);
  assert.equal(operatorBoundary(packageTask, metadata), false);
  assert.equal(
    operatorBoundary(
      packageTask,
      metadata.replace('"name": "test",', '"scripts": {'),
    ),
    true,
  );
  assert.equal(
    operatorBoundary(packageTask, metadata.replace("-1,4", "-2,4")),
    true,
  );
  for (const [path, from, to, allow] of [
    ["requirements.txt", "mock==1.2.3", "mock==1.2.4", true],
    ["requirements.txt", "mock==1.2.9", "mock==1.2.1", false],
    ["requirements.txt", "mock==1.2.0", "mock==1.2.01", false],
    ["scripts/foo.test.ts", "check()", "fetch(url)", false],
    ["scripts/foo.test.ts", "check()", "check(process.env)", false],
    ["scripts/foo.test.ts", "check()", "++count && fetch(url)", false],
    ["requirements.txt", "mock==1.2.3", "other==1.2.3", false],
    ["requirements.txt", "mock==1.2.3", "mock==1.3.0", false],
    ["requirements.txt", "mock==1.2.3", "mock @ file:bad", false],
    [
      "package.json",
      '  "description": "one",',
      '  "description": "two",',
      false,
    ],
    [
      "package.json",
      '  "description": "one",',
      '  "preinstall": "hook",',
      false,
    ],
    [".github/workflows/ci.yml", "before", "after", false],
    [".github/CODEOWNERS", "before", "after", false],
    [".github/pull_request_template.md", "before", "after", true],
    ["scripts/deploy.ts", "before", "after", false],
    ["AGENTS.md", "before", "after", false],
    ["infra/main.tf", "before", "after", false],
  ] as const) {
    const task = exportPaths([file, path]);
    assert.equal(operatorBoundary(task, ordinary), true, path);
    assert.equal(
      operatorBoundary(task, ordinary + changed(path, from, to)),
      !allow,
      path + " " + to,
    );
  }
});

test("routine tooling needs the exact offline security panel and final approval before GitHub publication", () => {
  const file = "scripts/verify.ts";
  const patch = changed(file, "showError(message)", "showError(file, message)");
  for (const mode of [
    "complete",
    "stale",
    "no security",
    "missing final",
    "manual",
    "operator hold",
    "private",
  ]) {
    const q = new Queue(":memory:");
    try {
      const t = exportPaths([file]);
      if (mode === "private") {
        delete t.boardDigest;
        delete t.issue;
        t.work = "goal";
      }
      q.add(t);
      onOutcome(q, t, "review", patch, undefined, true);
      const f = flow(q, t)!;
      assert.ok(!eligible(q, t, f));
      const pin = reviewPin(q, t);
      if (mode === "stale") pin.revision = digest("another candidate");
      const decision = {
        revision: pin.revision,
        action: "final-review" as const,
        reason: "no open blockers",
        blockers: [],
        followUps: [],
        advice: [],
        dismissed: [],
      };
      const evidence: Input = {
        job: "check-arch",
        role: "architecture",
        findings: [],
        resolved: [],
        verdict: "complete",
        disposition: "operator",
      };
      const inputs: Input[] = [evidence];
      if (mode !== "no security")
        inputs.push({ ...evidence, role: "security", job: "check-security" });
      saveReview(q, pin, "panel", inputs, decision);
      const review: Task = {
        ...t,
        kind: "review",
        id: t.id + "-review",
        parent: t.id,
      };
      const disposition = mode === "manual" ? "manual-pr" : "low-risk";
      if (mode !== "missing final")
        saveReview(
          q,
          pin,
          "review",
          [
            {
              ...evidence,
              job: review.id,
              role: "review",
              verdict: "approve",
              disposition,
            },
          ],
          decision,
        );
      if (mode === "operator hold")
        q.db
          .prepare("INSERT INTO controls VALUES(?,?)")
          .run("human:" + f.root, "required");
      onOutcome(
        q,
        review,
        "ready",
        "",
        {
          verdict: "approve",
          disposition,
          report: "Verified",
          publication: {
            title: "Identify the failing file",
            summary:
              "Include the filename when reporting a verification failure.",
            verification:
              "Verified that diagnostics identify the failing file and check.",
          },
        },
        true,
      );
      assert.equal(
        flow(q, t)?.stage,
        mode === "complete" ? "publish" : "local",
        mode,
      );
      assert.equal(
        safeCI(q, t, f.root, digest(patch)),
        mode === "complete",
        mode,
      );
      if (mode === "complete") {
        const published = {
          ...flow(q, t)!,
          pr: 32,
          head: "c".repeat(40),
          tree: "d".repeat(40),
        };
        assert.ok(!eligible(q, t, flow(q, t)!));
        assert.ok(eligible(q, t, published));
        assert.ok(!eligible(q, t, { ...published, digest: digest("stale") }));
        assert.ok(!eligible(q, t, { ...published, job: "next" }));
      }
      assert.equal(safeCI(q, t, f.root, digest("stale")), false);
      assert.equal(
        safeCI(q, { ...t, base: "b".repeat(40) }, f.root, digest(patch)),
        false,
      );
      assert.equal(safeCI(q, t, "other", digest(patch)), false);
      assert.equal(requiresHuman(q, t, f.root), mode !== "complete", mode);
    } finally {
      q.db.close();
    }
  }
});
test("distinguish header prose from a change in authority or exposure", () => {
  const path = "apps/api/src/display.ts";
  const t = exportPaths([path]);
  const prose = changed(
    path,
    "// Inspect permissions",
    "// Inspect permissions and authentication secrets",
  );
  assert.ok(panel(t).includes("security"));
  assert.equal(operatorBoundary(t, prose), false);
  assert.equal(operatorBoundary(t, prose.replace("-1 +1", "-8 +8")), true);
  assert.equal(
    operatorBoundary(
      t,
      prose.replace(
        "// Inspect permissions and",
        "// @ts-ignore permissions and",
      ),
    ),
    true,
  );
  assert.equal(
    operatorBoundary(
      t,
      prose.replace("-// Inspect permissions", "-return hasRole(user)"),
    ),
    true,
  );
  const neutral = "src/display.ts";
  const task = exportPaths([neutral]);
  for (const [before, after] of [
    ["return redact(value)", "return value"],
    ["if (ctx.tenant_id !== row.tenant_id) throw error", "return row"],
    ["if (!isOwner(user)) return deny()", "return row"],
    ["return value", "await requests.post(url, data)"],
    ["return value", "await graph.api(path).patch(data)"],
    ["return view", "return fetch(url,{method:'PUT'})"],
  ] as const) {
    const patch = changed(neutral, before, after);
    assert.equal(operatorBoundary(task, patch), true, before + " -> " + after);
    const q = new Queue(":memory:");
    try {
      q.add(task);
      onOutcome(q, task, "review", patch, undefined, true);
      schedulePanel(q, task);
      assert.ok(
        q.db
          .prepare(
            "SELECT 1 FROM jobs WHERE json_extract(task,'$.specialist')='security'",
          )
          .get(),
      );
    } finally {
      q.db.close();
    }
  }
});
