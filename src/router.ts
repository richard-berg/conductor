import { mkdirSync, existsSync, lstatSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { codex, nativeEnv, probe, stopFile } from "./host.ts";
import {
  budgetStatus,
  validReading,
  reserve,
  lanes,
  type Lane,
  type Meter,
} from "./policy.ts";
import type { Queue } from "./state.ts";

// The tightest window gates eligibility. Placement happens once per
// job. A failed turn stays held on its original worker.
async function readings(
  db: Queue,
  profiles: Lane[],
  read: (lane: Lane) => Promise<Meter> = probe,
  clock = Date.now,
  failures = new Map<Lane, string>(),
) {
  const result = await Promise.all(
    profiles.map(async (lane) => {
      const started = clock();
      try {
        const m = await read(db.home(lane));
        if (!validReading(m, lane, clock())) throw Error("Unexpected reading");
        if (!db.refresh(lane, m)) return undefined;
        const choice = db.placement(lane, m, clock());
        const { budget } = choice;
        const remaining = Math.min(
          ...budget.windows.map((w) => 100 - w.usedPercent),
        );
        return { ...choice, remaining };
      } catch (error) {
        const detail = error instanceof Error ? error.message : "";
        const reason =
          detail.includes("(sign-in required)") || detail === "Sign-in required"
            ? "sign-in required"
            : detail.includes("usage limit") ||
                detail.includes("(temporarily rate limited)")
              ? "provider limit"
              : detail.includes("(connection or service error)") ||
                  detail.includes("timed out")
                ? "service unavailable"
                : detail.includes("workspace changed") ||
                    detail.includes("different identity") ||
                    detail.includes("already assigned")
                  ? "identity mismatch"
                  : "unverified";
        failures.set(lane, reason);
        db.meterFailure(lane, started, reason);
        return undefined;
      }
    }),
  );
  return result.filter((r) => r !== undefined);
}

// One minute cadence even with no queue. Recently probed profiles already
// have current data. Dispatch always obtains its own authorization reading.
export async function pollMeters(
  db: Queue,
  read: (lane: Lane) => Promise<Meter> = probe,
  clock = Date.now,
) {
  const now = clock();
  const due = (db.routes() ?? []).filter(
    (lane) =>
      !db.db
        .prepare(
          "SELECT 1 FROM meter_status WHERE lane=? AND verified>? AND verified<=? AND problem IS NULL",
        )
        .get(lane, now - 45000, now),
  );
  const live = await readings(db, due, read, clock);
  return { due: due.length, verified: live.length };
}
export async function available(
  db: Queue,
  profiles: Lane[],
  read: (lane: Lane) => Promise<Meter> = probe,
  clock = Date.now,
) {
  return (await readings(db, profiles, read, clock))
    .filter((r) => r.remaining > reserve)
    .sort((a, b) => b.score - a.score);
}

export async function routeReport(
  db: Queue,
  read: (lane: Lane) => Promise<Meter> = probe,
  clock = Date.now,
) {
  const profiles = db.routes() ?? [];
  const failures = new Map<Lane, string>();
  const live = await readings(db, profiles, read, clock, failures);
  return lanes.map((lane) => {
    const found = live.find((r) => r.lane === lane);
    const busy = db.db
      .prepare("SELECT id FROM jobs WHERE lane=? AND status='running'")
      .get(lane);
    const window = (mins: number) => {
      const w = found?.m.windows.find((w) => w.windowDurationMins === mins);
      if (!w) return "-";
      const reset = new Date(w.resetsAt * 1000).toLocaleString("en-US", {
        timeZone: "America/New_York",
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
      });
      return 100 - w.usedPercent + "% until " + reset;
    };
    return {
      lane,
      home: db.home(lane),
      status: !profiles.includes(lane)
        ? "inactive"
        : !found
          ? (failures.get(lane) ?? "unverified")
          : busy
            ? "busy"
            : budgetStatus(
                found.budget,
                lane,
                clock(),
                undefined,
                undefined,
                found.ratio,
              ),
      weekly: window(10080),
      fiveHour: window(300),
      weeklyPer5h: found?.forecast ? found.forecast.perWindow.toFixed(1) : "-",
      weeklyAtRisk: found?.forecast ? found.forecast.atRisk.toFixed(1) : "-",
      verified: !!found,
    };
  });
}

export async function enrollMissing(
  db: Queue,
  enroll: (lane: Lane) => Promise<void>,
  read: (lane: Lane) => Promise<Meter> = probe,
  clock = Date.now,
) {
  const initial = await routeReport(db, read, clock);
  for (const row of initial) {
    if (
      row.verified ||
      (row.status === "inactive" && db.routes()?.includes(row.lane))
    )
      continue;
    await enroll(row.lane);
  }
  return routeReport(db, read, clock);
}

export function matchingLane(
  db: Queue,
  requested: Lane,
  m: Meter,
  now: number,
): Lane {
  const registered = (lane: Lane) =>
    !!db.db.prepare("SELECT 1 FROM native_routes WHERE lane=?").get(lane);
  const bound = lanes.find(
    (l) =>
      !!db.db
        .prepare("SELECT 1 FROM workers WHERE lane=? AND owner=?")
        .get(l, m.owner),
  );
  if (!registered(requested)) {
    for (const candidate of bound ? [bound] : [requested, ...lanes]) {
      if (registered(candidate) || !validReading(m, candidate, now)) continue;
      if (
        !bound &&
        db.db.prepare("SELECT 1 FROM workers WHERE lane=?").get(candidate)
      )
        continue;
      db.checkIdentity(candidate, m);
      return candidate;
    }
  }
  db.checkIdentity(requested, m);
  if (!validReading(m, requested, now))
    throw Error("No open profile matches this login's usage windows.");
  return requested;
}

async function ask(question: string) {
  const dialog = createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  try {
    return (await dialog.question(question)).trim();
  } finally {
    dialog.close();
  }
}

export async function connect(
  db: Queue,
  lane: Lane,
  paused = () => existsSync(stopFile),
  match = false,
): Promise<void> {
  if (!existsSync(stopFile) || !process.stdin.isTTY || !process.stdout.isTTY)
    throw Error("Connect in an interactive terminal while stopped");
  const physical = db.home(lane);
  const e = nativeEnv(physical);
  const home = e.CODEX_HOME!;
  mkdirSync(home, { recursive: true });
  if (!lstatSync(home).isDirectory())
    throw Error("Unexpected profile directory");
  const cli = (args: string[]) =>
    spawnSync(codex, args, {
      env: e,
      cwd: home,
      stdio: "inherit",
      windowsHide: true,
    }).status;
  const checkPause = () => {
    if (
      !paused() ||
      db.db.prepare("SELECT 1 FROM jobs WHERE status='running'").get()
    )
      throw Error(
        "Pause changed or a worker is running. Wait for it to finish and rerun enrollment.",
      );
  };
  checkPause();
  console.log(
    "\nConnecting " +
      lane +
      ". Choose this profile's ChatGPT Business account in your browser.",
  );
  let login = cli(["login", "status"]) !== 0;
  for (;;) {
    checkPause();
    if (login && cli(["login"]) !== 0)
      throw Error("Codex sign-in failed. Rerun enrollment to continue.");
    let m: Meter,
      selected = lane;
    try {
      m = await probe(physical, (email, workspace) =>
        console.log(
          "Selected",
          JSON.stringify(email),
          "in",
          JSON.stringify(workspace),
        ),
      );
      if (match) selected = matchingLane(db, lane, m, Date.now());
      db.checkIdentity(selected, m);
      if (!validReading(m, selected, Date.now()))
        throw Error(
          "This login does not have the expected usage windows for " + lane,
        );
    } catch (error) {
      console.log(
        error instanceof Error ? error.message : "Unable to verify account",
      );
      if (
        (await ask(
          "Type retry to sign in again for " + lane + " or Enter to stop. ",
        )) !== "retry"
      )
        throw Error("Enrollment paused. Run connect-all to continue.");
      login = true;
      continue;
    }
    console.table(m.windows);
    if (selected !== lane)
      console.log(
        "These windows match",
        selected,
        "instead. The login stays in its current directory. Confirm the suggested slot below or type retry.",
      );
    const answer = (
      await ask(
        "Confirm unattended project work, included usage only, credit spending blocked. Type " +
          selected +
          " to enroll, retry to choose another account, or Enter to stop. ",
      )
    ).toLowerCase();
    if (answer === "retry") {
      login = true;
      continue;
    }
    if (!answer) throw Error("Enrollment cancelled. Profile was not added.");
    if (answer !== selected) {
      console.log(
        "That did not match " +
          selected +
          ". Nothing was enrolled. Check the displayed account and try again.",
      );
      login = false;
      continue;
    }
    const fresh = await probe(physical);
    checkPause();
    if (fresh.owner !== m.owner || db.home(lane) !== physical)
      throw Error("Identity changed. Rerun enrollment.");
    db.connect(selected, fresh, Date.now(), lane);
    console.log(selected, "connected. Scheduler still paused.");
    if (selected !== lane) return connect(db, lane, paused, match);
    return;
  }
}
