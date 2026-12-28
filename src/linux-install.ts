import { execFileSync } from "node:child_process";
import {
  constants,
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { linuxPaths, serviceHome, verifyQueue } from "./linux-launch.ts";
import { queueFiles } from "./linux-wal.ts";

const service = "conductor.service";

// Refuse aliases before creating anything below a pre-existing parent.
function ensureDirectory(path: string) {
  if (!lstatSync(path, { throwIfNoEntry: false })) {
    ensureDirectory(dirname(path));
    try {
      mkdirSync(path, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  if (realpathSync.native(path) !== path || !lstatSync(path).isDirectory())
    throw Error("Unexpected installation directory");
}

function directory(path: string, create: boolean) {
  if (create) ensureDirectory(path);
  const stat = lstatSync(path);
  if (
    !stat.isDirectory() ||
    realpathSync.native(path) !== path ||
    (process.platform === "linux" &&
      (stat.uid !== process.getuid!() || (stat.mode & 0o077) !== 0))
  )
    throw Error("Expected private installation directory");
}

function regular(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1))
    throw Error("Unsafe installation file");
  return !!stat;
}

// Install only from the independently trusted tools checkout. Never update
// launcher code or a unit implicitly during selection or repair.
export function bootstrapFiles(home: string, install: boolean) {
  const { base, unit } = linuxPaths(home);
  const bootstrap = join(base, "bootstrap");
  directory(bootstrap, install);
  if (install) ensureDirectory(dirname(unit));
  if (realpathSync.native(dirname(unit)) !== dirname(unit))
    throw Error("Unexpected service directory");
  for (const name of [
    "release-inventory.ts",
    "linux-launch.ts",
    "linux-queue.ts",
    "linux-wal.ts",
    service,
  ]) {
    const src = join(import.meta.dirname, name);
    const dest = name === service ? unit : join(bootstrap, name);
    const bytes = readFileSync(src);
    if (!regular(dest) && install)
      writeFileSync(dest, bytes, { mode: 0o600, flag: "wx" });
    if (!readFileSync(dest).equals(bytes))
      throw Error("Bootstrap changed. Inspect before upgrading.");
  }
}

export function checkUnit(home: string, output: string) {
  const { base, unit } = linuxPaths(home);
  const props = new Map<string, string>();
  for (const line of output.trim().split("\n")) {
    const i = line.indexOf("=");
    const key = line.slice(0, i);
    if (i <= 0 || props.has(key)) throw Error("Ambiguous user service");
    props.set(key, line.slice(i + 1));
  }
  const action = props.get("ExecStart") ?? "";
  const launcher = join(base, "bootstrap", "linux-launch.ts");
  if (
    props.get("Id") !== service ||
    props.get("LoadState") !== "loaded" ||
    props.get("UnitFileState") !== "enabled" ||
    props.get("FragmentPath") !== unit ||
    props.get("DropInPaths") !== "" ||
    props.get("NeedDaemonReload") !== "no" ||
    props.get("WorkingDirectory") !== base ||
    !action.startsWith(
      `{ path=/usr/bin/node ; argv[]=/usr/bin/node ${launcher} ; ignore_errors=no ;`,
    ) ||
    action.indexOf("{", 1) !== -1 ||
    !["inactive/dead", "active/running"].includes(
      props.get("ActiveState") + "/" + props.get("SubState"),
    )
  )
    throw Error("Unexpected managed Linux service or state");
}

function systemctl(...args: string[]) {
  return execFileSync("/usr/bin/systemctl", ["--user", ...args], {
    encoding: "utf8",
    timeout: 30000,
  });
}

export async function installation(home: string, install: boolean) {
  const { base, storage } = linuxPaths(home);
  directory(base, false);
  directory(join(base, "releases"), install);
  const pointer = regular(join(base, "current.txt"));
  if (install && !pointer && !lstatSync(storage, { throwIfNoEntry: false })) {
    // Exclusive creation only. Never open or migrate an existing operator
    // database from the tools checkout, even after an interrupted install.
    ensureDirectory(dirname(storage));
    mkdirSync(storage, { mode: 0o700 });
    directory(storage, false);
    writeFileSync(join(storage, "STOP"), "", { flag: "wx", mode: 0o600 });
    const { Queue } = await import("./state.ts");
    // Initialize privately so even a file that appears during setup can
    // never be opened or migrated by the tools' Queue constructor.
    const dir = mkdtempSync(join(storage, "initialize-"));
    try {
      const fresh = join(dir, "queue.sqlite");
      new Queue(fresh).db.close();
      if (queueFiles(fresh).wal) throw Error("Uncheckpointed fresh queue");
      copyFileSync(
        fresh,
        join(storage, "conductor.sqlite"),
        constants.COPYFILE_EXCL,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  directory(storage, false);
  const owner = join(storage, "supervisor-home.txt");
  if (regular(owner) ? readFileSync(owner, "utf8").trim() !== base : pointer)
    throw Error("Unexpected supervisor installation for this state directory");
  if (!regular(join(storage, "conductor.sqlite")))
    throw Error("Missing installation queue");
  verifyQueue(storage);
}

async function setup(operation: string) {
  const home = serviceHome();
  const { base } = linuxPaths(home);
  directory(base, operation === "prepare");
  regular(join(base, "deploy.lock"));
  if (operation === "prepare") return;
  const install = operation === "install";
  await installation(home, install);
  if (operation === "inspect") return;
  bootstrapFiles(home, install);
  if (install) {
    systemctl("daemon-reload");
    systemctl("enable", service);
  }
  checkUnit(
    home,
    systemctl(
      "show",
      service,
      "--all",
      "--property=Id,LoadState,UnitFileState,FragmentPath,DropInPaths,NeedDaemonReload,WorkingDirectory,ExecStart,ActiveState,SubState",
    ),
  );
  if (operation === "start") systemctl("start", service);
}

if (import.meta.main) {
  const op = process.argv[2];
  if (!op || !["prepare", "install", "inspect", "verify", "start"].includes(op))
    throw Error("Unknown installation operation");
  await setup(op);
  console.log(`Conductor ${op} complete`);
}
