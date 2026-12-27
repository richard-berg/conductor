import test from "node:test";
import assert from "node:assert/strict";
import { scenario } from "./scenario.ts";
import { projects, type Task } from "../src/policy.ts";
import { acceptReserve } from "../src/reserve.ts";

const proof = {
  behavior: "redirected-mail-preview",
  users: "Authorized mail operators",
  workflow: "Preview a redirected message before delivery.",
  audience: "intended",
  contract:
    "The mail preview specification requires showing intended recipients.",
  observed: "The mail preview shows the intended recipient list.",
  evidence: "Redirect a test message and inspect the preview.",
  gain: "Reduce the chance of unintended disclosure.",
  loss: "Operators lose the ability to verify recipients.",
  intent: "required",
  risk: "An exported preview could disclose addresses.",
  alternatives: "Keep the internal preview or restrict exported copies.",
  recommendation: "Retain the diagnostic and inspect exports.",
  sensitive: false,
};
const finding = {
  mode: "fix",
  title: "Remove recipients from mail previews",
  source: "mail.ts",
  line: 12,
  dependsOn: null,
  decision: null,
  acceptance:
    "Only permitted recipients can see the intended addresses. Verify with separate synthetic accounts.",
  benefit: proof,
};
const project = "cantori-attendance";
const scan: Task = {
  id: "reserve-test",
  project,
  base: "a".repeat(40),
  kind: "audit",
  planning: true,
  paths: [],
  objective: "Look for defects",
  priority: 6,
};
test("benefit gate retains risk, rejects removing authorized diagnostics and escalates tradeoffs once", (t) => {
  const s = scenario(t),
    prior = projects[project]!;
  projects[project] = { ...prior, maintenance: "automatic" };
  t.after(() => {
    projects[project] = prior;
  });
  const submit = (benefit: object, title = finding.title) =>
    acceptReserve(
      s.q,
      scan,
      JSON.stringify([{ ...finding, title, benefit }]),
      "100644 blob " + scan.base + "\tmail.ts\0",
    );
  const records = () =>
    s.q.db.prepare("SELECT state,plan FROM proposals").all();
  submit({
    ...proof,
    behavior: "redirected-recipient-visibility",
    intent: "regression",
    loss: null,
  });
  assert.equal(records()[0]?.state, "discarded");
  assert.match(String(records()[0]?.plan), /Prior operator decision/);
  assert.match(String(records()[0]?.plan), /exported preview/);
  submit(
    { ...proof, behavior: "generic", evidence: "" },
    "Vague proposed improvement",
  );
  assert.equal(records()[1]?.state, "discarded");
  const choice = {
    ...proof,
    behavior: "export-visibility",
    intent: "uncertain",
    audience: "uncertain",
  };
  submit(choice, "Limit mail export visibility");
  s.restart();
  submit(choice, "Restrict export visibility again");
  assert.equal(records().filter((r) => r.state === "operator").length, 1);
  assert.equal(s.q.db.prepare("SELECT count(*) n FROM notices").get()?.n, 1);
  assert.equal(s.q.status().length, 0);
  assert.equal(s.effects.length, 0);
});
test("a boundary violation and a regression qualify, without granting a worker or issuing a speculative ticket", (t) => {
  const s = scenario(t),
    prior = projects[project]!;
  projects[project] = { ...prior, maintenance: "automatic" };
  t.after(() => {
    projects[project] = prior;
  });
  for (const audience of ["unintended", "intended"]) {
    const item = {
      ...finding,
      title: "Repair broken mail " + audience + " behavior",
      benefit: {
        ...proof,
        behavior: "mail-" + audience,
        intent: "regression",
        audience,
        loss: null,
        observed:
          audience === "unintended"
            ? "External viewers see other accounts in the preview."
            : "Preview fails when a list is empty.",
      },
    };
    acceptReserve(
      s.q,
      scan,
      JSON.stringify([item]),
      "100644 blob " +
        (audience === "intended" ? "a" : "b").repeat(40) +
        "\tmail.ts\0",
    );
  }
  assert.equal(
    s.q.db
      .prepare("SELECT count(*) n FROM proposals WHERE state='awaiting issue'")
      .get()?.n,
    2,
  );
  assert.equal(s.q.status().length, 0);
  assert.equal(s.effects.length, 0);
});
