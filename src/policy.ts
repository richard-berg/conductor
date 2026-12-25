import { spec } from "./registry.ts";
import { historicalSource } from "../adapters/legacy.ts";
import { localProposal, validateFiles, productFile } from "./scope.ts";
import { roles, risk, type Role } from "./risk.ts";
import { createHash } from "node:crypto";
export const briefHash = (body: string) =>
  createHash("sha256").update(body.replaceAll("\r", "").trim()).digest("hex");
import { projects, pythonProject, type Project } from "./registry.ts";
export { projects, type Project };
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
// Business Fast is priced at Standard through Dec 31. Use the operator's
// Eastern calendar for dispatch, consistent with the campaign cutoff.
export const fastEnd = Date.parse("2027-01-01T00:00:00-05:00");
export const reserve = 15;
export const defaultCost = { weekly: 3, short: 15 };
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
  // Host-assigned work. The export is bound before verification.
  work?: "issue" | "maintenance" | "initiative" | "goal";
  idea?: { title: string; body: string; goal: string };
  reviewSources?: string[];
  adjacent?: string;
  priority: number;
  parent?: string;
  issue?: number;
  boardDigest?: string;
  lane?: Lane;
  estimate?: number;
  regression?: boolean;
  publish?: true;
  manual?: true;
  create?: string[];
  fixture?: "cursor" | "response";
  brief?: { issue: number; hash: string };
  planning?: true;
  specialist?: Role;
  subject?: string;
  proposal?: string;
  lineage?: string;
  generation?: number;
};
export const cookRoute = "apps/api/src/routes/cooks.ts";
export function newTestFile(path: string) {
  return /^(packages\/(engines\/test|synthetic\/src)|apps\/api\/test)\/[a-z][a-z0-9-]*\.test\.ts$/.test(
    path,
  );
}
export function creates(t: Task, path: string) {
  return t.work || t.manual ? !!t.create?.includes(path) : newTestFile(path);
}
// Exact paths are granted by local operator manifests only. Nothing in a
// board description, worker response or planner output can opt into this.
export function manualSource(project: Project, path: string) {
  if (
    typeof path !== "string" ||
    path.length > 155 ||
    path
      .split("/")
      .some(
        (part) =>
          !/^(?:[A-Za-z0-9_][A-Za-z0-9_.-]*|\.github|\.opentofu-version)$/.test(
            part,
          ) || /\.$|^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(part),
      )
  )
    return false;
  if (allowedSource(project, path)) return true;
  if (/^\.github\/workflows\/[a-z][a-z0-9_-]*\.ya?ml$/.test(path)) return true;
  if (pythonProject(project)) return /^requirements(?:-dev)?\.txt$/.test(path);
  if (
    /^(?:(?:packages|apps)\/[\w-]+\/)?package\.json$|^pnpm-lock\.yaml$/.test(
      path,
    )
  )
    return true;
  if (/^(?:packages|apps)\/[\w-]+\/(?:src|test)\/[\w./-]+\.tsx?$/.test(path))
    return !/(?:^|\/)(?:migrations|node_modules|generated)(?:\/|$)/.test(path);
  return (
    project === "tactus" &&
    /^(?:docs\/(?:domain-model|technical-design)\.md|(?:packages\/db|apps\/api)\/README\.md|scripts\/(?:infra|compose)[\w.-]*\.ts|deploy\/compose\/(?:README\.md|Caddyfile|garage\.toml|garage-init\.sh|web\/index\.html|compose(?:\.dev)?\.ya?ml)|infra\/(?:\.opentofu-version|README\.md|environments\.json|(?:modules|roots)\/[\w/-]+\/[\w.-]+\.(?:tf|tofu|tftest\.hcl)))$/.test(
      path,
    )
  );
}
export function localOnly(t: Task) {
  if (t.work) return t.paths.some(localProposal);
  return (
    t.manual &&
    t.paths.some(
      (p) =>
        /^(?:\.github\/|scripts\/|infra\/|deploy\/|requirements(?:-dev)?\.txt$|pnpm-lock\.yaml$)|(?:^|\/)package\.json$/.test(
          p,
        ) ||
        (p.endsWith(".test.ts") && !creates(t, p)),
    )
  );
}
export function allowedSource(project: Project, path: string) {
  if (
    typeof path !== "string" ||
    /(^|\/)(con|prn|aux|nul|com\d|lpt\d)\./i.test(path)
  )
    return false;
  const config = spec(project);
  if (historicalSource(config.legacy, path)) return true;
  return (
    newTestFile(path) &&
    (config.legacy === "synthetic"
      ? path.startsWith("packages/synthetic/src/")
      : config.legacy === "engines" &&
        (path.startsWith("packages/engines/test/") ||
          path.startsWith("apps/api/test/")))
  );
}
export function checkTask(t: Task) {
  if (
    !t ||
    !Object.hasOwn(projects, t.project) ||
    !/^[-a-z0-9]{1,80}$/.test(t.id) ||
    !t.objective?.trim() ||
    !["audit", "build", "review"].includes(t.kind) ||
    !Number.isSafeInteger(t.priority) ||
    !/^[0-9a-f]{40}$/.test(t.base) ||
    !Array.isArray(t.paths) ||
    (t.kind !== "review" && t.parent !== undefined)
  )
    throw Error("Invalid task or unpinned base");
  if (t.work !== undefined) {
    if (
      !["issue", "maintenance", "initiative", "goal"].includes(t.work) ||
      t.manual !== undefined ||
      t.brief ||
      t.fixture ||
      t.adjacent ||
      t.planning ||
      (t.work === "initiative" &&
        !t.specialist &&
        (!t.idea?.title || !t.idea?.body || !t.idea?.goal)) ||
      (t.work !== "initiative" && !!t.idea) ||
      (t.kind === "audit" && !t.specialist) ||
      (!t.specialist && (t.work === "issue") !== !!t.boardDigest) ||
      (t.create &&
        (!Array.isArray(t.create) ||
          t.create.some((p) => !t.paths.includes(p)))) ||
      (t.paths.length && !t.create) ||
      (t.kind !== "build" && !t.paths.length) ||
      t.reviewSources ||
      t.regression !== undefined
    )
      throw Error("Invalid product assignment");
    if (t.paths.length) validateFiles(t.paths);
  } else if (
    t.manual !== undefined ||
    t.create !== undefined ||
    t.fixture !== undefined ||
    t.brief !== undefined
  ) {
    if (
      t.manual !== true ||
      t.boardDigest ||
      t.planning ||
      (t.kind === "audit" && !t.specialist) ||
      !t.paths.length ||
      t.paths.length > 48 ||
      new Set(t.paths.map((p) => p.toLowerCase())).size !== t.paths.length ||
      t.paths.some((p) => !manualSource(t.project, p)) ||
      (t.create !== undefined &&
        (!Array.isArray(t.create) ||
          new Set(t.create).size !== t.create.length ||
          t.create.some((p) => !t.paths.includes(p)) ||
          pythonProject(t.project))) ||
      (t.fixture !== undefined &&
        (!t.paths.includes("test_end_to_end.py") ||
          !(
            (t.fixture === "cursor" && t.project === "monday-to-azure") ||
            (t.fixture === "response" && t.project === "cantori-attendance")
          ))) ||
      (t.brief !== undefined &&
        (!Number.isSafeInteger(t.brief.issue) ||
          t.brief.issue < 1 ||
          !/^[0-9a-f]{64}$/.test(t.brief.hash))) ||
      (t.publish && localOnly(t))
    )
      throw Error("Invalid mandatory review scope");
  }
  const allowed = (p: string) =>
    t.work
      ? productFile(p)
      : t.manual
        ? manualSource(t.project, p)
        : allowedSource(t.project, p);
  if (
    (t.planning || t.specialist || t.subject) &&
    (t.kind !== "audit" ||
      t.publish ||
      t.issue ||
      t.boardDigest ||
      t.lane ||
      (t.planning
        ? t.planning !== true || t.specialist || t.subject || t.paths.length
        : !t.specialist ||
          !roles.includes(t.specialist) ||
          !t.subject ||
          !/^[-a-z0-9]{1,73}$/.test(t.subject) ||
          t.paths.some((p) => !allowed(p))))
  )
    throw Error("Invalid read-only role");
  if (
    t.generation !== undefined &&
    (!Number.isSafeInteger(t.generation) ||
      t.generation < 1 ||
      t.generation > 3 ||
      !t.lineage ||
      !/^[-a-z0-9]{1,73}$/.test(t.lineage))
  )
    throw Error("Invalid integration lineage");
  if (
    t.adjacent !== undefined &&
    (!t.regression ||
      t.manual ||
      t.kind === "audit" ||
      !t.adjacent ||
      t.paths.at(-1) !== t.adjacent ||
      newTestFile(t.adjacent) ||
      risk(t) >= "R3")
  )
    throw Error("Invalid adjacent scope");
  if (t.lane && !lanes.includes(t.lane)) throw Error("Unknown lane");
  if (
    t.publish !== undefined &&
    (t.publish !== true ||
      t.boardDigest ||
      t.kind === "audit" ||
      t.issue !== undefined)
  )
    throw Error("Invalid local delivery request");
  if (
    t.boardDigest !== undefined &&
    (!t.issue ||
      (!t.work && !spec(t.project).board) ||
      !/^[a-f0-9]{64}$/.test(t.boardDigest) ||
      (!t.work &&
        t.regression !== true &&
        !(t.regression === false && t.paths.every(newTestFile))) ||
      t.kind === "audit" ||
      t.lane !== undefined ||
      t.estimate !== undefined)
  )
    throw Error("Invalid board task");
  if (
    t.reviewSources !== undefined &&
    (pythonProject(t.project) ||
      (t.kind === "audit" && !t.specialist) ||
      !Array.isArray(t.reviewSources) ||
      t.reviewSources.some(
        (p) => !allowedSource(t.project, p) || newTestFile(p),
      ))
  )
    throw Error("Only supported source files may be added to the review");
  if (
    t.regression !== undefined &&
    (typeof t.regression !== "boolean" ||
      (t.regression &&
        (t.kind === "audit" ||
          !(!pythonProject(t.project)
            ? t.paths.some(newTestFile) && t.paths.some((p) => !newTestFile(p))
            : t.paths.some((p) => /^test_\w+\.py$/.test(p))))))
  )
    throw Error("Regression verification requires a supported test file");
  if (
    t.kind === "review" &&
    (!t.parent ||
      t.id !== t.parent + "-review" ||
      !/^[-a-z0-9]+$/.test(t.parent))
  )
    throw Error("Missing parent");
  if (
    t.kind !== "audit" &&
    ((t.kind === "build" && t.id.length > 73) ||
      (!t.paths.length && !t.work) ||
      new Set(t.paths).size !== t.paths.length ||
      t.paths.some((p) => !allowed(p)))
  )
    throw Error("Expected explicitly approved source files for this project");
  if (risk(t) === "R4")
    throw Error("Operator decision required before execution");
  if (t.issue !== undefined && (!Number.isSafeInteger(t.issue) || t.issue < 1))
    throw Error("Invalid issue");
  if (
    t.estimate !== undefined &&
    (!Number.isFinite(t.estimate) || t.estimate < 1 || t.estimate > 80)
  )
    throw Error("Invalid estimate");
}
export function validReading(m: Meter, lane: Lane, now: number) {
  if (
    !m.owner ||
    !Number.isFinite(now) ||
    !Number.isFinite(m.at) ||
    now >= cutoff ||
    now < m.at ||
    now - m.at > 120000
  )
    return false;
  const periods = m.windows.map((w) => w.windowDurationMins);
  if (
    periods.length !== (lane.startsWith("standard") ? 2 : 1) ||
    !periods.includes(10080) ||
    lane.startsWith("standard") !== periods.includes(300)
  )
    return false;
  return m.windows.every(
    (w) =>
      Number.isFinite(w.usedPercent) &&
      w.usedPercent >= 0 &&
      w.usedPercent <= 100 &&
      Number.isSafeInteger(w.resetsAt) &&
      w.resetsAt * 1000 > now &&
      w.resetsAt * 1000 <= now + (w.windowDurationMins + 1) * 60000 &&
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
const usable = 100 - reserve;
export const initialRatio = defaultCost.short / defaultCost.weekly;

// Percentage points of the five-hour meter per weekly point. Use totals
// so rounded zeros don't bias the estimate. Five weekly points of prior
// weight keep a single job (or a delayed meter) from dominating a lane.
export function usageRatio(weekly: number, short: number) {
  if (
    !Number.isFinite(weekly) ||
    !Number.isFinite(short) ||
    weekly <= 0 ||
    short <= 0
  )
    return initialRatio;
  return (short + 5 * initialRatio) / (weekly + 5);
}

// Call only on a fresh meter, after applying reservations. Current capacity
// expires at the earlier boundary. Count partial future windows pro rata.
export function placement(m: Meter, now: number, ratio = initialRatio) {
  const week = m.windows.find((w) => w.windowDurationMins === 10080)!;
  const spare = Math.max(0, usable - week.usedPercent);
  const weeklyScore = spare / usable;
  const short = m.windows.find((w) => w.windowDurationMins === 300);
  if (!short) return { score: weeklyScore, forecast: null };
  const windowMs = 300 * 60000;
  const remaining = 100 - short.usedPercent;
  const room = Math.max(0, remaining - reserve);
  const perWindow = Math.min(usable, usable / ratio);
  const futureWindows = Math.max(
    0,
    ((week.resetsAt - short.resetsAt) * 1000) / windowMs,
  );
  const capacityLater = futureWindows * perWindow;
  // How much weekly allowance is at risk if we skip the current window?
  const atRisk = Math.max(0, spare - capacityLater);
  const recoverable = Math.min(atRisk, (room / usable) * perWindow);
  const expiresIn = Math.min(short.resetsAt, week.resetsAt) * 1000 - now;
  const urgency = Math.max(0, 1 - expiresIn / windowMs);
  const bias =
    remaining >= 75 ? 1 : remaining >= 50 ? 0.5 : remaining >= 30 ? -1 : -2;
  // Give scarce weekly capacity a chance to fall behind a full Premium
  // profile in the middle band. Low five-hour capacity is a fallback.
  const score =
    weeklyScore +
    bias +
    (0.5 * urgency * room) / usable +
    recoverable / perWindow;
  return {
    score,
    forecast: { perWindow, futureWindows, capacityLater, atRisk, recoverable },
  };
}

export function budgetStatus(
  m: Meter,
  lane: Lane,
  now: number,
  weekly = defaultCost.weekly,
  short = defaultCost.short,
  ratio = initialRatio,
) {
  if (!validReading(m, lane, now)) return "invalid reading";
  if (!Number.isFinite(ratio) || ratio <= 0) return "invalid estimate";
  const { forecast } = placement(m, now, ratio);
  for (const w of m.windows) {
    const window = w.windowDurationMins === 300 ? "5h" : "weekly";
    const cost = w.windowDurationMins === 300 ? short : weekly;
    if (!Number.isFinite(cost) || cost <= 0) return "invalid estimate";
    const remaining = 100 - reserve - w.usedPercent;
    if (remaining < cost) return window + " reserve";
    const elapsed = Math.max(
      0,
      1 - (w.resetsAt * 1000 - now) / (w.windowDurationMins * 60000),
    );
    const initial = w.windowDurationMins === 10080 ? usable / 7 : 0;
    let ceiling = Math.max(initial, elapsed * usable + 2 * cost);
    if (forecast) {
      // Allow one extra five-hour window of weekly burn, capped at a
      // quarter of the usable week. Increase that only for deadline risk.
      const lead = Math.min(usable / 4, forecast.perWindow);
      ceiling =
        w.windowDurationMins === 10080
          ? Math.max(
              ceiling,
              elapsed * usable + lead,
              usable - forecast.capacityLater,
            )
          : Math.max(ceiling, 50);
    }
    if (w.usedPercent + cost > ceiling) return window + " pacing";
  }
  return "ready";
}
export function eligible(
  m: Meter,
  lane: Lane,
  task: Task,
  now: number,
  weekly: number,
  short: number,
  ratio = initialRatio,
) {
  if (task.lane && task.lane !== lane) return false;
  return budgetStatus(m, lane, now, weekly, short, ratio) === "ready";
}
export function sanitizedEnv(source: NodeJS.ProcessEnv = process.env) {
  const out: NodeJS.ProcessEnv = {
    GIT_TERMINAL_PROMPT: "0",
    GH_PROMPT_DISABLED: "1",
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
