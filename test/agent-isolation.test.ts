import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { sandbox } from "../src/agent-turn.ts";
import { codexArgs } from "../src/host.ts";
import { callback, subject } from "../src/plan-enrollment.ts";
import {
  expiry,
  exclusive,
  planRequest,
  resource,
  respond,
  session,
} from "../src/plan-bridge.ts";

test("only the host sees the worker pin, tool command and output location", () => {
  const id = "1".repeat(64);
  const args = codexArgs("build", "/private/answer", id, Date.now());
  const { tool, args: box } = sandbox(args, "/tmp/fixture");
  assert.equal(tool?.[1], id);
  const cli = box.slice(box.indexOf("--") + 1);
  assert(!cli.join(" ").includes(id));
  assert(!cli.join(" ").includes("/private"));
  assert(!cli.join(" ").includes("linux-tool"));
  assert(
    cli.join(" ").includes('command="/bin/node",args=["/guest.ts","tool"]'),
  );
  for (const flag of [
    "--unshare-all",
    "--clearenv",
    "--disable-userns",
    "--die-with-parent",
    "--new-session",
    "--remount-ro",
    "/tool",
    "/provider",
  ])
    assert(box.includes(flag));
  assert(!box.includes("--bind"));
  assert(!box.includes("--share-net"));
  assert(!JSON.stringify(box).includes("auth.json"));
  const audit = sandbox(
    codexArgs("audit", "/answer", undefined, Date.now()),
    "/tmp/fixture",
  );
  assert(!audit.args.includes("/tool"));
  const bad = args.map((a) => a.replace("linux-tool.ts", "main.ts"));
  assert.throws(() => sandbox(bad, "/tmp/fixture"));
});

const body = {
  model: "test",
  store: false,
  stream: true,
  input: [{ type: "message" }],
};
test("only the fixed streaming provider contract and local tool forms pass", () => {
  const call = (extra: object) =>
    planRequest(JSON.stringify({ ...body, ...extra }), "test");
  assert.deepEqual(call({ client_metadata: { private: "drop" } }), body);
  const local = [{ type: "namespace", tools: [{ type: "custom" }] }];
  call({ input: [{ type: "additional_tools", tools: local }] });
  const remote = [{ type: "mcp" }];
  for (const extra of [
    { store: true },
    { stream: false },
    { model: "other" },
    { service_tier: "priority" },
    { background: true },
    { headers: {} },
    { previous_response_id: "x" },
    { tools: remote },
    { tools: [{ type: "namespace", tools: remote }] },
    { input: [{ type: "additional_tools", tools: remote }] },
    { input: [{ type: "web_search_call" }] },
  ])
    assert.throws(() => call(extra));
  planRequest(
    JSON.stringify({ ...body, service_tier: "priority" }),
    "test",
    true,
  );
  assert.throws(() => planRequest(JSON.stringify(body), "test", true));
});

test("only the trusted relay authenticates and provider errors stay private", async (t) => {
  const run = () =>
    respond(
      JSON.stringify(body),
      "test",
      async () => "fixture",
      new AbortController().signal,
      false,
    );
  const fetch = t.mock.method(
    globalThis,
    "fetch",
    async (url: string, options: RequestInit) => {
      assert.equal(url, resource + "/responses");
      assert.equal(options.redirect, "error");
      assert.equal(
        new Headers(options.headers).get("Authorization"),
        "Bearer fixture",
      );
      assert.deepEqual(JSON.parse(String(options.body)), body);
      return new Response("fixture", { status: 403 });
    },
  );
  await assert.rejects(run(), /^Error: Provider request failed$/);
  fetch.mock.mockImplementation(
    async () =>
      new Response("event: test\n\n", {
        headers: { "content-type": "text/event-stream" },
      }),
  );
  assert.equal(await new Response(await run()).text(), "event: test\n\n");
});

const issuer = "https://auth.openai.com",
  client = "issued",
  sub = "subject",
  scope = "chatgpt.tokens.use.direct",
  owner = "a".repeat(64);
const encode = (obj: object) =>
  Buffer.from(JSON.stringify(obj)).toString("base64url");
const now = Math.floor(Date.now() / 1000);
function grant(exp: number) {
  const claims = {
    iss: issuer,
    client_id: client,
    sub,
    scope,
    aud: resource,
    exp,
  };
  return {
    scope,
    owner,
    sub,
    client_id: client,
    refresh_token: "fixture",
    access_token: "fixture." + encode(claims) + ".fixture",
  };
}
test("consent requires the original callback, account, issuer, nonce and signature", () => {
  const params = new URLSearchParams({
    client_id: client,
    code: "code",
    state: "state",
  });
  assert.equal(callback(params, "state").client_id, client);
  assert.throws(() => callback(params, "other"));
  assert.throws(() => callback(params, "state", "other"));
  params.append("code", "duplicate");
  assert.throws(() => callback(params, "state"));
  const { publicKey, privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
  });
  const keys = [{ ...publicKey.export({ format: "jwk" }), kid: "test" }];
  const signed = (extra: object) => {
    const data =
      encode({ kid: "test", alg: "RS256" }) +
      "." +
      encode({
        iss: issuer,
        sub,
        nonce: "nonce",
        aud: client,
        exp: now + 3600,
        email: "e",
        email_verified: true,
        ...extra,
      });
    return (
      data +
      "." +
      sign("RSA-SHA256", Buffer.from(data), privateKey).toString("base64url")
    );
  };
  const read = (jwt: string) => subject(jwt, keys, client, "nonce", "e");
  assert.equal(read(signed({})), sub);
  for (const change of [
    { iss: "other" },
    { email: "other" },
    { aud: "wrong" },
    { nonce: "other" },
    { exp: now - 1 },
    { email_verified: false },
  ])
    assert.throws(() => read(signed(change)));
  assert.throws(() => read(signed({}) + "x"));
  const g = grant(now + 300);
  assert.equal(expiry(g, owner), (now + 300) * 1000);
  for (const change of [
    { owner: "" },
    { access_token: "sk-fake" },
    { sub: "other" },
    { scope: "openid" },
    { client_id: "other" },
  ])
    assert.throws(() => expiry({ ...g, ...change }, owner));
});

test("native login alone cannot run a turn, rotating grants are private and serialized", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "consent-"));
  const old = process.env.HOME;
  process.env.HOME = home;
  t.after(() => {
    if (old) process.env.HOME = old;
    else delete process.env.HOME;
    rmSync(home, { recursive: true, force: true });
  });
  const folder = join(home, ".local/share/Conductor");
  const profile = "premium-1";
  const native = join(folder, "codex", profile);
  mkdirSync(native, { mode: 0o700, recursive: true });
  writeFileSync(join(native, "auth.json"), "native", { mode: 0o600 });
  assert.throws(() => session(profile, owner));
  const dir = join(folder, "plans");
  mkdirSync(dir, { mode: 0o700 });
  const path = join(dir, profile + ".json");
  writeFileSync(path, JSON.stringify(grant(now - 1)), { mode: 0o600 });
  const get = session(profile, owner);
  await exclusive(path, async () => {
    await assert.rejects(get());
  });
  const next = { ...grant(now + 1800), refresh_token: "replacement" };
  const mock = t.mock.method(
    globalThis,
    "fetch",
    async (url: string, options: RequestInit) => {
      assert.equal(url, issuer + "/api/accounts/oauth/token");
      assert.equal(options.redirect, "error");
      assert.equal(
        (options.body as URLSearchParams).get("refresh_token"),
        "fixture",
      );
      return Response.json(next);
    },
  );
  assert.equal(await get(), next.access_token);
  assert.equal(await get(), next.access_token);
  assert.equal(mock.mock.callCount(), 1);
  assert.equal(
    JSON.parse(readFileSync(path, "utf8")).refresh_token,
    "replacement",
  );
  assert.equal(readFileSync(join(native, "auth.json"), "utf8"), "native");
});
