// Interactive only. Never called by the scheduler, dashboard or metering.
import {
  createHash,
  createPublicKey,
  randomBytes,
  randomUUID,
  verify,
} from "node:crypto";
import { once } from "node:events";
import { lstatSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline/promises";
import { probe } from "./host.ts";
import { privateFile } from "./host-paths.ts";
import { emergencyGeneration, savePrivate } from "./monitoring.ts";
import {
  exclusive,
  expiry,
  planPath,
  resource,
  type Grant,
} from "./plan-bridge.ts";
import type { Lane } from "./policy.ts";
import { data, selectedRelease } from "./writer.ts";

const issuer = "https://auth.openai.com";
const initial = "dynamic_agent_client";
const random = () => randomBytes(32).toString("base64url");
export function callback(
  params: URLSearchParams,
  state: string,
  previous?: string,
) {
  const client = params.get("client_id") ?? previous;
  const code = params.get("code");
  if (
    params.get("state") !== state ||
    !code ||
    params.has("error") ||
    [...params.keys()].some((k) => params.getAll(k).length !== 1) ||
    (params.has("iss") && params.get("iss") !== issuer) ||
    !client ||
    client === initial ||
    (previous && previous !== client)
  )
    throw Error("Authorization denied");
  return { client_id: client, code };
}

type Key = JsonWebKey & { kid: string };
export function subject(
  token: string,
  keys: Key[],
  client: string,
  nonce: string,
  email: string,
) {
  const [head, payload, sig, ...extra] = token.split(".");
  if (!head || !payload || !sig || extra.length)
    throw Error("Missing identity");
  const decode = (v: string) =>
    JSON.parse(Buffer.from(v, "base64url").toString());
  const { kid, alg } = decode(head);
  const key = keys.find(
    (k) =>
      k.kid === kid &&
      k.kty === "RSA" &&
      (!k.use || k.use === "sig") &&
      (!k.alg || k.alg === alg),
  );
  if (
    !kid ||
    !key ||
    alg !== "RS256" ||
    !verify(
      "RSA-SHA256",
      Buffer.from(head + "." + payload),
      createPublicKey({ key, format: "jwk" }),
      Buffer.from(sig, "base64url"),
    )
  )
    throw Error("Signature mismatch");
  const c = decode(payload);
  if (
    c.iss !== issuer ||
    c.aud !== client ||
    c.nonce !== nonce ||
    !Number.isSafeInteger(c.exp) ||
    c.exp * 1000 <= Date.now() ||
    typeof c.sub !== "string" ||
    !c.sub ||
    c.email !== email ||
    !email ||
    c.email_verified !== true
  )
    throw Error("Wrong identity");
  return c.sub as string;
}

async function signIn(
  host: string,
  email: string,
  owner: string,
  previous?: Grant,
) {
  const state = random(),
    nonce = random(),
    verifier = random();
  const server = createServer();
  const ip = "127.0.0.1";
  server.listen(0, ip);
  await once(server, "listening");
  const address = ip + ":" + (server.address() as AddressInfo).port;
  const redirect_uri = "http://" + address + "/auth/callback";
  const params = new URLSearchParams({
    response_type: "code",
    state,
    nonce,
    redirect_uri,
    resource,
    client_id: previous?.client_id ?? initial,
    ...(!previous ? { agent_name_hint: "Conductor" } : {}),
    ext_agent_host_id: host,
    scope:
      "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct",
    code_challenge_method: "S256",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
  });
  const result = await new Promise<ReturnType<typeof callback>>(
    (resolve, reject) => {
      const timer = setTimeout(() => reject(Error("Timed out")), 300000);
      server.once("close", () => clearTimeout(timer));
      server.on("request", (req, res) => {
        res.setHeader("Cache-Control", "no-store");
        res.setHeader("Referrer-Policy", "no-referrer");
        if (
          req.method !== "GET" ||
          req.headers.host !== address ||
          !req.url?.startsWith("/auth/callback?")
        ) {
          res.writeHead(404).end();
          return;
        }
        const q = new URLSearchParams(req.url.slice(req.url.indexOf("?") + 1));
        res.end("Return to the Conductor terminal to check the result.");
        if (q.get("state") !== state) return;
        try {
          resolve(callback(q, state, previous?.client_id));
        } catch (e) {
          reject(e);
        }
      });
      console.log(
        "Continue with ChatGPT in your browser\n" +
          issuer +
          "/api/accounts/authorize?" +
          params,
      );
    },
  ).finally(() => {
    server.close();
    server.closeAllConnections();
  });
  const options = {
    redirect: "error" as const,
    signal: AbortSignal.timeout(20000),
  };
  const response = await fetch(issuer + "/api/accounts/oauth/token", {
    ...options,
    method: "POST",
    body: new URLSearchParams({
      ...result,
      grant_type: "authorization_code",
      code_verifier: verifier,
      redirect_uri,
      resource,
    }),
  });
  if (!response.ok) throw Error();
  const tokens = (await response.json()) as Grant & {
    id_token: string;
    token_type: string;
  };
  const jwks = await fetch(issuer + "/.well-known/jwks.json", options);
  if (!jwks.ok || tokens.token_type !== "Bearer") throw Error();
  const { keys } = (await jwks.json()) as { keys: Key[] };
  const sub = subject(tokens.id_token, keys, result.client_id, nonce, email);
  const grant = {
    owner,
    sub,
    client_id: result.client_id,
    access_token: tokens.access_token,
    refresh_token: tokens.refresh_token,
    scope: tokens.scope,
    earliest_refresh_at: tokens.earliest_refresh_at ?? 0,
  };
  if (
    (previous && previous.sub !== sub) ||
    expiry(grant, owner) <= Date.now() + 60000
  )
    throw Error();
  return grant;
}

async function enroll(profile: Lane) {
  const release = selectedRelease(),
    generation = emergencyGeneration();
  function paused() {
    const stat = (name: string) =>
      lstatSync(join(data, name), { throwIfNoEntry: false });
    if (
      !release ||
      generation === "unavailable" ||
      selectedRelease() !== release ||
      generation !== emergencyGeneration() ||
      !stat("STOP")?.isFile() ||
      ["monitoring.json", "delivery", "board-builds"].some(stat) ||
      !process.stdin.isTTY ||
      !process.stdout.isTTY
    )
      throw Error();
  }
  paused();
  const path = planPath(profile, true);
  const identity = join(dirname(path), "host");
  if (!privateFile(identity))
    writeFileSync(identity, "urn:uuid:" + randomUUID(), {
      flag: "wx",
      mode: 0o600,
    });
  const host = readFileSync(identity, "utf8");
  if (!/^urn:uuid:[a-f0-9-]{36}$/.test(host)) throw Error();
  await exclusive(path, async () => {
    let email = "",
      workspace = "";
    const { owner } = await probe(profile, (e, w) => {
      email = e;
      workspace = w;
    });
    const previous = privateFile(path)
      ? (JSON.parse(readFileSync(path, "utf8")) as Grant)
      : undefined;
    if (previous) expiry(previous, owner);
    if (/[\x00-\x1f\x7f-\x9f]/.test(email + workspace)) throw Error();
    console.log(
      "Choose this account and workspace for " + profile,
      JSON.stringify({ email, workspace }),
    );
    const grant = await signIn(host, email, owner, previous);
    const ui = createInterface({
      input: process.stdin,
      output: process.stdout,
    });
    try {
      if (
        (await ui.question(
          "Confirm you selected the displayed workspace by typing " +
            profile +
            " > ",
        )) !== profile
      )
        throw Error();
    } finally {
      ui.close();
    }
    if ((await probe(profile)).owner !== owner) throw Error();
    paused();
    savePrivate(path, grant);
    console.log("Plan consent saved. No routes changed.");
  });
}
if (import.meta.main) {
  try {
    await enroll(process.argv[2] as Lane);
  } catch {
    console.error(
      "Plan enrollment failed. Check pause, account, permissions and provider consent.",
    );
    process.exitCode = 1;
  }
}
