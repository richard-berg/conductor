import { randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { admitWriter, data, installed, selectedRelease } from "./writer.ts";
import { cutoff } from "./policy.ts";

export function savePrivate(path: string, value: unknown) {
  const temp = path + "." + randomUUID();
  writeFileSync(temp, JSON.stringify(value), { flag: "wx", mode: 0o600 });
  renameSync(temp, path);
}

// A grant is good only for this release and this exact pause. Even a
// second stop followed by a rapid re-enrollment must fence old readers.
export function monitoring(
  folder = data,
  version = installed ? selectedRelease() : "development",
) {
  const grant = join(folder, "monitoring.json");
  function pause() {
    const stop = lstatSync(join(folder, "STOP"), {
      bigint: true,
      throwIfNoEntry: false,
    });
    if (
      !version ||
      Date.now() >= cutoff ||
      !stop?.isFile() ||
      stop.nlink !== 1n ||
      existsSync(join(folder, "board-builds")) ||
      existsSync(join(folder, "delivery"))
    )
      return;
    return [version, stop.dev, stop.ino, stop.ctimeNs].join(":");
  }
  function current(): string | undefined {
    try {
      const stamp = pause();
      if (!stamp) return;
      const saved = JSON.parse(readFileSync(grant, "utf8"));
      if (
        saved.pause === stamp &&
        typeof saved.id === "string" &&
        /^[a-f0-9-]{36}$/.test(saved.id)
      )
        return saved.id;
    } catch {
      /* Missing or unreadable never enables collection. */
    }
  }
  function enable() {
    const stamp = pause();
    if (!stamp)
      throw Error(
        "Monitoring requires STOP with board intake and delivery off",
      );
    const id = randomUUID();
    savePrivate(grant, { pause: stamp, id });
    if (current() !== id) throw Error("Pause changed during enrollment");
  }
  return { current, enable };
}

// A persistent generation lets watchdogs from an earlier release see an
// emergency even if a new operator action arrives between scheduler ticks.
export function emergencyGeneration(folder = data) {
  try {
    const path = join(folder, "emergency.json");
    return existsSync(path) ? readFileSync(path, "utf8") : "";
  } catch {
    return "unavailable";
  }
}
export function stopAll(folder = data) {
  writeFileSync(
    join(folder, "STOP"),
    "Emergency stop. Inspect interrupted commands before resuming.",
  );
  savePrivate(join(folder, "emergency.json"), randomUUID());
}

// Serialize STOP changes with the final unlink in resume, independently
// of any transaction or stalled writer on the job database.
export function changePause(action: () => void) {
  const lock = new DatabaseSync(admitWriter(join(data, "pause-lock.sqlite")), {
    timeout: 5000,
  });
  try {
    lock.exec("BEGIN IMMEDIATE");
    action();
  } finally {
    lock.close();
  }
}
