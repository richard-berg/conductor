import assert from "node:assert/strict";
import { test } from "node:test";
import { checkPrOrder, issue, page } from "./dashboard-issue-7.test.ts";

test("unavailable issue paging ignores repeated Previous and clamps on recovery", async (t) => {
  const view = await page(t);
  const rows = Array.from({ length: 21 }, (_, i) =>
    issue("demo", "Tracked issue " + (i + 1), i + 1),
  );
  view.data.issues = rows;
  await view.poll();
  const prev = view.get("issuePrev");
  const next = view.get("issueNext");
  next.click();
  assert.match(view.issues.textContent, /Tracked issue 11/);

  const broken = rows.map((row) =>
    row.issue === 11 ? { ...row, evidence: null } : row,
  );
  view.data.issues = broken;
  await view.poll();
  for (let i = 0; i < 3; i++) prev.click();
  assert.match(view.issues.textContent, /render/i);
  assert.ok(prev.disabled && next.disabled);

  view.data.issues = rows;
  await view.poll();
  assert.match(view.get("issueCount").textContent, /^11–20 of 21/);
  assert.match(view.issues.textContent, /Tracked issue 11/);
  next.click();
  assert.match(view.issues.textContent, /Tracked issue 21/);
  view.data.issues = broken;
  await view.poll();
  assert.match(view.issues.textContent, /render/i);
  view.data.issues = rows.slice(0, 2);
  await view.poll();
  assert.match(view.get("issueCount").textContent, /^1–2 of 2/);
  assert.match(view.issues.textContent, /Tracked issue 1/);
  assert.ok(prev.disabled && next.disabled);
});

const name = "Review history";
for (const failure of [
  "a null row",
  "an unsearchable field",
  "interrupted sort buttons",
]) {
  test("empty Review history retains search after " + failure, async (t) => {
    const view = await page(t);
    assert.equal(view.body(name).children.length, 0);
    view.search(name).input("draft");
    const rows = ["draft Zulu", "other", "draft Alpha"].map((change) => ({
      project: "demo",
      change,
    }));
    if (failure === "interrupted sort buttons") {
      const create = view.document.createElement;
      view.document.createElement = (tag) => {
        const node = create(tag);
        if (tag === "th") {
          view.document.createElement = create;
          node.replaceChildren = () => {
            throw new Error("Interrupted sort button");
          };
        }
        return node;
      };
      view.data.reviewHistory = rows;
    } else if (failure === "an unsearchable field") {
      // This passes project filtering but fails during search. Its columns
      // must not determine which fields are searchable on the next poll.
      Reflect.set(view.data, "reviewHistory", [
        { project: "demo", stage: { toString: null } },
      ]);
    } else view.data.reviewHistory = [null];
    await view.poll();
    assert.match(view.panel(name).textContent, /render/i);

    view.data.reviewHistory = rows;
    await view.poll();
    assert.equal(view.search(name).value, "draft");
    assert.equal(view.body(name).children.length, 2);
    assert.doesNotMatch(view.body(name).textContent, /other/);
    assert.equal(view.panel(name).querySelectorAll("th").length, 2);
    view.button(name, "Sort Review history by change").click();
    assert.match(view.body(name).children[0]!.textContent, /draft Alpha/);
    assert.match(view.body(name).children[1]!.textContent, /draft Zulu/);
  });
}

test("Review history sorts PRs across recovery with an extra preceding column", async (t) => {
  const view = await page(t);
  const rows = [2, 12].map((pr) => ({
    project: "demo",
    change: "draft",
    issue: 1,
    stage: "held",
    pr,
  }));
  view.data.reviewHistory = rows;
  await view.poll();
  for (let i = 0; i < 2; i++)
    view.button(name, "Sort Review history by PR").click();
  checkPrOrder(view, name, 12);
  view.data.reviewHistory = [null];
  await view.poll();
  assert.match(view.panel(name).textContent, /render/i);
  rows[1]!.pr = 13;
  view.data.reviewHistory = rows;
  await view.poll();
  checkPrOrder(view, name, 13);
});
