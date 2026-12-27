import { Worker, type WorkerOptions } from "node:worker_threads";
import { sanitizedEnv, type Task } from "./policy.ts";
import type { Queue } from "./state.ts";
import type { ReverifyHost } from "./reverify-request.ts";
import type { GuestImages } from "./linux.ts";

export class UncertainVerification extends Error {}
export class CheckFailed extends Error {}

const remedy = {
  validation:
    "Check pinned dependencies, scope and existing image approvals. Prepare any missing image separately.",
  board:
    "Recheck current issue approval, requirements, trusted base and competing PRs.",
  suite:
    "The offline suite failed. Inspect tests.log and correct the cause before retrying.",
  evidence:
    "The suite exited successfully but the verifier rejected its evidence. Inspect tests.log for skipped or missing checks.",
  proposal: "Offline proposal checks failed. Inspect proposal-checks.log.",
  bytes:
    "Candidate bytes changed. Inspect the saved commit and checkout before retrying.",
};

// Only validation approvals for this project cross the thread boundary.
// Keep their order stable for the receipt's local freshness check.
export function imageApprovals(q: Queue, task: Task) {
  return q.db
    .prepare("SELECT name,value FROM controls WHERE name GLOB ? ORDER BY name")
    .all("image:" + task.project + ":*")
    .map((row) => [String(row.name), String(row.value)] as const);
}

export type Check =
  | { kind: "inspect"; task: Task }
  | { kind: "validate"; task: Task; approvals: Map<string, string> }
  | { kind: "verify"; task: Task; patch: string; images: GuestImages };

export type Reply =
  | { kind: "inspect"; saved: Awaited<ReturnType<ReverifyHost["inspect"]>> }
  | { kind: "validate"; images: GuestImages }
  | { kind: "verify"; patch: string }
  | { kind: "uncertain" }
  | { kind: "failed"; reason?: keyof typeof remedy };

// The supervisor supplies its own queue and release observation. One fixed
// entry point per call, no client-selected module, command or working path.
export function reverifyHost(
  q: Queue,
  context: ReverifyHost["context"],
  start = (entry: URL, options: WorkerOptions) => new Worker(entry, options),
): ReverifyHost {
  // Bind the immutable IDs to one resolver's task object. A concurrent
  // validation for the same job cannot replace or consume this result.
  const validated = new WeakMap<Task, GuestImages>();
  function run(check: Check) {
    if (q.db.isTransaction) throw Error("Cannot check inside a transaction");
    return new Promise<Reply>((resolve, reject) => {
      const worker = start(new URL("./reverify-worker.ts", import.meta.url), {
        workerData: check,
        env: sanitizedEnv(),
        execArgv: [],
      });
      let result: Reply | undefined;
      let broken = false;
      const timer = setTimeout(
        () => {
          broken = true;
          void worker.terminate();
        },
        (check.kind === "verify" ? 30 : 5) * 60000,
      );
      worker.on("message", (reply: Reply) => {
        if (result) broken = true;
        result = reply;
      });
      worker.on("error", () => {
        broken = true;
      });
      worker.on("messageerror", () => {
        broken = true;
      });
      // Wait for clean exit as well as the result. Never treat a lost
      // verifier reply as proof that the suite did not run.
      worker.once("exit", (code) => {
        clearTimeout(timer);
        if (
          broken ||
          code !== 0 ||
          !result ||
          result.kind === "uncertain" ||
          (result.kind !== check.kind && result.kind !== "failed")
        ) {
          reject(
            check.kind !== "inspect"
              ? new UncertainVerification(
                  "Validation or verifier completion unknown",
                )
              : Error("Interrupted saved commit check"),
          );
        } else if (
          result.kind === "failed" &&
          result.reason &&
          Object.hasOwn(remedy, result.reason)
        )
          reject(new CheckFailed(remedy[result.reason]));
        else resolve(result);
      });
    });
  }
  return {
    context,
    async inspect(task) {
      const reply = await run({ kind: "inspect", task });
      if (reply.kind !== "inspect") throw Error("Saved commit unavailable");
      return reply.saved;
    },
    async validate(task) {
      validated.delete(task);
      const approvals = new Map(imageApprovals(q, task));
      const reply = await run({ kind: "validate", task, approvals });
      if (reply.kind !== "validate") throw Error("Current checks failed");
      validated.set(task, reply.images);
    },
    async verify(task, patch) {
      const images = validated.get(task);
      if (!images) throw Error("Missing checked verification images");
      validated.delete(task);
      const reply = await run({ kind: "verify", task, patch, images });
      if (reply.kind !== "verify")
        throw Error("Saved commit verification failed");
      return reply.patch;
    },
  };
}
