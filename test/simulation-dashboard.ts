import { cpSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { isMainThread } from "node:worker_threads";
import { dashboard } from "../src/dashboard.ts";
import { processAssignments } from "../src/assignment-execution.ts";

// Deployment runs this suite beside a release manifest. Keep the installed
// dashboard's refusal intact and run simulations in a disposable source tree.
const source = join(import.meta.dirname, "..");
export const packaged = existsSync(join(source, "release.json"));
export async function simulationDashboard(): Promise<{
  dashboard: typeof dashboard;
  processAssignments: typeof processAssignments;
}> {
  if (!packaged || !isMainThread) return { dashboard, processAssignments };
  const dir = mkdtempSync(join(tmpdir(), "dashboard-source-"));
  test.after(() =>
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 }),
  );
  for (const name of [
    "src",
    "adapters",
    "projects",
    "package.json",
    "result.schema.json",
  ])
    cpSync(join(source, name), join(dir, name), { recursive: true });
  // Server registration is module-local. The assignment processor must
  // see the same set of listening servers as the dashboard under test.
  const load = (file: string) =>
    import(pathToFileURL(join(dir, "src", file)).href);
  return {
    dashboard: (await load("dashboard.ts")).dashboard,
    processAssignments: (await load("assignment-execution.ts"))
      .processAssignments,
  };
}
