import { execFileSync } from "node:child_process";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { verifiedRelease, verifyQueue } from "./linux-launch.ts";
import { inspectQueue } from "./linux-queue.ts";
import { validQueueFile } from "./queue-file.ts";
import { inventory } from "./release-inventory.ts";
export { inventory };

// The operator provisions this record in the protected installation directory.
// Neither the archive nor a successful workflow can supply it.
export function releaseApproval(
  base: string,
  tools: string,
  commit: string,
  image: string,
  checks: string,
  action: string,
) {
  const file = join(base, "release-approval.txt");
  const stat = lstatSync(file);
  if (
    !lstatSync(base).isDirectory() ||
    !stat.isFile() ||
    stat.nlink !== 1 ||
    stat.size > 512 ||
    !/^[a-f0-9]{40}$/.test(tools) ||
    tools === commit ||
    !/^[a-f0-9]{40}$/.test(commit) ||
    !/^sha256:[a-f0-9]{64}$/.test(image) ||
    !/^[1-9][0-9]*\/[1-9][0-9]*$/.test(checks) ||
    (action !== "stage" && action !== "activate")
  )
    throw Error("Invalid independent release approval");
  const bytes = readFileSync(file);
  const matches = (permission: string) => {
    const line = `${permission} 1511736007 main ${tools} ${commit} ${image} ${checks}`;
    return ["", "\n", "\r\n"].some((end) =>
      bytes.equals(Buffer.from(line + end)),
    );
  };
  if (!matches("activate") && !(action === "stage" && matches("stage")))
    throw Error("Missing independent release approval");
}

// Generic validation can also run against a minimal SQLite fixture. The
// Linux selector supplies verifyQueue to require the installed schema.
function releaseQueue(storage: string, check?: (db: DatabaseSync) => void) {
  if (process.platform === "linux") return inspectQueue(storage, check);
  const db = new DatabaseSync(join(storage, "conductor.sqlite"), {
    readOnly: true,
  });
  try {
    if (check) check(db);
    else if (db.prepare("PRAGMA quick_check").get()?.quick_check !== "ok")
      throw Error("State integrity failed");
  } finally {
    db.close();
  }
}

export function releaseDrained(storage: string, inspect = releaseQueue) {
  const pause = join(storage, "STOP");
  const stop = lstatSync(pause, { bigint: true });
  const file = join(storage, "conductor.sqlite");
  if (!stop.isFile() || stop.nlink !== 1n || !validQueueFile(file))
    throw Error("Expected paused, regular release state");
  inspect(storage, (db) => {
    if (
      db
        .prepare(
          "SELECT 1 FROM jobs WHERE status IN ('running','verifying') LIMIT 1",
        )
        .get()
    )
      throw Error("Active jobs must finish before selection");
  });
  // A full copy and integrity check can take time. Require the original
  // pause to still be in place before reporting a successful Linux drain.
  if (process.platform === "linux") {
    const after = lstatSync(pause, { bigint: true });
    if (
      !after.isFile() ||
      after.nlink !== 1n ||
      after.dev !== stop.dev ||
      after.ino !== stop.ino ||
      after.ctimeNs !== stop.ctimeNs
    )
      throw Error("STOP changed during release verification");
  }
}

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
    "run",
    "--rm",
    "-i",
    "--pull=never",
    "--network=none",
    "--read-only",
    "--user=nobody",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    "--pids-limit=1024",
    "--memory=10g",
    "--cpus=8",
    "--tmpfs=/tmp:rw,nosuid,nodev,exec,size=1g,mode=1777",
    "--tmpfs=/source:rw,nosuid,nodev,exec,size=2g,mode=1777",
    "--workdir=/source",
    "--env=HOME=/tmp",
    "--env=TMPDIR=/tmp",
    // Docker can otherwise inject proxy credentials from the client config.
    ...[
      "HTTP_PROXY",
      "HTTPS_PROXY",
      "FTP_PROXY",
      "ALL_PROXY",
      "NO_PROXY",
    ].flatMap((key) => [`--env=${key}=`, `--env=${key.toLowerCase()}=`]),
    "--entrypoint=/usr/bin/timeout",
    image,
    "-k",
    "5",
    "900",
    "sh",
    "-ec",
    `test "$(node -v)" = v24.21.0
     mkdir /tmp/data
     mkdir -m 700 ./candidate
     cd ./candidate
     tar -xf - --no-same-owner
     cmp package.json /deps/package.json
     cmp pnpm-lock.yaml /deps/pnpm-lock.yaml
     cp -a --no-preserve=ownership /deps/node_modules .
     node node_modules/typescript/bin/tsc --noEmit
     node --check src/supervisor.ts
     node --test 'test/*.test.ts'
     node --input-type=module -e "$1"`,
    "release",
    smoke,
  ];
}

function offline(cwd: string, image: string) {
  const args = guestArguments(image);
  // Only stdin crosses into the guest. Never mount the release, home, state,
  // local guides or Docker socket. Don't relay untrusted output to the host.
  const input = execFileSync("tar", ["-cf", "-", "-C", cwd, "."], {
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
  });
  execFileSync("docker", args, {
    input,
    windowsHide: true,
    timeout: 930000,
    stdio: ["pipe", "ignore", "ignore"],
  });
}

// The launcher needs the real data path even while a release is being
// validated. Never edit its manifest or import the staged host in this process.
export function checkRelease(
  folder: string,
  version: string,
  storage: string,
  image?: string,
  guest = offline,
  inspect = releaseQueue,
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
        if (
          image !== undefined &&
          (manifest.selection !== "isolated" ||
            typeof manifest.source?.commit !== "string" ||
            !/^[a-f0-9]{40}$/.test(manifest.source.commit) ||
            manifest.source.dirty !== false)
        )
          throw Error("Invalid isolated release manifest");
        const disposable =
          image === undefined
            ? { ...manifest, data }
            : {
                version,
                data: "/tmp/data",
                selection: "isolated",
                source: { commit: manifest.source.commit, dirty: false },
              };
        writeFileSync(path, JSON.stringify(disposable), {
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
  inspect(storage);
}

if (import.meta.main) {
  const inspect = process.platform === "linux" ? verifyQueue : releaseQueue;
  const [version, storage, folder = process.cwd(), image] =
    process.argv.slice(2);
  if (version === "--approval") {
    const args = process.argv.slice(3);
    if (args.length !== 6) throw Error("Incomplete approval request");
    releaseApproval(args[0]!, args[1]!, args[2]!, args[3]!, args[4]!, args[5]!);
    console.log("Approval verified");
  } else if (version === "--drained") {
    if (process.argv.length !== 4) throw Error("Incomplete drain request");
    releaseDrained(storage!, inspect);
    console.log("Drain verified");
  } else if (version === "--inventory") {
    inventory(storage!);
    console.log("Inventory verified");
  } else if (version === "--linux-rollback") {
    const [base, state, target, ...extra] = process.argv.slice(3);
    if (!base || !state || !target || extra.length)
      throw Error("Incomplete rollback request");
    const { record } = verifiedRelease(base, state, target);
    console.log(JSON.stringify(record));
  } else {
    checkRelease(folder, version!, storage!, image, offline, inspect);
    console.log("Validated release " + version);
  }
}
