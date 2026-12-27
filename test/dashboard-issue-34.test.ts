import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { createContext, runInContext } from "node:vm";

function source(file: string) {
  return readFileSync(new URL("../src/" + file, import.meta.url), "utf8");
}

// Run the dashboard's scripts and event handlers with a small in-memory DOM.
// Setting textContent must still clear children when replaceChildren fails.
class Element {
  tag: string;
  value = "";
  checked = false;
  disabled = false;
  hidden = false;
  style: { display?: string } = {};
  classList = { add() {} };
  onclick?: () => void;
  oninput?: () => void;
  onchange?: () => void;
  parent?: Element;
  nodes: (Element | string)[] = [];

  constructor(tag: string) {
    this.tag = tag;
  }
  setAttribute() {}
  removeAttribute() {}
  get children() {
    return this.nodes.filter((node) => node instanceof Element);
  }
  get cells() {
    return this.children;
  }
  get textContent(): string {
    return this.nodes
      .map((node) => (typeof node === "string" ? node : node.textContent))
      .join("");
  }
  set textContent(value: string) {
    for (const node of this.children) delete node.parent;
    this.nodes = value == null || value === "" ? [] : [String(value)];
  }
  remove() {
    if (!this.parent) return;
    this.parent.nodes = this.parent.nodes.filter((node) => node !== this);
    delete this.parent;
  }
  insertBefore(node: Element, next: Element | null) {
    if (node === next) return;
    node.remove();
    const index = next ? this.nodes.indexOf(next) : this.nodes.length;
    assert.ok(index >= 0);
    node.parent = this;
    this.nodes.splice(index, 0, node);
  }
  append(...nodes: (Element | string)[]) {
    for (const node of nodes) {
      if (typeof node === "string") this.nodes.push(node);
      else this.insertBefore(node, null);
    }
  }
  replaceChildren(...nodes: Element[]) {
    this.textContent = "";
    this.append(...nodes);
  }
  querySelectorAll(tag: string): Element[] {
    return this.children.flatMap((child) =>
      child.tag === tag ? [child] : child.querySelectorAll(tag),
    );
  }
  click() {
    assert.ok(this.onclick && !this.disabled);
    this.onclick();
  }
  input(value: string) {
    this.value = value;
    assert.ok(this.oninput);
    this.oninput();
  }
}

function issue(project: string, title: string) {
  return {
    project,
    id: "org/" + project + "#1",
    issue: 1,
    title,
    category: "Decision",
    status: "held",
    manual: true,
    action: "Review feedback",
    reason: "Operator review",
    evidence: [],
    blocked: [],
    last: [],
    dependencies: [],
    unblocks: [],
    files: [],
    runs: [],
  };
}

const job = { project: "demo", job: "sample-build", role: "build", started: 1 };
const demo = { name: "demo", mode: "active" };
const hidden = { name: "hidden", mode: "observe" };

async function page(t: TestContext, pathname: "/" | "/projects") {
  const data = {
    now: 18_000_000,
    references: {},
    repositories: { demo: "org/demo", hidden: "org/hidden" } as Record<
      string,
      string
    >,
    projects: [demo, hidden] as unknown,
    issues: [issue("demo", "First issue"), issue("hidden", "Hidden issue")],
    report: { decisions: [], portfolio: [], results: [], observedMinutes: 60 },
    ciBlocks: [],
    deliveryQueue: [],
    reviewHistory: [],
    plans: [],
    intake: [],
    alerts: [
      { id: 1, job: "demo", detail: "Demo notice" },
      { id: 2, job: "hidden", detail: "Hidden notice" },
    ],
    jobs: [],
    metrics: [{ reportedMerges: 1 }],
    waiting: [],
    activeWork: [job],
    upNext: [] as (typeof job)[],
    accounts: [] as { lane: string; status: string }[],
  };
  const html = source("dashboard.html");
  const elements = new Map<string, Element>();
  for (const [, tag, id] of html.matchAll(/<(\w+)\b[^>]*\bid="(\w+)"/g))
    elements.set(id!, new Element(tag!));
  elements.set("main", new Element("main"));
  elements.set(".range", new Element("div"));
  function get(id: string) {
    const node = elements.get(id);
    assert.ok(node, id);
    return node;
  }
  const network = { online: true };
  const location = { pathname, hash: "#range=1h" };
  t.mock.timers.enable({ apis: ["setInterval"] });
  const context = createContext({
    document: {
      getElementById: get,
      querySelector: get,
      querySelectorAll: () => [],
      createElement: (tag: string) => new Element(tag),
      createDocumentFragment: () => new Element("fragment"),
    },
    window: { addEventListener() {} },
    location,
    history: {
      replaceState(_state: unknown, _title: string, hash: string) {
        location.hash = hash;
      },
    },
    URLSearchParams,
    localStorage: {
      getItem: (key: string) =>
        key === "conductor.hiddenProjects" ? '["hidden"]' : null,
      setItem() {},
    },
    fetch: async (url: string) => {
      assert.match(url, /^\/state\?minutes=(60|300)$/);
      const minutes = Number(url.split("=")[1]);
      return {
        ok: network.online,
        json: async () =>
          structuredClone({ ...data, since: data.now - minutes * 60000 }),
      };
    },
    setInterval,
  });
  for (const [, file, inline] of html.matchAll(
    /<script nonce="NONCE_VALUE"(?: src="\/([\w.-]+)")?>([\s\S]*?)<\/script>/g,
  ))
    runInContext(file ? source(file) : inline!, context, {
      filename: file ?? pathname,
    });
  await setImmediate();
  assert.equal(get("error").textContent, "");

  async function poll() {
    t.mock.timers.tick(5000);
    await setImmediate();
  }
  async function fiveHours() {
    get(".range")
      .children.find((button) => button.textContent === "5h")!
      .click();
    await setImmediate();
  }
  function select(name: string, checked: boolean) {
    const input = get("projectChoices")
      .querySelectorAll("input")
      .find((box) => box.value === name);
    assert.ok(input?.onchange);
    input.checked = checked;
    input.onchange();
  }
  return { data, get, network, poll, fiveHours, select };
}

test("release handoff labels an open dashboard and removes controls even while paused", async (t) => {
  const { data, get, poll } = await page(t, "/projects");
  assert.match(get("controls").textContent, /pause/);
  Object.assign(data, { service: "draining", readOnly: true, paused: true });
  await poll();
  assert.match(get("status").textContent, /Draining · Read-only · Paused/);
  assert.doesNotMatch(get("controls").textContent, /pause|resume/);
  assert.match(get("issueRows").textContent, /First issue/);
});

for (const [failure, update, changeRange] of [
  ["a null list in the same range", { projects: null }],
  ["a null list on a range change", { projects: null }, true],
  ["an empty list with existing issues", { projects: [] }],
  ["a list missing the visible project", { projects: [hidden] }],
  [
    "an issue for a project absent from both lists",
    { projects: [hidden], repositories: { hidden: "org/hidden" } },
  ],
  [
    "a name that matches the joined list of choices",
    {
      projects: [{ name: "demo,hidden", mode: "observe" }],
      repositories: { "demo,hidden": "org/demo,hidden" },
      issues: [issue("demo,hidden", "Invalid issue")],
    },
  ],
] as const) {
  test("offline selection and recovery after " + failure, async (t) => {
    const { data, get, network, poll, fiveHours, select } = await page(
      t,
      "/projects",
    );
    const original = { ...data };
    const period = get("period").textContent;
    const rows = get("issueRows");
    const search = get("issueSearch");
    assert.match(rows.textContent, /First issue/);
    assert.match(get("controls").textContent, /demo.*pause/);
    assert.match(get("main").textContent, /Demo notice/);
    Object.assign(data, update);
    data.now += 60000;
    await (changeRange ? fiveHours() : poll());
    const renderWarning = get("error").textContent;
    network.online = false;
    await poll();
    const warning = get("error").textContent;
    assert.match(warning, /Connection lost.*60 min/);

    get("selectNone").click();
    assert.match(rows.textContent, /Select a project/);
    assert.equal(get("selectedCount").textContent, "0 of 2 shown");
    assert.equal(get("controls").textContent, "");
    assert.equal(get("main").children.length, 0);
    assert.equal(get("period").textContent, period);
    assert.match(renderWarning, /Retrying/);
    for (const query of ["first", "hidden", "org/demo#1"]) {
      search.input(query);
      assert.doesNotMatch(rows.textContent, /First issue|Hidden issue/);
    }
    select("hidden", true);
    assert.match(get("main").textContent, /Hidden notice/);
    assert.doesNotMatch(get("main").textContent, /Demo notice/);
    assert.doesNotMatch(rows.textContent, /First issue|Hidden issue/);
    search.input("hidden");
    assert.match(rows.textContent, /Hidden issue/);
    assert.equal(get("error").textContent, warning);

    Object.assign(data, original);
    data.issues[1]!.title = "Updated hidden issue";
    network.online = true;
    await poll();
    assert.equal(get("error").textContent, "");
    assert.equal(get("selectedCount").textContent, "1 of 2 shown");
    assert.match(get("controls").textContent, /hidden/);
    assert.doesNotMatch(get("controls").textContent, /demo|pause/);
    assert.match(rows.textContent, /Updated hidden issue/);
    search.input("");
    assert.doesNotMatch(rows.textContent, /First issue/);
    if (changeRange) assert.notEqual(get("period").textContent, period);
  });
}

test("invalid project entries cannot replace the displayed projects", async (t) => {
  const { data, get, poll } = await page(t, "/projects");
  data.issues[0]!.title = "Invalid update";
  for (const projects of [
    {},
    [null, hidden],
    [{}, hidden],
    [{ name: 42, mode: "observe" }, hidden],
    [{ name: "demo" }, hidden],
    [{ name: "demo", mode: "unknown" }, hidden],
    [{ name: "  ", mode: "observe" }, hidden],
    [{ name: "demo ", mode: "observe" }, hidden],
    [demo, demo, hidden],
  ]) {
    data.projects = projects;
    await poll();
    assert.match(get("error").textContent, /Retrying/);
    assert.equal(get("selectedCount").textContent, "1 of 2 shown");
    assert.match(get("controls").textContent, /demo.*pause/);
    assert.match(get("issueRows").textContent, /First issue/);
  }
});

test("a partial project list is rejected even when omitted projects have no issues", async (t) => {
  const { data, get, poll } = await page(t, "/projects");
  data.projects = [demo];
  data.issues = [issue("demo", "Incomplete update")];
  await poll();
  assert.match(get("error").textContent, /Retrying/);
  assert.equal(get("selectedCount").textContent, "1 of 2 shown");
  assert.match(get("issueRows").textContent, /First issue/);
  data.repositories = { demo: "org/demo" };
  data.issues = [issue("demo", "Current issue")];
  data.alerts = [];
  await poll();
  assert.equal(get("error").textContent, "");
  assert.equal(get("selectedCount").textContent, "1 of 1 shown");
  assert.match(get("issueRows").textContent, /Current issue/);
});

test("worker profiles have their own heading and stay visible on narrow screens", () => {
  const html = source("dashboard.html");
  assert.match(
    html,
    /<section aria-labelledby="profilesHeading">\s*<h2 id="profilesHeading">Worker profiles<\/h2>\s*<div id="profiles">/,
  );
  assert.doesNotMatch(html, /#profiles\s*\{[^}]*display:\s*none/);
});

test("worker profiles stay visible and current as a third job starts and finishes", async (t) => {
  const { get, data, poll } = await page(t, "/");
  const profiles = get("profiles");
  data.upNext = [{ ...job, job: "queued-build" }];
  for (const count of [0, 1, 2, 3, 2, 4]) {
    const status = count >= 3 ? "busy" : "ready";
    data.activeWork = Array(count).fill(job);
    data.accounts = [
      { lane: "standard-1", status },
      { lane: "standard-2", status: "exhausted" },
    ];
    await poll();
    assert.equal(get("error").textContent, "");
    assert.equal(get("live").querySelectorAll("article").length, count);
    assert.match(get("next").textContent, /queued-build/);
    assert.equal(profiles.hidden, false);
    assert.notEqual(profiles.style.display, "none");
    assert.deepEqual(
      profiles.children.map((card) => card.children.map((n) => n.textContent)),
      data.accounts.map(({ lane, status }) => [lane, status]),
    );
  }
  data.accounts = [];
  await poll();
  assert.equal(profiles.hidden, false);
  assert.equal(profiles.textContent, "No worker profiles configured.");
});

test("a failed live update clears finished work while the queue and tables refresh", async (t) => {
  const { get, data, poll } = await page(t, "/");
  const live = get("live");
  assert.equal(get("liveCount").textContent, "1");
  assert.match(live.textContent, /sample-build/);
  const replace = live.replaceChildren;
  live.replaceChildren = () => {
    throw Error("synthetic replacement failure");
  };
  data.activeWork = [];
  data.upNext = [{ ...job, job: "queued-build" }];
  data.metrics = [{ reportedMerges: 12345 }];
  await poll();
  assert.equal(get("liveCount").textContent, "0");
  assert.doesNotMatch(live.textContent, /sample-build|Running/);
  assert.match(get("error").textContent, /Retrying/);
  assert.match(get("next").textContent, /queued-build/);
  assert.match(get("main").textContent, /12345/);
  live.replaceChildren = replace;
  await poll();
  assert.equal(get("error").textContent, "");
  assert.match(live.textContent, /No workers running/);
  data.activeWork = [{ ...job, job: "fresh-build" }];
  await poll();
  assert.equal(get("liveCount").textContent, "1");
  assert.match(live.textContent, /fresh-build/);
});
