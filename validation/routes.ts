// Explicit live diagnostic. One small, read-only model call per eligible
// profile. Never enqueue the synthetic inputs in the product database.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { Queue } from "../src/state.ts";
import { data, probe, runCodex, stopFile } from "../src/host.ts";
import { available } from "../src/router.ts";
import { lanes, validReading, type Lane, type Task } from "../src/policy.ts";

if (process.argv[2] !== "--live")
  throw Error("Use --live to run one model check per eligible profile");
const live = new Queue(join(data, "conductor.sqlite"));
const trial = new Queue(":memory:");
function checkIdle() {
  if (
    existsSync(stopFile) ||
    live.db
      .prepare(
        "SELECT 1 FROM jobs WHERE status IN ('running','queued','review')",
      )
      .get()
  )
    throw Error("Requires an idle, active scheduler");
}
try {
  checkIdle();
  const connected = live.routes() ?? [];
  if (connected.length !== lanes.length)
    throw Error("Run check-routes --all first");
  const remaining = new Set<Lane>(connected);
  const folder = mkdtempSync(join(data, "route-check-"));
  let count = 0;
  for (let batch = 0; batch < 3; batch++) {
    checkIdle();
    const readings = (await available(live, [...remaining])).map(
      ({ lane, budget }) => ({ lane, m: budget }),
    );
    for (const { lane, m } of readings) trial.connect(lane, m);
    const jobs = [];
    for (const project of ["monday-to-azure", "cantori-attendance"] as const) {
      const nonce = randomUUID();
      const task: Task = {
        id: "check-" + nonce,
        project,
        base: "0".repeat(40),
        paths: [],
        kind: "audit",
        priority: 1,
        objective:
          "This is an isolated routing diagnostic. Report only the literal test marker from README.md line 1, prefixed with README.md:1. No tools.",
      };
      trial.add(task);
      checkIdle();
      const claim = trial.route(readings, Date.now(), task.id);
      if (!claim) break;
      const { lane, before } = claim;
      remaining.delete(lane);
      const dir = join(folder, lane);
      mkdirSync(dir);
      writeFileSync(join(dir, "README.md"), "route-test-" + nonce);
      jobs.push({ lane, before, task, dir, nonce });
    }
    if (!jobs.length) break;
    const results = await Promise.allSettled(
      jobs.map(async ({ lane, before, task, dir, nonce }) => {
        const home = live.home(lane);
        checkIdle();
        if (!live.routes()?.includes(lane)) throw Error(lane + " disabled");
        const tokens = await runCodex(task, dir, dir, "", home);
        const after = await probe(home);
        if (
          !validReading(after, lane, Date.now()) ||
          after.owner !== before.owner ||
          !readFileSync(join(dir, "result.md"), "utf8").includes(
            "route-test-" + nonce,
          )
        )
          throw Error(lane + " failed identity or response check");
        live.refresh(lane, after);
        trial.finish(task, lane, "complete", "verified", tokens, before, after);
        count++;
        console.log(
          lane,
          "passed",
          JSON.parse(readFileSync(join(dir, "usage.json"), "utf8"))
            .requestedTier,
        );
      }),
    );
    for (const result of results)
      if (result.status === "rejected") throw result.reason;
  }
  console.log(count + "/6 model checks passed", folder);
  if (remaining.size) {
    console.log(
      "Deferred for live limits or availability:",
      [...remaining].join(", "),
    );
    process.exitCode = 1;
  }
} finally {
  trial.db.close();
  live.db.close();
}
