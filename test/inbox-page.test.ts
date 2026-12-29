import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { setImmediate } from "node:timers/promises";
import { decisionLink } from "../src/decision-cli.ts";
import { actions } from "../src/assignment-control.ts";

// Exercise the shipped script and poll callback without a browser dependency.
class Element {
  href?: string;
  rel?: string;
  value = "";
  textContent = "";
  children: (Element | string)[] = [];
  onclick?: () => void;
  oninput?: () => void;
  onchange?: () => void;
  find(text: string): Element | undefined {
    if (this.textContent === text) return this;
    for (const e of this.children)
      if (typeof e !== "string") {
        const found = e.find(text);
        if (found) return found;
      }
  }
  setAttribute() {}
  append(...children: (Element | string)[]) {
    this.children.push(...children);
  }
  replaceChildren(...children: Element[]) {
    this.children = children;
  }
  text(): string {
    return (
      this.textContent +
      this.children.map((c) => (typeof c === "string" ? c : c.text())).join(" ")
    );
  }
}

test("incident detail links only exact attempts on the registered repository", async () => {
  const elements = new Map<string, Element>();
  const get = (id: string) => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id)!;
  };
  const links: Element[] = [];
  const attempt = "https://github.com/org/repo/actions/runs/2/attempts/1";
  const row = {
    id: "main-one",
    project: "one",
    category: "Investigate",
    source: "Target health",
    title: "Failing push",
    targetHealth: { hold: true },
    stage: "Open incident",
    schedule: "Due",
    unread: 0,
    next: { owner: "operator", action: "Inspect" },
    evidence: [
      "test · " + attempt,
      "lint · " + attempt.replace("org/repo", "org/other"),
      "test · " + attempt + "?next=elsewhere",
    ],
    history: [{ text: "Verified recovery · " + attempt, at: 1 }],
  };
  runInNewContext(
    readFileSync(new URL("../src/inbox.js", import.meta.url), "utf8"),
    {
      window: {},
      location: { hash: "#main-one" },
      AbortSignal,
      Option: Element,
      document: {
        getElementById: get,
        currentScript: { nonce: "fixture" },
        createElement(tag: string) {
          const el = new Element();
          if (tag === "a") links.push(el);
          return el;
        },
      },
      setInterval() {},
      fetch: async () => ({
        ok: true,
        json: async () => ({
          now: 1000,
          repositories: { one: "org/repo" },
          rows: [row],
        }),
      }),
    },
  );
  await setImmediate();
  const attempts = links.filter((a) => a.textContent === "View attempt");
  assert.deepEqual(
    attempts.map((a) => a.href),
    [attempt, attempt],
  );
  assert.ok(attempts.every((a) => a.rel === "noopener noreferrer"));
  assert.match(get("item").text(), /org\/other/);
  assert.match(get("item").text(), /next=elsewhere/);
});

test("search reaches older notices and keeps project, page and detail across failed polls", async () => {
  const elements = new Map<string, Element>();
  const get = (id: string) => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id)!;
  };
  const rows = Array.from({ length: 125 }, (_, i) => ({
    id: "build-" + i,
    issue: i + 1,
    pr: i === 124 ? 73 : null,
    project: i ? "one" : "two",
    category: "Investigate",
    title: "Assignment " + i,
    source: "Maintenance",
    stage: "held",
    next: { owner: "engineering", action: "Inspect" },
    schedule: "No job scheduled",
    unread: 1,
    evidence: [],
    since: i + 1,
    history: [
      {
        text: i === 124 ? "Old private notice" : "Other symptom",
        at: 1,
        notice: i + 1,
        unread: true,
      },
      ...(i === 124 ? [{ text: "Old PR", pr: 72, at: 1 }] : []),
    ],
  }));
  let broken = false;
  let poll!: () => Promise<void>;
  let expired = false;
  let reloads = 0;
  const location = { hash: "", reload: () => reloads++ };
  let confirmed = false;
  const calls: string[] = [];
  const window = {
    scrollTo() {},
    onhashchange() {},
    confirm(text: string) {
      assert.match(text, /ALL projects/);
      return confirmed;
    },
  };
  runInNewContext(
    readFileSync(new URL("../src/inbox.js", import.meta.url), "utf8"),
    {
      window,
      location,
      github: { link: (_repo: string, label: string) => label },
      AbortSignal,
      Option: Element,
      document: {
        getElementById: get,
        currentScript: { nonce: "fixture" },
        createElement: () => new Element(),
      },
      setInterval(fn: typeof poll) {
        poll = fn;
      },
      fetch: async (url: string, init: RequestInit) => {
        if (init.method === "POST") {
          calls.push(url);
          assert.deepEqual(
            { ...init.headers },
            { "x-control": "fixture", "x-protocol": "1" },
          );
          return {
            ok: true,
            json: async () => ({
              id: 125,
              mode: url.split("/")[4],
              protocol: 1,
              marked: 1,
              release: "fixture",
            }),
          };
        }
        return {
          ok: !expired,
          status: expired ? 403 : 200,
          json: async () => ({
            now: 1000,
            repositories: { one: "org/one", two: "org/two" },
            rows: broken ? [null] : structuredClone(rows),
          }),
        };
      },
    },
  );
  await setImmediate();
  assert.equal(get("results").children.length, 15);
  get("project").value = "one";
  get("project").onchange!();
  (get("pages").children[2] as Element).onclick!();
  assert.match(get("pages").text(), /16–30 of 124/);
  broken = true;
  await poll();
  assert.match(get("error").text(), /unavailable/);
  assert.equal(get("results").children.length, 0);
  broken = false;
  await poll();
  assert.match(get("pages").text(), /16–30 of 124/);
  get("search").value = "https://github.com/org/one/issues/12";
  get("search").oninput!();
  assert.equal(get("results").children.length, 1);
  assert.match(get("results").text(), /Assignment 11/);
  get("search").value = "";
  get("issue").value = "125";
  get("issue").oninput!();
  assert.equal(get("results").children.length, 1);
  for (const pr of ["72", "73", "74"]) {
    get("pr").value = pr;
    get("pr").oninput!();
    assert.equal(get("results").children.length, pr === "74" ? 0 : 1);
  }
  get("clear").onclick!();
  get("search").value = "PRIVATE NOTICE";
  get("search").oninput!();
  assert.equal(get("results").children.length, 1);
  assert.match(get("results").text(), /Assignment 124/);
  location.hash = "#build-124";
  window.onhashchange();
  assert.match(get("item").text(), /Old private notice/);
  broken = true;
  await poll();
  assert.equal(get("item").text(), "");
  broken = false;
  await poll();
  assert.match(get("item").text(), /Old private notice/);
  location.hash = "#notice=125";
  window.onhashchange();
  const item = get("item");
  assert.match(item.text(), /Selected notice/);
  assert.deepEqual(calls, []);
  await item.find("Mark 125 read")!.onclick!();
  assert.match(get("receipt").text(), /Notice 125/);
  const bulk = "Mark all through 125 read";
  await item.find(bulk)!.onclick!();
  assert.deepEqual(calls, ["/api/v1/inbox/ack/125"]);
  confirmed = true;
  await item.find(bulk)!.onclick!();
  assert.deepEqual(calls, [
    "/api/v1/inbox/ack/125",
    "/api/v1/inbox/ack-through/125",
  ]);
  assert.match(get("receipt").text(), /All projects through 125/);
  assert.equal(reloads, 0);
  expired = true;
  await poll();
  assert.equal(reloads, 1);
});

test("rendered assignment workflow uses current registered URLs, live effects and historical revision links", async () => {
  const elements = new Map<string, Element>();
  const get = (id: string) => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id)!;
  };
  const repo = "richard-berg/cantori-attendance";
  const head = "b".repeat(40),
    previous = "c".repeat(40);
  const row = {
    id: "maintenance",
    project: "cantori-attendance",
    title: "Retain diagnostic",
    category: "Needs my decision",
    source: "Maintenance",
    stage: "held",
    pr: 46,
    head,
    issue: null as number | null,
    schedule: "No job or delivery scheduled",
    unread: 0,
    next: { owner: "operator", action: "Answer the scoped product question." },
    blockers: [
      "engineering · Investigate the failed independent test.",
      "external approver · Merge was denied.",
    ],
    evidence: ["Question · Keep diagnostic?", "Assignment maintenance"],
    history: [
      { text: "Earlier revision", pr: 45, head: previous, at: 1 },
      { text: "Private evidence", at: 2 },
    ],
    assignment: {
      revision: "a".repeat(64),
      issue: null as number | null,
      inspectOnly: false,
      limits: [
        {
          operation: "merge",
          reasons: [
            "Merge was denied.",
            "Investigate the failed independent test.",
          ],
        },
      ],
    },
    denialTarget: true,
  };
  const location = { hash: "" };
  const window = { scrollTo() {}, onhashchange() {} };
  const calls: string[] = [],
    copied: string[] = [];
  let poll!: () => Promise<void>;
  let revision = row.assignment.revision;
  let repository = repo;
  let verification = false;
  let receipt: { id: string; state: string } | undefined;
  runInNewContext(
    readFileSync(new URL("../src/inbox.js", import.meta.url), "utf8"),
    {
      window,
      location,
      AbortSignal,
      Option: Element,
      navigator: {
        clipboard: {
          writeText: async (value: string) => {
            copied.push(value);
          },
        },
      },
      github: {
        link: (
          repository: string,
          label: string,
          kind: string,
          id: string | number,
        ) => {
          const el = new Element();
          el.textContent = label;
          el.href = `https://github.com/${repository}/${kind}/${id}`;
          return el;
        },
      },
      document: {
        getElementById: get,
        currentScript: { nonce: "fixture" },
        createElement: () => new Element(),
      },
      setInterval(fn: typeof poll) {
        poll = fn;
      },
      fetch: async (url: string, init: RequestInit) => {
        assert.equal(init.method, undefined);
        assert.equal(
          (init.headers as Record<string, string>)["x-control"],
          "fixture",
        );
        calls.push(url);
        if (url === "/api/v1/inbox")
          return {
            ok: true,
            json: async () => ({
              now: 1000,
              release: "fixture",
              repositories: { [row.project]: repository },
              reverifyProtocol: verification ? 1 : undefined,
              rows: [structuredClone({ ...row, reverifyReceipt: receipt })],
            }),
          };
        assert.equal(url, "/api/v1/assignments/maintenance");
        return {
          ok: true,
          json: async () => ({
            protocol: 1,
            selector: row.id,
            release: "fixture",
            choices: [
              {
                root: row.id,
                decision: { revision },
                options: [{ action: "pause", effect: actions.pause }],
              },
            ],
          }),
        };
      },
    },
  );
  await setImmediate();
  const results = get("results"),
    item = get("item");
  const url = `https://github.com/${repo}/pull/46`;
  assert.equal(results.find("PR #46")?.href, url);
  assert.equal(results.find(row.title)?.href, "#maintenance");
  assert.match(results.text(), /failed independent test/);
  assert.match(results.text(), /Merge was denied/);
  assert.match(results.text(), /Keep diagnostic/);
  assert.ok(results.find("node src/main.ts assignment " + url));
  await results.find("Copy command")!.onclick!();
  assert.deepEqual(copied, ["node src/main.ts inbox current --search " + url]);
  assert.deepEqual(calls, ["/api/v1/inbox"]);
  get("search").value = `https://github.com/${repo}/pull/45`;
  get("search").oninput!();
  assert.equal(results.children.length, 1);
  location.hash = "#maintenance";
  window.onhashchange();
  await setImmediate();
  assert.equal(
    item.find("Assignment controls and receipts")?.href,
    "/assignments#maintenance",
  );
  assert.equal(
    item.find("Inspect product decisions")?.href,
    "/product#maintenance",
  );
  assert.equal(
    item.find("External denials and clearance")?.href,
    "/denials#maintenance",
  );
  assert.equal(item.find("PR #45")?.href, `https://github.com/${repo}/pull/45`);
  assert.equal(
    item.find(previous.slice(0, 10))?.href,
    `https://github.com/${repo}/commit/${previous}`,
  );
  assert.match(item.text(), /Pause remaining work/);
  assert.match(item.text(), /Readiness approval requires/);
  for (const action of Object.keys(actions)) {
    assert.ok(
      runInNewContext(
        `(${
          readFileSync(new URL("../src/inbox.js", import.meta.url), "utf8")
            .split("async function showOffers")[1]!
            .split("function card")[0]!
            .split("const requirements = ")[1]!
            .split(";\n    const offered")[0]
        })`,
      )[action],
    );
  }
  assert.doesNotMatch(
    item.text(),
    /assignment https:\/\/github\.com\/[^ ]+\/pull\/45/,
  );
  revision = "d".repeat(64);
  await poll();
  await setImmediate();
  assert.match(item.text(), /preview unavailable or changed/);
  assert.doesNotMatch(item.text(), /Pause remaining work/);
  row.category = "History";
  row.assignment.inspectOnly = true;
  row.stage = "superseded";
  row.evidence = ["Assignment maintenance"];
  const count = calls.length;
  await poll();
  assert.equal(calls.length, count + 1);
  assert.match(item.text(), /Private evidence/);
  assert.match(item.text(), /Inspection only/);
  assert.doesNotMatch(item.text(), /node src\/main.ts assignment/);
  assert.ok(item.find("node src/main.ts inbox history --search " + url));
  row.category = "Investigate";
  row.stage = "held";
  row.assignment.inspectOnly = false;
  row.assignment.revision = revision;
  row.issue = 71;
  await poll();
  await setImmediate();
  assert.ok(
    item.find(
      `node src/main.ts inbox current --search https://github.com/${repo}/issues/71`,
    ),
  );
  assert.ok(
    !item.find(
      `node src/main.ts assignment https://github.com/${repo}/issues/71`,
    ),
  );
  row.assignment.issue = 71;
  await poll();
  assert.ok(
    item.find(
      `node src/main.ts assignment https://github.com/${repo}/issues/71`,
    ),
  );
  for (const path of ["pull/46", "issues/71"]) {
    const target = `https://github.com/${repo}/${path}`;
    assert.ok(item.find("node src/main.ts assignment " + target));
    const parsed = decisionLink(target);
    assert.equal(parsed?.path, `${repo}/${path}`);
    assert.equal(parsed?.selector, `${row.project}/${path}`);
  }
  location.hash = "";
  window.onhashchange();
  get("search").value = "";
  get("search").oninput!();
  Object.assign(row, {
    id: "board-cantori-attendance-71",
    pr: null,
    head: null,
  });
  Object.assign(row.assignment, { inspectVerification: true });
  const inspect = "Inspect saved commit for Reverify";
  await poll();
  assert.ok(!results.find(inspect));
  verification = true;
  await poll();
  assert.equal(
    results.find(inspect)?.href,
    "/reverify#cantori-attendance/issues/71@" + revision,
  );
  receipt = { id: "9".repeat(64), state: "running" };
  await poll();
  assert.ok(!results.find(inspect));
  assert.equal(
    results.find("View Reverify receipt")?.href,
    "/reverify#" + receipt.id,
  );
  receipt.state = "failed";
  row.assignment.issue = 72;
  await poll();
  assert.ok(!results.find(inspect));
  row.assignment.issue = 71;
  row.id = "maintenance";
  Object.assign(row, { pr: 46, head });
  location.hash = "#maintenance";
  window.onhashchange();
  repository = "org/repo;unsafe";
  await poll();
  assert.match(item.text(), /URL commands unavailable/);
  assert.doesNotMatch(item.text(), /node src\/main.ts/);
});

test("standalone dependency cards expose waiting age and explain unavailable assignment actions", async () => {
  const elements = new Map<string, Element>();
  const get = (id: string) => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id)!;
  };
  const now = 10 * 86400000;
  const row = {
    id: "dependency:org/one#71",
    project: "one",
    issue: 71,
    category: "Investigate",
    title: "Missing prerequisite",
    source: "Board dependency",
    stage: "Waiting for dependencies",
    since: now - 3 * 86400000,
    schedule: "No assignment confirmed for this source",
    unread: 0,
    next: { owner: "supervisor", action: "Recheck intake." },
    evidence: [],
    history: [],
  };
  runInNewContext(
    readFileSync(new URL("../src/inbox.js", import.meta.url), "utf8"),
    {
      window: {},
      location: { hash: "" },
      AbortSignal,
      Option: Element,
      github: { link: (_repo: string, label: string) => label },
      document: {
        getElementById: get,
        currentScript: { nonce: "fixture" },
        createElement: () => new Element(),
      },
      setInterval() {},
      fetch: async () => ({
        ok: true,
        json: async () => ({
          now,
          repositories: { one: "org/one" },
          rows: [row],
        }),
      }),
    },
  );
  await setImmediate();
  const results = get("results");
  assert.match(results.text(), /First observed waiting 3d ago/);
  assert.match(results.text(), /no confirmed assignment/i);
  assert.ok(
    results.find(
      "node src/main.ts inbox current --search https://github.com/org/one/issues/71",
    ),
  );
  assert.doesNotMatch(results.text(), /node src\/main.ts assignment/);
  get("age").value = "3";
  get("age").onchange!();
  assert.equal(results.children.length, 1);
  get("age").value = "4";
  get("age").onchange!();
  assert.equal(results.children.length, 0);
});

test("tab alerts require opt-in, omit private content and leave old notices alone", async () => {
  const elements = new Map<string, Element>();
  const get = (id: string) => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id)!;
  };
  let number = 10;
  const sent: unknown[] = [];
  let poll = async () => {};
  class Notification {
    static requestPermission = async () => "granted";
    constructor(...args: unknown[]) {
      sent.push(args);
    }
  }
  runInNewContext(
    readFileSync(new URL("../src/inbox.js", import.meta.url), "utf8"),
    {
      window: { Notification, isSecureContext: true },
      location: { hash: "" },
      AbortSignal,
      Option: Element,
      document: {
        getElementById: get,
        currentScript: { nonce: "fixture" },
        createElement: () => new Element(),
      },
      setInterval(fn: typeof poll) {
        poll = fn;
      },
      fetch: async () => ({
        ok: true,
        json: async () => ({
          now: 1000,
          repositories: { one: "org/repo" },
          rows: [
            {
              id: "main-one",
              project: "one",
              category: "Investigate",
              source: "Target health",
              title: "Failing push",
              stage: "Open incident",
              schedule: "Due",
              unread: 1,
              next: { owner: "operator", action: "Inspect" },
              evidence: [],
              history: [
                {
                  notice: number,
                  alert: "private",
                  text: "private",
                  at: 1,
                  unread: true,
                },
              ],
            },
          ],
        }),
      }),
    },
  );
  await setImmediate();
  await get("alerts").onclick!();
  await poll();
  assert.equal(sent.length, 0);
  number++;
  await poll();
  await poll();
  assert.equal(sent.length, 1);
  assert.doesNotMatch(JSON.stringify(sent), /private|Failing|main-one/);
  await get("alerts").onclick!();
  number++;
  await poll();
  assert.equal(sent.length, 1);
});
