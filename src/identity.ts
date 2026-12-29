// Only the trusted publisher receives short-lived repository credentials.
// Release reads use a separate scope. Other reads retain their existing identity.
import { sign } from "node:crypto";
import { readFileSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { autonomy, spec, type Project } from "./registry.ts";
import { identities, accountFor, owner } from "./repository-identity.ts";
import { configuredRoute } from "./native-queue.ts";
import { env, root } from "./host.ts";
import {
  conductorHome,
  linuxCredentialDirectory,
  privateFile,
} from "./host-paths.ts";

export const operator = 23229242;
function publisherFolder() {
  const base = conductorHome();
  return base && join(base, "publisher");
}
type Installation = {
  appId: number;
  installationId: number;
  slug: string;
  // Only explicitly pinned organization installations may be used.
  organizations?: Record<string, unknown>;
};
function positive(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}
export function checkedApp(a: Installation) {
  const orgs = a.organizations;
  if (
    !positive(a.appId) ||
    !positive(a.installationId) ||
    typeof a.slug !== "string" ||
    !/^[a-z0-9-]{1,64}$/.test(a.slug) ||
    (orgs !== undefined &&
      (!orgs ||
        typeof orgs !== "object" ||
        Array.isArray(orgs) ||
        Object.keys(orgs).some(
          (name) => !["honest-onions", "tactus-project"].includes(name),
        )))
  )
    throw Error("Invalid publisher settings");
  return a;
}
export function publisherApp(): Installation | undefined {
  const folder = publisherFolder();
  if (!folder) return;
  const file = join(folder, "app.json");
  try {
    if (!lstatSync(file, { throwIfNoEntry: false })) return;
    linuxCredentialDirectory(folder);
    if (!privateFile(file)) return;
    const { appId, installationId, slug, organizations } = checkedApp(
      JSON.parse(readFileSync(file, "utf8")),
    );
    // Only pins may enter a receipt. Never propagate extra configuration
    // fields or JSON parser diagnostics from an operator's private file.
    const pins =
      organizations &&
      Object.fromEntries(
        Object.entries(organizations).map(([name, id]) => [
          name,
          positive(id) ? id : null,
        ]),
      );
    return {
      appId,
      installationId,
      slug,
      ...(pins && { organizations: pins }),
    };
  } catch {
    throw Error("Invalid publisher settings");
  }
}
export function author(app = publisherApp()) {
  return app ? app.slug + "[bot]" : "richard-berg";
}
export function publisherEnvironment(project: Project, issuesOnly = false) {
  const app = publisherApp();
  if (!app) throw Error("GitHub App required for automated writes");
  try {
    const key = join(publisherFolder()!, "private-key.pem");
    if (!privateFile(key)) throw Error();
    const request = appRequest(app.appId, readFileSync(key));
    return {
      ...env(),
      GH_TOKEN: scopedToken(project, app, issuesOnly, request),
    };
  } catch {
    throw Error("Dedicated publisher unavailable. No credential fallback.");
  }
}

export function appRequest(appId: number, key: Buffer) {
  const now = Math.floor(Date.now() / 1000);
  const encode = (value: object) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  const data =
    encode({ alg: "RS256", typ: "JWT" }) +
    "." +
    encode({ iss: appId, iat: now - 60, exp: now + 450 });
  const jwt =
    data +
    "." +
    sign("RSA-SHA256", Buffer.from(data), key).toString("base64url");
  return (path: string, body?: unknown): AppResponse =>
    githubRequest({ path, jwt, body });
}

// The child sees only a single request. Keep authorization out of argv,
// ambient gh configuration, error messages and descendant environments.
export function githubRequest<T>(
  request:
    | { path: string; jwt: string; body?: unknown }
    | { path: string; reader: string },
): T {
  try {
    return JSON.parse(
      execFileSync(process.execPath, [join(root, "src", "app-request.ts")], {
        env: env(),
        cwd: root,
        input: JSON.stringify(request),
        stdio: "pipe",
        encoding: "utf8",
        timeout: 20000,
        maxBuffer: 16000000,
      }),
    );
  } catch {
    throw Error("GitHub App request failed");
  }
}

export type AppResponse = {
  expires_at?: string;
  id?: number;
  account?: { login: string; id: number };
  app_id?: number;
  app_slug?: string;
  suspended_at?: string | null;
  repositories?: { id: number; full_name: string }[];
  permissions?: Record<string, string>;
  token?: string;
};
// Validate local pins before a delivery reserves a GitHub write. A conflict
// between organization IDs must not disable the personal installation.
export function publisherPin(project: Project, app: Installation) {
  checkedApp(app);
  const { repository } = spec(project);
  const account = accountFor(project, repository);
  const repoId = identities[project]?.[0];
  if (!account || !positive(repoId)) throw Error("Unpinned repository");
  const id =
    account.login === owner
      ? app.installationId
      : app.organizations?.[account.login];
  if (!positive(id)) throw Error("Missing publisher installation");
  if (
    account.login !== owner &&
    (id === app.installationId ||
      Object.entries(app.organizations ?? {}).some(
        ([name, other]) => name !== account.login && other === id,
      ))
  )
    throw Error("Duplicate publisher installation");
  return { id, account, repository, repoId };
}

export function scopedToken(
  project: Project,
  app: Installation,
  issuesOnly: boolean,
  request: (path: string, body?: unknown) => AppResponse,
) {
  const { path, repository, repoId } = verifiedInstallation(
    project,
    app,
    request,
  );
  const permissions: Record<string, string> = issuesOnly
    ? { issues: "write" }
    : {
        contents: "write",
        pull_requests: "write",
        ...(configuredRoute(project)?.mode === "native"
          ? { merge_queues: "write" }
          : {}),
        ...(autonomy(project) === "autonomous" ? { issues: "write" } : {}),
      };
  const token = request(path + "/access_tokens", {
    repository_ids: [repoId],
    permissions,
  });
  if (
    typeof token.token !== "string" ||
    !token.token ||
    token.repositories?.length !== 1 ||
    token.repositories[0]?.id !== repoId ||
    token.repositories[0].full_name !== repository ||
    Object.keys(permissions).some(
      (key) => token.permissions?.[key] !== "write",
    ) ||
    Object.entries(token.permissions ?? {}).some(
      ([key, level]) => level === "write" && permissions[key] !== "write",
    )
  )
    throw Error("Unexpected repository token");
  return token.token;
}

export function verifiedInstallation(
  project: Project,
  app: Installation,
  request: (path: string, body?: unknown) => AppResponse,
) {
  const { id, account, repository, repoId } = publisherPin(project, app);
  const path = "app/installations/" + id;
  const installation = request(path);
  if (
    installation.id !== id ||
    installation.account?.login !== account.login ||
    installation.account.id !== account.id ||
    installation.app_id !== app.appId ||
    installation.app_slug !== app.slug ||
    installation.suspended_at
  )
    throw Error("Unexpected publisher installation");
  return { path, repository, repoId };
}
