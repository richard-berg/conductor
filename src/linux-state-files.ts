import { createHash } from "node:crypto";
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync,
  openSync, readdirSync, readSync, realpathSync, writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";

export const database = "conductor.sqlite";
export const report = "linux-state.json";
const windows = process.platform === "win32";

function portable(name: string) {
  return !/[<>:"/\\|?*\x00-\x1f\uFFFD]|[. ]$/.test(name) &&
    !/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(name);
}

export function local(path: string) {
  if (!isAbsolute(path) || (windows && !/^[A-Za-z]:\\/.test(path)) ||
      resolve(path) !== path || path === parse(path).root ||
      !path.slice(parse(path).root.length).split(sep).every(portable))
    throw Error("Expected canonical absolute local path");
  for (let dir = path; ; dir = dirname(dir)) {
    if (!lstatSync(dir).isDirectory()) throw Error("Linked or missing directory");
    if (dir === dirname(dir)) break;
  }
  if (relative(path, realpathSync.native(path)) !== "")
    throw Error("Noncanonical directory");
}

export function createStage(source: string, stage: string) {
  local(dirname(stage));
  if (!portable(basename(stage)) || resolve(stage) !== stage)
    throw Error("Invalid stage");
  // Case folding and short names can hide containment from path comparisons.
  const input = lstatSync(source, { bigint: true });
  for (let dir = dirname(stage); ; dir = dirname(dir)) {
    const parent = lstatSync(dir, { bigint: true });
    if (parent.dev === input.dev && parent.ino === input.ino)
      throw Error("Stage overlaps source (same directory identity)");
    if (dirname(dir) === dir) break;
  }
  const distance = relative(source, stage);
  if (!distance || !(distance === ".." || distance.startsWith(".." + sep) || isAbsolute(distance)))
    throw Error("Stage overlaps source");
  mkdirSync(stage, { mode: 0o700 });
}

export function sync(path: string) {
  const fd = openSync(path, windows ? "r+" : "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function syncDirectory(path: string) {
  if (!windows) sync(path);
}

export function writeNew(path: string, text: string) {
  writeFileSync(path, text, { flag: "wx", mode: 0o600, flush: true });
}

function regular(path: string) {
  const s = lstatSync(path, { bigint: true });
  if (!s.isFile() || s.nlink !== 1n) throw Error("Expected a private regular file");
  return s;
}

// Defense in depth for pre-screened exports. Never search user profiles or
// read excluded files to discover credentials.
const sensitive = /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----|(?:gh[pousr]_|github_pat_|\bsk-(?:or-v1-|proj-)?)[a-zA-Z0-9_-]{20,}|(?:password|client_secret|access_token|refresh_token|api[_-]?key|authorization)["']?\s*[:=]\s*["']?(?:bearer\s+)?[a-z0-9_+\/.=-]{8,}/i;

function scan(path: string, output?: string) {
  const before = regular(path);
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (opened.ino !== before.ino || opened.dev !== before.dev || opened.nlink !== 1n)
      throw Error("File changed");
    const dest = output ? openSync(output, "wx", 0o600) : undefined;
    try {
      const hash = createHash("sha256");
      const buffer = Buffer.allocUnsafe(Math.min(Number(before.size) + 1, 256 * 1024));
      let bytes = 0;
      let tail = "";
      let secret = false;
      for (;;) {
        const n = readSync(fd, buffer);
        if (!n) break;
        const chunk = buffer.subarray(0, n);
        const text = tail + chunk.toString("latin1");
        secret ||= sensitive.test(text);
        tail = text.slice(-256);
        hash.update(chunk);
        if (dest !== undefined) {
          if (secret) throw Error("Sensitive input changed during copy");
          writeFileSync(dest, chunk);
        }
        bytes += n;
      }
      if (dest !== undefined) fsyncSync(dest);
      const after = regular(path);
      if (BigInt(bytes) !== before.size || before.ino !== after.ino ||
          before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs)
        throw Error("File changed");
      return { bytes, sha256: hash.digest("hex"), secret };
    } finally {
      if (dest !== undefined) closeSync(dest);
    }
  } finally {
    closeSync(fd);
  }
}

export function copy(source: string, dest: string, expected: string) {
  const result = scan(source, dest);
  if (result.secret || result.sha256 !== expected) throw Error("Source changed during copy");
}

const credential = /(?:^|[-_.])(?:env|auth|oauth|credentials?|passwords?|secrets?|tokens?|private[-_]?key|api[-_]?key|codex|ssh|gnupg|npmrc|netrc|pem|key|pfx|p12|kdbx|id_rsa|id_ed25519)(?:[-_.]|$)/i;
const knownFile = /^(?:delivery|board-builds|recovery-policy\.json|backlog\.json|morning\.md|linux-worker\.jsonl|(?:session|openrouter)-usage\.json|[a-z\d-]+\.last)$/;
const quota = /^quota-[a-zA-Z\d_-]+$/;

function exclude(path: string, name: string, dir: boolean) {
  if (name === "repos" || name === "work" || name === ".git") return "git-companion";
  if (name === "supervisor-home.txt" || /^supervisor-.*\.sqlite/.test(name)) return "host-only";
  if (credential.test(name)) return "credential-risk";
  if (!portable(name)) return "nonportable";
  if (!path.includes("/")) {
    if (dir ? ["runs", "archive", "manifests"].includes(name) || quota.test(name) : knownFile.test(name))
      return;
    return "unsupported";
  }
  if (quota.test(path.split("/")[0]!) && !/^quota-[^/]+\/run(\/|$)/.test(path))
    return "unsupported";
  if (/\.(?:sqlite|db)(?:-wal|-shm|-journal)?$/i.test(name)) return "other-database";
}

type File = { path: string; bytes: number; sha256: string; target?: string };
type Hold = { path: string; reason: string };
export function sourcePlan(root: string) {
  regular(join(root, "STOP"));
  regular(join(root, database));
  const files: File[] = [];
  const directories: string[] = ["evidence"];
  const excluded: Hold[] = [];
  const stamps: string[] = [];
  function walk(parent: string) {
    const entries = readdirSync(join(root, parent)).sort();
    if (!parent && (!entries.includes("STOP") || !entries.includes(database)))
      throw Error("Missing STOP or conductor.sqlite");
    const names = new Set<string>();
    for (const name of entries) {
      if (sensitive.test(name)) throw Error("Sensitive filename");
      const path = parent ? parent + "/" + name : name;
      const key = name.normalize("NFC").toLowerCase();
      if (names.has(key)) throw Error("Ambiguous file names");
      names.add(key);
      const full = join(root, path);
      const info = lstatSync(full, { bigint: true });
      stamps.push([path, info.dev, info.ino, info.size, info.ctimeNs, info.mtimeNs].join("|"));
      if (!parent && /^conductor\.sqlite-/i.test(path) &&
          ![database + "-wal", database + "-shm"].includes(path))
        throw Error("Unsupported SQLite sidecar");
      if (["STOP", database, database + "-wal", database + "-shm"].includes(path)) {
        regular(full);
        if (path.endsWith("-shm")) {
          excluded.push({ path, reason: "rebuilt-shm" });
          continue;
        }
        const { bytes, sha256, secret } = scan(full);
        if (secret) throw Error("Sensitive input requires operator review");
        if (path === database && bytes < 100) throw Error("Missing SQLite header");
        files.push({ path, bytes, sha256 });
        continue;
      }
      const directory = info.isDirectory();
      const reason = !directory && (!info.isFile() || info.nlink !== 1n)
        ? "link-or-special" : exclude(path, name, directory);
      if (reason) {
        excluded.push({ path, reason });
        continue;
      }
      const target = path.startsWith("manifests/") || path === "manifests" || (!parent && !directory)
        ? "evidence/" + path : path;
      if (directory) {
        directories.push(target);
        walk(path);
      } else {
        const { bytes, sha256, secret } = scan(full);
        if (secret) excluded.push({ path, reason: "credential-risk" });
        else files.push({ path, bytes, sha256, target });
      }
    }
  }
  walk("");
  return { files, directories, excluded, stamps };
}

export function inventory(root: string) {
  const files: File[] = [];
  const directories: string[] = [];
  function walk(parent: string) {
    const folder = join(root, parent);
    const stat = lstatSync(folder);
    if (!stat.isDirectory() || (!windows && (stat.mode & 0o077)))
      throw Error("Expected a private stage directory");
    for (const name of readdirSync(folder).sort()) {
      const path = parent ? parent + "/" + name : name;
      if (!parent && !["STOP", database, report, "runs", "archive", "evidence"].includes(name) &&
          !quota.test(name))
        throw Error("Unexpected stage entry");
      const full = join(root, path);
      const entry = lstatSync(full);
      if (entry.isDirectory()) {
        directories.push(path);
        walk(path);
      } else {
        regular(full);
        if (!windows && (entry.mode & 0o077)) throw Error("Nonprivate output");
        if (path === report) continue;
        const { bytes, sha256, secret } = scan(full);
        if (secret) throw Error("Sensitive staged data");
        files.push({ path, bytes, sha256 });
      }
    }
  }
  walk("");
  return { files, directories };
}
