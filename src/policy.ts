export const projects = {
  "honest-onions": { folder: "honest-onions", board: 2 },
  tactus: { folder: "tactus", board: 1 },
  "monday-to-azure": { folder: "MondaySync", board: 0 },
  "cantori-attendance": { folder: "cantori-attendance", board: 0 },
} as const;
export type Project = keyof typeof projects;
export const lanes = [
  "premium-1",
  "premium-2",
  "premium-3",
  "premium-4",
  "standard-1",
  "standard-2",
] as const;
export type Lane = (typeof lanes)[number];
export const cutoff = Date.parse("2027-02-23T00:00:00-05:00");
export const fastEnd = Date.parse("2026-12-31T00:00:00Z");
export const reserve = 15;
export type Window = {
  windowDurationMins: number;
  usedPercent: number;
  resetsAt: number;
};
export type Meter = { at: number; owner: string; windows: Window[] };
export type Task = {
  id: string;
  project: Project;
  base: string;
  objective: string;
  kind: "audit" | "build" | "review";
  paths: string[];
  priority: number;
  parent?: string;
  issue?: number;
  lane?: Lane;
  estimate?: number;
};
export function checkTask(t: Task) {
  if (
    !t ||
    !Object.hasOwn(projects, t.project) ||
    !/^[-a-z0-9]{1,80}$/.test(t.id) ||
    !t.objective?.trim() ||
    !["audit", "build", "review"].includes(t.kind) ||
    !Number.isSafeInteger(t.priority) ||
    !/^[0-9a-f]{40}$/.test(t.base) ||
    !Array.isArray(t.paths)
  )
    throw Error("Invalid task or unpinned base");
  if (t.lane && !lanes.includes(t.lane)) throw Error("Unknown lane");
  if (
    t.kind === "review" &&
    (!t.parent ||
      t.id !== t.parent + "-review" ||
      !/^[-a-z0-9]+$/.test(t.parent))
  )
    throw Error("Missing parent");
  if (
    t.kind === "build" &&
    (projects[t.project].board ||
      !t.paths.length ||
      t.paths.some((p) => typeof p !== "string" || !/^\w+\.py$/.test(p)))
  )
    throw Error("Only explicitly listed Python files may be edited");
  if (t.issue !== undefined && (!Number.isSafeInteger(t.issue) || t.issue < 1))
    throw Error("Invalid issue");
  if (
    t.estimate !== undefined &&
    (!Number.isFinite(t.estimate) || t.estimate < 1 || t.estimate > 80)
  )
    throw Error("Invalid estimate");
}
export function allow(m: Meter, lane: Lane, now: number, cost: number) {
  if (
    !m.owner ||
    now >= cutoff ||
    now < m.at ||
    now - m.at > 120000 ||
    !Number.isFinite(cost) ||
    cost <= 0
  )
    return false;
  const periods = m.windows.map((w) => w.windowDurationMins);
  if (
    !periods.includes(10080) ||
    lane.startsWith("standard") !== periods.includes(300)
  )
    return false;
  return m.windows.every(
    (w) =>
      Number.isFinite(w.usedPercent) &&
      w.usedPercent >= 0 &&
      w.usedPercent + cost <= 100 - reserve &&
      Number.isInteger(w.resetsAt) &&
      w.resetsAt * 1000 > now &&
      w.windowDurationMins > 0,
  );
}
// Cost is measured in percentage points of weekly usage. Use the observed
// short-window cost separately when deciding whether a Standard job fits.
export function cost75(history: number[], initial: number) {
  const costs = history
    .filter((n) => Number.isFinite(n) && n >= 0)
    .sort((a, b) => a - b);
  return Math.max(
    1,
    costs.length < 5 ? initial : 0,
    costs[Math.ceil(0.75 * costs.length) - 1] ?? 0,
  );
}
export function eligible(
  m: Meter,
  lane: Lane,
  task: Task,
  now: number,
  weekly: number,
  short: number,
) {
  if (task.lane && task.lane !== lane) return false;
  if (!allow(m, lane, now, weekly)) return false;
  return m.windows.every((w) => {
    const cost = w.windowDurationMins === 300 ? short : weekly;
    const remaining = 100 - reserve - w.usedPercent;
    // Permit an initial day's work in a weekly window, then pace evenly.
    const elapsed =
      1 - (w.resetsAt * 1000 - now) / (w.windowDurationMins * 60000);
    const initial = w.windowDurationMins === 10080 ? 85 / 7 : 0;
    return (
      remaining >= cost &&
      w.usedPercent + cost <=
        Math.max(initial, Math.max(0, elapsed) * 85 + cost * 2)
    );
  });
}
export function sanitizedEnv(source: NodeJS.ProcessEnv = process.env) {
  const out: NodeJS.ProcessEnv = {
    GIT_TERMINAL_PROMPT: "0",
    GH_PROMPT_DISABLED: "1",
    DRIVE_AGENT: "claude",
    PYTHONDONTWRITEBYTECODE: "1",
  };
  for (const [k, v] of Object.entries(source)) {
    if (
      /^(systemroot|windir|programfiles(?:\(x86\))?|programdata|temp|tmp|path|pathext|comspec|userprofile|username|userdomain|home|appdata|localappdata|homedrive|homepath|psmodulepath|lang|os|processor_architecture|number_of_processors)$/i.test(
        k,
      )
    )
      out[k] = v;
  }
  return out;
}
