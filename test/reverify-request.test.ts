import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { runInNewContext } from "node:vm";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { snapshots } from "../src/candidates.ts";
import { recordIntake } from "../src/intake.ts";
import { decisionCli } from "../src/decision-cli.ts";
import { holdReview } from "../src/quality.ts";
import { evaluate } from "../src/review-convergence.ts";
import { decision } from "../src/decision.ts";
import { decisionRecorder } from "../src/decision-recorder.ts";
import { reverifyRequests } from "../src/reverify-request.ts";
import { CheckFailed, UncertainVerification } from "../src/reverify-host.ts";
import { Queue } from "../src/state.ts";
import { scenario } from "./scenario.ts";
import { dashboard as packagedDashboard } from "../src/dashboard.ts";
import { rememberBuild, recordExport } from "../src/inflight.ts";
import { flow, save } from "../src/delivery.ts";
import type { Task } from "../src/policy.ts";

// Deployment runs this suite beside a release manifest. Keep the installed
// dashboard's refusal intact and run simulations in a disposable source tree.
const source = join(import.meta.dirname, "..");
const packaged = existsSync(join(source, "release.json"));
async function simulationDashboard(): Promise<typeof packagedDashboard> {
  if (!packaged) return packagedDashboard;
  const dir = mkdtempSync(join(tmpdir(), "reverify-source-"));
  test.after(() =>
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 }),
  );
  for (const name of [
    "src",
    "adapters",
    "projects",
    "package.json",
    "result.schema.json",
  ])
    cpSync(join(source, name), join(dir, name), { recursive: true });
  return (await import(pathToFileURL(join(dir, "src", "dashboard.ts")).href))
    .dashboard;
}
const dashboard = await simulationDashboard();

const build: Task = {
  id: "board-honest-onions-637",
  project: "honest-onions",
  issue: 637,
  kind: "build",
  work: "issue",
  priority: 1,
  base: "a".repeat(40),
  boardDigest: "b".repeat(64),
  paths: ["apps/api/test/draft-concurrent.test.ts"],
  create: [],
  objective: "Repair the draft fixture.",
};
const patch = "fixture diff";
const route = "/api/v1/reverify/honest-onions/issues/637";
function fixture(t: test.TestContext) {
  const s = scenario(t);
  recordIntake(
    s.q,
    build.project,
    [{ issue: 637, decision: "already tracked" }],
    s.now,
    [
      {
        Issue: 637,
        Title: build.objective,
        Priority: "P1",
        Outside: "",
        Unlocks: 0,
        Dependencies: [],
        BlockedBy: "",
      },
    ],
  );
  s.q.add(build);
  s.q.db.exec("UPDATE jobs SET status='running', tokens=123");
  rememberBuild(s.q, build);
  recordExport(s.q, build, patch);
  s.q.db.exec(
    "UPDATE jobs SET status='held',reason='Saved commit verification failed'",
  );
  const host = {
    context: () => ({ release: "synthetic", delivery: true, paused: false }),
    inspect: async () => ({
      commit: "c".repeat(40),
      tree: "d".repeat(40),
      patch,
    }),
    validate: async () => {},
    verify: async (task: Task, bytes: string) => {
      s.effect("verify", task.id);
      return bytes;
    },
  };
  async function open() {
    const server = dashboard(s.q, 0, () => host.context().release, host);
    t.after(() => {
      if (server.listening) server.close();
    });
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const origin = "http://127.0.0.1:" + address.port;
    const token = (await (await fetch(origin)).text()).match(
      /nonce="(\w+)"/,
    )![1]!;
    const headers = { origin, "x-control": token, "x-protocol": "1" };
    const get = (path = route) => fetch(origin + path, { headers });
    const post = (
      selection: string,
      key = randomUUID() as string,
      extra: Record<string, string> = {},
    ) =>
      fetch(origin + route, {
        method: "POST",
        headers: {
          ...headers,
          "x-request": key,
          "x-source": "dashboard",
          "x-selection": selection,
          ...extra,
        },
      });
    const close = async () => {
      server.close();
      await once(server, "close");
    };
    return { origin, get, post, close, headers };
  }
  return { s, open, host };
}
test("an ordinary supervisor never advertises, serves or resumes the new protocol", async (t) => {
  const { s, host } = fixture(t);
  if (packaged)
    assert.throws(
      () => packagedDashboard(s.q, 0, () => host.context().release, host),
      /requires an isolated supervisor/,
    );
  const other = new Queue(join(s.root, "other.sqlite"));
  try {
    assert.throws(
      () => dashboard(other, 0, () => host.context().release, host),
      /disposable/,
    );
  } finally {
    other.db.close();
  }
  const server = packagedDashboard(s.q, 0);
  t.after(() => server.close());
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const origin = "http://127.0.0.1:" + address.port;
  const token = (await (await fetch(origin)).text()).match(
    /nonce="(\w+)"/,
  )![1]!;
  assert.equal(
    (await (await fetch(origin + "/state")).json()).reverifyProtocol,
    undefined,
  );
  for (const path of [route, "/reverify", "/api/v1/requests/" + randomUUID()]) {
    const result = await fetch(origin + path, {
      headers: { origin, "x-control": token },
    });
    assert.equal(result.status, 403);
  }
  assert.deepEqual(s.effects, []);
});

// Building the full dashboard snapshot is independent of the submission
// deadlock check. Keep it outside the slow verifier's watchdog.
test("a supervisor with a verifier advertises the receipt protocol", async (t) => {
  const { open } = fixture(t);
  const api = await open();
  assert.equal((await (await api.get("/state")).json()).reverifyProtocol, 1);
});

// A Windows runner can spend most of the fixture lifetime creating the
// database, starting servers and reopening after restart. Bound the actual
// waits while the scripted verifier or validator is deliberately stalled.
async function whileStalled<T>(label: string, work: () => Promise<T>) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const deadlock = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () =>
          reject(
            Error(
              label +
                " did not finish within 10 seconds while work was stalled",
            ),
          ),
        10000,
      );
    });
    return await Promise.race([work(), deadlock]);
  } finally {
    clearTimeout(timer);
  }
}
const fixtureWatchdog = { timeout: 60000 };

test(
  "#637 records once across surfaces before a slow check and retains the outcome on restart",
  fixtureWatchdog,
  async (t) => {
    const { s, host, open } = fixture(t);
    const slow = Promise.withResolvers<void>();
    t.after(() => slow.resolve());
    const started = Promise.withResolvers<void>();
    host.verify = async (task, bytes) => {
      assert.equal(s.q.db.isTransaction, false);
      s.effect("verify", task.id);
      started.resolve();
      await slow.promise;
      return bytes;
    };
    let api = await open();
    const preview = await api.get();
    assert.equal(preview.status, 200);
    const { selection, revision } = await preview.json();
    assert.equal(
      revision,
      (await (await api.get(route.replace("reverify", "decisions"))).json())
        .revision,
    );
    const key = randomUUID();
    const receipt = await whileStalled("Dashboard receipt", async () => {
      const submitted = performance.now();
      const a = await api.post(selection, key);
      assert.equal(a.status, 202);
      const receipt = await a.json();
      t.diagnostic(
        "Loopback submit through decoded receipt " +
          (performance.now() - submitted).toFixed(1) +
          " ms",
      );
      assert.equal(receipt.state, "recorded");
      return receipt;
    });
    await whileStalled("Verifier start", () => started.promise);
    await whileStalled(
      "Duplicate CLI request and running receipt",
      async () => {
        const b = await api.post(selection, randomUUID(), {
          "x-source": "cli",
        });
        assert.equal((await b.json()).id, receipt.id);
        assert.equal(
          (await (await api.get(receipt.url)).json()).state,
          "running",
        );
      },
    );
    slow.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(flow(s.q, build)?.stage, "draft");
    await api.close();
    s.restart();
    api = await open();
    const outcome = await (await api.post(selection, key)).json();
    assert.equal(outcome.state, "succeeded");
    assert.equal(outcome.id, receipt.id);
    assert.deepEqual(await (await api.get(receipt.url)).json(), outcome);
    assert.equal(s.effects.length, 1);
    assert.equal(flow(s.q, build)?.attempt, 0);
    assert.equal(
      s.q.db.prepare("SELECT tokens FROM jobs WHERE id=?").get(build.id)
        ?.tokens,
      123,
    );
  },
);

test("capacity failure permits a fresh selection, never replay of the original", async (t) => {
  const { s, open } = fixture(t);
  s.q.add({
    id: "busy",
    kind: "audit",
    project: build.project,
    base: build.base,
    priority: 1,
    objective: "Inspect the fixture",
    paths: [],
  });
  s.q.db.exec("UPDATE jobs SET status='running' WHERE id='busy'");
  let api = await open();
  const offer = await (await api.get()).json();
  const key = randomUUID();
  const first = await (await api.post(offer.selection, key)).json();
  assert.equal(first.state, "recorded");
  await new Promise((resolve) => setImmediate(resolve));
  const failed = await (await api.get(first.url)).json();
  assert.equal(failed.state, "failed");
  assert.match(failed.next, /capacity/);
  await api.close();
  s.restart();
  s.q.db.exec("UPDATE jobs SET status='complete' WHERE id='busy'");
  api = await open();
  const fresh = await (await api.get()).json();
  assert.equal(fresh.revision, offer.revision);
  assert.equal(fresh.previous, failed.id);
  assert.equal(fresh.state, undefined);
  assert.notEqual(fresh.selection, offer.selection);
  assert.deepEqual(await (await api.get()).json(), fresh);
  assert.deepEqual(await (await api.post(offer.selection, key)).json(), failed);
  assert.deepEqual(await (await api.post(offer.selection)).json(), failed);
  assert.equal((await api.post(fresh.selection, key)).status, 409);
  assert.deepEqual(s.effects, []);
  const replies = await Promise.all([
    api.post(fresh.selection),
    api.post(fresh.selection, randomUUID(), { "x-source": "cli" }),
  ]);
  for (const response of replies)
    assert.equal((await response.json()).id, fresh.id);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal((await (await api.get(fresh.url)).json()).state, "succeeded");
  assert.deepEqual(await (await api.get(first.url)).json(), failed);
  assert.equal(s.effects.length, 1);
});

for (const [interruption, change] of [
  ["a supervisor pause", { paused: true }],
  ["an unavailable release", { release: "" }],
] as const) {
  test(
    `${interruption} during preflight requires fresh confirmation after restart`,
    fixtureWatchdog,
    async (t) => {
      const { s, host, open } = fixture(t);
      const started = Promise.withResolvers<void>();
      const finish = Promise.withResolvers<void>();
      t.after(() => finish.resolve());
      host.validate = async () => {
        started.resolve();
        await finish.promise;
      };
      let api = await open();
      const offer = await (await api.get()).json();
      const key = randomUUID();
      const first = await whileStalled("Preflight receipt", async () =>
        (await api.post(offer.selection, key)).json(),
      );
      assert.equal(first.state, "recorded");
      await whileStalled("Preflight start", () => started.promise);
      const original = host.context;
      host.context = () => ({ ...original(), ...change });
      finish.resolve();
      await new Promise((resolve) => setImmediate(resolve));
      const lookup = await api.get(first.url);
      assert.equal(lookup.status, 200);
      const refused = await lookup.json();
      assert.equal(refused.state, "superseded");
      if ("release" in change) {
        assert.equal((await api.get()).status, 403);
        assert.equal((await api.post(offer.selection, key)).status, 403);
        const unused = randomUUID();
        assert.equal((await api.post(offer.selection, unused)).status, 403);
        assert.equal((await api.get("/api/v1/requests/" + unused)).status, 404);
        assert.deepEqual(
          await (await api.get("/api/v1/requests/" + key)).json(),
          refused,
        );
        for (const headers of [
          {},
          { ...api.headers, "x-control": "stale" },
          { ...api.headers, origin: "https://example.com" },
        ]) {
          const denied = await fetch(api.origin + first.url, { headers });
          assert.equal(denied.status, 403);
        }
        const state = await (await api.get("/state")).json();
        assert.equal(state.readOnly, true);
        assert.equal(state.reverifyProtocol, undefined);
      } else {
        assert.equal((await api.get()).status, 409);
      }
      assert.equal(s.effects.length, 0);
      await api.close();
      s.restart();
      host.context = original;
      api = await open();
      const fresh = await (await api.get()).json();
      assert.equal(fresh.revision, offer.revision);
      assert.equal(fresh.state, undefined);
      assert.equal(fresh.previous, first.id);
      assert.notEqual(fresh.selection, offer.selection);
      assert.deepEqual(
        await (await api.post(offer.selection, key)).json(),
        refused,
      );
      assert.deepEqual(await (await api.post(offer.selection)).json(), refused);
      assert.equal((await api.post(fresh.selection, key)).status, 409);
      assert.equal(s.effects.length, 0);
      assert.equal((await api.post(fresh.selection)).status, 202);
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(
        (await (await api.get(fresh.url)).json()).state,
        "succeeded",
      );
      assert.deepEqual(await (await api.get(first.url)).json(), refused);
      assert.deepEqual(
        s.effects.map((effect) => effect.kind),
        ["verify"],
      );
    },
  );
}

test("authenticated preview, stale protocol, competing assignments and key conflicts fail closed", async (t) => {
  const { s, open, host } = fixture(t);
  const api = await open();
  const { selection } = await (await api.get()).json();
  const key = randomUUID();
  for (const headers of [
    { "x-control": "stale" },
    { origin: "https://example.com" },
    { "x-source": "github" },
    { "x-request": "bad" },
  ])
    assert.equal((await api.post(selection, key, headers)).status, 403);
  assert.equal((await api.get(route.replace("/v1/", "/v2/"))).status, 403);
  assert.equal(
    (await api.post(selection, key, { "x-protocol": "2" })).status,
    400,
  );
  assert.equal((await fetch(api.origin + route)).status, 403);
  assert.equal(
    (
      await fetch(api.origin + route, {
        method: "POST",
        headers: {
          ...api.headers,
          "x-request": key,
          "x-selection": selection,
          "x-source": "cli",
        },
        body: "publish",
      })
    ).status,
    403,
  );
  const busy = new DatabaseSync(join(s.root, "queue.sqlite"));
  try {
    busy.exec("BEGIN IMMEDIATE");
    assert.equal((await api.post(selection, key)).status, 503);
    assert.equal(s.q.db.prepare("PRAGMA busy_timeout").get()?.timeout, 5000);
  } finally {
    busy.close();
  }
  const context = host.context();
  host.context = () => ({ ...context, release: "changed" });
  assert.equal((await api.post(selection, key)).status, 409);
  host.context = () => context;
  for (const action of ["pause", "resume"]) {
    const state = await (await api.get("/state")).json();
    const p = state.projects.find(
      (row: { name: string }) => row.name === build.project,
    ).control;
    assert.equal(p.action, action);
    const result = await fetch(
      api.origin + "/" + action + "/" + build.project,
      { method: "POST", headers: { ...api.headers, "x-request": p.id } },
    );
    assert.equal(result.status, 200);
    assert.equal((await result.json()).release, context.release);
    assert.equal(state.version, context.release);
    assert.equal(state.delivery, context.delivery);
    assert.equal(s.q.paused(build.project), action === "pause");
  }
  host.context = () => ({ ...context, paused: true, delivery: false });
  const stopped = await (await api.get("/state")).json();
  assert.equal(stopped.paused, true);
  assert.equal(stopped.delivery, false);
  host.context = () => context;
  assert.equal((await api.post(selection, key)).status, 409);
  const fresh = await (await api.get()).json();
  s.q.add({ ...build, id: "another" });
  assert.equal((await api.post(fresh.selection, key)).status, 409);
  assert.match((await (await api.get()).json()).error, /Multiple assignments/);
  assert.equal((await api.get("/api/v1/requests/" + key)).status, 404);
  assert.deepEqual(s.effects, []);
});

// Render the Projects issue list from the server response and expand the row.
async function savedCommitLink(origin: string) {
  const state = await (await fetch(origin + "/state")).json();
  const html = await (await fetch(origin + "/projects")).text();
  assert.match(html, /src="\/issues.js"/);
  const script = await (await fetch(origin + "/issues.js")).text();
  class Element {
    value = "";
    children: Element[] = [];
    text = "";
    href = "";
    onclick?: () => void;
    setAttribute() {}
    focus() {}
    append(...items: unknown[]) {
      for (const item of items)
        if (item instanceof Element) this.children.push(item);
    }
    replaceChildren(...items: Element[]) {
      this.children = items;
    }
    replaceWith(next: Element) {
      this.children = next.children;
    }
    querySelectorAll() {
      return [];
    }
    querySelector() {
      return this.find("#637");
    }
    find(label: string): Element | undefined {
      if (this.text.includes(label)) return this;
      for (const child of this.children) {
        const found = child.find(label);
        if (found) return found;
      }
    }
  }
  const nodes: Record<string, Element> = {};
  runInNewContext(script + '\nprojectIssues("").filter(state)', {
    state,
    URLSearchParams,
    location: { hash: "" },
    $: (id: string) => (nodes[id] ??= new Element()),
    el: (_tag: string, text: string) =>
      Object.assign(new Element(), { text: text ?? "" }),
    repoFor: (project: string) => state.repositories[project],
    github: { link: () => new Element() },
  });
  const rows = nodes.issueRows!;
  const expand = rows.find("#637");
  assert.ok(expand?.onclick, "Held #637 must be visible on Projects");
  expand.onclick();
  const href = rows.find("Inspect saved commit")?.href;
  assert.ok(href);
  return new URL(href, origin);
}

async function renderSavedCommit(
  location: URL,
  read: (path: string, options: RequestInit) => Promise<Response>,
) {
  const page = await (await fetch(location)).text();
  const elements: any = {
    "#target": {},
    "#issue": {},
    "#progress": {},
    "#pr": {},
    "#status": { append() {} },
    "#evidence": {},
    button: { hidden: true },
  };
  const hashes: string[] = [];
  const timers: Array<() => Promise<void>> = [];
  const inspect = runInNewContext(
    page.match(/<script nonce="\w+">([\s\S]+)<\/script>/)![1]!,
    {
      crypto,
      setTimeout(callback: () => Promise<void>) {
        timers.push(callback);
      },
      AbortSignal,
      location,
      history: {
        replaceState: (_: null, _title: string, hash: string) =>
          hashes.push(hash.slice(1)),
      },
      document: { querySelector: (id: string) => elements[id] },
      fetch: read,
    },
  );
  await inspect;
  return { elements, hashes, timers };
}

test("Inbox pins the held assignment and links the reverify result after restart", async (t) => {
  const { s, open } = fixture(t);
  const api = await open();
  const inbox = await (await api.get("/api/v1/inbox")).json();
  assert.equal(inbox.reverifyProtocol, 1);
  const row = inbox.rows.find((r: { id: string }) => r.id === build.id);
  assert.equal(row.assignment.inspectVerification, true);
  assert.equal(row.assignment.issue, 637);
  const render = (revision: string) =>
    renderSavedCommit(
      new URL("/reverify#honest-onions/issues/637@" + revision, api.origin),
      (path, options) =>
        fetch(api.origin + path, {
          ...options,
          headers: { ...options.headers, origin: api.origin },
        }),
    );
  const stale = await render("f".repeat(64));
  assert.equal(stale.elements.button.hidden, true);
  assert.match(stale.elements["#status"].textContent, /Refresh Inbox/);
  const current = await render(row.assignment.revision);
  assert.equal(current.elements.button.hidden, false);
  assert.deepEqual(s.effects, []);
  await current.elements.button.onclick();
  assert.equal(current.hashes.length, 2);
  await api.close();
  s.restart();
  const restarted = await open();
  const after = await (await restarted.get("/api/v1/inbox")).json();
  const result = after.rows.find((r: { id: string }) => r.id === build.id);
  assert.equal(result.reverifyReceipt.id, current.hashes[1]);
  assert.equal(result.reverifyReceipt.state, "succeeded");
  assert.equal(s.effects.length, 1);
});

test("the real dashboard script and CLI attach distinct client keys to one private operation", async (t) => {
  const { s, open } = fixture(t);
  save(s.q, "local:" + build.id, "true");
  rememberBuild(s.q, build);
  const api = await open();
  const location = await savedCommitLink(api.origin);
  assert.equal(location.origin, api.origin);
  const { elements, hashes } = await renderSavedCommit(
    location,
    (path, options) =>
      fetch(api.origin + path, {
        ...options,
        headers: { ...options.headers, origin: api.origin },
      }),
  );
  assert.equal(elements.button.hidden, false);
  assert.match(elements["#evidence"].textContent, /No draft/);
  assert.equal(s.effects.length, 0);
  const result = await decisionCli(
    [
      "https://github.com/richard-berg/honest-onions/issues/637",
      "--reverify",
      "--port",
      new URL(api.origin).port,
    ],
    async (prompt) => {
      assert.match(prompt, /No draft/);
      await elements.button.onclick();
      return true;
    },
  );
  assert.equal(result, 0);
  assert.equal(hashes.length, 2);
  const receipt = await (await api.get("/api/v1/requests/" + hashes[0])).json();
  assert.equal(receipt.id, hashes[1]);
  assert.equal(receipt.state, "succeeded");
  assert.equal(flow(s.q, build)?.stage, "review");
  assert.equal(s.effects.length, 1);
  assert.equal(
    s.q.db
      .prepare(
        "SELECT count(*) n FROM controls WHERE name GLOB 'reverify-source:*'",
      )
      .get()?.n,
    2,
  );
  assert.equal(
    (await api.post(receipt.selection, hashes[0], { "x-source": "cli" }))
      .status,
    409,
  );
  assert.equal(
    (
      await api.post(
        receipt.selection.replace(receipt.tree, "e".repeat(40)),
        hashes[0],
      )
    ).status,
    409,
  );
});

test("#34/#35 repeated closed IDs leave an incomplete-resolution hold, never a Reverify or an approval", async (t) => {
  const { s, open } = fixture(t);
  const api = await open();
  const { selection } = await (await api.get()).json();
  const revision = "e".repeat(64);
  const result = evaluate(
    ["review"],
    {
      revision,
      attempt: 2,
      previous: null,
      reports: [
        {
          role: "review",
          revision,
          findings: [],
          resolved: [{ id: "refresh", evidence: "Panel already cleared it." }],
        },
      ],
    },
    [],
    new Set(["refresh"]),
    new Set(),
  );
  assert.equal(result.reason, "incomplete resolution");
  s.q.db
    .prepare(
      "INSERT INTO deliveries(root,project,job,stage,attempt,branch,updated) VALUES(?,?,?,'review',2,'private',?)",
    )
    .run(build.id, build.project, build.id, s.now);
  holdReview(s.q, build.id, result.reason);
  const before = flow(s.q, build);
  assert.equal((await api.post(selection)).status, 409);
  assert.match((await (await api.get()).json()).error, /review hold/);
  assert.deepEqual(flow(s.q, build), before);
  assert.equal(before?.attempt, 2);
  assert.equal(before?.stage, "held");
  assert.equal(
    decision(s.q, build.id, {
      paused: false,
      release: "synthetic",
      delivery: true,
    })?.approval,
    false,
  );
  assert.deepEqual(s.effects, []);
});

test("changed requirements, candidate, review veto and interruption fence continuation", async (t) => {
  for (const reason of [
    "requirements",
    "ref",
    "veto",
    "pause",
    "bytes",
    "question",
    "failure",
    "registration",
  ]) {
    const { s, host, open } = fixture(t);
    const api = await open();
    const { selection } = await (await api.get()).json();
    if (reason === "ref")
      host.inspect = async () => ({
        commit: "e".repeat(40),
        tree: "d".repeat(40),
        patch,
      });
    if (reason === "requirements")
      host.validate = async () => {
        throw Error("requirements changed");
      };
    if (reason === "registration")
      s.q.db.exec(
        "CREATE TRIGGER reject_review BEFORE INSERT ON jobs BEGIN SELECT RAISE(ABORT,'review registration failed'); END",
      );
    host.verify = async (task, bytes) => {
      s.effect("verify", task.id);
      if (reason === "failure") throw Error("verification failed");
      if (reason === "veto") save(s.q, "veto:" + task.id, "stop");
      if (reason === "pause")
        s.q.db
          .prepare("INSERT INTO paused_projects VALUES(?)")
          .run(task.project);
      if (reason === "question")
        decisionRecorder(s.q, "c".repeat(48), host.context).observe({
          id: "new-question",
          root: build.id,
          revision: decision(s.q, build.id, host.context())!.revision,
          reason: "product-question",
          source: "fixture",
          rationale: "changed evidence",
          topic: {
            key: "visibility",
            audience: "staff",
            behavior: "diagnostics",
            assumptions: "unchanged",
          },
        });
      return reason === "bytes" ? "other" : bytes;
    };
    const receipt = await (await api.post(selection)).json();
    assert.equal(receipt.state, "recorded");
    await new Promise((resolve) => setImmediate(resolve));
    const outcome = await (await api.get(receipt.url)).json();
    assert.equal(
      outcome.state,
      reason === "ref" ? "superseded" : "failed",
      reason,
    );
    assert.equal(
      s.effects.length,
      ["ref", "requirements"].includes(reason) ? 0 : 1,
    );
    assert.equal(flow(s.q, build), undefined);
    assert.deepEqual(
      s.q.status().map((j) => j.status),
      ["held"],
    );
    assert.equal((await (await api.post(selection)).json()).id, receipt.id);
    if (reason === "failure") {
      // Reproduce the identical observation even though a verifier ran.
      // Only failures before reservation may reoffer that same decision.
      s.q.db.exec("UPDATE jobs SET ended=NULL");
      assert.deepEqual(await (await api.get()).json(), outcome);
    }
    if (reason === "veto")
      assert.ok(
        decision(s.q, build.id, host.context())!.restrictions.includes("veto"),
      );
    await api.close();
  }
});

test("an identical patch and tree at a different saved Git commit invalidate the displayed choice", async (t) => {
  const { s, host, open } = fixture(t);
  const repo = s.repo();
  const task = { ...build, base: repo.commit("base") };
  repo.git("config", "core.autocrlf", "false");
  mkdirSync(join(repo.cwd, "apps/api/test"), { recursive: true });
  writeFileSync(join(repo.cwd, task.paths[0]!), "synthetic change\n");
  repo.git("add", "-N", "--", task.paths[0]!);
  const diff = repo.git("diff", "--abbrev=7") + "\n";
  const saved = snapshots(task, false, repo.cwd);
  const commit = saved.save(diff);
  s.q.db
    .prepare("UPDATE jobs SET task=? WHERE id=?")
    .run(JSON.stringify(task), task.id);
  rememberBuild(s.q, task);
  recordExport(s.q, task, diff);
  host.inspect = async () => saved.inspect();
  const api = await open();
  const offer = await (await api.get()).json();
  assert.equal(offer.commit, commit);
  const other = repo.git(
    "commit-tree",
    offer.tree,
    "-p",
    task.base,
    "-m",
    "different commit",
  );
  repo.git("update-ref", saved.ref, other, commit);
  assert.equal(saved.inspect().patch, diff);
  const result = await (await api.post(offer.selection)).json();
  assert.equal(result.state, "recorded");
  const terminal = await (await api.get(result.url)).json();
  assert.equal(terminal.state, "superseded");
  assert.equal(terminal.commit, commit);
  assert.deepEqual(s.effects, []);
});

test("a changed task with the same requirements, scope and patch invalidates the preview", async (t) => {
  const { s, host } = fixture(t);
  const requests = reverifyRequests(s.q, host);
  const selector = "honest-onions/issues/637";
  const offer = await requests.preview(selector);
  const changed = { ...build, priority: build.priority + 1 };
  s.q.db.prepare("UPDATE jobs SET task=?").run(JSON.stringify(changed));
  rememberBuild(s.q, changed);
  recordExport(s.q, changed, patch);
  assert.throws(
    () => requests.submit(selector, offer.selection, randomUUID(), "cli"),
    /Selection changed/,
  );
  assert.deepEqual(s.effects, []);
});

test("restart resolves a recorded intent once and reconciles uncertain starts without dispatch", async (t) => {
  for (const interrupted of [false, true]) {
    const { s, host, open } = fixture(t);
    const requests = reverifyRequests(s.q, host);
    const selector = "honest-onions/issues/637";
    const offer = await requests.preview(selector);
    const key = randomUUID();
    const receipt = requests.submit(selector, offer.selection, key, "cli");
    // Simulate loss between SQLite commit and the next event-loop turn.
    if (interrupted) {
      s.q.db.exec(
        "UPDATE controls SET value=json_set(value,'$.state','running') WHERE name GLOB 'reverify-receipt:*'; UPDATE jobs SET status='verifying'",
      );
    }
    s.restart();
    const api = await open();
    const status = await (await api.get(receipt.url)).json();
    assert.equal(status.state, interrupted ? "reconciling" : "succeeded");
    assert.equal(s.effects.length, interrupted ? 0 : 1);
    assert.equal(
      (
        await (
          await api.post(offer.selection, key, { "x-source": "cli" })
        ).json()
      ).id,
      receipt.id,
    );
    await api.close();
  }
});

for (const outcome of ["clean", "uncertain"]) {
  test(
    `handoff during preflight reconciles before a late ${outcome} validation result`,
    fixtureWatchdog,
    async (t) => {
      const { s, host } = fixture(t);
      const selector = "honest-onions/issues/637";
      const started = Promise.withResolvers<void>();
      const finish = Promise.withResolvers<void>();
      t.after(() => finish.resolve());
      let validations = 0;
      host.validate = async () => {
        ++validations;
        started.resolve();
        await finish.promise;
        if (outcome === "uncertain")
          throw new UncertainVerification("private guest diagnostic");
      };
      const original = reverifyRequests(s.q, host);
      const offer = await original.preview(selector);
      const key = randomUUID();
      original.submit(selector, offer.selection, key, "dashboard");
      await whileStalled("Handoff preflight start", () => started.promise);
      const draining = original.drain();
      // A separate connection must see the committed fence even when the
      // stalled validator has produced no guest or other external effect.
      const nextQueue = new Queue(join(s.root, "queue.sqlite"));
      const replacement = reverifyRequests(nextQueue, {
        ...host,
        validate: async () => {
          ++validations;
        },
      });
      const fence = (q: Queue) =>
        q.db
          .prepare("SELECT value FROM controls WHERE name=?")
          .get("interrupted:" + build.id)?.value;
      try {
        assert.equal(nextQueue.db.isTransaction, false);
        assert.equal(replacement.lookup(key)?.state, "running");
        assert.equal(fence(nextQueue), offer.id);
        replacement.resume();
        const held = replacement.lookup(key);
        assert.equal(held?.state, "reconciling");
        assert.deepEqual(
          replacement.submit(selector, offer.selection, key, "dashboard"),
          held,
        );
        assert.deepEqual(
          replacement.submit(selector, offer.selection, randomUUID(), "cli"),
          held,
        );
        await assert.rejects(
          replacement.preview(selector),
          /Reconcile interrupted verification/,
        );
        await whileStalled("Replacement drain", () => replacement.drain());
        assert.equal(validations, 1);
        assert.deepEqual(s.effects, []);
        assert.equal(flow(nextQueue, build), undefined);
        finish.resolve();
        await draining;
        assert.deepEqual(replacement.lookup(key), held);
        assert.equal(fence(nextQueue), offer.id);
      } finally {
        finish.resolve();
        await draining;
        await replacement.drain();
        nextQueue.db.close();
      }
      s.restart();
      const restarted = reverifyRequests(s.q, host);
      restarted.resume();
      await restarted.drain();
      assert.equal(restarted.lookup(key)?.state, "reconciling");
      assert.equal(fence(s.q), offer.id);
      assert.equal(
        s.q.db
          .prepare("SELECT 1 FROM controls WHERE name=?")
          .get("reverify-retry:" + offer.subjectId),
        undefined,
      );
      assert.equal(validations, 1);
      assert.deepEqual(s.effects, []);
      assert.equal(flow(s.q, build), undefined);
      assert.deepEqual(
        s.q.status().map((j) => j.status),
        ["held"],
      );
    },
  );
}

for (const phase of [1, 2]) {
  test(`uncertain validation ${phase} fences the original assignment across restart`, async (t) => {
    const { s, host } = fixture(t);
    const selector = "honest-onions/issues/637";
    let validations = 0;
    host.validate = async () => {
      assert.equal(s.q.db.isTransaction, false);
      if (++validations === phase)
        throw new UncertainVerification("private guest diagnostic");
    };
    const requests = reverifyRequests(s.q, host);
    const offer = await requests.preview(selector);
    const key = randomUUID();
    requests.submit(selector, offer.selection, key, "dashboard");
    await requests.drain();
    const result = requests.lookup(key);
    assert.equal(result?.state, "reconciling");
    assert.match(result!.next, /guest cleanup/);
    assert.doesNotMatch(JSON.stringify(result), /private guest diagnostic/);
    assert.equal(validations, phase);
    assert.equal(s.effects.length, phase - 1);
    assert.equal(flow(s.q, build), undefined);
    const fence = () =>
      s.q.db
        .prepare("SELECT value FROM controls WHERE name=?")
        .get("interrupted:" + build.id)?.value;
    assert.equal(fence(), offer.id);
    assert.equal(
      s.q.db
        .prepare("SELECT 1 FROM controls WHERE name=?")
        .get("reverify-retry:" + offer.subjectId),
      undefined,
    );
    s.restart();
    const restarted = reverifyRequests(s.q, host);
    restarted.resume();
    assert.equal(fence(), offer.id);
    await assert.rejects(
      restarted.preview(selector),
      /Reconcile interrupted verification/,
    );
    assert.deepEqual(
      restarted.submit(selector, offer.selection, key, "dashboard"),
      result,
    );
    assert.deepEqual(
      restarted.submit(selector, offer.selection, randomUUID(), "cli"),
      result,
    );
    await restarted.drain();
    assert.equal(validations, phase);
    assert.equal(s.effects.length, phase - 1);
    assert.equal(flow(s.q, build), undefined);
  });
}

test("a definite post-verification validation failure retains its remedy without an uncertainty fence", async (t) => {
  const { s, host } = fixture(t);
  let validations = 0;
  host.validate = async () => {
    if (++validations === 2)
      throw new CheckFailed("Recheck current issue approval.");
  };
  const requests = reverifyRequests(s.q, host);
  const selector = "honest-onions/issues/637";
  const offer = await requests.preview(selector);
  requests.submit(selector, offer.selection, randomUUID(), "dashboard");
  await requests.drain();
  const result = requests.lookup(offer.id);
  assert.equal(result?.state, "failed");
  assert.equal(result?.next, "Recheck current issue approval.");
  assert.equal(s.effects.length, 1);
  assert.equal(flow(s.q, build), undefined);
  assert.equal(
    s.q.db
      .prepare("SELECT 1 FROM controls WHERE name=?")
      .get("interrupted:" + build.id),
    undefined,
  );
});

test("the receipt page follows successful verification through publication and review", async (t) => {
  const { s, open } = fixture(t);
  const api = await open();
  const offer = await (await api.get()).json();
  const first = await (await api.post(offer.selection)).json();
  await new Promise((resolve) => setImmediate(resolve));
  const receipt = await (await api.get(first.url)).json();
  assert.equal(receipt.state, "succeeded");
  assert.equal(receipt.progress.stage, "draft");
  assert.ok(!receipt.progress.pr);
  const location = new URL("/reverify#" + receipt.id, api.origin);
  const calls: string[] = [];
  let update = receipt;
  const { elements, timers } = await renderSavedCommit(
    location,
    async (path, options) => {
      calls.push(path);
      assert.equal(options.method ?? "GET", "GET");
      assert.equal(
        new Headers(options.headers).get("x-control"),
        api.headers["x-control"],
      );
      return Response.json(update);
    },
  );
  assert.equal(elements.button.hidden, true);
  assert.match(elements["#status"].textContent, /succeeded/);
  assert.match(elements["#progress"].textContent, /publication pending/);
  for (const status of ["queued", "running", "ready"]) {
    assert.equal(timers.length, 1);
    update = {
      ...receipt,
      progress: {
        stage: "review",
        pr: 42,
        reviews: [
          { role: "review", status: "ready" },
          { role: "security", status },
        ],
        next: "Review status updated",
      },
    };
    await timers.shift()!();
    assert.equal(elements["#pr"].hidden, false);
    assert.equal(
      elements["#pr"].href,
      "https://github.com/" + receipt.repository + "/pull/42",
    );
    assert.ok(
      elements["#progress"].textContent.includes("security · " + status),
    );
    assert.match(elements["#status"].textContent, /succeeded/);
  }
  assert.equal(timers.length, 0);
  assert.deepEqual(calls, Array(4).fill("/api/v1/requests/" + receipt.id));
  assert.equal(s.effects.length, 1);
});
