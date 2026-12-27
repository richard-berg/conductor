import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  lstatSync,
  readdirSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { validQueueFile } from "./queue-file.ts";

const smoke = `
      import {snapshot} from "./src/dashboard.ts";
      import {Queue} from "./src/state.ts";
      import {readFileSync} from "node:fs";
      const q = new Queue(":memory:");
      try { snapshot(q); } finally { q.db.close(); }
      JSON.parse(readFileSync("result.schema.json", "utf8"));
    `;

export function guestArguments(image: string) {
  if (!/^sha256:[a-f0-9]{64}$/.test(image))
    throw Error("Expected an approved immutable release image");
  return [
    "run", "--rm", "-i", "--pull=never", "--network=none", "--read-only",
    "--user=nobody", "--cap-drop=ALL", "--security-opt=no-new-privileges",
    "--pids-limit=1024", "--memory=10g", "--cpus=8",
    "--tmpfs=/tmp:rw,nosuid,nodev,exec,size=1g,mode=1777",
    "--tmpfs=/source:rw,nosuid,nodev,exec,size=2g,mode=1777",
    "--workdir=/source", "--env=HOME=/tmp", "--env=TMPDIR=/tmp",
    "--entrypoint=/usr/bin/timeout", image, "-k", "5", "900", "sh", "-ec",
    `test "$(node -v)" = v24.21.0
     mkdir /tmp/data
     tar -xf - --no-same-owner
     cmp package.json /deps/package.json
     cmp pnpm-lock.yaml /deps/pnpm-lock.yaml
     cp -a --no-preserve=ownership /deps/node_modules .
     node node_modules/typescript/bin/tsc --noEmit
     node --check src/supervisor.ts
     node --test 'test/*.test.ts'
     node --input-type=module -e "$1"`,
    "release", smoke,
  ];
}

function offline(cwd: string, image: string) {
  const args = guestArguments(image);
  // Only stdin crosses into the guest. Never mount the release, home, state,
  // local guides or Docker socket. Don't relay untrusted output to the host.
  const input = execFileSync("tar", ["-cf", "-", "-C", cwd, "."], {
    windowsHide: true, maxBuffer: 64 * 1024 * 1024,
  });
  execFileSync("docker", args, {
    input, windowsHide: true, timeout: 930000, stdio: ["pipe", "ignore", "ignore"],
  });
}

export function inventory(folder: string) {
  if (!lstatSync(folder).isDirectory()) throw Error("Unsafe release directory");
  const paths = new Set<string>();
  function walk(dir: string) {
    for (const file of readdirSync(join(folder, dir))) {
      const name = join(dir, file);
      const stat = lstatSync(join(folder, name));
      if (stat.isDirectory()) walk(name);
      else if (!stat.isFile() || stat.nlink !== 1) throw Error("Unsafe release file");
      else if (name !== "inventory.json") paths.add(name);
    }
  }
  walk("");
  const files: Record<string, string> = JSON.parse(
    readFileSync(join(folder, "inventory.json"), "utf8"),
  );
  const verified = new Map<string, Buffer>();
  for (const [name, hash] of Object.entries(files)) {
    if (!paths.delete(name) || name.split(/[\\/]/).some((part) => !part || part === "." || part === ".." || part.includes(":")))
      throw Error("Invalid release path");
    const bytes = readFileSync(join(folder, name));
    if (createHash("sha256").update(bytes).digest("hex") !== String(hash).toLowerCase())
      throw Error("Release checksum mismatch");
    verified.set(name, bytes);
  }
  if (paths.size) throw Error("Unlisted release file");
  return verified;
}

// The launcher needs the real data path even while a release is being
// validated. Never edit its manifest or import the staged host in this process.
export function checkRelease(folder: string, version: string, storage: string,
  image?: string, guest = offline,
) {
  const files = inventory(folder);
  // The Linux worker directs TMPDIR into node_modules/.tmp. Node refuses
  // to execute TypeScript below node_modules, even in a copied release.
  // Use the worker's private /tmp mount for that layout.
  const tempRoot = tmpdir();
  const parent =
    process.platform === "linux" && tempRoot.split("/").includes("node_modules")
      ? "/tmp"
      : tempRoot;
  const root = mkdtempSync(join(parent, "conductor-check-"));
  try {
    const cwd = join(root, "release");
    const data = join(root, "data");
    const home = join(root, "home");
    const temp = join(root, "tmp");
    for (const path of [data, home, temp]) mkdirSync(path);
    if (!files.has("release.json")) throw Error("Missing manifest");
    if (
      ![...files.keys()].some((name) =>
        /^test[\\/][^\\/]+\.test\.ts$/.test(name),
      )
    )
      throw Error("Missing release tests");
    for (const [name, bytes] of files) {
      if (image !== undefined && /^instructions[\\/]/.test(name)) continue;
      const path = join(cwd, name);
      mkdirSync(dirname(path), { recursive: true });
      if (name === "release.json") {
        const manifest = JSON.parse(bytes.toString("utf8"));
        if (manifest.selection === "isolated" && image === undefined)
          throw Error("Isolated validation requires a pinned guest");
        if (
          manifest.version !== version ||
          !isAbsolute(manifest.data) ||
          resolve(manifest.data) !== resolve(storage)
        )
          throw Error("Unexpected release version or data directory");
        writeFileSync(path, JSON.stringify({ ...manifest, data: image === undefined ? data : "/tmp/data" }), {
          flag: "wx",
        });
      } else writeFileSync(path, bytes, { flag: "wx" });
    }

    if (image !== undefined) guest(cwd, image);
    else {
    const env: NodeJS.ProcessEnv = {
      HOME: home,
      USERPROFILE: home,
      APPDATA: home,
      LOCALAPPDATA: home,
      TMP: temp,
      TEMP: temp,
      TMPDIR: temp,
      GIT_TERMINAL_PROMPT: "0",
      GH_PROMPT_DISABLED: "1",
      PYTHONDONTWRITEBYTECODE: "1",
    };
    for (const [key, value] of Object.entries(process.env))
      if (
        /^(path|pathext|systemroot|windir|comspec|programfiles|lang)$/i.test(
          key,
        )
      )
        env[key] = value;
    const node = (...args: string[]) =>
      execFileSync(process.execPath, args, {
        cwd,
        env,
        stdio: "inherit",
        windowsHide: true,
      });
    node("--check", "src/supervisor.ts");
    node("--test", "test/*.test.ts");
    node("--input-type=module", "-e", smoke);
    }
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }

  const file = join(storage, "conductor.sqlite");
  if (!validQueueFile(file))
    throw Error("The queue must be a regular file with a single link");
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    if (db.prepare("PRAGMA quick_check").get()?.quick_check !== "ok")
      throw Error("State integrity failed");
  } finally {
    db.close();
  }
}

if (import.meta.main) {
  const [version, storage, folder = process.cwd(), image] = process.argv.slice(2);
  if (version === "--inventory") {
    inventory(storage!);
    console.log("Inventory verified");
  } else {
    checkRelease(folder, version!, storage!, image);
    console.log("Validated release " + version);
  }
}
