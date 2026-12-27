import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { dashboard } from "../src/dashboard.ts";
import { chooseProjectControl } from "../src/project-client.ts";
import { scenario } from "./scenario.ts";

test("project controls bind the preview, share one outcome and never replay an old resume", async (t) => {
  const s = scenario(t);
  const version = "20261226-210000-12345678";
  let selected: string | undefined = version;
  async function open() {
    const server = dashboard(s.q, 0, () => selected);
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const origin = "http://127.0.0.1:" + address.port;
    const nonce = (await (await fetch(origin + "/projects")).text()).match(
      /nonce="(\w+)"/,
    )![1]!;
    return {
      send: ((url: string, init: RequestInit) =>
        fetch(origin + new URL(url).pathname, {
          ...init,
          headers: { ...init.headers, origin },
        })) as typeof fetch,
      close: async () => {
        server.close();
        await once(server, "close");
      },
      preview: async () =>
        await (await fetch(origin + "/project-control/tactus")).json(),
      read: async (id: string) => await fetch(origin + "/receipts/" + id),
      post: (action: string, id: string, project = "tactus") =>
        fetch(origin + "/" + action + "/" + project, {
          method: "POST",
          headers: { origin, "x-control": nonce, "x-request": id },
        }),
    };
  }
  let api = await open();
  try {
    const first = await api.preview();
    assert.equal(first.action, "pause");
    assert.equal((await api.post("resume", first.id)).status, 409);
    assert.equal((await api.post("pause", first.id, "conductor")).status, 409);
    assert.equal((await api.post("pause", "")).status, 403);
    selected = undefined;
    assert.equal((await api.post("pause", first.id)).status, 409);
    selected = "20261226-211100-12345678";
    assert.equal((await api.post("pause", first.id)).status, 409);
    selected = version;
    assert.equal(
      await chooseProjectControl("tactus", async () => false, api.send),
      "No request sent.",
    );
    assert.equal(s.q.paused("tactus"), false);
    const busy = new DatabaseSync(join(s.root, "queue.sqlite"));
    try {
      busy.exec("BEGIN IMMEDIATE");
      assert.equal((await api.post("pause", first.id)).status, 503);
      assert.equal((await api.read(first.id)).status, 404);
      assert.equal(s.q.db.prepare("PRAGMA busy_timeout").get()?.timeout, 5000);
    } finally {
      busy.close();
    }
    const [a, b] = await Promise.all([
      api.post("pause", first.id),
      api.post("pause", first.id),
    ]);
    assert.equal(a.status, 200);
    assert.deepEqual(await a.json(), await b.json());
    assert.equal(s.q.paused("tactus"), true);
    const next = await api.preview();
    assert.equal(next.action, "resume");
    const accepted = await chooseProjectControl(
      "tactus",
      async (prompt) => {
        assert.match(prompt, /Lift only/);
        assert.equal((await api.post("resume", next.id)).status, 200);
        return true;
      },
      api.send,
    );
    assert.ok(accepted.endsWith("/receipts/" + next.id));
    const again = await api.preview();
    assert.notEqual(first.id, again.id);
    await assert.rejects(
      chooseProjectControl(
        "tactus",
        async () => true,
        async (url, init) => {
          const response = await api.send(url, init);
          if (init?.method === "POST")
            throw Error("connection lost after commit");
          return response;
        },
      ),
      new RegExp("Outcome unknown.*" + again.id),
    );
    assert.equal((await api.read(again.id)).status, 200);
    await api.close();
    s.restart();
    api = await open();
    const old = await (await api.post("resume", next.id)).json();
    assert.equal(old.id, next.id);
    assert.equal(old.release, version);
    assert.deepEqual(await (await api.read(next.id)).json(), old);
    assert.equal((await api.read("0".repeat(64))).status, 404);
    assert.equal(s.q.paused("tactus"), true);
    assert.equal(
      s.q.db.prepare("SELECT count(*) n FROM events WHERE job='tactus'").get()
        ?.n,
      3,
    );
    assert.equal(s.q.db.prepare("SELECT count(*) n FROM jobs").get()?.n, 0);
  } finally {
    await api.close();
  }
});
