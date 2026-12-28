import { isUtf8 } from "node:buffer";
import { join } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
} from "node:fs";
import { env, root } from "./host.ts";
import {
  checkGuestImages,
  sourceDestination,
  UncertainGuest,
  type GuestImages,
} from "./linux.ts";
import { checkTask, type Task } from "./policy.ts";
import { pythonProject } from "./registry.ts";

// assertScope has checked the index against the pin. add -N also lists
// approved creations. A checkout-index baseline has no index of its own.
function tracked(checkout: string) {
  return execFileSync("git", ["ls-files", "--stage", "-z"], {
    cwd: checkout,
    env: env(),
    timeout: 60000,
    maxBuffer: 16000000,
    windowsHide: true,
  });
}

// A removed path can leave its whole parent directory absent. A symlink
// or non-directory ancestor is not evidence of an absent tracked file.
function absent(source: string, name: string) {
  let path = source;
  for (const part of name.split("/")) {
    path = join(path, part);
    const entry = lstatSync(path, { throwIfNoEntry: false });
    if (!entry) return true;
    if (!entry.isDirectory()) return false;
  }
  return false;
}

// A single JSON header followed by exact file bytes. No directory traversal
// by an archiver, checkout filters, export attributes or untracked inputs.
function verificationInput(source: string, index: Buffer, removed: string[]) {
  const pending = new Set(removed);
  if (!isUtf8(index) || index.at(-1) !== 0)
    throw Error("Invalid verification index");
  const entries: [string, number, boolean][] = [];
  const files: Buffer[] = [];
  const seen = new Set<string>();
  let remaining = 128 * 1024 * 1024;
  for (const row of index.toString().slice(0, -1).split("\0")) {
    const match =
      /^(100644|100755) [a-f0-9]{40} 0\t([^\x00-\x1f\x7f\\:]+)$/.exec(row);
    const name = match?.[2];
    if (
      !match ||
      !name ||
      seen.has(name) ||
      name.split("/").some((part) => !part || /^(\.|\.\.|\.git)$/i.test(part))
    )
      throw Error("Unsafe verification entry");
    seen.add(name);
    // git add -N leaves deleted files in the index. Only omit a declared
    // regular file after confirming it is absent from the candidate.
    if (pending.delete(name)) {
      if (match[1] !== "100644" || !absent(source, name))
        throw Error("Unexpected Python deletion target");
      continue;
    }
    const path = sourceDestination(source, name, false);
    const fd = openSync(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > remaining)
        throw Error("Invalid or oversized verification file");
      const bytes = readFileSync(fd);
      if (bytes.length !== stat.size) throw Error("Verification file changed");
      remaining -= bytes.length;
      entries.push([name, bytes.length, match[1] === "100755"]);
      files.push(bytes);
    } finally {
      closeSync(fd);
    }
  }
  if (pending.size) throw Error("Missing Python deletion entry");
  return Buffer.concat([Buffer.from(JSON.stringify(entries) + "\n"), ...files]);
}

// Bootstrap with isolated imports before allowing any project code to run.
// exec preserves the image's unittest invocation and its real exit status.
const unpack = `
import json, os, sys
os.umask(0o077)
stream = sys.stdin.buffer
for name, size, executable in json.loads(stream.readline()):
    if any(part.lower() in ("", ".", "..", ".git") for part in name.split("/")):
        sys.exit("Unsafe verification path")
    data = stream.read(size)
    if len(data) != size:
        sys.exit("Incomplete verification input")
    os.makedirs(os.path.dirname(name) or ".", exist_ok=True)
    with open(name, "xb") as f:
        f.write(data)
        os.fchmod(f.fileno(), 0o500 if executable else 0o400)
if stream.read(1):
    sys.exit("Trailing verification input")
for directory, _, _ in os.walk(".", topdown=False):
    os.chmod(directory, 0o500)
os.execv(sys.executable, [sys.executable, "-m", "unittest"])
`;

function docker(args: string[], input?: Buffer) {
  return spawnSync("docker", args, {
    cwd: root,
    env: env(),
    input,
    encoding: "utf8",
    timeout: 600000,
    maxBuffer: 16000000,
    windowsHide: true,
  });
}

export function runTests(
  t: Task,
  checkout: string,
  images?: GuestImages,
  source = checkout,
  host: {
    platform: NodeJS.Platform;
    tracked: (checkout: string) => Buffer;
    docker: (args: string[], input?: Buffer) => {
      status: number | null;
      stdout: string;
      stderr: string;
      error?: Error | undefined;
    };
  } = { platform: process.platform, tracked, docker },
  live?: () => void,
) {
  if (!pythonProject(t.project)) throw Error("No runner for this project");
  if (images) checkGuestImages(t, images);
  const image = images?.id ?? "conductor-" + t.project + ":" + t.base;
  const args = [
    "run",
    "--rm",
    "--pull=never",
    "--network=none",
    "--read-only",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    "--pids-limit=128",
    "--memory=2g",
    "--cpus=2",
    "--tmpfs",
    "/tmp:rw,nosuid,nodev,size=128m",
  ];
  let input: Buffer | undefined;
  if (host.platform === "linux") {
    if (!lstatSync(checkout).isDirectory() || !lstatSync(source).isDirectory())
      throw Error("Invalid verification directory");
    if (t.remove?.length) checkTask(t);
    input = verificationInput(
      source,
      host.tracked(checkout),
      source === checkout ? (t.remove ?? []) : [],
    );
    args.push(
      "-i",
      "--user=65534:65534",
      "--tmpfs",
      "/source:rw,nosuid,nodev,noexec,size=256m,uid=65534,gid=65534,mode=0700",
      "--workdir=/source",
      // Keep Docker client proxy settings out of the guest.
      ...["HTTP_PROXY", "HTTPS_PROXY", "FTP_PROXY", "ALL_PROXY", "NO_PROXY"].flatMap(
        (key) => ["--env=" + key + "=", "--env=" + key.toLowerCase() + "="],
      ),
      "--entrypoint=python",
      image,
      "-I",
      "-S",
      "-c",
      unpack,
    );
  } else {
    args.push(
      "--mount",
      "type=bind,source=" + source + ",target=/source,readonly",
      image,
    );
  }
  // Both platforms launch and execute in one call, after input preparation.
  live?.();
  const result = host.docker(args, input);
  if (
    images &&
    (result.error || result.status === null || result.status >= 125)
  )
    throw new UncertainGuest("Docker run completion unconfirmed");
  live?.();
  const log = String(result.stdout ?? "") + String(result.stderr ?? "");
  // Even a plausible summary cannot certify truncated output or a timeout.
  return { status: result.error ? null : result.status, log };
}
