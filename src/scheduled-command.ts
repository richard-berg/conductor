import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";

// A detached Linux spawn starts a session. Check that our direct child
// leads both the session and the group, and pin its kernel start time.
function leaderStart(pid: number) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    // Field 2 (comm) can contain spaces, newlines and closing parentheses.
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    if (
      stat.startsWith(`${pid} (`) &&
      fields[1] === String(process.pid) &&
      fields[2] === String(pid) &&
      fields[3] === String(pid) &&
      /^\d+$/.test(fields[19] ?? "")
    )
      return fields[19]; // field 22
    return null; // Procfs contradicts the expected child identity.
  } catch {
    // Without procfs only the direct ChildProcess handle is available.
  }
}

function groupGone(pid: number) {
  try {
    // Signal zero is an existence probe only. Never send a signal after
    // reaping the leader, even if the group appears to have survived.
    process.kill(-pid, 0);
    return false;
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "ESRCH";
  }
}

export function spawnScheduled(
  file: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv },
  limitMs: number,
  onTimeout: () => void,
  onClose: (code: number | null, cleanupUnconfirmed: boolean) => void,
) {
  if (process.platform !== "linux")
    throw Error("Linux process groups required");
  const child = spawn(file, args, {
    ...options,
    stdio: "ignore",
    detached: true,
  });
  const pid = child.pid;
  let start: string | null | undefined;
  let groupKilled = false;
  let unconfirmed = false;
  const validPid =
    pid !== undefined &&
    Number.isSafeInteger(pid) &&
    pid > 1 &&
    pid !== process.pid;
  if (validPid)
    child.once("spawn", () => {
      start = leaderStart(pid);
    });

  let cancelled = false;
  function terminate() {
    if (cancelled) return;
    cancelled = true;
    clearTimeout(watchdog);
    if (
      !validPid ||
      child.pid !== pid ||
      child.exitCode !== null ||
      child.signalCode != null
    )
      return;
    if (start === null || (start && leaderStart(pid) !== start)) {
      // Once we have an identity, losing it also rules out a direct kill.
      unconfirmed = true;
    } else {
      // A TERM grace period could lose the leader while a grandchild
      // ignores TERM. Kill once at the deadline, before yielding to libuv
      // to reap the child and potentially make its PID reusable.
      if (start) {
        try {
          groupKilled = process.kill(-pid, "SIGKILL");
        } catch {
          // A failed group signal must not take down the scheduler.
        }
      }
      if (!groupKilled) {
        unconfirmed = true;
        child.kill("SIGKILL");
      }
    }
  }
  const watchdog = setTimeout(() => {
    if (child.exitCode !== null || child.signalCode != null) return;
    terminate();
    onTimeout();
  }, limitMs);
  child.once("exit", () => clearTimeout(watchdog));
  child.once("close", (code) => {
    clearTimeout(watchdog);
    if (!groupKilled || !pid) return onClose(code, unconfirmed);
    // Keep the slot and any command lock through group teardown. Zombies
    // can keep a group visible until reaped by another process.
    let retries = 40;
    const check = () => {
      if (groupGone(pid)) onClose(code, false);
      else if (retries-- > 0) setTimeout(check, 50);
      else onClose(code, true);
    };
    check();
  });
  return Object.assign(child, { cancel: terminate });
}
