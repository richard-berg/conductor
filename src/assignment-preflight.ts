import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { dirname } from "node:path";
import { stopFile } from "./host.ts";
import type { Server } from "node:http";
import { control, save } from "./delivery.ts";
import type { Queue } from "./state.ts";

// The scheduler already launches integration in a separate process. Never
// borrow the HTTP event loop for its synchronous Git and GitHub reads, even
// through a second Queue connection in the same process.
const dashboards = new Set<Server>();
export function registerDashboard(server: Server) {
  server.on("listening", () => dashboards.add(server));
  server.on("close", () => dashboards.delete(server));
}
export function servingDashboard() {
  return dashboards.size !== 0;
}

const supervisorGeneration = "assignment-supervisor-pause";

// Persist each observed stop even after the supervisor resumes. A scheduler
// restart while stopped conservatively invalidates outstanding observations.
export function trackSupervisorPause(q: Queue) {
  let stopped = false;
  return (paused: boolean) => {
    if (paused && !stopped) save(q, supervisorGeneration, randomUUID());
    stopped = paused;
  };
}

// STOP can be created and removed between scheduler ticks. A change to its
// parent directory is conservative evidence that the read must be repeated.
function stopDirectoryVersion() {
  try {
    const dir = statSync(dirname(stopFile), {
      bigint: true,
      throwIfNoEntry: false,
    });
    return dir
      ? [dir.dev, dir.ino, dir.mtimeNs, dir.ctimeNs].join(":")
      : "absent";
  } catch {
    return undefined;
  }
}

// The installed integration singleton is the normal owner. Also serialize
// overlapping passes through the queue and fence a late result after a crash,
// takeover, or pause followed by resume. Never hold SQLite across the read.
export function preflightFence(
  q: Queue,
  root: string,
  project: string,
  id: string,
) {
  const key = "assignment-preflight:" + root;
  const generation = () =>
    JSON.stringify([
      control(q, "assignment-latest:" + root),
      control(q, "project-request:" + project),
      control(q, supervisorGeneration),
    ]);
  const initial = generation();
  let token: string | undefined;
  let expires = 0;
  let directory: string | undefined;
  return {
    current() {
      return (
        generation() === initial &&
        (!token ||
          (Date.now() < expires &&
            control(q, key) === token &&
            directory !== undefined &&
            stopDirectoryVersion() === directory))
      );
    },
    claim(active: () => boolean) {
      const claim = q.tx(() => {
        directory = stopDirectoryVersion();
        if (directory === undefined || !active()) return;
        const prior = JSON.parse(control(q, key) ?? "null");
        const now = Date.now();
        if (prior?.id === id && prior.expires > now) return;
        // Match the integration watchdog. An abandoned read confers no
        // authority and can be repeated after the reservation expires.
        expires = now + 12 * 60000;
        const value = JSON.stringify({ id, owner: randomUUID(), expires });
        save(q, key, value);
        return value;
      });
      token = claim;
      return !!claim;
    },
    release(selected: () => boolean) {
      if (!token || !selected()) return;
      const owner = token;
      try {
        q.tx(() => {
          if (selected())
            q.db
              .prepare("DELETE FROM controls WHERE name=? AND value=?")
              .run(key, owner);
        });
      } catch (error) {
        // Cleanup cannot undo a committed receipt. A busy or locked queue
        // retains the exact reservation until takeover or expiry.
        if (
          !(error instanceof Error) ||
          !("errcode" in error) ||
          ![5, 6].includes(Number(error.errcode) & 255)
        )
          throw error;
      }
    },
  };
}
