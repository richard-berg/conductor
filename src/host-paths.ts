import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { join, posix, relative, sep } from "node:path";

// Never discover a service identity from the checkout, XDG overrides or a
// passwd fallback. A missing HOME must not select another user's credentials.
export function serviceHome(source: NodeJS.ProcessEnv) {
  const home = source.HOME;
  if (!home || !posix.isAbsolute(home) || /[\0\r\n]/.test(home)) return;
  const normalized = posix.normalize(home).replace(/\/$/, "");
  if (normalized && normalized === home.replace(/\/$/, "")) return normalized;
}

// Environment filtering is also used for synthetic, non-installed homes.
// Check the filesystem only when the service or its credentials need it.
export function linuxServiceHome(source: NodeJS.ProcessEnv) {
  const home = serviceHome(source);
  const uid = process.getuid?.();
  if (home && uid !== undefined) {
    try {
      const stat = lstatSync(home);
      if (
        stat.isDirectory() &&
        stat.uid === uid &&
        (stat.mode & 0o022) === 0 &&
        realpathSync.native(home) === home
      )
        return { home, uid };
    } catch {
      // Do not expose the configured path in startup diagnostics.
    }
  }
  throw Error("Unsafe Linux service home");
}

export function conductorHome() {
  if (process.platform === "linux") {
    const home = serviceHome(process.env);
    return home && join(home, ".local", "share", "Conductor");
  }
  return process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, "Conductor");
}

// Walk before creating each component so enrollment cannot write through
// a directory link. Never change permissions on an existing profile.
export function linuxCredentialDirectory(directory: string, create = false) {
  const { home, uid } = linuxServiceHome(process.env);
  const parts = relative(home, directory).split(sep);
  if (!parts[0] || parts[0] === "..") throw Error("Invalid credential path");
  let current = home;
  for (const part of parts) {
    current = join(current, part);
    if (create && !lstatSync(current, { throwIfNoEntry: false }))
      mkdirSync(current, { mode: 0o700 });
    const stat = lstatSync(current);
    if (
      !stat.isDirectory() ||
      stat.uid !== uid ||
      (stat.mode & (current === directory ? 0o077 : 0o022)) !== 0
    )
      throw Error("Unsafe credential directory");
  }
}

export function privateFile(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return false;
  if (
    !stat.isFile() ||
    stat.size === 0 ||
    stat.nlink !== 1 ||
    stat.uid !== process.getuid?.() ||
    (stat.mode & 0o400) === 0 ||
    (stat.mode & 0o077) !== 0
  )
    throw Error("Unsafe credential file");
  return true;
}
