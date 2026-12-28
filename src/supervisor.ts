import { fork } from "node:child_process";
import { join } from "node:path";
import { installed, root } from "./writer.ts";
import { sanitizedEnv } from "./policy.ts";

// The hash-checking Windows launcher waits for this entry point. Keep
// watchdogs in the scheduler so they can outlive dashboard ownership.
if (installed && import.meta.main) {
  const scheduler = fork(join(root, "src/scheduler.ts"), {
    cwd: root,
    ...(process.platform === "linux" && { env: sanitizedEnv() }),
    // On Windows libuv otherwise terminates the process tree on parent exit.
    detached: true,
    execArgv: [],
    windowsHide: true,
    stdio: ["ignore", "ignore", "inherit", "ipc"],
  });
  scheduler.once("exit", (code) => {
    process.exitCode = code ?? 1;
  });
  scheduler.once("message", (message) => {
    if (message !== "released") return;
    if (scheduler.connected) scheduler.disconnect();
    if (
      process.platform === "linux" &&
      process.argv[2] === "--linux-bootstrap" &&
      process.connected
    ) {
      // Yield the dashboard now but retain the scheduler until its last
      // watchdog exits. A lost parent must not abort that wait.
      process.send?.("released", () => {});
    } else {
      scheduler.unref();
    }
  });
  for (const signal of ["SIGINT", "SIGTERM"] as const)
    process.on(signal, () => scheduler.kill(signal));
} else {
  await import("./scheduler.ts");
}
