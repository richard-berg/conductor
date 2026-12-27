import { parentPort, workerData } from "node:worker_threads";
import { snapshots } from "./candidates.ts";
import { assertBoardCurrent, checkSavedImage } from "./intake.ts";
import { checkTask } from "./policy.ts";
import { SuiteFailure, verify } from "./projects.ts";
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
      let images;
      try {
        images = checkSavedImage(task, input.approvals);
      } catch (error) {
        if (error instanceof UncertainGuest) throw error;
        return { kind: "failed", reason: "validation" };
      }
      try {
        assertBoardCurrent(task);
      } catch (error) {
        if (error instanceof UncertainGuest) throw error;
        return { kind: "failed", reason: "board" };
      }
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
  function failure(): Reply {
    if (error instanceof UncertainGuest) return { kind: "uncertain" };
    if (error instanceof SuiteFailure)
      return { kind: "failed", reason: error.evidence ? "evidence" : "suite" };
    if (error instanceof Error) {
      if (
        error.message ===
        "Offline proposal validation failed. See proposal-checks.log"
      )
        return { kind: "failed", reason: "proposal" };
      if (
        [
          "Candidate changed since export",
          "Tests changed the patch",
          "Verification changed candidate bytes",
        ].includes(error.message)
      )
        return { kind: "failed", reason: "bytes" };
    }
    return { kind: "failed" };
  }
  parentPort.postMessage(failure());
}
