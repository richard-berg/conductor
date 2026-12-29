import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { admitWriter, data, installed } from "./writer.ts";

// All releases and dashboard ports share one lock in the bound data directory.
// Leave the file in place. SQLite drops the write reservation on close or
// process death, without holding a transaction on the queue itself.
export function acquireSupervisorLease() {
  if (!installed) return;
  if (process.platform !== "linux") throw Error("Conductor requires Linux");
  const lease = new DatabaseSync(admitWriter(join(data, "supervisor.sqlite")));
  try {
    lease.exec("BEGIN IMMEDIATE");
    return lease;
  } catch (error) {
    lease.close();
    if (error instanceof Error && "errcode" in error && error.errcode === 5)
      throw Error("Another scheduler owns this Conductor installation.", {
        cause: error,
      });
    throw error;
  }
}
