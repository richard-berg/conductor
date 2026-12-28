import { spawn } from "node:child_process";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { userInfo } from "node:os";
import { basename, join } from "node:path";
import { inventory } from "./release-inventory.ts";

export function linuxPaths(home: string) {
  return {
    base: join(home, ".local/share/Conductor"),
    storage: join(home, ".local/state/Conductor"),
    unit: join(home, ".config/systemd/user/conductor.service"),
  };
}

export function serviceHome() {
  const { uid, homedir } = userInfo();
  if (
    process.platform !== "linux" ||
    uid === 0 ||
    process.env.HOME !== homedir ||
    !/^\/[a-zA-Z0-9_./-]+$/.test(homedir) ||
    realpathSync.native(homedir) !== homedir ||
    lstatSync(homedir).uid !== uid ||
    (lstatSync(homedir).mode & 0o077) !== 0 ||
    process.version !== "v24.21.0" ||
    process.execPath !== realpathSync.native("/usr/bin/node")
  )
    throw Error("Expected pinned Node and a private Linux service home");
  return homedir;
}

function assertRegular(file: string) {
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1) throw Error("Unsafe control file");
}

function read(file: string) {
  assertRegular(file);
  return readFileSync(file, "utf8");
}

function selectionReceipt(base: string, version: string) {
  const pending = join(base, `pending-${version}.json`);
  const selected = join(base, `selected-${version}.json`);
  if (lstatSync(selected, { throwIfNoEntry: false })) {
    if (lstatSync(pending, { throwIfNoEntry: false }))
      throw Error("Ambiguous selection receipts");
    return read(selected);
  }
  try {
    return read(pending);
  } catch (error) {
    // The atomic rename can land between the lookup and either read.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return read(selected);
  }
}

// Only the trusted bootstrap and inventory reader are loaded before this
// check. A pending receipt is usable exclusively for the current pointer
// (the selector may be interrupted between the two renames).
export function selectedFolder(home: string) {
  const { base, storage } = linuxPaths(home);
  const version = read(join(base, "current.txt")).trim();
  if (!/^\d{8}-\d{6}-[a-f0-9]{8}$/.test(version))
    throw Error("Invalid release pointer");
  const folder = join(base, "releases", version);
  if (
    realpathSync.native(folder) !== folder ||
    realpathSync.native(storage) !== storage ||
    read(join(storage, "supervisor-home.txt")).trim() !== base
  )
    throw Error("Unexpected installation binding");
  assertRegular(join(storage, "conductor.sqlite"));
  const record = JSON.parse(selectionReceipt(base, version));
  if (
    record.version !== version ||
    typeof record.commit !== "string" ||
    !/^[a-f0-9]{40}$/.test(record.commit) ||
    typeof record.tools !== "string" ||
    !/^[a-f0-9]{40}$/.test(record.tools) ||
    record.tools === record.commit ||
    typeof record.checks !== "string" ||
    !/^[1-9]\d*\/[1-9]\d*$/.test(record.checks) ||
    typeof record.image !== "string" ||
    !/^sha256:[a-f0-9]{64}$/.test(record.image) ||
    typeof record.inventory !== "string"
  )
    throw Error("Invalid isolated selection receipt");
  const files = inventory(folder, record.inventory);
  const bytes = files.get("release.json");
  if (!bytes) throw Error("Missing release manifest");
  const manifest = JSON.parse(bytes.toString("utf8"));
  if (
    manifest.version !== version ||
    manifest.selection !== "isolated" ||
    manifest.data !== storage ||
    manifest.source?.commit !== record.commit ||
    manifest.source.dirty !== false ||
    !files.has(join("src", "supervisor.ts"))
  )
    throw Error("Invalid selected release");
  return folder;
}

// Keep the systemd main process alive across handoff. The previous scheduler
// can retain its child watchdogs after yielding the dashboard and launcher.
export async function supervise(home: string) {
  const pointer = join(linuxPaths(home).base, "current.txt");
  for (;;) {
    const cwd = selectedFolder(home);
    const version = basename(cwd);
    if (read(pointer).trim() !== version) continue;
    const child = spawn(process.execPath, ["src/supervisor.ts"], {
      cwd,
      stdio: ["ignore", "inherit", "inherit"],
    });
    let stopping = false;
    const stop = () => {
      stopping = true;
      child.kill("SIGTERM");
    };
    process.once("SIGTERM", stop);
    const code = await new Promise<number>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (status) => resolve(status ?? 1));
    });
    process.off("SIGTERM", stop);
    if (stopping || read(pointer).trim() === version) return code;
  }
}

if (import.meta.main) {
  const home = serviceHome();
  if (import.meta.dirname !== join(linuxPaths(home).base, "bootstrap"))
    throw Error("Unexpected bootstrap location");
  process.exitCode = await supervise(home);
}
