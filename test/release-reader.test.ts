import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  mintReader,
  releaseReader,
  signedReader,
} from "../src/release-reader.ts";

const app = { appId: 6359373, slug: "devcontainer-agent", installationId: 123 };
const repo = { id: 1511736007, full_name: "richard-berg/conductor" };
const installation = {
  id: 123,
  app_id: app.appId,
  app_slug: app.slug,
  suspended_at: null,
  account: { login: "richard-berg", id: 23229242 },
};
const permissions = { contents: "read", actions: "read" };
test("release issuer validates the App before requesting a single-repository read scope", () => {
  const expires = Date.now() + 3500000;
  const result = {
    token: "mock",
    expires_at: new Date(expires).toISOString(),
    repositories: [repo],
    permissions: { ...permissions, metadata: "read" },
  };
  const calls: string[] = [];
  assert.deepEqual(
    mintReader(123, (path, body) => {
      calls.push(path);
      if (!body) return installation;
      assert.deepEqual(body, { repository_ids: [repo.id], permissions });
      return result;
    }),
    { token: "mock", expires },
  );
  assert.deepEqual(calls, [
    "app/installations/123",
    "app/installations/123/access_tokens",
  ]);
  for (const change of [
    { id: 22 },
    { app_id: 11 },
    { app_slug: "other" },
    { suspended_at: "now" },
    { account: { ...installation.account, id: 3 } },
    { account: { ...installation.account, login: "other" } },
  ]) {
    assert.throws(
      () =>
        mintReader(123, (_path, body) => {
          assert.equal(body, undefined);
          return { ...installation, ...change };
        }),
      /Unexpected publisher installation/,
    );
  }
  for (const change of [
    { repositories: [] },
    { repositories: [repo, repo] },
    { repositories: [{ ...repo, id: 5 }] },
    { repositories: [{ ...repo, full_name: "other/conductor" }] },
    { permissions: { actions: "read" } },
    { permissions: { contents: "read" } },
    { permissions: { ...permissions, contents: "write" } },
    { permissions: { ...permissions, metadata: "write" } },
    { permissions: { ...permissions, issues: "read" } },
    { permissions: { ...permissions, pull_requests: "write" } },
    { token: "" },
    { token: "has\nbreak" },
    { expires_at: "never" },
    { expires_at: new Date(0).toISOString() },
    { expires_at: new Date(Date.now() + 7200000).toISOString() },
  ])
    assert.throws(() =>
      mintReader(123, (_path, body) =>
        body ? { ...result, ...change } : installation,
      ),
    );
});

test("a trial needs an independently pinned key and a fresh signed grant, never ambient credentials", (t) => {
  const home = mkdtempSync(join(tmpdir(), "reader-"));
  const old = process.env;
  process.env = {
    ...old,
    HOME: home,
    GH_TOKEN: "ambient",
    GITHUB_TOKEN: "ambient",
  };
  t.after(() => {
    process.env = old;
    rmSync(home, { recursive: true, force: true });
  });
  const base = join(home, ".local", "share", "Conductor");
  const dir = join(base, "release-reader");
  const publisher = join(base, "publisher");
  const settings = join(publisher, "app.json");
  const file = join(dir, "grant.json");
  const key = join(dir, "public-key.pem");
  const write = (f: string, content: string) =>
    writeFileSync(f, content, { mode: 0o600 });
  const deny = () =>
    assert.throws(
      () => releaseReader(),
      /^Error: Conductor release reader unavailable\./,
    );
  deny();
  mkdirSync(publisher, { recursive: true, mode: 0o700 });
  write(settings, JSON.stringify(app));
  deny();
  mkdirSync(dir, { mode: 0o700 });
  const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const privateKey = Buffer.from(
    pair.privateKey.export({ format: "pem", type: "pkcs8" }),
  );
  const publicKey = pair.publicKey
    .export({ format: "pem", type: "spki" })
    .toString();
  write(key, publicKey);
  deny();
  const grant = { token: "private-value", expires: Date.now() + 3000000 };
  const good = signedReader(123, grant, privateKey);
  for (const data of [
    "private-value",
    JSON.stringify(grant),
    good.replace("private-value", "replaced"),
    good.replace(String(grant.expires), String(grant.expires + 1000)),
    signedReader(444, grant, privateKey),
    signedReader(123, { ...grant, expires: Date.now() - 1 }, privateKey),
    signedReader(123, { ...grant, expires: Date.now() + 7200000 }, privateKey),
  ]) {
    write(file, data);
    deny();
  }
  write(file, good);
  assert.equal(typeof releaseReader(), "function");
  for (const change of [
    { appId: 77 },
    { slug: "other" },
    { installationId: 222 },
  ]) {
    write(settings, JSON.stringify({ ...app, ...change }));
    deny();
  }
  write(settings, JSON.stringify(app));
  write(
    key,
    generateKeyPairSync("rsa", { modulusLength: 2048 })
      .publicKey.export({ format: "pem", type: "spki" })
      .toString(),
  );
  deny();
  write(key, publicKey);
  chmodSync(dir, 0o755);
  deny();
  chmodSync(dir, 0o700);
  chmodSync(file, 0o644);
  deny();
  chmodSync(file, 0o600);
  assert.equal(typeof releaseReader(), "function");
  linkSync(file, join(dir, "duplicate"));
  deny();
});

test("the release transport permits only the three GitHub GETs and refuses redirects", () => {
  const prefix = "repos/" + repo.full_name + "/";
  const paths = [
    "commits/main",
    "actions/workflows/469590479/runs?event=push&head_sha=" +
      "a".repeat(40) +
      "&per_page=100",
    "actions/runs/12/attempts/1/jobs?per_page=100",
  ];
  const send = (payload: object) =>
    spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        'globalThis.fetch=async (url,options)=>({ok:true,text:async()=>JSON.stringify([url,options.method,options.redirect,options.headers.Authorization])}); await import("./src/app-request.ts");',
      ],
      {
        encoding: "utf8",
        input: JSON.stringify({ reader: "mock", ...payload }),
      },
    );
  for (const path of paths) {
    const r = send({ path: prefix + path });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout), [
      "https://api.github.com/" + prefix + path,
      "GET",
      "error",
      "Bearer mock",
    ]);
  }
  for (const payload of [
    { path: "user" },
    { path: prefix + "pulls" },
    { path: "repos/another/conductor/commits/main" },
    { path: prefix + "commits/main", body: {} },
    { path: prefix + "commits/main", jwt: "app" },
    { path: "app/installations/123/access_tokens" },
  ]) {
    const r = send(payload);
    assert.notEqual(r.status, 0);
    assert.equal(r.stdout, "");
    assert.doesNotMatch(r.stderr, /mock/);
  }
});
