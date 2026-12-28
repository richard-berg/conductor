import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Queue } from "./state.ts";
import { env, root, data } from "./host.ts";
import type { Context } from "./decision.ts";
import { currentAlert, dailySummary, inbox } from "./inbox.ts";
import { projectNames } from "./registry.ts";

type Policy = {
  windows: "urgent" | "silent";
  showProject: boolean;
  link: boolean;
  reminderHours: number;
  summaryHour: number | null;
};
const defaults: Policy = {
  windows: "urgent",
  showProject: true,
  link: false,
  reminderHours: 0,
  summaryHour: 9,
};

export function notificationPolicy(folder = data): Policy {
  try {
    const raw = JSON.parse(
      readFileSync(join(folder, "manifests", "notifications.json"), "utf8"),
    );
    const p = { ...defaults, ...raw };
    if (
      !raw ||
      typeof raw !== "object" ||
      Array.isArray(raw) ||
      Object.keys(raw).some((k) => !Object.hasOwn(defaults, k)) ||
      !["urgent", "silent"].includes(p.windows) ||
      typeof p.showProject !== "boolean" ||
      typeof p.link !== "boolean" ||
      !Number.isInteger(p.reminderHours) ||
      p.reminderHours < 0 ||
      p.reminderHours > 8760 ||
      !(
        p.summaryHour === null ||
        (Number.isInteger(p.summaryHour) &&
          p.summaryHour >= 0 &&
          p.summaryHour <= 23)
      )
    )
      throw Error();
    return p;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return defaults;
    // A malformed preference must not accidentally enable desktop delivery.
    return { ...defaults, windows: "silent", summaryHour: null };
  }
}

type Rows = Awaited<ReturnType<typeof inbox>>;
type Message = {
  project: string;
  kind: "question" | "proposal" | "feedback" | "review" | "restriction";
  notice: number;
  link: boolean;
};
function desktop(m: Message) {
  const shell = join(
    process.env.SystemRoot ?? "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
  const result = spawnSync(
    shell,
    [
      "-NoProfile",
      "-NonInteractive",
      "-WindowStyle",
      "Hidden",
      "-File",
      join(root, "src/notify.ps1"),
      m.project,
      m.kind,
      String(m.notice),
      m.link ? "yes" : "no",
    ],
    { windowsHide: true, stdio: "ignore", timeout: 12000, env: env() },
  );
  return !result.error && result.signal === null && result.status === 0;
}

function summary(rows: Rows, now: number, hour: number | null) {
  const date = new Date(now);
  if (hour === null || date.getHours() < hour) return;
  const day = [date.getFullYear(), date.getMonth() + 1, date.getDate()].join(
    "-",
  );
  const counts = [
    "Needs my decision",
    "Engineering blocked",
    "Investigate",
    "Agents working",
  ].map((c) => c + " " + rows.filter((r) => r.category === c).length);
  return { day, text: "Daily summary · " + day + " · " + counts.join(" · ") };
}

// The supervisor runs this in its own child. Never hold a queue lock during
// the history scan or Windows call. Revalidate affected rows on contention.
export async function notify(
  q: Queue,
  context: Context,
  {
    // Linux retains the durable inbox and summaries without claiming
    // Windows delivery, recording a failed attempt or scheduling retries.
    send = process.platform === "linux" ? undefined : desktop,
    policy = notificationPolicy(),
    now = Date.now(),
    active = () => true,
  }: {
    send?: (message: Message) => boolean;
    policy?: Policy;
    now?: number;
    active?: () => boolean;
  } = {},
) {
  if (!active()) return;
  const version = q.db.prepare(
    "SELECT data_version,total_changes() writes FROM pragma_data_version",
  );
  const before = JSON.stringify(version.get());
  const rows = await inbox(q, context, now, undefined, active);
  const daily = summary(rows, now, policy.summaryHour);
  const actions = new Map(rows.filter((r) => r.alert).map((r) => [r.id, r]));
  const pending = q.tx(() => {
    if (!active()) return [];
    const changed = JSON.stringify(version.get()) !== before;
    const current = new Map(
      q.db
        .prepare(
          `SELECT a.*,n.time,n.notified,n.seen FROM inbox_alerts a
      JOIN notices n ON n.id=a.notice WHERE a.current=1`,
        )
        .all()
        .map((r) => [String(r.item), r]),
    );
    const retire = q.db.prepare(
      "UPDATE inbox_alerts SET current=0 WHERE item=? AND current=1",
    );
    function record(item: string, signature: string, text: string) {
      retire.run(item);
      const id = Number(
        q.db
          .prepare("INSERT INTO notices(time,detail) VALUES(?,?)")
          .run(now, text).lastInsertRowid,
      );
      q.db
        .prepare(
          "INSERT INTO inbox_alerts(notice,item,signature) VALUES(?,?,?)",
        )
        .run(id, item, signature);
      return id;
    }
    for (const item of current.keys())
      if (
        item !== dailySummary &&
        !actions.has(item) &&
        (!changed || !currentAlert(q, item, context, now))
      )
        retire.run(item);
    if (daily && current.get(dailySummary)?.signature !== daily.day)
      record(dailySummary, daily.day, daily.text);

    const due: { message: Message; item: string; signature: string }[] = [];
    for (const [item, row] of actions) {
      const { signature, kind } = row.alert!;
      const old = current.get(item);
      const reminder =
        old &&
        policy.reminderHours > 0 &&
        now - Number(old.time) >= policy.reminderHours * 3600000;
      let notice: number;
      if (!old || old.signature !== signature || reminder) {
        if (changed && currentAlert(q, item, context, now) !== signature)
          continue;
        const label =
          old?.signature === signature
            ? "Reminder"
            : old
              ? "Decision changed"
              : "Decision requested";
        notice = record(
          item,
          signature,
          label + " · " + kind + " · " + row.project,
        );
      } else {
        if (old.seen || old.notified || Number(old.retry) > now) continue;
        notice = Number(old.notice);
      }
      if (!send || policy.windows === "silent" || due.length >= 4) continue;
      // One durable claim even across concurrent polls and a failed child.
      q.db
        .prepare("UPDATE inbox_alerts SET retry=? WHERE notice=?")
        .run(now + 15 * 60000, notice);
      const project =
        policy.showProject &&
        projectNames.includes(row.project) &&
        /^[a-z][a-z0-9-]{0,35}$/.test(row.project)
          ? row.project
          : "private";
      due.push({
        message: { project, kind, notice, link: policy.link },
        item,
        signature,
      });
    }
    return due;
  });
  if (!send) return;
  for (const { message: m, item, signature } of pending) {
    if (!active()) return;
    if (
      currentAlert(q, item, context, now) !== signature ||
      !q.db.prepare("SELECT 1 FROM pending_notices WHERE id=?").get(m.notice)
    )
      continue;
    let ok = false;
    try {
      ok = send(m);
    } catch {
      /* No transport diagnostics in operator messages. */
    }
    if (!active()) return;
    if (ok)
      q.db.prepare("UPDATE notices SET notified=1 WHERE id=?").run(m.notice);
    else
      q.event(
        "inbox",
        "Windows notification unavailable. Decision retained in the inbox.",
      );
  }
}
