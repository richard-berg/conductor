import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { createContext, runInContext, runInNewContext } from "node:vm";

function source(file: string) {
  return readFileSync(new URL("../src/" + file, import.meta.url), "utf8");
}

// The real page scripts build the grids, filter projects, handle events and poll.
// Provide only their DOM surface and local responses.
class Element {
  tag: string;
  className = "";
  classList = { add() {}, toggle() {} };
  value = "";
  style = {};
  hidden = false;
  disabled = false;
  checked = false;
  popover?: string;
  popoverTargetElement?: Element;
  onclick?: () => void;
  onchange?: () => void;
  oninput?: () => void;
  attributes = new Map<string, string>();
  nodes: (Element | string)[] = [];
  parent?: Element;

  constructor(tag: string) {
    this.tag = tag;
  }
  get children() {
    return this.nodes.filter((node) => node instanceof Element);
  }
  get options() {
    return this.children;
  }
  get cells() {
    return this.children;
  }
  get firstChild() {
    return this.children[0];
  }
  get textContent(): string {
    return this.nodes
      .map((node) => (typeof node === "string" ? node : node.textContent))
      .join("");
  }
  set textContent(value: string) {
    this.clear();
    if (value != null && value !== "") this.nodes.push(String(value));
  }
  setAttribute(key: string, value: string) {
    this.attributes.set(key, String(value));
  }
  getAttribute(key: string) {
    return this.attributes.get(key) ?? null;
  }
  removeAttribute(key: string) {
    this.attributes.delete(key);
  }
  append(...nodes: (Element | string)[]) {
    for (const node of nodes) {
      if (node instanceof Element) {
        node.remove();
        node.parent = this;
      }
      this.nodes.push(node);
    }
  }
  private clear() {
    for (const node of this.children) delete node.parent;
    this.nodes = [];
  }
  replaceChildren(...nodes: Element[]) {
    this.clear();
    this.append(...nodes);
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
  querySelectorAll(selector: string): Element[] {
    return this.children.flatMap((child) => {
      const matches =
        child.tag === selector || "." + child.className === selector;
      return [...(matches ? [child] : []), ...child.querySelectorAll(selector)];
    });
  }
  querySelector(selector: string) {
    return this.querySelectorAll(selector)[0];
  }
  dispatch(event: "onclick" | "oninput" | "onchange") {
    this[event]?.();
    this.parent?.dispatch(event);
  }
  click() {
    if (!this.disabled) this.dispatch("onclick");
  }
  input(value: string) {
    this.value = value;
    this.dispatch("oninput");
  }
}

const dom = {
  createTextNode: (text: string) => text,
  createElement: (tag: string) => new Element(tag),
  createDocumentFragment: () => new Element("fragment"),
};

export function issue(project: string, title: string, number = 1) {
  return {
    project,
    id: "org/" + project + "#" + number,
    issue: number,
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

function fixture() {
  const decisions = [
    {
      project: "demo",
      change: "draft",
      category: "Decision",
      action: "Review draft PR #2",
      evidence: "build-2",
    },
    {
      project: "demo",
      change: "conflict",
      category: "Engineering",
      action: "Resolve conflict on PR #3",
      evidence: "build-3",
    },
    {
      project: "hidden",
      change: "private",
      category: "Decision",
      action: "Hidden action",
      evidence: "build-9",
    },
  ];
  return {
    now: 18_000_000,
    merged: 17,
    references: { other: { project: "hidden", title: "Hidden change" } },
    repositories: { demo: "org/demo", hidden: "org/hidden" },
    projects: ["demo", "hidden"].map((name) => ({ name, mode: "observe" })),
    issues: [issue("demo", "First issue"), issue("hidden", "Hidden issue")] as (
      object | null
    )[],
    report: {
      decisions: decisions as typeof decisions | null,
      portfolio: [],
      results: [],
      observedMinutes: 60,
    },
    ciBlocks: [{ project: "demo", reason: "Check failed", prs: "2,3" }],
    deliveryQueue: [
      { project: "demo", change: "draft", pr: 2, stage: "held" },
      { project: "hidden", change: "private", pr: 9, stage: "held" },
    ],
    alerts: [
      { id: 2, job: "demo", detail: "First notice" },
      { id: 1, job: "other", detail: "Hidden notice" },
      { id: 0, job: "unknown", detail: "Unassigned notice" },
    ] as { id: number; job: string; project?: string; detail: string }[],
    reviewHistory: [] as ({ project: string; change: string } | null)[],
    plans: [],
    intake: [],
    jobs: [] as (object | null)[],
    metrics: [] as ({ reportedMerges: number } | null)[],
    waiting: [],
    activeWork: [],
    upNext: [],
    accounts: [] as { lane: string }[],
  };
}

function failRender(): never {
  throw new Error("Unexpected DOM failure");
}

export async function page(
  t: TestContext,
  pathname: "/" | "/projects" | "/activity" = "/projects",
  data = fixture(),
  setup?: (get: (id: string) => Element) => void,
  sessions: object[] = [],
) {
  const activity = pathname === "/activity";
  const html = source(activity ? "activity.html" : "dashboard.html");
  const elements = new Map<string, Element>();
  function get(id: string) {
    if (!elements.has(id)) elements.set(id, new Element(id));
    return elements.get(id)!;
  }
  if (activity) {
    get("#runs h2").textContent = html.match(
      /id="runs"[\s\S]*?<h2>(.*?)<\/h2>/,
    )![1]!;
    const row = new Element("div");
    row.className = "row";
    get("feeds").append(new Element("summary"), row);
  } else {
    const issues = html.match(
      /<section id="issues"[^>]*>([\s\S]*?)<\/section>/,
    )![1]!;
    for (const [, id] of issues.matchAll(/id="(\w+)"/g))
      get("issues").append(get(id!));
  }
  setup?.(get);
  const network = { online: true, expired: false, reloads: 0 };
  const location = {
    pathname,
    hash: "#range=1h",
    reload: () => network.reloads++,
  };
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const document = {
    ...dom,
    getElementById: get,
    querySelector: get,
    querySelectorAll: () => [],
  };
  const context = createContext({
    document,
    window: { addEventListener() {} },
    location,
    history: {
      replaceState(_state: unknown, _title: string, hash: string) {
        location.hash = hash;
      },
    },
    URLSearchParams,
    Option: Element,
    localStorage: {
      getItem: (key: string) =>
        key === "conductor.hiddenProjects" ? '["hidden"]' : null,
      setItem() {},
    },
    fetch: async (url: string) => {
      if (activity && url === "/sessions.json")
        return { ok: true, json: async () => ({ runs: sessions, checks: [] }) };
      if (
        activity ? url !== "/activity.json" : !url.startsWith("/state?minutes=")
      )
        throw new Error("Unexpected request");
      const minutes = Number(
        new URLSearchParams(url.split("?")[1]).get("minutes"),
      );
      return {
        ok: network.online && !network.expired,
        status: network.expired ? 403 : network.online ? 200 : 503,
        json: async () =>
          structuredClone({ ...data, since: data.now - minutes * 60000 }),
      };
    },
    setInterval,
    setTimeout,
  });
  for (const [, file, inline] of html.matchAll(
    /<script nonce="NONCE_VALUE"(?: src="\/([\w.-]+)")?>([\s\S]*?)<\/script>/g,
  ))
    runInContext(file ? source(file) : inline!, context, {
      filename: file ?? pathname,
    });
  await setImmediate();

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
  function panel(name: string) {
    const box = get("main").children.find((node) =>
      node.querySelector("h2")?.textContent.startsWith(name),
    );
    assert.ok(box, name);
    return box;
  }
  function body(name: string) {
    const rows = panel(name).querySelector("tbody");
    assert.ok(rows, name);
    return rows;
  }
  function button(name: string, label: string) {
    const b = panel(name)
      .querySelectorAll("button")
      .find((b) => b.getAttribute("aria-label") === label);
    assert.ok(b && !b.disabled && !b.hidden, label);
    return b;
  }
  function select(name: string, checked: boolean) {
    const input = get("projectChoices")
      .querySelectorAll("input")
      .find((b) => b.value === name);
    assert.ok(input);
    input.checked = checked;
    input.dispatch("onchange");
  }
  function search(name = "Pull requests") {
    const input = panel(name).querySelector("input");
    assert.ok(input, name);
    return input;
  }

  return {
    document,
    get,
    data,
    panel,
    body,
    button,
    select,
    search,
    poll,
    fiveHours,
    network,
    error: get("error"),
    main: get("main"),
    controls: get("controls"),
    issues: get("issueRows"),
    query: get("issueSearch"),
    period: get("period"),
  };
}

test("a dashboard retries outages and reloads stale controls after handoff", async (t) => {
  const { network, poll } = await page(t);
  network.online = false;
  await poll();
  assert.equal(network.reloads, 0);
  network.online = true;
  network.expired = true;
  await poll();
  assert.equal(network.reloads, 1);
});

type Page = Awaited<ReturnType<typeof page>>;
type Help = readonly [scope: string, explanation: RegExp, advice: RegExp];

function checkHelp(
  heading: Element,
  name: string,
  [scope, explanation, advice]: Help,
) {
  assert.ok(heading.textContent.startsWith(name), name);
  const button = heading.querySelector("button");
  assert.equal(button?.getAttribute("aria-label"), "About " + name);
  const popup = button?.popoverTargetElement;
  assert.ok(
    popup && heading.querySelectorAll(".explanation").includes(popup),
    name,
  );
  assert.equal(popup.popover, "auto");
  const text = popup.textContent.trimStart();
  assert.ok(text.startsWith(name), name + " popover title");
  const details = text.slice(name.length);
  assert.match(details, explanation, name + " explanation");
  assert.match(details, advice, name + " advice");
  assert.equal(heading.querySelector(".scope")?.textContent, scope);
}

const projectTables = {
  "Operator decisions": [
    "Window + open",
    /operator decision|approval/i,
    /requested action/i,
  ],
  "Engineering follow-up": ["Window + open", /conflict|technical/i, /repair/i],
  "Delivery by project": ["Window", /registered project/i, /evidence/i],
  "Delivery results": ["Window", /latest state/i, /project totals/i],
  "Pull requests": [
    "Window + open",
    /unfinished deliveries/i,
    /local progress/i,
  ],
  "Review history": ["Latest 500", /revisions/i, /review finding/i],
  "Changes without a recorded PR": [
    "Window + open",
    /no recorded pull request/i,
    /waiting for review/i,
  ],
  "Planned work": ["Window", /proposals/i, /ideas/i],
  "Board intake": ["Live", /polling delay/i, /scanner/i],
  "Operator inbox": ["Live", /unread notices/i, /unresolved alerts/i],
} as const;
const ciTitle = "New PRs paused by repeated CI failures";
const withCi = {
  ...projectTables,
  [ciTitle]: ["Live", /failure signature/i, /investigate/i],
} as const;

function checkTables(view: Page, expected: Record<string, Help> = withCi) {
  assert.equal(view.error.textContent, "");
  assert.equal(view.main.children.length, Object.keys(expected).length);
  for (const [name, help] of Object.entries(expected)) {
    checkHelp(view.panel(name).querySelector("h2")!, name, help);
    view.body(name);
  }
}

function checkDecisions(view: Page) {
  for (const [name, action] of [
    ["Operator decisions", "Review draft PR #2"],
    ["Engineering follow-up", "Resolve conflict on PR #3"],
  ] as const) {
    const body = view.body(name);
    assert.equal(body.children.length, 1);
    assert.ok(
      body.querySelectorAll("td").some((cell) => cell.textContent === action),
      name,
    );
  }
}

function checkVisibility(view: Page) {
  assert.equal(view.get("selectedCount").textContent, "1 of 2 shown");
  assert.doesNotMatch(view.main.textContent, /hidden|unassigned|PR #9/i);
  assert.doesNotMatch(view.issues.textContent, /hidden/i);
  assert.doesNotMatch(view.controls.textContent, /hidden/i);
}

function checkRows(view: Page, pr = 2, notice = "First notice") {
  assert.ok(
    view.body("Pull requests").textContent.includes("PR #" + pr),
    "PR #" + pr,
  );
  assert.ok(view.body("Operator inbox").textContent.includes(notice), notice);
}

function changeRows(view: Page, pr: number, notice: string) {
  view.data.deliveryQueue[0]!.pr = pr;
  view.data.alerts[0]!.detail = notice;
}

function checkRenderWarning(view: Page) {
  assert.match(view.error.textContent, /render/i);
  assert.doesNotMatch(
    view.error.textContent,
    /connection|unavailable|Unexpected DOM/i,
  );
}

function checkIssueError(view: Page) {
  assert.match(view.issues.textContent, /render/i);
  assert.doesNotMatch(
    view.issues.textContent,
    /First issue|No issues|No tracked/,
  );
  assert.equal(view.get("issueCount").textContent, "");
  assert.doesNotMatch(view.get("needsAttention").textContent, /\d/);
  for (const name of Object.keys(withCi)) view.body(name);
  checkDecisions(view);
  checkVisibility(view);
}

function checkNoneSelected(view: Page) {
  view.get("selectNone").click();
  assert.equal(view.get("selectedCount").textContent, "0 of 2 shown");
  assert.doesNotMatch(view.issues.textContent, /First issue|Hidden issue/);
  for (const query of ["first", "org/demo#1", "hidden", ""]) {
    view.query.input(query);
    assert.doesNotMatch(view.issues.textContent, /First issue|Hidden issue/);
  }
  assert.equal(view.controls.textContent, "");
  assert.equal(view.main.children.length, 0);
}

test("project controls show independent maintenance and automatic delivery settings", async (t) => {
  const view = await page(t);
  const project = view.data.projects[0]!;
  Object.assign(project, {
    mode: "active",
    autonomy: "managed",
    maintenance: "off",
    automaticDelivery: true,
  });
  await view.poll();
  assert.match(
    view.controls.textContent,
    /managed · Maintenance off · Automatic delivery on/,
  );
  Object.assign(project, { maintenance: "report", automaticDelivery: false });
  await view.poll();
  assert.match(
    view.controls.textContent,
    /managed · Maintenance report · Automatic delivery off/,
  );
});

test("project tables split actions, show help and refresh conditional and empty tables", async (t) => {
  const view = await page(t);
  checkTables(view);
  checkDecisions(view);
  checkVisibility(view);
  checkRows(view);
  view.data.ciBlocks = [];
  view.data.report.decisions = [];
  view.data.alerts.unshift({ id: 3, job: "demo", detail: "Second notice" });
  view.data.deliveryQueue[0]!.pr = 4;
  await view.poll();
  checkTables(view, projectTables);
  assert.equal(view.body("Operator decisions").children.length, 0);
  assert.equal(view.body("Engineering follow-up").children.length, 0);
  checkRows(view, 4, "Second notice");
  checkVisibility(view);

  view.data.ciBlocks = [
    { project: "hidden", reason: "Hidden failure", prs: "8,9" },
  ];
  await view.poll();
  checkTables(view, projectTables);
  checkVisibility(view);
  checkNoneSelected(view);
  view.get("selectAll").click();
  checkTables(view);
  assert.match(view.body(ciTitle).textContent, /Hidden failure/);
});

test("empty throughput tables retain help", async (t) => {
  const view = await page(t, "/");
  checkTables(view, {
    Execution: ["Window + live", /one row per job/i, /through review/i],
    "Delivery outcomes": ["Window", /queue delay/i, /manual intervention/i],
    "Capacity and reconciliation": ["Window", /events/i, /capacity limits/i],
  });
  for (const body of view.main.querySelectorAll("tbody"))
    assert.equal(body.children.length, 0);
});

test("subscription and activity tables show help when empty and refresh on schedule", async (t) => {
  const { get, data, poll } = await page(t, "/activity");
  assert.match(get("stamp").textContent, /Updated/);
  const subscriptions = get("subscriptions");
  checkHelp(subscriptions.querySelector("h2")!, "Subscription headroom", [
    "Live",
    /subscription reading/i,
    /exhausted/i,
  ]);
  assert.equal(subscriptions.querySelector("tbody")?.children.length, 0);
  assert.match(subscriptions.textContent, /Nothing here/);
  checkHelp(get("#runs h2"), "Activity log", [
    "Window",
    /usage/i,
    /trace a spike/i,
  ]);
  assert.equal(get("log").children.length, 0);
  assert.equal(get("count").textContent, "No matching runs");
  data.accounts = [{ lane: "Updated profile" }];
  await poll();
  assert.match(get("stamp").textContent, /Updated/);
  assert.match(
    subscriptions.querySelector("tbody")!.textContent,
    /Updated profile/,
  );
});

test("activity totals, chart and log agree for local Codex and jobs under harness and time filters", async (t) => {
  const data = fixture(),
    { now } = data;
  data.jobs.push({
    job: "job",
    project: "demo",
    model: "gpt-test",
    tokens: 7,
    at: now - 1000,
    role: "audit",
    status: "done",
    account: "worker",
  });
  const common = {
    project: "demo",
    provider: "OpenAI",
    environment: "Windows",
    job: "thread",
    model: "gpt-test",
  };
  const { get, fiveHours } = await page(
    t,
    "/activity",
    data,
    (get) => {
      get("group").value = "source";
    },
    [
      {
        ...common,
        source: "Codex TUI",
        points: [
          [now - 2000, 10, 2, 1, 0],
          [now - 7200000, 20, 4, null, null],
        ],
      },
      {
        ...common,
        source: "Codex Desktop",
        points: [[now - 1000, 30, 6, 3, 1]],
      },
    ],
  );
  function check(tokens: number, runs: number) {
    assert.match(get("stamp").textContent, /Updated/);
    assert.ok(get("metrics").textContent.includes(tokens + " recorded"));
    assert.equal(
      get("count").textContent,
      runs + " matching runs · " + tokens + " tokens",
    );
    assert.equal(
      get("log").children.reduce(
        (sum, r) => sum + Number(r.cells[5]!.textContent),
        0,
      ),
      tokens,
    );
    assert.equal(
      get("plot")
        .querySelectorAll("button")
        .reduce(
          (sum, b) =>
            sum +
            Number(b.getAttribute("aria-label")!.match(/(\d+) tokens/)![1]),
          0,
        ),
      tokens,
    );
  }
  check(55, 3);
  assert.match(get("log").textContent, /Codex Desktop/);
  get("source").value = "Codex TUI";
  get("source").dispatch("onchange");
  check(12, 1);
  await fiveHours();
  check(36, 1);
  get("reset").click();
  check(79, 3);
});

test("a grid without registered help still shows its heading and data", () => {
  const tools = runInNewContext(
    [source("dashboard-help.js"), source("table-tools.js"), "tableTools"].join(
      "\n",
    ),
    { document: dom },
  );
  const grid = tools.grid(
    "Unregistered",
    (item: object) => ({ item }),
    (_row: object, _key: string, value: string) => {
      const cell = new Element("td");
      cell.textContent = value;
      return cell;
    },
  );
  grid.update([{ value: "Visible" }]);
  assert.equal(grid.box.querySelector("h2").textContent, "Unregistered");
  assert.equal(grid.box.querySelector("tbody").textContent, "Visible");
});

test("invalid decisions isolate both errors while PRs and notices refresh, then recover", async (t) => {
  const view = await page(t);
  const decisions = view.data.report.decisions;
  view.data.report.decisions = null;
  changeRows(view, 4, "New notice");
  await view.poll();
  checkRenderWarning(view);
  for (const name of ["Operator decisions", "Engineering follow-up"])
    assert.match(view.panel(name).textContent, /render/i);
  checkRows(view, 4, "New notice");
  checkVisibility(view);

  view.data.report.decisions = decisions;
  await view.poll();
  checkTables(view);
  checkDecisions(view);
  checkVisibility(view);
});

test("a null review history row leaves unrelated tables current and filtered", async (t) => {
  const view = await page(t);
  view.data.reviewHistory = [null];
  changeRows(view, 5, "Updated notice");
  await view.poll();
  checkRenderWarning(view);
  assert.match(view.panel("Review history").textContent, /render/i);
  checkRows(view, 5, "Updated notice");
  checkDecisions(view);
  checkVisibility(view);
  view.data.reviewHistory = [
    { project: "demo", change: "Updated change" },
    { project: "hidden", change: "Hidden review" },
  ];
  await view.poll();
  checkTables(view);
  assert.match(view.body("Review history").textContent, /Updated change/);
  checkVisibility(view);
});

test("each malformed project input affects only its own tables", async (t) => {
  const view = await page(t);
  for (const [group, key, failed] of [
    [view.data.report, "portfolio", ["Delivery by project"]],
    [view.data.report, "results", ["Delivery results"]],
    [view.data, "ciBlocks", [ciTitle]],
    [
      view.data,
      "deliveryQueue",
      ["Pull requests", "Changes without a recorded PR"],
    ],
    [view.data, "plans", ["Planned work"]],
    [view.data, "intake", ["Board intake"]],
    [view.data, "alerts", ["Operator inbox"]],
  ] as const) {
    const original = Reflect.get(group, key);
    Reflect.set(group, key, [null]);
    await view.poll();
    checkRenderWarning(view);
    for (const name of Object.keys(withCi)) {
      if (failed.some((title) => title === name))
        assert.match(view.panel(name).textContent, /render/i, name);
      else view.body(name);
    }
    assert.match(view.issues.textContent, /First issue/);
    checkVisibility(view);
    Reflect.set(group, key, original);
  }
  await view.poll();
  checkTables(view);
});

test("a missing job reference map cannot expose unresolved notices or interrupt other panels", async (t) => {
  const view = await page(t);
  const refs = view.data.references;
  view.data.issues[0] = issue("demo", "Updated issue");
  view.data.deliveryQueue[0]!.pr = 7;
  view.data.alerts.push(
    { id: 3, project: "demo", job: "build", detail: "Scoped notice" },
    { id: 4, project: "hidden", job: "demo", detail: "Hidden scoped notice" },
  );
  Reflect.deleteProperty(view.data, "references");
  await view.poll();
  assert.match(view.issues.textContent, /Updated issue/);
  checkRows(view, 7, "Scoped notice");
  assert.match(view.controls.textContent, /demo/);
  checkDecisions(view);
  checkVisibility(view);
  assert.doesNotMatch(view.error.textContent, /connection/i);
  view.get("selectAll").click();
  assert.match(view.body("Operator inbox").textContent, /Hidden scoped notice/);
  assert.doesNotMatch(
    view.body("Operator inbox").textContent,
    /Hidden notice|Unassigned notice/,
  );
  view.select("hidden", false);
  checkVisibility(view);
  view.data.references = refs;
  await view.poll();
  checkTables(view);
  checkRows(view, 7);
  checkVisibility(view);
  view.get("selectAll").click();
  assert.match(view.body("Operator inbox").textContent, /Hidden notice/);
});

test("an interrupted first header recovers with matching sortable columns", async (t) => {
  const view = await page(t);
  const name = "Review history";
  assert.equal(view.body(name).children.length, 0);
  view.document.createElement = (tag) => {
    if (tag === "th") {
      view.document.createElement = dom.createElement;
      failRender();
    }
    return dom.createElement(tag);
  };
  view.data.reviewHistory = [
    { project: "demo", change: "Zulu" },
    { project: "demo", change: "Alpha" },
  ];
  changeRows(view, 5, "Still current");
  await view.poll();
  checkRenderWarning(view);
  assert.match(view.panel(name).textContent, /render/i);
  checkRows(view, 5, "Still current");
  await view.poll();
  checkTables(view);
  assert.equal(view.panel(name).querySelectorAll("th").length, 2);
  const sort = () => view.button(name, "Sort Review history by change").click();
  sort();
  assert.match(view.body(name).children[0]!.textContent, /Alpha/);
  sort();
  assert.match(view.body(name).children[0]!.textContent, /Zulu/);
  checkVisibility(view);
});

test("the conditional grid and issue renderer recover independently after DOM errors", async (t) => {
  const data = fixture();
  const blocks = data.ciBlocks;
  data.ciBlocks = [];
  const view = await page(t, "/projects", data);
  let fail = "table";
  view.document.createElement = (tag) => {
    if (tag === fail) failRender();
    return dom.createElement(tag);
  };
  data.ciBlocks = blocks;
  data.deliveryQueue[0]!.pr = 4;
  await view.poll();
  checkRenderWarning(view);
  assert.match(view.panel(ciTitle).textContent, /render/i);
  checkRows(view, 4);
  assert.match(view.issues.textContent, /First issue/);
  checkVisibility(view);

  fail = "article";
  data.alerts[0]!.detail = "Updated notice";
  await view.poll();
  assert.match(view.body(ciTitle).textContent, /Check failed/);
  checkRows(view, 4, "Updated notice");
  view.query.input("first");
  checkIssueError(view);

  view.document.createElement = dom.createElement;
  await view.poll();
  checkTables(view);
  assert.match(view.issues.textContent, /First issue/);
  checkVisibility(view);
});

test("persistent issue replacement failures leave selected tables and controls live across refreshes", async (t) => {
  const data = fixture();
  data.projects[0]!.mode = "active";
  data.projects[1]!.mode = "active";
  const view = await page(t, "/projects", data);
  view.issues.replaceChildren = failRender;
  changeRows(view, 6, "Next notice");
  await view.poll();
  checkRenderWarning(view);
  checkIssueError(view);
  checkRows(view, 6, "Next notice");
  assert.equal(
    view.controls.querySelector("button")?.getAttribute("aria-label"),
    "pause demo",
  );
  view.get("selectAll").click();
  assert.match(view.body("Operator inbox").textContent, /Hidden notice/);
  assert.match(view.body("Pull requests").textContent, /PR #9/);
  assert.match(view.controls.textContent, /hidden/);
  view.select("hidden", false);
  checkIssueError(view);
  checkRows(view, 6, "Next notice");
  changeRows(view, 7, "Latest notice");
  await view.poll();
  checkIssueError(view);
  checkRows(view, 7, "Latest notice");
  checkNoneSelected(view);
  await view.poll();
  assert.equal(view.main.textContent, "");
  assert.equal(view.controls.textContent, "");
  view.select("demo", true);
  checkIssueError(view);
  checkRows(view, 7, "Latest notice");
  view.issues.replaceChildren = Element.prototype.replaceChildren;
  data.issues[0] = issue("demo", "Recovered issue");
  await view.poll();
  checkTables(view);
  checkVisibility(view);
  assert.match(view.issues.textContent, /Recovered issue/);
});

test("malformed issues on first load and refresh leave other panels current and filtered", async (t) => {
  const data = fixture();
  const issues = data.issues;
  data.issues = [null];
  const view = await page(t, "/projects", data);
  checkRenderWarning(view);
  checkIssueError(view);
  checkRows(view);
  data.issues = issues;
  await view.poll();
  checkTables(view);
  assert.match(view.issues.textContent, /First issue/);
  checkVisibility(view);

  for (const [bad, pr] of [
    [null, 5],
    [{ ...issue("demo", "Broken"), evidence: null }, 6],
  ] as const) {
    data.issues = [...issues, bad];
    changeRows(view, pr, "Notice " + pr);
    await view.poll();
    checkRenderWarning(view);
    checkIssueError(view);
    checkRows(view, pr, "Notice " + pr);
  }
  data.issues = [issue("demo", "Recovered"), issue("hidden", "Hidden issue")];
  await view.poll();
  checkTables(view);
  assert.match(view.issues.textContent, /Recovered/);
  assert.doesNotMatch(view.issues.textContent, /render/i);
  checkVisibility(view);
  data.issues = [null];
  await view.poll();
  checkIssueError(view);
  data.issues = issues;
  await view.fiveHours();
  checkTables(view);
  assert.match(view.issues.textContent, /First issue/);
  checkVisibility(view);
});

test("issue search, attention and category keep a failed panel unavailable until a valid poll", async (t) => {
  const view = await page(t);
  view.data.issues = [{ ...issue("demo", "Broken"), evidence: null }];
  await view.poll();
  const attention = view.get("needsAttention");
  const category = view.get("issueCategory");
  view.query.input("recovered");
  checkIssueError(view);
  attention.click();
  assert.equal(attention.getAttribute("aria-pressed"), "true");
  assert.equal(category.hidden, false);
  checkIssueError(view);
  category.value = "Decision";
  category.dispatch("onchange");
  checkIssueError(view);

  view.network.online = false;
  await view.poll();
  view.query.input("result");
  assert.match(view.error.textContent, /Connection lost/);
  checkIssueError(view);

  view.data.issues = [
    issue("demo", "First issue"),
    issue("demo", "Recovered result", 2),
    { ...issue("demo", "Engineering result", 3), category: "Engineering" },
    issue("hidden", "Hidden result"),
  ];
  view.network.online = true;
  await view.poll();
  checkTables(view);
  assert.match(view.issues.textContent, /Recovered result/);
  assert.doesNotMatch(
    view.issues.textContent,
    /First issue|Engineering result|render/i,
  );
  assert.match(view.get("issueCount").textContent, /1 of 1/);
  assert.match(attention.textContent, /3/);
  attention.click();
  assert.match(view.issues.textContent, /Engineering result/);
  view.query.input("first");
  assert.match(view.issues.textContent, /First issue/);
  checkVisibility(view);
});

test("a number search cannot mask malformed issue evidence on the next poll", async (t) => {
  const view = await page(t);
  const issues = view.data.issues;
  view.data.issues = [
    ...issues,
    { ...issue("demo", "Broken", 2), evidence: null },
  ];
  await view.poll();
  checkIssueError(view);
  view.query.input("#1");
  await view.poll();
  checkIssueError(view);
  view.query.input("first");
  checkIssueError(view);
  view.data.issues = issues;
  await view.poll();
  assert.match(view.issues.textContent, /First issue/);
  checkVisibility(view);
});

test("a hidden project's malformed evidence affects issue status only while selected", async (t) => {
  const data = fixture();
  data.issues[1] = { ...issue("hidden", "Broken", 2), evidence: null };
  const view = await page(t, "/projects", data);
  checkTables(view);
  checkVisibility(view);
  assert.match(view.issues.textContent, /First issue/);
  view.query.input("org/demo#1");
  view.select("hidden", true);
  assert.equal(view.get("selectedCount").textContent, "2 of 2 shown");
  checkRenderWarning(view);
  assert.match(view.issues.textContent, /render/i);
  assert.match(view.body("Operator inbox").textContent, /Hidden notice/);
  view.query.input("first");
  assert.match(view.issues.textContent, /render/i);
  view.select("hidden", false);
  checkTables(view);
  checkVisibility(view);
  assert.match(view.issues.textContent, /First issue/);

  data.issues[0] = issue("demo", "Updated first issue");
  await view.poll();
  assert.match(view.issues.textContent, /Updated first issue/);
  checkVisibility(view);
  view.get("selectAll").click();
  checkRenderWarning(view);
  assert.match(view.issues.textContent, /render/i);
  view.query.input("");
  data.issues[1] = issue("hidden", "Repaired issue", 2);
  await view.poll();
  checkTables(view);
  assert.match(view.issues.textContent, /Repaired issue/);
});

test("selecting all projects offline preserves the connection warning until a response arrives", async (t) => {
  const view = await page(t);
  const decisions = view.data.report.decisions;
  view.data.report.decisions = null;
  await view.poll();
  checkRenderWarning(view);
  view.network.online = false;
  await view.poll();
  const warning = view.error.textContent;
  assert.match(warning, /Connection lost/);
  view.get("selectAll").click();
  assert.equal(view.get("selectedCount").textContent, "2 of 2 shown");
  assert.match(view.body("Operator inbox").textContent, /Hidden notice/);
  assert.match(view.panel("Operator decisions").textContent, /render/i);
  assert.equal(view.error.textContent, warning);

  view.network.online = true;
  await view.poll();
  checkRenderWarning(view);
  view.data.report.decisions = decisions;
  await view.poll();
  assert.equal(view.error.textContent, "");
  assert.match(view.body("Operator decisions").textContent, /Hidden action/);
});

test("row preparation and grid errors leave other throughput tables current", async (t) => {
  const view = await page(t, "/");
  view.data.jobs = [null];
  view.data.metrics = [{ reportedMerges: 7 }];
  await view.poll();
  checkRenderWarning(view);
  assert.match(view.panel("Execution").textContent, /render/i);
  assert.equal(view.body("Delivery outcomes").textContent, "7");
  view.data.jobs = [];
  view.data.metrics = [null];
  await view.poll();
  checkRenderWarning(view);
  assert.match(view.panel("Delivery outcomes").textContent, /render/i);
  assert.equal(view.body("Execution").children.length, 0);
  view.data.metrics = [{ reportedMerges: 8 }];
  await view.poll();
  assert.equal(view.error.textContent, "");
  assert.equal(view.body("Delivery outcomes").textContent, "8");
});

test("a statistics replacement failure cannot show old totals under a new range", async (t) => {
  const view = await page(t, "/");
  const stats = view.get("stats");
  assert.match(stats.textContent, /Total merged17/);
  const oldPeriod = view.period.textContent;
  stats.replaceChildren = failRender;
  view.data.merged = 38;
  view.data.metrics = [{ reportedMerges: 9 }];
  await view.fiveHours();
  checkRenderWarning(view);
  assert.notEqual(view.period.textContent, oldPeriod);
  assert.doesNotMatch(stats.textContent, /17/);
  assert.equal(view.body("Delivery outcomes").textContent, "9");
  view.data.metrics = [{ reportedMerges: 10 }];
  await view.poll();
  checkRenderWarning(view);
  assert.doesNotMatch(stats.textContent, /17/);
  assert.equal(view.body("Delivery outcomes").textContent, "10");
  stats.replaceChildren = Element.prototype.replaceChildren;
  await view.poll();
  assert.equal(view.error.textContent, "");
  assert.match(stats.textContent, /Total merged38/);
});

test("selection and qualified searches stay consistent during a first-load insertion failure", async (t) => {
  const view = await page(t, "/projects", fixture(), (get) => {
    get("main").insertBefore = failRender;
  });
  checkRenderWarning(view);
  view.query.input("org/demo#1");
  assert.match(view.issues.textContent, /First issue/);
  checkNoneSelected(view);
  view.select("demo", true);
  view.query.input("https://github.com/org/demo/issues/1");
  assert.match(view.issues.textContent, /First issue/);
  checkVisibility(view);
  checkRenderWarning(view);

  view.network.online = false;
  await view.poll();
  assert.match(view.error.textContent, /unavailable/i);
  checkNoneSelected(view);
  assert.match(view.error.textContent, /unavailable/i);
  view.main.insertBefore = Element.prototype.insertBefore;
  view.network.online = true;
  view.data.issues[0] = issue("demo", "Recovered issue");
  await view.poll();
  assert.equal(view.error.textContent, "");
  assert.doesNotMatch(view.issues.textContent, /Recovered issue/);
  view.select("demo", true);
  checkTables(view);
  assert.match(view.issues.textContent, /Recovered issue/);
  checkVisibility(view);
});

test("a missing repository map on first load cannot leave searchable rows after Select none", async (t) => {
  const data = fixture();
  const repositories = data.repositories;
  Reflect.deleteProperty(data, "repositories");
  const view = await page(t, "/projects", data);
  checkRenderWarning(view);
  view.query.input("org/demo#1");
  checkNoneSelected(view);
  data.repositories = repositories;
  await view.poll();
  assert.equal(view.error.textContent, "");
  assert.doesNotMatch(view.issues.textContent, /First issue|Hidden issue/);
  view.get("selectAll").click();
  view.query.input("org/demo#1");
  assert.match(view.issues.textContent, /First issue/);
  assert.doesNotMatch(view.issues.textContent, /Hidden issue/);
  checkTables(view);
});

function checkPreviousIssues(view: Page) {
  assert.match(view.issues.textContent, /First issue/);
  assert.doesNotMatch(view.issues.textContent, /Later issue/);
  view.query.input("later");
  assert.match(view.issues.textContent, /No issues match/);
  view.query.input("first");
  assert.match(view.issues.textContent, /First issue/);
  view.query.input("");
}

for (const failure of ["control error", "invalid timestamp"]) {
  test(
    "a rejected range keeps previous issues, tables and window offline during " +
      failure,
    async (t) => {
      const view = await page(t);
      assert.equal(view.error.textContent, "");
      const period = view.period.textContent;
      const now = view.data.now;
      if (failure === "control error")
        view.controls.replaceChildren = failRender;
      else view.data.now = 8_640_000_000_000_001; // One ms past the last valid Date.
      view.data.issues = [
        issue("demo", "Later issue", 2),
        issue("hidden", "Hidden issue"),
      ];
      changeRows(view, 6, "Later notice");
      await view.fiveHours();
      checkRenderWarning(view);
      checkRows(view);
      assert.equal(view.period.textContent, period);
      checkPreviousIssues(view);
      checkVisibility(view);

      view.controls.replaceChildren = Element.prototype.replaceChildren;
      view.data.now = now;
      view.network.online = false;
      await view.poll();
      assert.match(view.error.textContent, /Connection lost.*\b60 min/);
      checkPreviousIssues(view);
      view.get("selectAll").click();
      checkRows(view);
      assert.equal(view.period.textContent, period);
      checkPreviousIssues(view);
      view.network.online = true;
      await view.poll();
      assert.equal(view.error.textContent, "");
      checkRows(view, 6, "Later notice");
      assert.notEqual(view.period.textContent, period);
      assert.match(view.issues.textContent, /Later issue/);
      assert.doesNotMatch(view.issues.textContent, /First issue/);
      view.query.input("later");
      assert.match(view.issues.textContent, /Later issue/);
      view.network.online = false;
      await view.poll();
      assert.match(view.error.textContent, /Connection lost.*\b300 min/);
    },
  );
}

for (const failure of ["controls", "table insertion"]) {
  test(
    "Next advances to page three after a failed range change during " + failure,
    async (t) => {
      const data = fixture();
      const blocks = data.ciBlocks;
      data.ciBlocks = [];
      data.reviewHistory = Array.from({ length: 30 }, (_, i) => ({
        project: "demo",
        change: "Change " + (i + 1),
      }));
      const view = await page(t, "/projects", data);
      const name = "Review history";
      const next = () => view.button(name, "Next page of " + name).click();
      function checkPage(first: number) {
        const rows = view.body(name).children;
        assert.equal(rows.length, 10);
        assert.ok(
          rows[0]!.cells.some((cell) => cell.textContent === "Change " + first),
        );
      }
      checkPage(1);
      next();
      checkPage(11);
      data.ciBlocks = blocks;
      data.issues = [issue("demo", "Later issue", 2)];
      data.projects[0]!.mode = "active";
      assert.match(view.controls.textContent, /Observation only/);
      if (failure === "controls") view.controls.replaceChildren = failRender;
      else view.main.insertBefore = failRender;
      await view.fiveHours();
      checkRenderWarning(view);
      assert.match(view.controls.textContent, /Observation only/);
      assert.equal(view.controls.querySelector("button"), undefined);
      checkPage(11);
      checkPreviousIssues(view);
      next();
      checkPage(21);

      view.controls.replaceChildren = Element.prototype.replaceChildren;
      view.main.insertBefore = Element.prototype.insertBefore;
      await view.poll();
      checkTables(view);
      assert.equal(
        view.controls.querySelector("button")?.getAttribute("aria-label"),
        "pause demo",
      );
      checkPage(1);
      assert.match(view.issues.textContent, /Later issue/);
    },
  );
}

test("a status error after rendering keeps the cache aligned with the new rows", async (t) => {
  const view = await page(t);
  const period = view.period.textContent;
  Object.defineProperty(view.get("status"), "textContent", { set: failRender });
  changeRows(view, 6, "Later notice");
  view.data.issues = [issue("demo", "Later issue", 2)];
  await view.fiveHours();
  checkRenderWarning(view);
  assert.notEqual(view.period.textContent, period);
  checkRows(view, 6, "Later notice");
  assert.match(view.issues.textContent, /Later issue/);
  view.network.online = false;
  await view.poll();
  assert.match(view.error.textContent, /Connection lost.*\b300 min/);
  view.get("selectAll").click();
  checkRows(view, 6, "Later notice");
  assert.match(view.issues.textContent, /Later issue/);
});

test("a shorter rejected window leaves the current issue page in place", async (t) => {
  const data = fixture();
  data.issues = Array.from({ length: 21 }, (_, i) =>
    issue("demo", "Tracked issue " + (i + 1), i + 1),
  );
  const view = await page(t, "/projects", data);
  view.get("issueNext").click();
  assert.match(view.issues.textContent, /Tracked issue 11/);
  view.controls.replaceChildren = failRender;
  data.issues = [issue("demo", "Later issue")];
  await view.fiveHours();
  checkRenderWarning(view);
  assert.match(view.issues.textContent, /Tracked issue 11/);
  assert.doesNotMatch(view.issues.textContent, /Later issue/);
  view.get("issueNext").click();
  assert.match(view.issues.textContent, /Tracked issue 21/);
  view.controls.replaceChildren = Element.prototype.replaceChildren;
  await view.poll();
  assert.equal(view.error.textContent, "");
  assert.match(view.issues.textContent, /Later issue/);
});

test("changing visibility during a controls failure cannot leave hidden rows on screen offline", async (t) => {
  const view = await page(t);
  view.get("selectAll").click();
  checkRows(view, 9, "Hidden notice");
  view.network.online = false;
  await view.poll();
  view.controls.replaceChildren = failRender;
  view.select("hidden", false);
  assert.match(view.error.textContent, /Connection lost/);
  checkVisibility(view);
  checkRows(view);
  assert.match(view.issues.textContent, /First issue/);
  checkNoneSelected(view);
  view.controls.replaceChildren = Element.prototype.replaceChildren;
  view.network.online = true;
  await view.poll();
  view.select("demo", true);
  checkVisibility(view);
  checkTables(view);
});

test("Select none clears project content during an offline issue failure and preserves visible search preferences", async (t) => {
  const data = fixture();
  data.projects[1]!.mode = "active";
  const view = await page(t, "/projects", data);
  view.get("selectAll").click();
  assert.match(view.issues.textContent, /First issue/);
  assert.match(view.issues.textContent, /Hidden issue/);
  assert.match(view.controls.textContent, /hidden/);
  assert.equal(
    view.controls.querySelector("button")?.getAttribute("aria-label"),
    "pause hidden",
  );
  view.search().input("private");
  assert.match(view.body("Pull requests").textContent, /PR #9/);
  assert.doesNotMatch(view.body("Pull requests").textContent, /PR #2/);

  view.network.online = false;
  await view.poll();
  const warning = view.error.textContent;
  assert.match(warning, /Connection lost/);
  view.issues.replaceChildren = failRender;
  checkNoneSelected(view);
  assert.equal(view.controls.children.length, 0);
  assert.equal(view.get("issueCount").textContent, "");
  assert.doesNotMatch(view.get("needsAttention").textContent, /\d/);
  assert.equal(view.error.textContent, warning);
  view.issues.replaceChildren = Element.prototype.replaceChildren;
  for (const query of ["org/hidden#1", "first", ""]) {
    view.query.input(query);
    assert.doesNotMatch(view.issues.textContent, /First issue|Hidden issue/);
  }
  assert.equal(view.error.textContent, warning);
  view.network.online = true;
  data.issues[0] = issue("demo", "Recovered first issue");
  await view.poll();
  assert.equal(view.error.textContent, "");
  assert.equal(view.get("selectedCount").textContent, "0 of 2 shown");
  assert.doesNotMatch(view.issues.textContent, /Recovered|Hidden/);
  assert.equal(view.controls.children.length, 0);
  assert.equal(view.main.children.length, 0);
  view.select("demo", true);
  checkTables(view);
  checkVisibility(view);
  assert.match(view.issues.textContent, /Recovered first issue/);
  assert.match(view.controls.textContent, /demo/);
  assert.equal(view.search().value, "private");
  assert.equal(view.body("Pull requests").children.length, 0);
  view.search().input("");
  checkRows(view);
  checkVisibility(view);
});

test("a failed CI insertion leaves existing panels current with the user's filter intact", async (t) => {
  const data = fixture();
  data.ciBlocks = [{ project: "hidden", reason: "Hidden failure", prs: "8,9" }];
  const view = await page(t, "/projects", data);
  checkTables(view, projectTables);
  checkVisibility(view);
  view.search().input("private");
  assert.equal(view.body("Pull requests").children.length, 0);
  view.main.insertBefore = failRender;
  view.get("selectAll").click();
  checkRenderWarning(view);
  assert.equal(view.get("selectedCount").textContent, "2 of 2 shown");
  for (const [name, help] of Object.entries(projectTables)) {
    checkHelp(view.panel(name).querySelector("h2")!, name, help);
    view.body(name);
  }
  assert.match(view.body("Operator decisions").textContent, /Hidden action/);
  assert.equal(view.search().value, "private");
  checkRows(view, 9, "Hidden notice");
  assert.doesNotMatch(view.body("Pull requests").textContent, /PR #2/);
  assert.match(view.body("Operator inbox").textContent, /Unassigned notice/);
  assert.match(view.issues.textContent, /Hidden issue/);
  assert.match(view.controls.textContent, /hidden/);
  data.deliveryQueue[1]!.pr = 10;
  await view.poll();
  checkRenderWarning(view);
  checkRows(view, 10, "Hidden notice");
  assert.equal(view.search().value, "private");
  view.select("hidden", false);
  checkVisibility(view);
  checkTables(view, projectTables);
  assert.equal(view.body("Pull requests").children.length, 0);
  view.main.insertBefore = Element.prototype.insertBefore;
  view.get("selectAll").click();
  checkTables(view);
  assert.match(view.body(ciTitle).textContent, /Hidden failure/);
  assert.ok(
    view.main.children[3]?.querySelector("h2")?.textContent.startsWith(ciTitle),
  );
  assert.equal(view.search().value, "private");
  view.search().input("");
  checkRows(view);
});

test("a control replacement failure on first load and refresh leaves project tables independent", async (t) => {
  const view = await page(t, "/projects", fixture(), (get) => {
    get("controls").replaceChildren = failRender;
  });
  checkRenderWarning(view);
  checkDecisions(view);
  checkVisibility(view);
  checkRows(view);
  assert.match(view.issues.textContent, /First issue/);
  changeRows(view, 8, "Updated notice");
  await view.poll();
  checkRenderWarning(view);
  checkDecisions(view);
  checkRows(view, 8, "Updated notice");
  view.controls.replaceChildren = Element.prototype.replaceChildren;
  await view.poll();
  checkTables(view);
  assert.match(view.controls.textContent, /demo/);
  checkVisibility(view);
});

export function checkPrOrder(view: Page, name: string, first: number) {
  const sort = view.button(name, "Sort " + name + " by PR");
  const headers = view.panel(name).querySelectorAll("th");
  const column = headers.findIndex((th) => th.querySelector("button") === sort);
  assert.ok(column >= 0);
  assert.equal(headers[column]!.getAttribute("aria-sort"), "descending");
  assert.deepEqual(
    view.body(name).children.map((row) => row.cells[column]!.textContent),
    ["PR #" + first, "PR #2"],
  );
}

test("Pull requests keeps search and sort when a malformed delivery list recovers", async (t) => {
  const data = fixture();
  const deliveries = data.deliveryQueue;
  deliveries.push(
    { project: "demo", change: "draft follow-up", pr: 12, stage: "held" },
    { project: "demo", change: "other work", pr: 15, stage: "held" },
  );
  const view = await page(t, "/projects", data);
  const name = "Pull requests";
  view.search().input("draft");
  for (let i = 0; i < 2; i++)
    view.button(name, "Sort Pull requests by PR").click();
  function checkOrder(first: number) {
    assert.equal(view.search().value, "draft");
    checkPrOrder(view, name, first);
  }
  checkOrder(12);
  Reflect.set(data, "deliveryQueue", null);
  data.alerts[0]!.detail = "Updated while broken";
  await view.poll();
  checkRenderWarning(view);
  assert.match(view.panel(name).textContent, /render/i);
  assert.doesNotMatch(view.panel(name).textContent, /PR #2|PR #12/);
  assert.match(view.body("Operator inbox").textContent, /Updated while broken/);
  checkVisibility(view);

  deliveries[2]!.pr = 13;
  data.deliveryQueue = deliveries;
  await view.poll();
  checkTables(view);
  checkOrder(13);
  checkVisibility(view);
  view.search().input("");
  assert.match(view.body(name).textContent, /PR #15/);
});

test("GitHub observations remain separate from intake and follow project selection", async t => {
  const view = await page(t);
  Object.assign(view.data, {monitoring:true, readOnly:true, inventory:[
    {project:"demo",route:"native",at:10000,stale:true,reservations:[],
      view:{issues:[{number:42,title:"<script>untrusted</script>"}],pulls:[
        {number:7,title:"Outside draft",draft:true,head:"b".repeat(40),ci:"PENDING"}
      ],queue:[{number:7,position:1,state:"QUEUED"}]}},
    {project:"hidden",route:"managed",at:0,reservations:[]}
  ]});
  await view.poll();
  const box = view.get("inventory");
  view.select("hidden",true);
  assert.match(box.textContent,/Stale/);
  assert.match(box.textContent,/Outside draft/);
  assert.match(box.textContent,/QUEUED/);
  assert.match(box.textContent,/No reading/);
  assert.match(box.textContent,/<script>untrusted/);
  assert.equal(box.querySelectorAll("script").length,0);
  assert.doesNotMatch(view.issues.textContent,/Outside draft/);
  view.select("demo",false);
  assert.doesNotMatch(box.textContent,/Outside draft/);
});
