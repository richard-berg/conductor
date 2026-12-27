import { join } from "node:path";
import { Queue } from "./state.ts";
import { data, selectedRelease } from "./writer.ts";
import { processWork } from "./new-work.ts";
import { switches } from "./new-work-plan.ts";

if (import.meta.main && selectedRelease() && !switches().paused) {
  const queue = new Queue(join(data,"conductor.sqlite"));
  try {
    processWork(queue,selectedRelease);
  } finally {
    queue.db.close();
  }
}
