import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { once } from "node:events";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
  rmSync,
} from "node:fs";
import { request } from "node:https";
import { createServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { browserConfig, statusPath } from "../src/browser.ts";
import { dashboard } from "../src/dashboard.ts";
import { Queue } from "../src/state.ts";

test("private browser enrollment separates the operator, observer and anonymous clients", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "browser-"));
  const original = process.env.HOME!;
  t.after(() => {
    process.env.HOME = original;
    rmSync(home, { recursive: true, force: true });
  });
  process.env.HOME = home;
  assert.equal(browserConfig(), undefined);
  const cwd = join(home, ".local/share/Conductor/browser");
  mkdirSync(cwd, { recursive: true, mode: 0o700 });
  assert.throws(browserConfig);
  const shell = (...args: string[]) =>
    execFileSync("openssl", args, { cwd, stdio: "pipe" });
  const read = (name: string) => readFileSync(join(cwd, name));
  const put = (name: string, content: string) =>
    writeFileSync(join(cwd, name), content, { mode: 0o600 });
  const name = "conductor.example.test";
  const key = [
    "-newkey",
    "ec",
    "-pkeyopt",
    "ec_paramgen_curve:prime256v1",
    "-nodes",
  ];
  shell(
    "req",
    "-x509",
    ...key,
    "-keyout",
    "ca.key",
    "-out",
    "clients.pem",
    "-days",
    "1",
    "-subj",
    "/CN=Trial",
    "-addext",
    "basicConstraints=critical,CA:TRUE",
  );
  chmodSync(join(cwd, "clients.pem"), 0o600);
  for (const role of ["server", "operator", "observer", "unknown"]) {
    shell(
      "req",
      "-new",
      ...key,
      "-keyout",
      role + ".key",
      "-out",
      "csr",
      "-subj",
      "/CN=" + role,
    );
    put(
      "extensions",
      "basicConstraints=critical,CA:FALSE\n" +
        (role === "server"
          ? "extendedKeyUsage=serverAuth\nsubjectAltName=DNS:" + name
          : "extendedKeyUsage=clientAuth") +
        "\n",
    );
    shell(
      "x509",
      "-req",
      "-in",
      "csr",
      "-CA",
      "clients.pem",
      "-CAkey",
      "ca.key",
      "-CAcreateserial",
      "-days",
      "1",
      "-out",
      role + ".pem",
      "-extfile",
      "extensions",
    );
    chmodSync(join(cwd, role + ".pem"), 0o600);
  }
  const pin = (role: string) =>
    new X509Certificate(read(role + ".pem")).fingerprint256
      .replaceAll(":", "")
      .toLowerCase();
  const probe = createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const port = (probe.address() as AddressInfo).port;
  probe.close();
  await once(probe, "close");
  const access = {
    bind: "127.0.0.1",
    port,
    host: name,
    operator: pin("operator"),
    observer: pin("observer"),
  };
  for (const invalid of [
    { bind: "0.0.0.0" },
    { host: "unrelated.example.test" },
    { port: 43127 },
    { operator: access.observer },
    { operator: "bad" },
    { forwarded: true },
  ]) {
    put("access.json", JSON.stringify({ ...access, ...invalid }));
    assert.throws(browserConfig);
  }
  put("access.json", JSON.stringify(access));
  chmodSync(join(cwd, "server.key"), 0o644);
  assert.throws(browserConfig);
  chmodSync(join(cwd, "server.key"), 0o600);
  const config = browserConfig()!;
  const q = new Queue(":memory:");
  let selected: string | undefined = "test";
  assert.throws(
    () =>
      dashboard(q, 0, () => selected, undefined, {
        ...config,
        bind: "10.0.0.5",
      }),
    /isolated supervisor/,
  );
  const local = dashboard(q, 0, () => selected, undefined, config);
  t.after(() => {
    if (local.listening) local.close();
    q.db.close();
  });
  await once(local, "listening");
  function get(
    role: string,
    path = "/",
    headers: Record<string, string> = {},
    method = "GET",
  ) {
    return new Promise<{
      status: number;
      body: string;
      csp?: string | undefined;
    }>((resolve, reject) => {
      const r = request(
        {
          host: "127.0.0.1",
          servername: name,
          port,
          ca: config.ca,
          agent: false,
          path,
          method,
          ...(role
            ? { cert: read(role + ".pem"), key: read(role + ".key") }
            : {}),
          headers: { Host: config.address, ...headers },
        },
        (res) => {
          let body = "";
          res.on("data", (b) => (body += b));
          res.on("end", () =>
            resolve({
              status: res.statusCode!,
              body,
              csp: String(res.headers["content-security-policy"]),
            }),
          );
        },
      );
      r.on("error", reject);
      r.end();
    });
  }
  const ui = await get("operator");
  assert.equal(ui.status, 200);
  assert.match(ui.body, /nonce="[a-f0-9]{48}"/);
  assert.equal(
    (await get("operator", "/inbox", { Origin: "https://" + config.address }))
      .status,
    200,
  );
  await assert.rejects(get(""));
  for (const role of ["unknown", "observer"]) {
    for (const path of [
      "/",
      "/state",
      "/inbox",
      statusPath + "?more=1",
      "/api/v1/protected/",
    ])
      assert.equal((await get(role, path)).status, 403);
    assert.equal((await get(role, statusPath, {}, "POST")).status, 403);
  }
  assert.equal((await get("unknown", statusPath)).status, 403);
  for (const headers of [
    { Host: "evil.local" },
    { Origin: "http://" + config.address },
    { "Sec-Fetch-Site": "cross-site" },
  ]) {
    assert.equal((await get("operator", "/", headers)).status, 403);
  }
  assert.equal(
    (
      await get(
        "operator",
        "/pause/tactus",
        { Origin: "https://" + config.address },
        "POST",
      )
    ).status,
    403,
  );
  assert.equal(q.paused("tactus"), false);
  const observer = await get("observer", statusPath);
  assert.equal(observer.status, 200);
  assert.doesNotMatch(observer.csp!, /nonce/i);
  const result = JSON.parse(observer.body);
  assert.deepEqual(result, {
    protocol: 1,
    version: "test",
    commit: null,
    paused: result.paused,
    jobs: { queued: 0, running: 0, verifying: 0, held: 0 },
  });
  assert.equal(typeof result.paused, "boolean");
  selected = undefined;
  assert.equal((await get("observer", statusPath)).status, 503);
  local.close();
  await once(local, "close");
  await assert.rejects(get("operator"));
});
