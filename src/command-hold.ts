import { finishExtension } from "./extension.ts";
import type { CommandDeclined } from "./host.ts";
import type { Lane, Meter, Task } from "./policy.ts";
import { stopPanel } from "./quality.ts";
import type { Queue } from "./state.ts";

// Only stop the work owned by this turn. A command decline is neither a
// product finding nor an operator decision about the proposal.
export function holdDeclinedCommand(
  q: Queue,
  t: Task,
  lane: Lane,
  before: Meter,
  decline: CommandDeclined,
) {
  const reason = decline.message;
  q.finish(
    t,
    lane,
    "held",
    reason,
    decline.tokens,
    before,
    undefined,
    Date.now(),
    () => {
      const subject = t.subject ?? t.parent;
      if (subject) {
        stopPanel(q, subject, reason);
        // A peer can queue a refresh while this specialist is still running.
        // Withdraw it before releasing the job reservation to reconciliation.
        q.db
          .prepare(
            "UPDATE deliveries SET stage='held',updated=? WHERE job=? AND stage='refresh'",
          )
          .run(Date.now(), subject);
        q.db
          .prepare("INSERT OR IGNORE INTO controls VALUES(?,?)")
          .run("review-hold:" + subject, reason);
      } else if (t.kind === "build") {
        q.db
          .prepare(
            "UPDATE deliveries SET stage='held',updated=? WHERE job=? AND stage='repairing'",
          )
          .run(Date.now(), t.id);
      } else if (t.planning && t.id.startsWith("scope-")) {
        return finishExtension(q, t, "");
      }
      q.notice(t.id, reason);
    },
  );
  // The job is held. Dispatch can probe the lane again for independent work.
  return t.id + " held";
}
