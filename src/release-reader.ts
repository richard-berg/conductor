import { sign, verify } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  conductorHome,
  linuxCredentialDirectory,
  privateFile,
} from "./host-paths.ts";
import {
  appRequest,
  githubRequest,
  publisherApp,
  verifiedInstallation,
  type AppResponse,
} from "./identity.ts";
import { targetFor } from "./watch-main.ts";

const target = targetFor("conductor")!;
const app = { appId: 6359373, slug: "devcontainer-agent" };
function installation() {
  const settings = publisherApp();
  if (settings?.appId !== app.appId || settings.slug !== app.slug)
    throw Error("Expected the dedicated Conductor publisher");
  return settings.installationId;
}
export const releaseAuthor = app.slug + "[bot]";
type Grant = { token: string; expires: number };
function valid({ token, expires }: Grant, now: number) {
  if (
    typeof token !== "string" ||
    !/^\S+$/.test(token) ||
    !Number.isSafeInteger(expires) ||
    expires <= now ||
    expires > now + 3660000
  )
    throw Error("Invalid or expired release credential");
  return { token, expires };
}

export function mintReader(
  installationId: number,
  request: (path: string, body?: unknown) => AppResponse,
) {
  const { path, repository, repoId } = verifiedInstallation(
    "conductor",
    { ...app, installationId },
    request,
  );
  const result = request(path + "/access_tokens", {
    repository_ids: [repoId],
    permissions: { contents: "read", actions: "read" },
  });
  const p = result.permissions;
  if (
    !Array.isArray(result.repositories) ||
    result.repositories.length !== 1 ||
    result.repositories[0]?.id !== repoId ||
    result.repositories[0].full_name !== repository ||
    p?.contents !== "read" ||
    p.actions !== "read" ||
    Object.entries(p).some(
      ([key, value]) =>
        !["actions", "contents", "metadata"].includes(key) || value !== "read",
    )
  )
    throw Error("Unexpected release reader scope");
  if (typeof result.token !== "string" || typeof result.expires_at !== "string")
    throw Error("Missing release credential");
  return valid(
    { token: result.token, expires: Date.parse(result.expires_at) },
    Date.now(),
  );
}

function issue(installationId: number) {
  const path = join(conductorHome()!, "publisher", "private-key.pem");
  if (!privateFile(path))
    throw Error("Expected the dedicated Conductor publisher");
  const key = readFileSync(path);
  return { key, grant: mintReader(installationId, appRequest(app.appId, key)) };
}

// A detached trial can verify the trusted issuer's read-only grant with
// just its public key. Bind it to this use, installation and repository.
// Never sign caller-provided payloads or pass the App JWT to the trial.
function message(installationId: number, { token, expires }: Grant) {
  return Buffer.from(
    JSON.stringify([
      "conductor-release-read-v1",
      app.appId,
      installationId,
      target.repositoryId,
      expires,
      token,
    ]),
  );
}

export function signedReader(
  installationId: number,
  grant: Grant,
  key: Buffer,
) {
  return JSON.stringify({
    ...grant,
    signature: sign("RSA-SHA256", message(installationId, grant), key).toString(
      "base64url",
    ),
  });
}

function trialReader(folder: string, installationId: number) {
  linuxCredentialDirectory(folder);
  const key = join(folder, "public-key.pem");
  const file = join(folder, "grant.json");
  if (!privateFile(key) || !privateFile(file)) throw Error();
  const publicKey = readFileSync(key, "utf8");
  if (!publicKey.startsWith("-----BEGIN PUBLIC KEY-----")) throw Error();
  const { token, expires, signature } = JSON.parse(readFileSync(file, "utf8"));
  const grant = valid({ token, expires }, Date.now());
  if (
    typeof signature !== "string" ||
    !verify(
      "RSA-SHA256",
      message(installationId, grant),
      publicKey,
      Buffer.from(signature, "base64url"),
    )
  )
    throw Error();
  return grant;
}

export function releaseReader() {
  try {
    const installationId = installation();
    const folder = join(conductorHome()!, "release-reader");
    const grant = lstatSync(folder, { throwIfNoEntry: false })
      ? trialReader(folder, installationId)
      : issue(installationId).grant;
    return <T>(path: string) =>
      githubRequest<T>({
        path: "repos/" + target.repo + "/" + path,
        reader: valid(grant, Date.now()).token,
      });
  } catch {
    throw Error(
      "Conductor release reader unavailable. Check App enrollment or refresh the signed trial grant.",
    );
  }
}

if (import.meta.main) {
  if (
    process.argv.length !== 3 ||
    process.argv[2] !== "--issue" ||
    process.stdout.isTTY
  )
    throw Error("Pipe --issue only to a private trial credential file");
  try {
    const installationId = installation();
    const { key, grant } = issue(installationId);
    process.stdout.write(signedReader(installationId, grant, key));
  } catch {
    throw Error("Cannot issue Conductor release reader credential");
  }
}
