import { test } from "node:test";
import assert from "node:assert/strict";
import { scenario } from "./scenario.ts";
import { seal, inherited, collectPages } from "../src/commissioning.ts";
import { preview, older } from "./commissioning-fixture.ts";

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
