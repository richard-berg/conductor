import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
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

// The launcher needs the real data path even while a release is being
// validated. Never edit its manifest or import the staged host in this process.
export function checkRelease(folder: string, version: string, storage: string) {
  const files = JSON.parse(
    readFileSync(join(folder, "inventory.json"), "utf8"),
  );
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
    if (!Object.hasOwn(files, "release.json")) throw Error("Missing manifest");
    if (
      !Object.keys(files).some((name) =>
        /^test[\\/][^\\/]+\.test\.ts$/.test(name),
      )
    )
      throw Error("Missing release tests");
    for (const [name, hash] of Object.entries(files)) {
      if (
        name
          .split(/[\\/]/)
          .some((p) => !p || p === "." || p === ".." || p.includes(":"))
      )
        throw Error("Invalid release path");
      const bytes = readFileSync(join(folder, name));
      if (
        createHash("sha256").update(bytes).digest("hex") !==
        String(hash).toLowerCase()
      )
        throw Error("Release checksum mismatch");
      const path = join(cwd, name);
      mkdirSync(dirname(path), { recursive: true });
      if (name === "release.json") {
        const manifest = JSON.parse(bytes.toString("utf8"));
        if (
          manifest.version !== version ||
          !isAbsolute(manifest.data) ||
          resolve(manifest.data) !== resolve(storage)
        )
          throw Error("Unexpected release version or data directory");
        writeFileSync(path, JSON.stringify({ ...manifest, data }), {
          flag: "wx",
        });
      } else writeFileSync(path, bytes, { flag: "wx" });
    }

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
    node(
      "--input-type=module",
      "-e",
      `
      import {snapshot} from "./src/dashboard.ts";
      import {Queue} from "./src/state.ts";
      import {readFileSync} from "node:fs";
      const q = new Queue(":memory:");
      try { snapshot(q); } finally { q.db.close(); }
      JSON.parse(readFileSync("result.schema.json", "utf8"));
    `,
    );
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

if (import.meta.main)
  checkRelease(process.cwd(), process.argv[2]!, process.argv[3]!);
