import { isolatedEngine } from "./registry.ts";
import { enginePins } from "../adapters/engine.ts";
import { join } from "node:path";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { isUtf8 } from "node:buffer";
import {
  mkdirSync,
  lstatSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { env, run, root } from "./host.ts";
import { checkMigrationExport } from "./migrations.ts";
import { checkTask, creates, newTestFile, type Task } from "./policy.ts";

// Docker Desktop may still be starting when the login trigger fires.
// Check the exact local image without pulling or executing it.
export function imageReady(task: Task) {
  checkTask(task);
  if (task.kind !== "build") return false;
  try {
    if (isolatedEngine(task.project)) {
      if (
        run(
          "docker",
          ["image", "inspect", "--format", "{{.Os}}", enginePins().tag],
          root,
          10000,
        ) !== "linux"
      )
        return false;
    }
    return (
      run(
        "docker",
        [
          "image",
          "inspect",
          "--format",
          "{{.Os}}",
          "conductor-" + task.project + ":" + task.base,
        ],
        root,
        10000,
      ) === "linux"
    );
  } catch {
    return false;
  }
}

export type GuestImages = { id: string; engine: string };
export class UncertainGuest extends Error {}
export const guestUnavailable = "Guest infrastructure unavailable before launch";

function failedBeforeLaunch(error: unknown, pinned: boolean) {
  if (!(error instanceof Error)) return false;
  const failure = error as Error & {
    syscall?: string;
    code?: string | number;
    killed?: boolean;
    signal?: string | null;
    stdout?: string;
  };
  // A busy host can refuse to spawn PowerShell at all. Once spawned, only
  // start.ps1's explicit probe result for a pinned image permits a retry.
  if (failure.killed || failure.signal) return false;
  return (
    (failure.syscall === "spawn pwsh" &&
      typeof failure.code === "string" &&
      ["EAGAIN", "EMFILE", "ENFILE", "ENOMEM"].includes(failure.code)) ||
    (pinned &&
      failure.code === 75 &&
      failure.killed === false &&
      failure.signal === null &&
      typeof failure.stdout === "string" &&
      failure.stdout.trim() === "conductor-image-probe-failed")
  );
}

export function checkGuestImages(t: Task, images: GuestImages) {
  const id = /^sha256:[a-f0-9]{64}$/;
  if (
    !id.test(images.id) ||
    (isolatedEngine(t.project) ? !id.test(images.engine) : images.engine !== "")
  )
    throw Error("Expected exact validation image identities");
}

export async function inWorker<T>(
  task: Task,
  fn: (id: string) => Promise<T>,
  candidate: string[] = [],
  images?: GuestImages,
) {
  checkTask(task);
  if (task.kind !== "build") throw Error("Expected a build");
  if (candidate.some((file) => !task.paths.includes(file)))
    throw Error("Unapproved candidate");
  if (isolatedEngine(task.project) && !images)
    throw Error("Missing approved worker and engine identities");
  if (images) checkGuestImages(task, images);
  let id: string;
  try {
    id = await launchWorker(task, candidate, images);
  } catch (error) {
    if (!failedBeforeLaunch(error, !!images))
      throw new UncertainGuest("Guest launch unconfirmed");
    // Only pinned launches issue the infrastructure retry signal.
    if (!images) throw error;
    throw Error(guestUnavailable);
  }
  try {
    return await fn(id);
  } finally {
    try {
      stopWorker(task, id);
    } catch {
      throw new UncertainGuest("Guest cleanup unconfirmed");
    }
  }
}

async function launchWorker(
  task: Task,
  candidate: string[],
  images?: GuestImages,
) {
  // Waiting for a cold VM must not block other model streams and heartbeats.
  const { stdout } = await promisify(execFile)(
    "pwsh",
    [
      "-NoProfile",
      "-NonInteractive",
      "-File",
      join(root, "validation/start.ps1"),
      "-Project",
      task.project,
      "-Worktree",
      task.id,
      "-Base",
      task.base,
      ...(images ? ["-ImageId", images.id] : []),
      ...(images?.engine ? ["-EngineId", images.engine] : []),
      ...(task.manual || task.work ? ["-Manual"] : []),
      ...(isolatedEngine(task.project) &&
      task.paths.some((p) => p.startsWith("infra/"))
        ? ["-Tofu"]
        : []),
      ...(candidate.length ? ["-Candidate", candidate.join(",")] : []),
      ...removalArgs(task, candidate),
    ],
    {
      cwd: root,
      env: env(),
      windowsHide: true,
      timeout: 120000,
      encoding: "utf8",
    },
  );
  const id = stdout.trim();
  if (!/^[a-f0-9]{64}$/.test(id)) throw Error("Invalid worker ID");
  return id;
}

function stopWorker(task: Task, id: string) {
  try {
    if (isolatedEngine(task.project)) {
      const vm = run("docker", [
        "ps",
        "-q",
        "--no-trunc",
        "--filter",
        "label=conductor.engine=" + id,
      ]);
      if (!/^[a-f0-9]{64}$/.test(vm))
        throw Error("Missing dedicated test engine");
      run("docker", ["stop", "--timeout", "2", vm]);
    }
  } finally {
    run("docker", ["stop", "--timeout", "2", id]);
  }
}

function removalArgs(t: Task, paths: string[]) {
  const removed = paths.filter((p) => t.remove?.includes(p));
  return removed.length ? ["-Removals", removed.join(",")] : [];
}

export function guestRemovals(
  id: string,
  paths: string[],
  mode: "remove" | "absent",
  execute = run,
) {
  if (!paths.length) return;
  const receipt = execute("docker", [
    "exec",
    "-w",
    "/source",
    id,
    "python3",
    "-I",
    "-c",
    readFileSync(join(root, "validation/removals.py"), "utf8"),
    mode,
    ...paths,
  ]);
  if (receipt !== "verified " + paths.length)
    throw Error("Guest deletion mismatch");
}

export function exportWorker(
  task: Task,
  cwd: string,
  id: string,
  files = task.paths,
  images?: GuestImages,
) {
  checkTask(task);
  if (
    task.kind !== "build" ||
    !files.length ||
    files.some((p) => !task.paths.includes(p)) ||
    !/^[a-f0-9]{64}$/.test(id)
  )
    throw Error("Expected a build worker");
  if (images) checkGuestImages(task, images);
  const tag = "conductor-" + task.project + ":" + task.base;
  const folder = run("pwsh", [
    "-NoProfile",
    "-File",
    join(root, "validation/save.ps1"),
    "-Container",
    id,
    ...(images ? ["-ImageId", images.id, "-WorkerTag", tag] : []),
    "-Files",
    files.join(","),
    ...removalArgs(task, files),
    ...(task.manual || task.work ? ["-Manual"] : []),
  ]);
  if (readFileSync(join(folder, "base.txt"), "utf8").trim() !== tag)
    throw Error("Worker revision mismatch");
  const edits = files.map((file) => {
    const dest = sourceDestination(cwd, file, creates(task, file));
    if (task.remove?.includes(file)) {
      const before = readFileSync(dest);
      if (before.length > 1048576 || before.includes(0) || !isUtf8(before))
        throw Error("Expected removable UTF-8 source");
      return { file, dest, bytes: undefined, create: false };
    }
    const bytes = readFileSync(join(folder, file));
    return { file, dest, bytes, create: creates(task, file) };
  });
  // Conflict repairs export only the unresolved files. Clean replayed
  // files are already on the host and form part of the same change.
  checkMigrationExport(
    task,
    task.paths,
    (path) =>
      edits.find((edit) => edit.file === path)?.bytes ??
      readFileSync(sourceDestination(cwd, path, false)),
    cwd,
  );
  for (const { dest, bytes, create } of edits) {
    if (bytes === undefined) unlinkSync(dest);
    else writeFileSync(dest, bytes, { flag: create ? "wx" : "w" });
  }
}

// Called only for paths accepted by checkTask.
export function sourceDestination(
  cwd: string,
  file: string,
  create = newTestFile(file),
) {
  let dir = cwd;
  for (const part of file.split("/").slice(0, -1)) {
    dir = join(dir, part);
    if (create && !lstatSync(dir, { throwIfNoEntry: false })) mkdirSync(dir);
    if (!lstatSync(dir).isDirectory()) throw Error("Invalid source directory");
  }
  const dest = join(cwd, file);
  const entry = lstatSync(dest, { throwIfNoEntry: false });
  if (create ? entry !== undefined : !entry?.isFile() || entry.nlink !== 1)
    throw Error("Expected a new test or a regular existing source file");
  return dest;
}
// A verification guest is prepared during the build. It receives only exact
// candidate bytes, is used once and is torn down even on cancellation.
export function prewarm(t: Task, images?: GuestImages) {
  let resume!: (value: ((id: string) => Promise<void>) | undefined) => void;
  const gate = new Promise<((id: string) => Promise<void>) | undefined>((r) => {
    resume = r;
  });
  const ready = inWorker(
    t,
    async (id) => {
      const fn = await gate;
      if (fn) await fn(id);
    },
    [],
    images,
  );
  ready.catch(() => {}); // consumed on use or cancellation
  return {
    async use(fn: (id: string) => Promise<void>) {
      resume(fn);
      await ready;
    },
    async dispose() {
      resume(undefined);
      try {
        await ready;
      } catch (error) {
        // An unused baseline can fail before launch. An unconfirmed guest
        // must still block retries, even when the primary turn failed first.
        if (error instanceof UncertainGuest) throw error;
      }
    },
  };
}
export function copyCandidate(
  id: string,
  t: Task,
  source: string | ReadonlyMap<string, Buffer>,
  paths: string[],
) {
  if (!/^[a-f0-9]{64}$/.test(id)) throw Error("Invalid guest");
  checkTask(t);
  if (paths.some((path) => !t.paths.includes(path) || t.remove?.includes(path)))
    throw Error("Unexpected warm input");
  if (t.remove?.length) guestRemovals(id, t.remove, "remove");
  for (const path of paths) {
    const bytes =
      typeof source === "string"
        ? readFileSync(join(source, path))
        : source.get(path);
    if (!bytes) throw Error("Missing candidate file");
    const result = execFileSync(
      "docker",
      [
        "exec",
        "-i",
        "-w",
        "/source",
        id,
        "sh",
        "-ec",
        'case "$1" in */*) mkdir -p -- "${1%/*}" ;; esac; test ! -L "$1"; cat > "$1"; cat "$1"',
        "copy",
        path,
      ],
      {
        env: env(),
        cwd: root,
        windowsHide: true,
        stdio: "pipe",
        timeout: 20000,
        input: bytes,
        maxBuffer: 3000000,
      },
    );
    if (!bytes.equals(result)) throw Error("Warm guest mismatch");
  }
}
