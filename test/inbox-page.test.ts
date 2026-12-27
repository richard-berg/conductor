import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { setImmediate } from "node:timers/promises";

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
