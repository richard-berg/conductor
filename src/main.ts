import {
  writeFileSync,
  existsSync,
  readFileSync,
  mkdirSync,
  unlinkSync,
} from "node:fs";
import { join } from "node:path";
import { lanes, cutoff, type Lane, type Task, type Meter } from "./policy.ts";
import { data, stopFile, probe, runCodex } from "./host.ts";
import {
  assertCurrent,
  assertScope,
  checkout,
  scan,
  work,
  verify,
  reviewContext,
  reports,
} from "./projects.ts";
import { Queue } from "./state.ts";
import { watch } from "./watch.ts";
import { homedir } from "node:os";
import { createHash } from "node:crypto";
mkdirSync(data, { recursive: true });
const db = new Queue(join(data, "conductor.sqlite"));
const [command = "status", arg] = process.argv.slice(2);
const binding = join(
  data,
  "binding-" +
    createHash("sha256").update(homedir()).digest("hex").slice(0, 16),
);
function bound(): Lane {
  const lane = lanes.find((l) => l === readFileSync(binding, "utf8").trim());
  if (!lane) throw Error("No local binding");
  return lane;
}
function stopped() {
  return existsSync(stopFile) || Date.now() >= cutoff;
}
async function tick() {
  if (stopped()) return "paused";
  const lane = bound();
  if (
    !db.db
      .prepare("SELECT id FROM jobs WHERE status IN ('queued','running')")
      .get()
  )
    return "queue empty";
  const before = await probe();
  const t = db.claim(lane, before);
  if (!t) return "no eligible task";
  let tokens = 0,
    after: Meter | undefined;
  try {
    assertCurrent(t);
    checkout(t);
    if (stopped()) throw Error("Stopped before dispatch");
    tokens = await runCodex(t, work(t.id), reports(t.id), reviewContext(t));
    after = await probe();
    db.refresh(lane, after);
    let outcome: "complete" | "review" | "ready" | "held" = "complete";
    if (t.kind === "build") {
      verify(t);
      outcome = "review";
    } else {
      assertScope(t);
      if (t.kind === "review")
        outcome =
          readFileSync(join(reports(t.id), "result.md"), "utf8")
            .trim()
            .split(/\r?\n/)[0] === "APPROVE"
            ? "ready"
            : "held";
    }
    assertCurrent(t);
    db.finish(t, lane, outcome, "See data/runs/" + t.id, tokens, before, after);
    return t.id + " " + outcome;
  } catch (e) {
    const message =
      e instanceof Error
        ? (e.message.split("\n")[0]?.slice(0, 230) ?? "failed")
        : "failed";
    db.finish(t, lane, "held", message, tokens, before, after);
    throw Error(t.id + " held: " + message);
  }
}
async function main() {
  if (command === "stop") {
    writeFileSync(stopFile, "Pause new work until explicit resume.");
    return;
  }
  if (command === "resume") {
    if (existsSync(stopFile)) unlinkSync(stopFile);
    return;
  }
  if (command === "enroll") {
    const lane = lanes.find((l) => l === arg);
    if (!lane || existsSync(binding))
      throw Error("Unknown lane or a login is already bound");
    const m = await probe();
    db.enroll(lane, m);
    writeFileSync(binding, lane, { flag: "wx" });
    console.log(lane, m.windows);
    return;
  }
  if (command === "add" && arg) {
    const tasks: Task[] = JSON.parse(readFileSync(arg, "utf8"));
    db.tx(() => tasks.forEach((t) => db.add(t)));
    return;
  }
  if (command === "scan") {
    console.log(JSON.stringify(scan()));
    return;
  }
  if (command === "tick") {
    console.log(await tick());
    return;
  }
  if (command === "cycle") {
    if (stopped()) return;
    const path = join(data, "backlog.json");
    if (
      !existsSync(path) ||
      Date.now() - Date.parse(JSON.parse(readFileSync(path, "utf8")).at) >
        30 * 60000
    ) {
      scan();
      watch(db);
    }
    const value = await tick();
    db.event("cycle", value);
    return;
  }
  if (command === "status") {
    console.log(
      "Mode:",
      stopped() ? "paused" : "active",
      "Cutoff:",
      new Date(cutoff).toISOString(),
    );
    const rows = db.db.prepare("SELECT lane,reading FROM workers").all();
    console.table(
      lanes.map((lane) => {
        const row = rows.find((r) => r.lane === lane);
        return {
          lane,
          remaining: row
            ? JSON.parse(String(row.reading))
                .map(
                  (w: Meter["windows"][number]) =>
                    String(w.windowDurationMins / 60) +
                    "h " +
                    (100 - w.usedPercent) +
                    "%",
                )
                .join(", ")
            : "offline",
        };
      }),
    );
    console.table(db.status());
    console.table(
      db.db
        .prepare(
          "SELECT datetime(time/1000,'unixepoch','localtime') AS time,job,detail FROM events ORDER BY rowid DESC LIMIT 6",
        )
        .all(),
    );
    return;
  }
  throw Error(
    "Use status, scan, enroll LANE, add FILE, tick, cycle, stop or resume",
  );
}
try {
  await main();
} catch (e) {
  const msg = e instanceof Error ? e.message.slice(0, 300) : "command failed";
  db.event("error", msg);
  console.error(msg);
  process.exitCode = 1;
} finally {
  db.db.close();
}
