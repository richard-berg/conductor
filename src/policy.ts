import { spec } from "./registry.ts";
import { serviceHome } from "./host-paths.ts";
import { dashboardScope, pilotProject } from "./pilot-scope.ts";
import {
  newTestFile,
  manualSource,
  allowedSource,
  fixtureAllowed,
} from "../adapters/historical.ts";
export {
  newTestFile,
  manualSource,
  allowedSource,
  cookRoute,
} from "../adapters/historical.ts";
import {
  localProposal,
  validateFiles,
  productFile,
  permitsRemoval,
  removableProductFile,
  testRename,
} from "./scope.ts";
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
export const defaultCost = { weekly: 3, short: 15 };
export type Window = {
  windowDurationMins: number;
  usedPercent: number;
  resetsAt: number;
};
export type Meter = {
  at: number;
  owner: string;
  windows: Window[];
  limited?: true;
};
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
  finding?: string;
  lane?: Lane;
  estimate?: number;
  regression?: boolean;
  publish?: true;
  manual?: true;
  create?: string[];
  // Explicit old paths, including the source half of a rename.
  remove?: string[];
  fixture?: "cursor" | "response";
  brief?: { issue: number; hash: string; tables?: true };
  planning?: true;
  specialist?: Role;
  subject?: string;
  proposal?: string;
  lineage?: string;
  generation?: number;
};
export function creates(t: Task, path: string) {
  return t.work || t.manual ? !!t.create?.includes(path) : newTestFile(path);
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
  if (
    t.finding !== undefined &&
    (!/^finding-[a-f0-9]{30}$/.test(t.finding) ||
      !["issue", "maintenance"].includes(t.work ?? ""))
  )
    throw Error("Invalid finding binding");
  if (
    t.remove !== undefined &&
    (!permitsRemoval(t) ||
      !Array.isArray(t.remove) ||
      new Set(t.remove).size !== t.remove.length ||
      t.remove.some(
        (p) =>
          !t.paths.includes(p) ||
          t.create?.includes(p) ||
          (!removableProductFile(t.project, p) &&
            !(
              t.create?.length === 1 &&
              testRename(t.project, t.paths, t.remove!)?.to === t.create[0]
            )),
      ))
  )
    throw Error("Invalid managed deletion");
  const manualPath = (p: string) =>
    t.project === pilotProject
      ? !!t.brief &&
        dashboardScope(t.brief.issue, t.brief.tables === true).paths.includes(p)
      : manualSource(t.project, p);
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
      (!t.specialist &&
        (t.work === "issue" || !!t.finding) !== !!t.boardDigest) ||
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
      t.paths.some((p) => !manualPath(p)) ||
      (t.create !== undefined &&
        (!Array.isArray(t.create) ||
          new Set(t.create).size !== t.create.length ||
          t.create.some((p) => !t.paths.includes(p)) ||
          pythonProject(t.project))) ||
      (t.fixture !== undefined &&
        (!t.paths.includes("test_end_to_end.py") || !fixtureAllowed(t))) ||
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
        ? manualPath(p)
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
      t.generation > 12 ||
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

// Only verified, live quota determines readiness. The lag-adjusted estimate
// below can exceed 100 and is used exclusively for placement.
export function budgetStatus(m: Meter, lane: Lane, now: number) {
  if (!validReading(m, lane, now)) return "invalid reading";
  return m.limited || m.windows.some((w) => w.usedPercent >= 100)
    ? "exhausted"
    : "ready";
}

export function eligible(m: Meter, lane: Lane, task: Task, now: number) {
  return (
    (!task.lane || task.lane === lane) && budgetStatus(m, lane, now) === "ready"
  );
}

// Prefer a profile that can finish the turn. If none can, prefer the one
// covering the largest fraction of the estimate in its tightest window.
export function coverage(m: Meter, weekly: number, short: number) {
  return Math.min(
    1,
    ...m.windows.map(
      (w) =>
        Math.max(0, 100 - w.usedPercent) /
        (w.windowDurationMins === 300 ? short : weekly),
    ),
  );
}

export function placement(m: Meter, now: number, ratio = initialRatio) {
  // Penalize consumption ahead of elapsed time without delaying dispatch.
  const ahead = (w: Window) =>
    Math.max(
      0,
      w.usedPercent / 100 -
        1 +
        (w.resetsAt * 1000 - now) / (w.windowDurationMins * 60000),
    );
  const week = m.windows.find((w) => w.windowDurationMins === 10080)!;
  const spare = Math.max(0, 100 - week.usedPercent);
  const weeklyScore = spare / 100 - ahead(week);
  const short = m.windows.find((w) => w.windowDurationMins === 300);
  if (!short) return { score: weeklyScore, forecast: null };
  const windowMs = 300 * 60000;
  const remaining = Math.max(0, 100 - short.usedPercent);
  const perWindow = Math.min(100, 100 / ratio);
  const futureWindows = Math.max(
    0,
    ((week.resetsAt - short.resetsAt) * 1000) / windowMs,
  );
  const capacityLater = futureWindows * perWindow;
  const atRisk = Math.max(0, spare - capacityLater);
  const recoverable = Math.min(atRisk, (remaining / 100) * perWindow);
  const expiresIn = Math.min(short.resetsAt, week.resetsAt) * 1000 - now;
  const urgency = Math.max(0, 1 - expiresIn / windowMs);
  const bias =
    remaining >= 75 ? 1 : remaining >= 50 ? 0.5 : remaining >= 30 ? -1 : -2;
  const score =
    weeklyScore +
    bias -
    0.5 * ahead(short) +
    (0.4 * urgency * remaining) / 100 +
    recoverable / perWindow;
  return {
    score,
    forecast: { perWindow, futureWindows, capacityLater, atRisk, recoverable },
  };
}

export function sanitizedEnv(
  source: NodeJS.ProcessEnv = process.env,
  platform = process.platform,
) {
  const out: NodeJS.ProcessEnv = {
    GIT_TERMINAL_PROMPT: "0",
    GH_PROMPT_DISABLED: "1",
    PYTHONDONTWRITEBYTECODE: "1",
  };
  if (platform === "linux") {
    // Git, gh, Docker and pwsh also run with a candidate-controlled cwd.
    // Never search that directory or inherit shell / package-manager shims.
    out.PATH = "/usr/local/bin:/usr/bin:/bin";
    const home = serviceHome(source);
    if (home) out.HOME = home;
    if (source.LANG) out.LANG = source.LANG;
    if (source.TMPDIR?.startsWith("/")) out.TMPDIR = source.TMPDIR;
    // Preserve offline verification restrictions through nested launches.
    if (source.GIT_CONFIG_NOSYSTEM === "1") out.GIT_CONFIG_NOSYSTEM = "1";
    // An explicitly empty allowlist denies every protocol.
    if (source.GIT_ALLOW_PROTOCOL === "file" || source.GIT_ALLOW_PROTOCOL === "")
      out.GIT_ALLOW_PROTOCOL = source.GIT_ALLOW_PROTOCOL;
    if (source.POWERSHELL_TELEMETRY_OPTOUT === "1")
      out.POWERSHELL_TELEMETRY_OPTOUT = "1";
    if (source.POWERSHELL_UPDATECHECK === "Off")
      out.POWERSHELL_UPDATECHECK = "Off";
    return out;
  }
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
