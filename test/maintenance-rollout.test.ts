import test from "node:test";
import assert from "node:assert/strict";
import { policyMatrix, compareRollout } from "../src/maintenance-rollout.ts";
import { Queue } from "../src/state.ts";
import { snapshot } from "../src/dashboard.ts";
import { projectNames, spec } from "../src/registry.ts";
import { discoveryAllowed } from "../src/scope.ts";

const version = "20261226-181304-eaa7ad3d",
  commit = "a".repeat(40);
const release = { version, source: { commit, dirty: false } };
function state() {
  const q = new Queue(":memory:");
  try {
    return { version, commit, projects: snapshot(q).projects };
  } finally {
    q.db.close();
  }
}
test("project policy on the dashboard agrees with validated registrations, including pending decisions", () => {
  const matrix = policyMatrix();
  assert.equal(matrix.length, projectNames.length);
  assert.deepEqual(compareRollout(state(), version, release, commit), []);
  for (const row of matrix) {
    const config = spec(row.name);
    if (!config.maintenance) {
      assert.equal(
        row.choice,
        row.autonomy === "directed" || row.mode === "observe"
          ? "outside rollout"
          : "pending",
      );
      assert.equal(row.maintenance, "off");
    }
    if (row.mode === "active" && row.autonomy === "managed") {
      assert.equal(discoveryAllowed(row.name, "issue"), true);
      assert.equal(
        discoveryAllowed(row.name, "maintenance"),
        row.maintenance === "automatic",
      );
    }
  }
});
test("legacy dashboards, unexpected or duplicate projects and drift cannot certify a rollout", () => {
  const data = state();
  const first = data.projects[0]!;
  const check = (projects: unknown[]) =>
    compareRollout({ ...data, projects }, version, release, commit);
  for (const field of [
    "maintenance",
    "autonomy",
    "automaticDelivery",
    "mode",
    "board",
  ]) {
    const errors = check([
      { ...first, [field]: undefined },
      ...data.projects.slice(1),
    ]);
    assert.ok(errors.includes(first.name + " · " + field));
  }
  for (const entries of [
    data.projects.slice(1),
    [...data.projects, first],
    [...data.projects, { name: "extra" }],
  ])
    assert.ok(check(entries).length);
});
test("reject release and dashboard skew, an unclean source or an unrelated commit", () => {
  const s = state();
  for (const stale of ["", "b".repeat(40)])
    assert.ok(compareRollout({ ...s, commit: stale }, version, release, commit).length);
  assert.ok(compareRollout({ version, projects: s.projects }, version, release, commit).length);
  assert.ok(compareRollout(s, "other", release, commit).length);
  assert.ok(
    compareRollout(s, version, { ...release, version: "other" }, commit).length,
  );
  assert.ok(
    compareRollout(
      s,
      version,
      { version, source: { commit, dirty: true } },
      commit,
    ).length,
  );
  assert.ok(compareRollout(s, version, release, "b".repeat(40)).length);
});
