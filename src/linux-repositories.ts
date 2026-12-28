// Offline only. In particular, do not import host, writer or project adapters.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  readSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

const windows = process.platform === "win32";
const oid = /^[a-f0-9]{40}$/;
const job = /^[-a-z0-9]{1,90}$/;
const project = /^[a-z][a-z0-9-]{0,35}\.git$/;
const sha256 = (value: string | Buffer) =>
  createHash("sha256").update(value).digest("hex");

function requireSafe(ok: unknown, reason: string): asserts ok {
  if (!ok) throw Error(reason);
}

function directory(path: string) {
  mkdirSync(path, { mode: 0o700 });
}

function write(path: string, text: string) {
  writeFileSync(path, text, { mode: 0o600, flag: "wx" });
}

function component(name: string) {
  requireSafe(
    name && name !== "." && name !== ".." &&
      !/[\x00-\x1f\x7f\\/:\uFFFD]/.test(name) && !/[ .]$/.test(name) &&
      !/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name),
    "Unsafe path component",
  );
}

function checkRoot(path: string, create: boolean) {
  requireSafe(
    isAbsolute(path) && resolve(path) === path && dirname(path) !== path &&
      (!windows || /^[A-Za-z]:\\/.test(path)),
    "Expected a canonical absolute path",
  );
  const parts = [];
  for (let p = path; dirname(p) !== p; p = dirname(p)) parts.push(p);
  for (const part of parts.reverse()) {
    component(relative(dirname(part), part));
    if (!create || part !== path)
      requireSafe(lstatSync(part).isDirectory(), "Unsafe directory or link");
  }
}

function inside(root: string, path: string) {
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep);
}

// Keep the source frozen and privately mounted throughout. Check each directory
// before descent, including paths to files that are deliberately never imported.
function hashes(path: string, size: number, work: boolean, output?: number) {
  const hash = createHash("sha256");
  const blob = work ? createHash("sha1").update("blob " + size + "\0") : null;
  const buffer = Buffer.allocUnsafe(Math.min(size + 1, 256 * 1024));
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    let total = 0;
    for (;;) {
      const n = readSync(fd, buffer);
      if (!n) break;
      total += n;
      if (output !== undefined) {
        let offset = 0;
        while (offset < n) {
          const written = writeSync(output, buffer, offset, n - offset);
          requireSafe(written > 0, "Incomplete copy");
          offset += written;
        }
      }
      hash.update(buffer.subarray(0, n));
      blob?.update(buffer.subarray(0, n));
    }
    requireSafe(total === size, "Size changed during migration");
    return { hash: hash.digest("hex"), blob: blob?.digest("hex") };
  } finally {
    closeSync(fd);
  }
}

type Entry = {
  path: string;
  size: number;
  mode: number;
  hash: string;
  blob: string | undefined;
};

function inventory(root: string) {
  const byPath = new Map<string, Entry>();
  const ordered: Entry[] = [];
  const directories = new Map<string, { names: string[]; start: number; end: number }>();
  const device = lstatSync(root).dev;
  function record(entry: Entry) {
    byPath.set(entry.path, entry);
    ordered.push(entry);
  }
  function visit(path: string) {
    const full = join(root, path);
    const stat = lstatSync(full);
    requireSafe(stat.dev === device, "Unexpected mount");
    if (stat.isDirectory()) {
      record({ path, size: 0, mode: 0, hash: "", blob: undefined });
      const names = readdirSync(full).sort();
      const start = ordered.length;
      const seen = new Set<string>();
      for (const name of names) {
        component(name);
        requireSafe(!seen.has(name.toLowerCase()), "Case collision");
        seen.add(name.toLowerCase());
        visit(path + "/" + name);
      }
      // Descendants form one contiguous range in the original digest order.
      directories.set(path, { names, start, end: ordered.length });
    } else {
      requireSafe(stat.isFile() && stat.nlink === 1, "Unexpected link or special file");
      record({
        path, size: stat.size, mode: stat.mode & 0o100,
        ...hashes(full, stat.size, path.startsWith("work/")),
      });
    }
  }
  visit("repos");
  visit("work");
  for (const top of ["repos", "work"])
    requireSafe(!byPath.get(top)!.hash, "Missing backup directory");
  return {
    byPath, ordered,
    children(path: string) {
      return directories.get(path)?.names ?? [];
    },
    *descendants(path: string) {
      const range = directories.get(path);
      if (!range) return;
      for (let i = range.start; i < range.end; i++) yield ordered[i]!;
    },
  };
}

type Inventory = ReturnType<typeof inventory>;

function digest(entries: Entry[]) {
  const hash = createHash("sha256");
  for (const { path, hash: sum, size, mode } of entries)
    hash.update(JSON.stringify([path, sum, size, mode]) + "\n");
  return hash.digest("hex");
}

function read(root: string, entries: Inventory, path: string) {
  const entry = entries.byPath.get(path);
  requireSafe(entry?.hash && entry.size <= 4096, "Missing or invalid metadata " + path);
  const bytes = readFileSync(join(root, path));
  requireSafe(sha256(bytes) === entry.hash, "Changed metadata " + path);
  return bytes.toString("utf8").replace(/\r?\n$/, "");
}

function copy(root: string, stage: string, entry: Entry, target = entry.path) {
  const dest = join(stage, target);
  if (!entry.hash) return directory(dest);
  // Create private files without inheriting source ownership or special bits.
  const mode = target.startsWith("work/") && entry.mode ? 0o700 : 0o600;
  const output = openSync(dest, "wx", mode);
  try {
    const source = hashes(join(root, entry.path), entry.size, false, output);
    requireSafe(source.hash === entry.hash, "Changed source " + entry.path);
  } finally {
    closeSync(output);
  }
  requireSafe(
    hashes(dest, entry.size, false).hash === entry.hash,
    "Copy digest mismatch " + entry.path,
  );
}

// No repository discovery, helpers, inherited GIT_* overrides or user config.
// The only repository Git sees is the allowlisted copy. Never run from work/.
function git(repo: string, args: string[], index?: string) {
  const result = spawnSync(
    windows ? "C:\\Program Files\\Git\\cmd\\git.exe" : "/usr/bin/git",
    ["--git-dir=" + repo, "--no-replace-objects", ...args],
    {
      cwd: dirname(repo),
      env: {
        ...(windows ? { SystemRoot: process.env.SystemRoot } : {}),
        PATH: windows ? "" : "/usr/bin:/bin",
        TMPDIR: dirname(repo),
        TMP: dirname(repo),
        TEMP: dirname(repo),
        HOME: dirname(repo),
        XDG_CONFIG_HOME: dirname(repo),
        LC_ALL: "C",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: windows ? "NUL" : "/dev/null",
        GIT_ATTR_NOSYSTEM: "1",
        GIT_TERMINAL_PROMPT: "0",
        GIT_ALLOW_PROTOCOL: "",
        GIT_NO_LAZY_FETCH: "1",
        GIT_OPTIONAL_LOCKS: "0",
        ...(index ? { GIT_INDEX_FILE: index } : {}),
      },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      timeout: 300_000,
      maxBuffer: 64 * 1024 * 1024,
    },
  );
  requireSafe(
    !result.error && result.status === 0 && !result.stderr.length,
    "Git verification failed or warned during " + args[0],
  );
  return result.stdout;
}

function lines(bytes: Buffer) {
  const text = bytes.toString("utf8");
  requireSafe(Buffer.from(text).equals(bytes), "Invalid UTF-8 metadata");
  return text.split("\n").filter(Boolean);
}

function refName(name: string) {
  requireSafe(
    /^refs\/[a-zA-Z0-9_/-][a-zA-Z0-9_./-]*$/.test(name) &&
      !name.startsWith("refs/replace/") &&
      !name.split("/").some((part) =>
        !part || part.startsWith(".") || part.endsWith(".lock") ||
        part.endsWith(".") || part.includes("..")),
    "Unsupported reference name",
  );
  return name;
}

function verifyRefs(repo: string, files: Entry[], prefix: string) {
  // Git can silently omit malformed loose refs. Build a second inventory from
  // the verified bytes, taking loose overrides of packed refs into account.
  const refs = new Map<string, string>();
  if (files.some((e) => e.path === prefix + "packed-refs")) {
    for (const line of lines(readFileSync(join(repo, "packed-refs")))) {
      if (line.startsWith("#") || /^\^[a-f0-9]{40}$/.test(line)) continue;
      const match = /^([a-f0-9]{40}) (refs\/.+)$/.exec(line);
      requireSafe(match && !refs.has(match[2]!), "Invalid packed reference");
      refs.set(refName(match[2]!), match[1]!);
    }
  }
  for (const file of files) {
    const name = file.path.slice(prefix.length);
    if (!file.hash || !name.startsWith("refs/")) continue;
    requireSafe(file.size <= 42, "Invalid loose reference length");
    const value = readFileSync(join(repo, name), "utf8").replace(/\r?\n$/, "");
    requireSafe(oid.test(value), "Unsupported loose reference");
    refs.set(refName(name), value);
  }
  const listing = lines(git(repo, ["for-each-ref", "--format=%(objectname) %(refname)"]));
  requireSafe(
    listing.length === refs.size &&
      listing.every((row) => refs.get(row.slice(41)) === row.slice(0, 40)),
    "Reference inventory mismatch",
  );
  return refs;
}

function snapshots(repo: string, refs: Map<string, string>) {
  const result = [];
  for (const [ref, commit] of refs) {
    if (!ref.startsWith("refs/conductor/")) continue;
    const [, , kind, id, ...extra] = ref.split("/");
    requireSafe(
      (kind === "builds" || kind === "partial") && id && job.test(id) && !extra.length,
      "Unknown Conductor reference",
    );
    requireSafe(git(repo, ["cat-file", "-t", commit]).toString().trim() === "commit",
      "Snapshot must directly name a commit");
    const [tree, base, ...other] = git(repo, [
      "show", "-s", "--no-show-signature", "--format=%T %P", commit,
    ]).toString().trim().split(" ");
    requireSafe(tree && oid.test(tree) && base && oid.test(base) && !other.length,
      "Expected a single-parent snapshot");
    // Match candidates.ts, including UTF-8 decoding before hashing.
    const patch = git(repo, [
      "diff", "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames",
      "--abbrev=7", base, commit, "--",
    ]).toString("utf8");
    requireSafe(patch.length, "Empty snapshot");
    result.push({ ref, commit, tree, base, patchSha256: sha256(patch) });
  }
  return result;
}

// Git can read the objects without validating their expiry metadata. Check the
// staged SHA-1 mtimes v1 file explicitly before accepting a cruft pack.
function verifyCruft(repo: string, stem: string, packSize: number, mtimesSize: number) {
  const pack = join(repo, stem + ".pack");
  const header = Buffer.alloc(12);
  const checksum = Buffer.alloc(20);
  const fd = openSync(pack, "r");
  try {
    requireSafe(packSize >= 32 &&
      readSync(fd, header) === 12 && header.readUInt32BE(0) === 0x5041434b && // PACK
      readSync(fd, checksum, 0, 20, packSize - 20) === 20 &&
      checksum.toString("hex") === stem.slice(-40), "Invalid cruft pack " + stem);
  } finally {
    closeSync(fd);
  }
  const count = header.readUInt32BE(8);
  // One big-endian uint32 per object, followed by the pack and file checksums.
  requireSafe(mtimesSize === 12 + 4 * count + 40, "Invalid mtimes length " + stem);
  const times = openSync(join(repo, stem + ".mtimes"), "r");
  try {
    requireSafe(readSync(times, header) === 12 &&
      header.readUInt32BE(0) === 0x4d544d45 && // MTME
      header.readUInt32BE(4) === 1 && header.readUInt32BE(8) === 1,
      "Invalid mtimes header " + stem);
    const hash = createHash("sha1").update(header);
    const buffer = Buffer.allocUnsafe(Math.min(count * 4, 256 * 1024));
    for (let left = count * 4; left > 0;) {
      const n = readSync(times, buffer, 0, Math.min(left, buffer.length), null);
      requireSafe(n > 0, "Truncated mtimes " + stem);
      hash.update(buffer.subarray(0, n));
      left -= n;
    }
    const trailer = Buffer.alloc(40);
    requireSafe(readSync(times, trailer) === 40 &&
      trailer.subarray(0, 20).equals(checksum) &&
      hash.update(checksum).digest().equals(trailer.subarray(20)),
      "Invalid mtimes checksum " + stem);
  } finally {
    closeSync(times);
  }
  // Recompute the pack and compare the entire corresponding index, including
  // object IDs and offsets. Keep the normal strict fsck for the whole mirror.
  git(repo, ["index-pack", "--verify", pack]);
}

function repository(root: string, stage: string, entries: Inventory, name: string) {
  const base = "repos/" + name;
  const prefix = base + "/";
  const repo = join(stage, "repos", name);
  directory(repo);
  write(join(repo, "config"),
    "[core]\n\tbare = true\n\thooksPath = /dev/null\n\tfsmonitor = false\n" +
    "[gc]\n\tauto = 0\n[protocol]\n\tallow = never\n");
  const copied = [];
  const cruft = [];
  let objects = 0;
  for (const file of entries.descendants(base)) {
    const path = file.path.slice(prefix.length);
    // Older Git templates create this empty directory. Check every child as usual.
    if (path === "branches" && !file.hash) continue;
    if (/^(config|description|FETCH_HEAD|ORIG_HEAD)$/.test(path) ||
        /^(hooks|logs|worktrees)(\/|$)/.test(path) ||
        /^info(\/(exclude|refs|attributes))?$/.test(path) ||
        /^objects\/info(\/(packs|commit-graph|commit-graphs(\/.+)?))?$/.test(path) ||
        /^objects\/pack\/(multi-pack-index|pack-[a-f0-9]{40}\.(rev|bitmap))$/.test(path))
      continue;

    if (!file.hash) {
      requireSafe(/^(objects(\/(pack|[a-f0-9]{2}))?|refs(\/.+)?)$/.test(path),
        "Unexpected repository directory " + path);
    } else if (/^objects\/[a-f0-9]{2}\/[a-f0-9]{38}$/.test(path)) {
      objects++;
    } else if (/^objects\/pack\/pack-[a-f0-9]{40}\.(idx|pack|keep|mtimes)$/.test(path)) {
      const stem = file.path.slice(0, file.path.lastIndexOf("."));
      const pack = entries.byPath.get(stem + ".pack");
      requireSafe(entries.byPath.get(stem + ".idx")?.hash && pack?.hash, "Incomplete pack");
      if (path.endsWith(".mtimes"))
        cruft.push({ stem: stem.slice(prefix.length), packSize: pack.size, mtimesSize: file.size });
      if (path.endsWith(".pack")) objects++;
    } else {
      requireSafe(/^(HEAD|packed-refs|shallow|refs\/.+)$/.test(path),
        "Unsupported repository metadata " + path);
    }
    if (path === "packed-refs" || path === "shallow")
      requireSafe(file.size <= 64 * 1024 * 1024, "Oversized reference metadata");
    if (path.startsWith("refs/")) refName(path);
    copy(root, stage, file);
    copied.push(file);
  }
  requireSafe(objects, "Missing object database");
  for (const { stem, packSize, mtimesSize } of cruft)
    verifyCruft(repo, stem, packSize, mtimesSize);
  const head = read(root, entries, prefix + "HEAD");
  if (!oid.test(head)) {
    requireSafe(head.startsWith("ref: refs/heads/"), "Invalid bare HEAD");
    refName(head.slice(5));
  }
  const refs = verifyRefs(repo, copied, prefix);
  requireSafe(oid.test(head) || refs.has(head.slice(5)), "Unresolved bare HEAD");
  const shallow = entries.byPath.has(prefix + "shallow")
    ? lines(readFileSync(join(repo, "shallow"))) : [];
  for (const id of shallow)
    requireSafe(oid.test(id), "Invalid shallow boundary");
  git(repo, ["fsck", "--full", "--strict", "--no-dangling", "--no-reflogs"]);
  const commit = git(repo, ["rev-parse", "--verify", "HEAD^{commit}"]).toString().trim();
  requireSafe(commit === (refs.get(head.slice(5)) ?? head), "Bare HEAD mismatch");
  for (const id of shallow)
    requireSafe(git(repo, ["cat-file", "-t", id]).toString().trim() === "commit",
      "Missing shallow commit");
  return {
    project: name.slice(0, -4), head: commit, shallow,
    filesSha256: digest(copied), refs: Object.fromEntries(refs),
    snapshots: snapshots(repo, refs),
  };
}

// Both pointers are inert strings. Match their old root and exact suffixes.
// Never join an old path to a local path or pass one to Git.
function pointerPath(pointer: string) {
  // A backslash is a literal character on POSIX, never a separator.
  const path = /^[a-zA-Z]:[\\/]/.test(pointer) ? pointer.replaceAll("\\", "/") : pointer;
  requireSafe(/^(?:[a-zA-Z]:)?\/[^/]/.test(path), "Invalid worktree pointer");
  const parts = path.replace(/^(?:[a-zA-Z]:)?\//, "").split("/");
  for (const part of parts) component(part);
  return path;
}

function oldRoot(path: string, suffix: string) {
  requireSafe(path.endsWith("/" + suffix), "Invalid worktree pointer");
  return path.slice(0, -suffix.length);
}

function link(root: string, entries: Inventory, id: string) {
  const pointer = read(root, entries, "work/" + id + "/.git");
  requireSafe(pointer.startsWith("gitdir: "), "Invalid gitfile");
  const path = pointerPath(pointer.slice(8));
  const parts = path.split("/");
  const name = parts.at(-3)!;
  const admin = parts.at(-1)!;
  requireSafe(project.test(name) && job.test(admin), "Invalid worktree identity");
  const key = "repos/" + name + "/worktrees/" + admin;
  const original = oldRoot(path, key);
  const back = pointerPath(read(root, entries, key + "/gitdir"));
  requireSafe(oldRoot(back, "work/" + id + "/.git") === original &&
    read(root, entries, key + "/commondir") === "../..",
    "Conflicting worktree links");
  const head = read(root, entries, key + "/HEAD");
  requireSafe(oid.test(head), "Expected detached HEAD");
  requireSafe(entries.children(key).every((f) =>
    ["HEAD", "commondir", "gitdir", "index", "logs", "ORIG_HEAD", "refs"].includes(f)),
    "Additional worktree administration state");
  for (const entry of entries.descendants(key + "/refs"))
    requireSafe(!entry.hash, "Additional worktree administration state");
  return { name, admin, key, head };
}

function compareFiles(repo: string, head: string, prefix: string, files: Entry[]) {
  const tree = git(repo, ["ls-tree", "-rz", head]);
  const text = tree.toString("utf8");
  requireSafe(Buffer.from(text).equals(tree), "Invalid tree encoding");
  const tracked = new Map<string, { blob: string; executable: boolean }>();
  for (const line of text.split("\0").filter(Boolean)) {
    const match = /^(100644|100755) blob ([a-f0-9]{40})\t(.+)$/.exec(line);
    requireSafe(match, "Unsupported tree entry");
    const path = match[3]!;
    for (const part of path.split("/")) component(part);
    tracked.set(path, { blob: match[2]!, executable: match[1] === "100755" });
  }
  let modified = 0;
  let untracked = 0;
  let modeChanges = 0;
  for (const file of files) {
    if (!file.hash) continue;
    const name = file.path.slice(prefix.length);
    const item = tracked.get(name);
    if (!item) untracked++;
    else {
      if (item.blob !== file.blob) modified++;
      if (!windows && item.executable !== !!file.mode) modeChanges++;
      tracked.delete(name);
    }
  }
  return { modified, untracked, deleted: tracked.size, modeChanges };
}

function rebuild(
  root: string, stage: string, entries: Inventory, id: string,
  files: Entry[], verified: Set<string>,
) {
  const { name, admin, key, head } = link(root, entries, id);
  requireSafe(verified.has(name), "Repository unverified");
  const repo = join(stage, "repos", name);
  const work = join(stage, "work", id);
  const dest = join(stage, key);
  requireSafe(git(repo, ["cat-file", "-t", head]).toString().trim() === "commit",
    "Detached HEAD is not a commit");
  const changes = compareFiles(repo, head, "work/" + id + "/", files);

  // Keep any staged changes as private evidence. Do not install untrusted
  // index extensions, cache flags or paths. read-tree never checks out files.
  const original = entries.byPath.get(key + "/index");
  requireSafe(original?.hash && original.size <= 64 * 1024 * 1024,
    "Missing or oversized worktree index");
  const evidence = "indexes/" + id;
  copy(root, stage, original, evidence);
  const index = readFileSync(join(stage, evidence));
  requireSafe(index.length >= 32 && index.subarray(0, 4).equals(Buffer.from("DIRC")) &&
    createHash("sha1").update(index.subarray(0, -20)).digest().equals(index.subarray(-20)),
    "Invalid index checksum");
  const list = ["ls-files", "--stage", "-v", "-z"];
  const saved = git(repo, list, join(stage, evidence));
  // Detached heads may be unreachable from every bare ref. Include them and
  // saved index entries explicitly, even when the working files look clean.
  git(repo, ["fsck", "--connectivity-only", "--no-dangling", "--no-reflogs",
    "--cache", head], join(stage, evidence));
  const rebuilt = join(dest, "index");
  directory(dest);
  git(repo, ["read-tree", head], rebuilt);
  // ls-files can show intent-to-add exactly like a tracked empty blob.
  // Excluding those entries from the cached diff exposes the staged deletion.
  const indexChanged = !saved.equals(git(repo, list, rebuilt)) ||
    git(repo, [
      "diff", "--cached", "--ita-invisible-in-index", "--name-only", "-z",
      "--no-renames", "--no-ext-diff", "--no-textconv", head, "--",
    ], join(stage, evidence)).length > 0;

  write(join(dest, "HEAD"), head + "\n");
  write(join(dest, "commondir"), "../..\n");
  write(join(dest, "gitdir"), join(work, ".git").replaceAll("\\", "/") + "\n");
  write(join(work, ".git"), "gitdir: " + dest.replaceAll("\\", "/") + "\n");
  return {
    project: name.slice(0, -4), admin, head, changes, indexChanged,
    indexSha256: original.hash,
  };
}

type Work = {
  id: string;
  filesSha256: string;
  linked?: ReturnType<typeof rebuild>;
};

function reason(error: unknown) {
  return error instanceof Error && !("code" in error) ? error.message : "File operation failed";
}

export function stageRepositories(backup: string, stage: string, expected?: string) {
  checkRoot(backup, false);
  checkRoot(stage, true);
  // Case folding and short names can hide containment from path comparisons.
  const input = lstatSync(backup, { bigint: true });
  for (let dir = dirname(stage); ; dir = dirname(dir)) {
    const parent = lstatSync(dir, { bigint: true });
    if (parent.dev === input.dev && parent.ino === input.ino)
      throw Error("Overlapping paths (same directory identity)");
    if (dirname(dir) === dir) break;
  }
  requireSafe(!inside(backup, stage) && !inside(stage, backup), "Overlapping paths");
  requireSafe(expected === undefined || /^[a-f0-9]{64}$/.test(expected), "Invalid expected SHA-256");
  directory(stage);
  write(join(stage, "STOP"), "Offline repository staging\n");
  const holds: { target: string; reason: string }[] = [];
  const repositories: ReturnType<typeof repository>[] = [];
  const worktrees: Work[] = [];
  let sourceSha256 = "";
  try {
    const entries = inventory(backup);
    sourceSha256 = digest(entries.ordered);
    requireSafe(!expected || sourceSha256 === expected, "Backup digest mismatch");
    directory(join(stage, "repos"));
    directory(join(stage, "work"));
    directory(join(stage, "indexes"));
    const verified = new Set<string>();
    const unmatched = new Set<string>();
    const names = entries.children("repos");
    requireSafe(names.length, "No repositories");
    for (const name of names) {
      const path = "repos/" + name;
      try {
        requireSafe(project.test(name) && !entries.byPath.get(path)!.hash, "Invalid project");
        requireSafe(!entries.byPath.get(path + "/worktrees")?.hash, "Invalid worktrees directory");
        for (const admin of entries.children(path + "/worktrees"))
          unmatched.add(path + "/worktrees/" + admin);
        repositories.push(repository(backup, stage, entries, name));
        directory(join(stage, path, "worktrees"));
        verified.add(name);
      } catch (error) {
        holds.push({ target: path, reason: reason(error) });
      }
    }

    for (const id of entries.children("work")) {
      const path = "work/" + id;
      try {
        requireSafe(job.test(id) && !entries.byPath.get(path)!.hash, "Invalid worktree ID");
        const files = [];
        for (const file of entries.descendants(path))
          if (file.path !== path + "/.git") files.push(file);
        requireSafe(entries.byPath.get(path + "/.git")?.hash &&
          files.every((file) => !file.path.split("/").some((part) =>
            /^(\.git|git~\d+)$/i.test(part))),
          "Missing gitfile or nested repository");
        directory(join(stage, path));
        for (const file of files) copy(backup, stage, file);
        const work: Work = { id, filesSha256: digest(files) };
        worktrees.push(work);
        const linked = rebuild(backup, stage, entries, id, files, verified);
        work.linked = linked;
        unmatched.delete("repos/" + linked.project + ".git/worktrees/" + linked.admin);
        if (linked.indexChanged || Object.values(linked.changes).some(Boolean))
          holds.push({ target: path, reason: "Index or worktree differs from HEAD" });
      } catch (error) {
        holds.push({ target: path, reason: reason(error) });
      }
    }
    for (const target of unmatched)
      holds.push({ target, reason: "Unmatched worktree registration" });
  } catch (error) {
    holds.push({ target: "backup", reason: reason(error) });
  }
  const report = {
    status: holds.length ? "held" : "staged",
    sourceSha256, repositories, worktrees, holds,
  };
  write(join(stage, "repositories.json"), JSON.stringify(report, null, 2) + "\n");
  return report;
}

if (import.meta.main) {
  try {
    const [from, backup, to, stage, flag, expected, ...extra] = process.argv.slice(2);
    requireSafe(process.platform === "linux", "Linux required");
    requireSafe(from === "--offline-backup" && backup && to === "--stage" && stage &&
      (flag === undefined || (flag === "--expect-sha256" && expected)) && !extra.length,
      "Expected --offline-backup PATH --stage NEW_PATH [--expect-sha256 HEX]");
    const report = stageRepositories(backup, stage, expected);
    console.log(JSON.stringify({ status: report.status, holds: report.holds.length }));
    if (report.holds.length) process.exitCode = 2;
  } catch (error) {
    console.error(reason(error));
    process.exitCode = 1;
  }
}
