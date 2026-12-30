// Only trusted host code loads this separately consented plan credential.
// Native Codex logins are never forwarded or repurposed as API tokens.
import { readFileSync, lstatSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  conductorHome,
  linuxCredentialDirectory,
  privateFile,
} from "./host-paths.ts";
import { savePrivate } from "./monitoring.ts";
import { lanes, type Lane } from "./policy.ts";
export const resource = "https://api.openai.com/v1";
export type Grant = {
  scope: string;
  owner: string;
  sub: string;
  client_id: string;
  access_token: string;
  refresh_token: string;
  earliest_refresh_at?: number;
};

// Check continuity with the independently validated enrollment. The provider
// verifies the access token. Never derive routing authority from token claims.
export function expiry(g: Grant, owner: string) {
  if (
    !/^[a-f0-9]{64}$/.test(owner) ||
    g.owner !== owner ||
    !g.sub ||
    !g.client_id ||
    g.client_id === "dynamic_agent_client" ||
    !g.scope.split(" ").includes("chatgpt.tokens.use.direct") ||
    !g.refresh_token ||
    typeof g.access_token !== "string" ||
    !/^[-\w]+\.[-\w]+\.[-\w]+$/.test(g.access_token)
  )
    throw Error("Invalid plan binding");
  const c = JSON.parse(
    Buffer.from(g.access_token.split(".")[1]!, "base64url").toString(),
  );
  if (
    c.iss !== "https://auth.openai.com" ||
    c.sub !== g.sub ||
    c.client_id !== g.client_id ||
    c.aud !== resource ||
    !c.scope?.split(" ").includes("chatgpt.tokens.use.direct") ||
    !Number.isSafeInteger(c.exp) ||
    c.exp * 1000 > Date.now() + 3660000
  )
    throw Error("Wrong plan identity or scope");
  return c.exp * 1000;
}
export function planPath(profile: Lane, create = false) {
  if (!lanes.includes(profile)) throw Error("Unknown account");
  const folder = join(conductorHome()!, "codex", profile);
  linuxCredentialDirectory(folder);
  if (!privateFile(join(folder, "auth.json"))) throw Error("Sign-in required");
  const vault = join(conductorHome()!, "plans");
  linuxCredentialDirectory(vault, create);
  return join(vault, profile + ".json");
}

export async function exclusive<T>(path: string, fn: () => Promise<T>) {
  const lock = path + ".lock";
  writeFileSync(lock, String(process.pid), { flag: "wx", mode: 0o600 });
  try {
    return await fn();
  } finally {
    unlinkSync(lock);
  }
}

export function session(profile: Lane, owner: string) {
  const path = planPath(profile);
  const load = () => {
    if (!privateFile(path) || lstatSync(path).size > 65536)
      throw Error("Plan enrollment required");
    return JSON.parse(readFileSync(path, "utf8")) as Grant;
  };
  const initial = load();
  expiry(initial, owner);
  return async () => {
    const g = load();
    if (g.sub !== initial.sub || g.client_id !== initial.client_id)
      throw Error("Plan changed");
    const end = expiry(g, owner);
    if (end > Date.now() + 60000) return g.access_token;
    if (g.earliest_refresh_at && g.earliest_refresh_at * 1000 > Date.now())
      throw Error("Plan renewal unavailable");
    return exclusive(path, async () => {
      if (JSON.stringify(load()) !== JSON.stringify(g))
        throw Error("Concurrent renewal");
      const response = await fetch(
        "https://auth.openai.com/api/accounts/oauth/token",
        {
          method: "POST",
          redirect: "error",
          signal: AbortSignal.timeout(15000),
          body: new URLSearchParams({
            grant_type: "refresh_token",
            client_id: g.client_id,
            refresh_token: g.refresh_token,
            resource,
          }),
        },
      );
      if (!response.ok) throw Error("Plan renewal failed");
      const next = (await response.json()) as Grant;
      const renewed = {
        ...g,
        scope: next.scope,
        access_token: next.access_token,
        refresh_token: next.refresh_token,
        earliest_refresh_at: next.earliest_refresh_at ?? 0,
      };
      if (
        expiry(renewed, owner) <= Date.now() + 60000 ||
        JSON.stringify(load()) !== JSON.stringify(g)
      )
        throw Error("Stale renewal");
      savePrivate(path, renewed);
      return renewed.access_token;
    });
  };
}

export function planRequest(raw: string, model: string, fast = false) {
  const body = JSON.parse(raw);
  delete body.client_metadata;
  const local = (t: { type: string }) =>
    ["function", "custom"].includes(t?.type);
  const validTools = (tools: unknown) =>
    Array.isArray(tools) &&
    tools.every(
      (t: { type: string; tools?: { type: string }[] }) =>
        local(t) ||
        (t?.type === "namespace" &&
          Array.isArray(t.tools) &&
          t.tools.every(local)),
    );
  if (
    body.model !== model ||
    body.store !== false ||
    body.stream !== true ||
    body.service_tier !== (fast ? "priority" : undefined) ||
    !Array.isArray(body.input) ||
    !body.input.every((i: { type: string; tools?: unknown }) =>
      i?.type === "additional_tools"
        ? validTools(i.tools)
        : [
            "message",
            "reasoning",
            "function_call",
            "function_call_output",
            "custom_tool_call",
            "custom_tool_call_output",
            "compaction",
          ].includes(i?.type),
    ) ||
    ("tools" in body && !validTools(body.tools)) ||
    Object.keys(body).some(
      (k) =>
        ![
          "model",
          "instructions",
          "input",
          "tools",
          "tool_choice",
          "parallel_tool_calls",
          "reasoning",
          "store",
          "stream",
          "include",
          "service_tier",
          "prompt_cache_key",
          "text",
        ].includes(k),
    )
  )
    throw Error("Unsupported provider request");
  return body;
}
export async function respond(
  raw: string,
  model: string,
  credential: () => Promise<string>,
  signal: AbortSignal,
  fast: boolean,
) {
  const body = planRequest(raw, model, fast);
  const token = await credential();
  const response = await fetch(resource + "/responses", {
    method: "POST",
    redirect: "error",
    signal,
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer " + token,
      "User-Agent": "Conductor",
    },
    body: JSON.stringify(body),
  });
  if (
    !response.ok ||
    !response.body ||
    !response.headers.get("content-type")?.startsWith("text/event-stream")
  )
    throw Error("Provider request failed");
  return response.body;
}
