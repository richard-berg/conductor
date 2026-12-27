// Only the trusted publisher receives short-lived repository credentials.
// All reads and governance checks continue to use the operator's gh identity.
import { sign } from "node:crypto";
import { existsSync, readFileSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { autonomy, type Project } from "./registry.ts";
import { env, root } from "./host.ts";

export const operator = 23229242;
const folder = join(process.env.LOCALAPPDATA ?? "", "Conductor", "publisher");
const file = join(folder, "app.json");
type Installation = { appId: number; installationId: number; slug: string };
export function publisherApp(): Installation | undefined {
  if (!existsSync(file)) return;
  const a = JSON.parse(readFileSync(file, "utf8"));
  if (
    !Number.isSafeInteger(a.appId) ||
    a.appId <= 0 ||
    !Number.isSafeInteger(a.installationId) ||
    a.installationId <= 0 ||
    !/^[a-z0-9-]{1,64}$/.test(a.slug)
  )
    throw Error("Invalid publisher settings");
  return a;
}
export function author() {
  const app = publisherApp();
  return app ? app.slug + "[bot]" : "richard-berg";
}
export function publisherEnvironment(project: Project, issuesOnly = false) {
  const app = publisherApp();
  if (!app) throw Error("GitHub App required for automated writes");
  try {
    const key = join(folder, "private-key.pem");
    if (!lstatSync(key).isFile()) throw Error();
    const now = Math.floor(Date.now() / 1000);
    const encode = (value: object) =>
      Buffer.from(JSON.stringify(value)).toString("base64url");
    const data =
      encode({ alg: "RS256", typ: "JWT" }) +
      "." +
      encode({ iss: app.appId, iat: now - 60, exp: now + 450 });
    const jwt =
      data +
      "." +
      sign("RSA-SHA256", Buffer.from(data), readFileSync(key)).toString(
        "base64url",
      );
    const request = (path: string, body?: unknown) =>
      JSON.parse(
        execFileSync(process.execPath, [join(root, "src", "app-request.ts")], {
          env: env(),
          cwd: root,
          input: JSON.stringify({ path, jwt, body }),
          windowsHide: true,
          stdio: "pipe",
          encoding: "utf8",
          timeout: 20000,
        }),
      );
    const installation = request("app/installations/" + app.installationId);
    if (
      installation.account.login !== "richard-berg" ||
      installation.app_id !== app.appId ||
      installation.app_slug !== app.slug
    )
      throw Error();
    const token = request(
      "app/installations/" + app.installationId + "/access_tokens",
      {
        repositories: [project],
        permissions: issuesOnly
          ? { issues: "write" }
          : {
              contents: "write",
              pull_requests: "write",
              ...(autonomy(project) === "autonomous"
                ? { issues: "write" }
                : {}),
            },
      },
    );
    if (
      !token.token ||
      token.repositories?.length !== 1 ||
      token.repositories[0].full_name !== "richard-berg/" + project ||
      (issuesOnly
        ? token.permissions.issues !== "write" ||
          token.permissions.contents === "write" ||
          token.permissions.pull_requests === "write"
        : token.permissions.contents !== "write" ||
          token.permissions.pull_requests !== "write")
    )
      throw Error();
    return { ...env(), GH_TOKEN: String(token.token) };
  } catch {
    throw Error("Dedicated publisher unavailable. No credential fallback.");
  }
}
