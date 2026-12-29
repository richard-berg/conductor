import { test } from "node:test";
import assert from "node:assert/strict";
import { scenario } from "./scenario.ts";
import {
  inventory,
  seal,
  inherited,
  collectPages,
} from "../src/commissioning.ts";
import { spec, projectNames } from "../src/registry.ts";
import { identities, accountFor } from "../src/repository-identity.ts";
import { configuredRoute } from "../src/native-queue.ts";

const older = "2026-08-01T00:00:00Z";
function preview(change = "") {
  let current = projectNames[0]!;
  const seen = new Set<string>();
  return inventory(
    (args) => {
      assert.equal(args[0], "api");
      assert.ok(!args.includes("--method"));
      const path = args[1]!;
      if (path !== "graphql")
        current = projectNames.find((p) =>
          path.startsWith("repos/" + spec(p).repository),
        )!;
      const cfg = spec(current),
        [id, wf] = identities[current]!;
      const name = cfg.repository;
      if (path === "repos/" + name)
        return JSON.stringify({
          id,
          full_name: name,
          owner: {
            id: change === "transfer" ? 4 : accountFor(current, name)!.id,
          },
          default_branch: cfg.branch,
          archived: false,
          disabled: false,
        });
      if (path.includes("/workflows/"))
        return JSON.stringify({
          id: wf,
          state: change === "disabled" ? "disabled" : "active",
        });
      if (path.includes("/commits/")) {
        const moved = seen.has(current) && change === "move";
        seen.add(current);
        return JSON.stringify({
          sha: (moved ? "1" : "a").repeat(40),
          commit: { verification: { verified: true } },
        });
      }
      if (path.includes("/rules/branches/"))
        return JSON.stringify(
          configuredRoute(current)?.mode === "native"
            ? [{ type: "merge_queue", ruleset_id: 1 }]
            : [],
        );
      const field = args.at(-1)!;
      const i = { number: 3, createdAt: older, updatedAt: older };
      const pr = {
        ...i,
        number: 5,
        headRefOid: "a".repeat(40),
        baseRefName: "main",
        isDraft: true,
      };
      const page = (nodes: unknown[]) => ({
        nodes,
        pageInfo: { hasNextPage: false, endCursor: null },
        totalCount: nodes.length,
      });
      const value = field.includes("mergeQueue")
        ? {
            mergeQueue: {
              entries: page(
                change === "queued"
                  ? [{ state: "AWAITING_CHECKS", pullRequest: pr }]
                  : [],
              ),
            },
          }
        : field.includes("pullRequests")
          ? { pullRequests: page([pr]) }
          : { issues: page([i]) };
      return JSON.stringify({
        data: { repository: { databaseId: id, nameWithOwner: name, ...value } },
      });
    },
    () =>
      change === "missing" ? [] : [{ Issue: 3, Outside: "", BlockedBy: "" }],
  );
}
test("commissioning records no assignments, PR ownership, delivery or permission and survives restart", (t) => {
  const s = scenario(t);
  const p = "cantori-attendance";
  const result = preview();
  assert.match(inherited(s.q, p, 8, older)!, /Awaiting/);
  seal(s.q, result, result.sha256, () => true);
  s.restart();
  for (const table of [
    "jobs",
    "deliveries",
    "merge_entries",
    "revisions",
    "discussion",
  ])
    assert.equal(s.q.db.prepare("SELECT 1 FROM " + table).get(), undefined);
  assert.throws(() => seal(s.q, result, result.sha256, () => true));
  s.advance(5000);
  const fresh = new Date(s.now - 1000).toISOString().replace(".000Z", "Z");
  for (const date of [
    undefined,
    "invalid",
    older,
    new Date(s.now + 10000).toISOString(),
  ])
    assert.match(inherited(s.q, p, 8, date)!, /Inherited/);
  assert.match(inherited(s.q, p, 3, fresh)!, /Inherited/);
  assert.equal(inherited(s.q, p, 8, fresh), undefined);
  s.q.db
    .prepare(
      "UPDATE controls SET value=json_set(value,'$.targets[0].tip','bad') WHERE name='commissioning:v1'",
    )
    .run();
  assert.throws(() => inherited(s.q, p, 8, fresh), /evidence/);
});
test("incomplete observations, moving tips, changed identities, in-flight writes and lost pause cannot seal a baseline", (t) => {
  const s = scenario(t);
  for (const failure of ["missing", "transfer", "disabled", "move"])
    assert.throws(() => preview(failure));
  const busy = preview("queued");
  assert.throws(() => seal(s.q, busy, busy.sha256, () => true));
  const good = preview();
  assert.throws(() => seal(s.q, good, "0".repeat(64), () => true));
  let paused = true;
  assert.throws(
    () =>
      seal(s.q, good, good.sha256, () => {
        const a = paused;
        paused = false;
        return a;
      }),
    /Pause changed/,
  );
  assert.equal(
    s.q.db
      .prepare("SELECT 1 FROM controls WHERE name='commissioning:v1'")
      .get(),
    undefined,
  );
  s.q.db.exec(
    "INSERT INTO jobs(id,project,status,task,priority) VALUES('job','tactus','held','{}',0)",
  );
  assert.throws(() => seal(s.q, good, good.sha256, () => true), /empty/);
});
test("a complete, stable page chain is required, including the empty case", () => {
  const first = {
    totalCount: 2,
    pageInfo: { hasNextPage: true, endCursor: "next" },
    nodes: [1],
  };
  const last = {
    totalCount: 2,
    pageInfo: { hasNextPage: false, endCursor: null },
    nodes: [2],
  };
  assert.deepEqual(collectPages([first, last]), [1, 2]);
  assert.deepEqual(collectPages([{ ...last, totalCount: 0, nodes: [] }]), []);
  for (const pages of [
    [],
    [first],
    [last],
    [first, first, last],
    [first, { ...last, totalCount: 1 }],
  ])
    assert.throws(() => collectPages(pages));
});
