import { spawnSync } from "node:child_process";
import type { Queue } from "./state.ts";
import { env, root } from "./host.ts";
import { join } from "node:path";

export function notify(
  q: Queue,
  send = (count: number) => {
    const shell = join(
      process.env.SystemRoot ?? "C:\\Windows",
      "System32",
      "WindowsPowerShell",
      "v1.0",
      "powershell.exe",
    );
    return (
      spawnSync(
        shell,
        [
          "-NoProfile",
          "-NonInteractive",
          "-WindowStyle",
          "Hidden",
          "-File",
          join(root, "src/notify.ps1"),
          String(count),
        ],
        { windowsHide: true, stdio: "ignore", timeout: 12000, env: env() },
      ).status === 0
    );
  },
) {
  const row = q.db
    .prepare(
      "SELECT count(*) AS n,max(id) AS last FROM pending_notices WHERE notified=0",
    )
    .get()!;
  if (!row.n) return;
  if (send(Number(row.n)))
    q.db.prepare("UPDATE notices SET notified=1 WHERE id<=?").run(row.last!);
  else q.event("inbox", "Windows notification unavailable. Messages retained.");
}
