import { parentPort, workerData } from "node:worker_threads";
import { snapshots } from "./candidates.ts";
import { assertBoardCurrent, checkSavedImage } from "./intake.ts";
import { checkTask } from "./policy.ts";
import { verify } from "./projects.ts";
import { UncertainGuest } from "./linux.ts";
import type { Check, Reply } from "./reverify-host.ts";

// One trusted operation. No database, scheduler, receipt or delivery API.
async function check(input: Check): Promise<Reply> {
  const { task } = input;
  checkTask(task);
  if (
    task.kind !== "build" ||
    task.work !== "issue" ||
    !task.issue ||
    task.id !== "board-" + task.project + "-" + task.issue ||
    task.project === "conductor" ||
    task.finding ||
    task.lineage ||
    task.generation ||
    !task.paths.length
  )
    throw Error("Expected an original board build");
  switch (input.kind) {
    case "inspect":
      return { kind: "inspect", saved: snapshots(task).inspect() };
    case "validate": {
      const images = checkSavedImage(task, input.approvals);
      assertBoardCurrent(task);
      return { kind: "validate", images };
    }
    case "verify":
      if (!input.patch || !input.images)
        throw Error("Expected saved bytes and approved images");
      return {
        kind: "verify",
        patch: await verify(
          task,
          input.patch,
          undefined,
          undefined,
          input.images,
        ),
      };
  }
}

if (!parentPort) throw Error("Expected supervisor worker");
try {
  parentPort.postMessage(await check(workerData));
} catch (error) {
  // Never forward command output, environment, or raw external errors.
  parentPort.postMessage({
    kind: error instanceof UncertainGuest ? "uncertain" : "failed",
  } satisfies Reply);
}
