import { githubInventory } from "./github-monitor.ts";
import { monitoring } from "./monitoring.ts";
import { assignmentApi } from "./assignment-api.ts";
import { registerDashboard } from "./assignment-preflight.ts";
import { AssignmentRefused } from "./assignment-control.ts";
import {
  assignmentIssues,
  issueStatus,
  retryReconciliation,
} from "./issues.ts";
import {
  applyProjectControl,
  projectControl,
  receipt,
} from "./project-control.ts";
import { selectedRelease } from "./upgrade.ts";
import { installed } from "./writer.ts";
import { newWorkApi } from "./new-work-api.ts";
import { readHandoffs } from "./operator-queue.ts";
import { productActions } from "./product-actions.ts";
import { productResponse } from "./product-http.ts";
import { denialResponse } from "./denial-api.ts";
import { decisionResponse } from "./decision-api.ts";
import { outcomeRecorder } from "./decision-recorder.ts";
import { reference } from "./outcomes.ts";
import { inboxReader, observationInterval } from "./inbox.ts";
import { acknowledgement, markRead } from "./inbox-cli.ts";
import type { Context } from "./decision.ts";
import type { ProtectedHandler } from "./protected-control.ts";
import {
  Refused,
  installedReverifyRequests,
  reverifyRequests,
  type ReverifyHost,
} from "./reverify-request.ts";
import { spec, autonomy, maintenance, projectNames } from "./registry.ts";
import { workLabel, workDetails } from "./work-label.ts";
import { nextReserve } from "./reserve.ts";
import { intakeFlag } from "./intake.ts";
import type { Task } from "./policy.ts";
import { summary as morningSummary } from "./report.ts";
import { ciBlocks } from "./delivery.ts";
import { activityReader } from "./activity.ts";
import { sessionReport } from "./sessions.ts";
import { readWorkspace } from "./openrouter.ts";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import {
  attachBrowser,
  browserConfig,
  statusPath,
  type Enrollment,
} from "./browser.ts";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { root, data, stopFile } from "./host.ts";
import {
  projects,
  lanes,
  budgetStatus,
  validReading,
  type Lane,
  type Meter,
} from "./policy.ts";
import type { Queue } from "./state.ts";

function timestamp(at: unknown) {
  return typeof at === "number" ? new Date(at).toISOString() : null;
}
const repositories = Object.fromEntries(
  projectNames.map((p) => [p, spec(p).repository]),
);
// Capture the identity at process start. A later pointer or manifest change
// must never make the old dashboard claim to be the replacement.
const manifest = join(root, "release.json");
const release = existsSync(manifest)
  ? JSON.parse(readFileSync(manifest, "utf8"))
  : undefined;
function references(
  q: Queue,
  keys: Set<string>,
  cards: Set<string>,
  links: Map<string, number>,
) {
  const rows = q.db
    .prepare(
      `WITH RECURSIVE related(root,job) AS (
   SELECT root,job FROM deliveries
   UNION SELECT root,root FROM deliveries
   UNION SELECT r.root,i.previous FROM related r JOIN integrations i ON i.job=r.job
 )
 SELECT j.id,j.project,coalesce(s.task,j.task) AS assignment,d.pr,c.value idea,d.attempt,coalesce(json_extract(original.task,'$.issue'),json_extract(original.task,'$.brief.issue')) AS originalIssue
 FROM jobs j LEFT JOIN jobs s ON s.id=coalesce(json_extract(j.task,'$.subject'),json_extract(j.task,'$.parent')) AND s.project=j.project
 LEFT JOIN related r ON r.job=coalesce(s.id,j.id)
 LEFT JOIN deliveries d ON d.project=j.project AND d.root=r.root
 LEFT JOIN jobs original ON original.id=d.root AND original.project=j.project
 LEFT JOIN controls c ON c.name='idea:'||d.root
 WHERE j.id IN (SELECT value FROM json_each(?))`,
    )
    .all(JSON.stringify([...keys]));
  return Object.fromEntries(
    rows.map((row) => {
      const b = JSON.parse(String(row.assignment)) as Task;
      const details = workDetails(b);
      return [
        String(row.id),
        {
          project: String(row.project),
          title: workLabel(b),
          issue:
            b.issue ??
            b.brief?.issue ??
            row.originalIssue ??
            links.get(String(row.id)) ??
            (Number(row.idea) || null),
          pr: row.pr,
          base: b.base,
          source: details.source,
          line: details.line,
          ...(cards.has(String(row.id))
            ? { details, attempt: Number(row.attempt) || 0 }
            : {}),
        },
      ];
    }),
  );
}
function subscriptions(q: Queue, now: number) {
  const accounts = q.db
    .prepare(
      `SELECT w.lane,w.reading,w.owner,m.verified,m.problem,r.enabled,
     EXISTS(SELECT 1 FROM jobs WHERE lane=w.lane AND status='running') AS busy
     FROM workers w LEFT JOIN meter_status m ON w.lane=m.lane LEFT JOIN native_routes r ON w.lane=r.lane ORDER BY w.lane`,
    )
    .all()
    .map((r) => {
      const lane = r.lane as Lane;
      const m: Meter = {
        at: Number(r.verified),
        owner: String(r.owner),
        windows: JSON.parse(String(r.reading)),
      };
      let status = "inactive";
      const meterOnly = q.meterOnly(lane);
      if (r.enabled === 1 || meterOnly) {
        if (r.problem && r.problem !== "exhausted") status = String(r.problem);
        else if (!r.verified || !validReading(m, lane, now)) status = "stale";
        else if (r.busy) status = "busy";
        else if (r.problem === "exhausted") status = "exhausted";
        else status = budgetStatus(m, lane, now);
        if (meterOnly)
          status = status === "ready" ? "meter only" : "meter only · " + status;
      }
      return {
        lane,
        status,
        lastKnown: m.windows
          .map(
            (w) =>
              Math.round(100 - w.usedPercent) +
              "% / " +
              w.windowDurationMins / 60 +
              "h",
          )
          .join(" · "),
        resetsUTC: m.windows
          .map(
            (w) =>
              w.windowDurationMins / 60 +
              "h " +
              new Date(w.resetsAt * 1000)
                .toISOString()
                .slice(5, 16)
                .replace("T", " "),
          )
          .join(" · "),
        lastVerified: timestamp(r.verified),
      };
    });
  return [
    ...accounts,
    ...lanes
      .filter((lane) => !accounts.some((a) => a.lane === lane))
      .map((lane) => ({
        lane,
        status: "not enrolled",
        lastKnown: "–",
        resetsUTC: "–",
        lastVerified: null,
      })),
  ];
}

// Only the fixed text report of a recorded issue run is browsable. Never
// resolve a client-supplied filename, a junction or a linked report.
function reportPath(id: string) {
  if (!/^[-a-z0-9]{1,80}$/.test(id)) return;
  const runs = join(data, "runs"),
    dir = join(runs, id),
    path = join(dir, "result.md");
  try {
    const file = lstatSync(path);
    if (
      file.isFile() &&
      file.nlink === 1 &&
      file.size <= 1024 * 1024 &&
      lstatSync(dir).isDirectory() &&
      lstatSync(runs).isDirectory()
    )
      return path;
  } catch {
    /* Some jobs stop before writing a report. */
  }
}
export function snapshot(
  q: Queue,
  now = Date.now(),
  minutes = 1440,
  context?: Context,
  readOnly = false,
) {
  const since = now - minutes * 60000;
  const rows = (sql: string, ...params: number[]) =>
    q.db.prepare(sql).all(...params);
  const merges = rows(
    "SELECT d.root,d.updated-j.started AS ms FROM deliveries d JOIN jobs j ON j.id=d.root WHERE d.stage='merged' AND j.started IS NOT NULL AND d.updated BETWEEN ? AND ?",
    since,
    now,
  )
    .map((r) => Number(r.ms))
    .sort((a, b) => a - b);
  const summary = q.db
    .prepare(
      "SELECT count(*) reviews,sum(status='ready') approved FROM jobs WHERE id LIKE '%-review' AND status IN ('ready','held') AND json_extract(task,'$.generation') IS NULL AND id NOT LIKE '%-fix-%' AND ended BETWEEN ? AND ?",
    )
    .get(since, now)!;
  const version = context?.release ?? release?.version ?? "development";
  // The installed supervisor also supplies a context. Only attribute this
  // process's startup commit to the version named by its own manifest.
  const commit =
    version === release?.version &&
    release?.source?.dirty === false &&
    typeof release.source.commit === "string" &&
    /^[a-f0-9]{40}$/.test(release.source.commit)
      ? release.source.commit
      : undefined;
  const paused = context?.paused ?? existsSync(stopFile);
  const delivery = context?.delivery ?? existsSync(join(data, "delivery"));
  const service = readOnly
    ? "draining"
    : (q.db.prepare("SELECT phase FROM pulses WHERE id='@supervisor'").get()
        ?.phase ?? "online");
  const activeWork =
    rows(`SELECT j.id AS job,j.project,j.status,j.lane AS account,p.phase,j.started,
   coalesce(json_extract(j.task,'$.specialist'),CASE WHEN json_extract(j.task,'$.planning') THEN 'planner' ELSE json_extract(j.task,'$.kind') END) AS role
   FROM jobs j LEFT JOIN pulses p ON p.id=j.id WHERE j.status IN ('running','verifying') ORDER BY j.started,j.rowid`);
  const impact = q.impactScheduling;
  const upNext = q
    .preview(now, impact)
    .map(({ task: t, wait, reason, proposed, restriction }) => ({
      scheduling:
        paused || service === "draining" || wait
          ? undefined
          : proposed === null
            ? "Proposed hold · " + restriction
            : (impact ? "Rank " : "Proposed rank ") + proposed + " · " + reason,
      job: t.id,
      project: t.project,
      role: t.specialist ?? (t.planning ? "planner" : t.kind),
      wait: paused
        ? "Supervisor paused"
        : service === "draining"
          ? "Release handoff"
          : wait,
    }));
  const report = morningSummary(q, now, since, -1);
  const links = assignmentIssues(q);
  const view = {
    now,
    since,
    repositories,
    activeWork,
    upNext,
    service,
    readOnly,
    issues: issueStatus(
      q,
      now,
      since,
      paused,
      existsSync(intakeFlag),
      delivery,
      new Map(upNext.map((r) => [String(r.job), r.wait ?? ""])),
      links,
      readHandoffs(data),
      (id) => !!reportPath(id),
      !readOnly,
    ),
    version,
    commit,
    paused,
    delivery,
    ciBlocks: ciBlocks(q),
    active: activeWork.length,
    queued: upNext.length,
    unread: Number(
      q.db.prepare("SELECT count(*) AS n FROM pending_notices").get()!.n,
    ),
    report,
    merged: report.results.filter((r) => r.status === "merged").length,
    median: merges.length
      ? Math.round(
          (merges[Math.floor(merges.length / 2)]! +
            merges[Math.floor((merges.length - 1) / 2)]!) /
            120000,
        )
      : null,
    reviews: Number(summary.reviews),
    approved: Number(summary.approved),
    projects: Object.keys(projects).map((name) => ({
      name,
      mode: spec(name as keyof typeof projects).mode,
      autonomy: autonomy(name),
      maintenance: maintenance(name),
      automaticDelivery: spec(name).automaticDelivery,
      paused: q.paused(name),
      control: readOnly ? undefined : projectControl(q, name, version),
      board: spec(name).board,
      refill: existsSync(intakeFlag)
        ? (nextReserve(q, name, now) ?? null)
        : null,
    })),
    accounts: subscriptions(q, now),
    jobs: rows(
      "SELECT j.id AS job,j.project,coalesce(json_extract(j.task,'$.specialist'),CASE WHEN json_extract(j.task,'$.planning') THEN 'planner' ELSE json_extract(j.task,'$.kind') END) AS role,j.status,CASE WHEN j.status='running' THEN j.lane END AS account,p.phase,round((coalesce(j.ended,?)-j.started)/60000.0,1) AS minutes FROM jobs j LEFT JOIN pulses p ON p.id=j.id WHERE j.status IN ('running','verifying','queued','review','waiting') OR j.ended BETWEEN ? AND ? ORDER BY j.status IN ('running','verifying','queued','review','waiting') DESC,j.ended DESC,j.rowid DESC",
      now,
      since,
      now,
    ),
    reviewHistory: rows(
      `SELECT d.root AS change,d.project,v.pr,v.head,coalesce(c.kind,'commit') AS activity,c.id AS finding,c.outcome FROM revisions v JOIN deliveries d ON v.root=d.root LEFT JOIN discussion c ON c.root=v.root AND c.head=v.head ORDER BY v.created DESC,c.rowid DESC LIMIT 500`,
    ),
    deliveryQueue: rows(
      `SELECT d.root AS change,d.project,d.stage,d.attempt AS repairs,d.pr,d.head,
       CASE WHEN d.stage='held' AND m.value IS NOT NULL THEN m.value
       WHEN d.stage='held' AND d.pr IS NULL THEN
          CASE WHEN d.digest IS NULL THEN 'No verified patch'
          WHEN coalesce(json_extract(j.task,'$.publish'),0)=0 AND json_extract(j.task,'$.boardDigest') IS NULL THEN 'Publication not authorized'
          ELSE (SELECT value FROM controls WHERE name='held-audit:'||d.job||':'||d.digest) END
        END AS blocker,
       s.state github,s.verified,s.checked,json_extract(j.task,'$.base') base
       FROM deliveries d LEFT JOIN pull_status s ON s.job=d.job LEFT JOIN jobs j ON j.id=d.job
       LEFT JOIN controls m ON m.name='maintenance-hold:'||d.job
      WHERE d.stage NOT IN ('merged','closed','superseded','local') OR d.updated BETWEEN ? AND ? ORDER BY d.updated DESC`,
      since,
      now,
    ).map(({ verified, checked, github, ...row }) => ({
      ...row,
      change: row.change,
      blocker: row.blocker,
      github,
      lastChecked: timestamp(checked),
      overdue: !!(
        row.stage === "held" &&
        row.pr &&
        row.head &&
        checked &&
        Number(checked) < now - observationInterval &&
        !paused &&
        !q.paused(String(row.project))
      ),
      lastVerified: timestamp(verified),
    })),
    alerts: rows(
      "SELECT id,job,detail,datetime(time/1000,'unixepoch','localtime') AS recorded FROM pending_notices ORDER BY id DESC",
    ),
    plans: rows(
      "SELECT id,project,state,substr(plan,1,300) AS proposal FROM proposals WHERE created BETWEEN ? AND ? ORDER BY created DESC",
      since,
      now,
    ),
    intake: rows(
      "SELECT substr(name,8) project, j.value detail, json_extract(c.value,'$.delay') pollMinutes FROM controls c, json_each(CASE WHEN name LIKE 'intake:%' THEN c.value END,'$.details') j ORDER BY name,j.key",
    ),
    metrics: rows(
      `WITH waits AS (
        SELECT j.id, (j.started-max(h.at))/60000.0 AS minutes
        FROM jobs j JOIN history h ON h.job=j.id AND h.phase='queued' AND h.at<=j.started
        WHERE j.started BETWEEN ? AND ? GROUP BY j.id
      )
      SELECT (SELECT count(*) FROM integrations i WHERE i.job IN (
        SELECT h.job FROM history h WHERE h.phase='queued' AND h.at BETWEEN ? AND ?
      )) AS reconciliations,
      (SELECT round(avg(minutes),1) FROM waits) AS avgQueueMinutes,
      count(*) AS reportedMerges,round(avg(json_extract(c.value,'$.minutes')),1) AS operatorMinutesPerMerge,
      sum(json_extract(c.value,'$.defects')) AS reportedDefects
      FROM deliveries d JOIN controls c ON c.name='outcome:'||d.root
      WHERE d.stage='merged' AND d.updated BETWEEN ? AND ?`,
      since,
      now,
      since,
      now,
      since,
      now,
    ),
    waiting: rows(
      "SELECT job,detail FROM events WHERE time BETWEEN ? AND ? AND (detail LIKE 'Waiting %' OR detail LIKE 'Reconciled %') ORDER BY rowid DESC",
      since,
      now,
    ),
  };
  const keys = new Set<string>();
  for (const group of [
    view.activeWork,
    view.upNext,
    view.jobs,
    view.alerts,
    view.waiting,
    view.deliveryQueue,
    view.reviewHistory,
    view.report.decisions,
    view.report.results,
  ]) {
    for (const item of group)
      for (const [field, value] of Object.entries(item))
        if (
          ["job", "change", "evidence"].includes(field) &&
          typeof value === "string"
        )
          keys.add(value);
  }
  const refs = references(
    q,
    keys,
    new Set([...activeWork, ...upNext].map((item) => String(item.job))),
    links,
  );
  return {
    ...view,
    references: refs,
    jobs: view.jobs.map((row) => {
      const ref = refs[String(row.job)];
      return {
        job: row.job,
        project: row.project,
        issue: ref?.issue ?? null,
        pr: ref?.pr ?? null,
        base: ref?.base ?? null,
        role: row.role,
        status: row.status,
        account: row.account,
        phase: row.phase,
        minutes: row.minutes,
      };
    }),
    deliveryQueue: view.deliveryQueue.map((row) => ({
      ...row,
      issue: refs[String(row.change)]?.issue ?? null,
    })),
  };
}
export function dashboard(
  q: Queue,
  port: number | undefined = undefined,
  selected: () => string | undefined = existsSync(join(root, "release.json"))
    ? selectedRelease
    : () => "development",
  simulation?: ReverifyHost,
  enrollment?: Enrollment,
) {
  // Packaged tests also have a manifest. A test listener can serve
  // only a disposable in-memory queue on loopback and a random local port.
  if (
    enrollment &&
    (q.db.location() !== null || enrollment.bind !== "127.0.0.1" || port !== 0)
  )
    throw Error("Browser tests require an isolated supervisor");
  // A caller-supplied host is only for disposable source simulations.
  if (simulation && (port !== 0 || existsSync(join(root, "release.json"))))
    throw Error("Reverification requires an isolated supervisor");
  const context = () => {
    if (!simulation) return;
    const view = simulation.context();
    if (!view?.release || view.release !== selected())
      throw new Refused("Supervisor release unavailable.");
    return view;
  };
  const requests =
    simulation &&
    reverifyRequests(q, {
      inspect: (task) => simulation.inspect(task),
      validate: (task) => simulation.validate(task),
      verify: (task, patch) => simulation.verify(task, patch),
      context,
    });
  return serve(q, selected, requests, port, undefined, enrollment);
}

export function supervisorDashboard(
  q: Queue,
  selected: () => string | undefined,
  draining: () => boolean,
  protectedHandler?: ProtectedHandler,
) {
  const requests = installedReverifyRequests(q, selected, draining);
  return {
    server: serve(
      q,
      selected,
      requests,
      undefined,
      protectedHandler,
      installed ? browserConfig() : undefined,
    ),
    drain: requests.drain,
  };
}

function serve(
  q: Queue,
  selected: () => string | undefined,
  requests?: ReturnType<typeof reverifyRequests>,
  port = 43127,
  protectedHandler?: ProtectedHandler,
  browser?: Enrollment,
) {
  const context = () => requests?.context();
  const controlRelease = requests ? () => context()?.release : selected;
  const activity = activityReader(q, join(data, "runs"));
  const readInbox = inboxReader(q);
  const nonce = randomBytes(24).toString("hex");
  const evidence = outcomeRecorder(q, nonce);
  const products = productActions(q, nonce, () => {
    const productRelease = controlRelease();
    if (!productRelease || q.readOnly) throw Error("Unavailable supervisor");
    return (
      context() ?? {
        release: productRelease,
        paused: existsSync(stopFile),
        delivery: existsSync(join(data, "delivery")),
      }
    );
  });
  async function handle(
    req: IncomingMessage,
    res: ServerResponse,
    external?: string,
  ) {
    const address = external ?? "127.0.0.1:" + (port || req.socket.localPort);
    const origin = (external ? "https://" : "http://") + address;
    res.setHeader("Cache-Control", "no-store");
    res.setHeader(
      "Content-Security-Policy",
      req.url === statusPath
        ? "default-src 'none'; frame-ancestors 'none'; base-uri 'none'"
        : "default-src 'none'; script-src 'nonce-" +
            nonce +
            "'; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'",
    );
    res.setHeader("X-Content-Type-Options", "nosniff");
    const reject = (status = 403) => {
      res.writeHead(status);
      res.end();
    };
    if (
      req.headers.host !== address ||
      (req.headers.origin && req.headers.origin !== origin)
    )
      return reject();
    try {
      const current = selected();
      const observing = !!current && !!monitoring().current();
      const readOnly = !current || observing;
      if (req.method === "GET" && req.url === statusPath) {
        if (!current) return reject(503);
        const jobs = q.db
          .prepare("SELECT status, count(*) AS count FROM jobs GROUP BY status")
          .all();
        const counts: Record<string, number> = {};
        for (const name of ["queued", "running", "verifying", "held"])
          counts[name] = Number(
            jobs.find((j) => j.status === name)?.count ?? 0,
          );
        const commit =
          current === release?.version &&
          release?.source?.dirty === false &&
          typeof release.source.commit === "string" &&
          /^[0-9a-f]{40}$/.test(release.source.commit)
            ? release.source.commit
            : null;
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            protocol: 1,
            version: current,
            commit,
            paused: existsSync(stopFile),
            jobs: counts,
          }),
        );
        return;
      }
      const control =
        req.method === "POST" &&
        req.headers.origin === origin &&
        req.headers["x-control"] === nonce;
      const match = /^\/(pause|resume)\/([a-z][a-z0-9-]*)$/.exec(req.url ?? "");
      // Preserve the project client's stale-preview response without opening
      // a write transaction, even for a replay of an existing receipt.
      if (readOnly && req.method !== "GET")
        return reject(control && match ? 409 : 403);
      if (
        protectedHandler &&
        !readOnly &&
        req.method === "GET" &&
        req.url === "/protected"
      ) {
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.setHeader("Referrer-Policy", "no-referrer");
        res.end(
          readFileSync(join(root, "src", "protected.html"), "utf8").replaceAll(
            "NONCE_VALUE",
            nonce,
          ),
        );
        return;
      }
      if (req.url?.startsWith("/api/v1/protected/")) {
        if (
          !protectedHandler ||
          readOnly ||
          req.headers["x-control"] !== nonce ||
          (req.method !== "GET" && !control) ||
          req.headers["transfer-encoding"] !== undefined ||
          (req.headers["content-length"] ?? "0") !== "0" ||
          req.headers.expect !== undefined
        )
          return reject();
        try {
          const value = await protectedHandler(
            req.method ?? "",
            req.url,
            req.headers,
            nonce,
          );
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(value));
        } catch {
          res.writeHead(409, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              protocol: 1,
              error:
                "Unavailable, stale or unconfirmed. Inspect the receipt and GitHub before acting. No retry was queued.",
            }),
          );
        }
        return;
      }
      if (
        req.method === "GET" &&
        (req.url === "/github-links.js" ||
          req.url === "/inbox.js" ||
          req.url === "/issues.js" ||
          req.url === "/table-tools.js" ||
          req.url === "/dashboard-help.js" ||
          req.url === "/dashboard-window.js" ||
          req.url === "/table-tools.css")
      ) {
        res.setHeader(
          "Content-Type",
          req.url.endsWith(".css")
            ? "text/css; charset=utf-8"
            : "text/javascript; charset=utf-8",
        );
        res.end(readFileSync(join(root, "src", req.url.slice(1))));
        return;
      }
      if (
        req.method === "GET" &&
        (req.url === "/" ||
          req.url === "/projects" ||
          req.url === "/new-work" ||
          req.url === "/assignments" ||
          req.url === "/inbox" ||
          req.url === "/product" ||
          req.url === "/denials" ||
          req.url === "/activity" ||
          (requests && !readOnly && req.url === "/reverify"))
      ) {
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.end(
          readFileSync(
            join(
              root,
              req.url === "/product"
                ? "src/product.html"
                : req.url === "/assignments"
                  ? "src/assignments.html"
                  : req.url === "/new-work"
                    ? "src/new-work.html"
                    : req.url === "/denials"
                      ? "src/denials.html"
                      : req.url === "/inbox"
                        ? "src/inbox.html"
                        : req.url === "/reverify"
                          ? "src/reverify.html"
                          : req.url === "/activity"
                            ? "src/activity.html"
                            : "src/dashboard.html",
            ),
            "utf8",
          ).replaceAll("NONCE_VALUE", nonce),
        );
        return;
      }
      const state = /^\/state(?:\?minutes=(60|300|1440|10080|43200))?$/.exec(
        req.url ?? "",
      );
      const report = /^\/run-report\/([-a-z0-9]{1,80})$/.exec(req.url ?? "");
      if (req.method === "GET" && report) {
        const id = report[1]!;
        if (!assignmentIssues(q).has(id)) return reject();
        const reportFile = reportPath(id);
        if (!reportFile) return reject();
        res.setHeader("Content-Type", "text/plain; charset=utf-8");
        res.end(readFileSync(reportFile));
        return;
      }
      if (req.method === "GET" && (state || req.url === "/activity.json")) {
        // A tab from the previous process needs fresh controls. Plain
        // read-only probes of /state still require no page token.
        const token = req.headers["x-control"];
        if (state && token !== undefined && token !== nonce) return reject();
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify(
            state
              ? {
                  ...snapshot(
                    q,
                    Date.now(),
                    Number(state[1] ?? 1440),
                    readOnly ? undefined : context(),
                    readOnly,
                  ),
                  ...(observing ? { service: "paused" } : {}),
                  monitoring: observing,
                  inventory:
                    token === nonce && req.headers["x-inventory"] === "1"
                      ? githubInventory(q)
                      : undefined,
                  reverifyProtocol: requests && !readOnly ? 1 : undefined,
                }
              : {
                  ...activity(),
                  monitoring: observing,
                  paused: existsSync(stopFile),
                  accounts: subscriptions(q, Date.now()),
                  repositories,
                },
          ),
        );
        return;
      }
      if (req.method === "GET" && req.url === "/sessions.json") {
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify(sessionReport(undefined, Date.now(), readWorkspace())),
        );
        return;
      }
      // The installed release owns the mapping. A CLI running from a different
      // checkout must not silently drop a stale owner, including on POST.
      let path = req.url ?? "";
      if (path === "/api/v1/new-work" || path.startsWith("/api/v1/new-work/")) {
        const result = await newWorkApi(q, req, control, nonce, () =>
          installed ? selected() : undefined,
        );
        res.writeHead(result.status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(result.body));
        return;
      }
      const qualified =
        /^\/api\/v1\/(decisions|reverify|product|assignments|denials)\/([a-z0-9-]{1,39})\/([a-z][a-z0-9-]{0,35})\/(issues|pull)\/([1-9]\d{0,8})$/.exec(
          path,
        );
      if (qualified) {
        const [, action, owner, project, kind, number] = qualified;
        if (
          !project ||
          !projectNames.includes(project) ||
          spec(project).repository !== owner + "/" + project
        )
          return reject();
        path = "/api/v1/" + action + "/" + project + "/" + kind + "/" + number;
      }
      const outcome =
        /^\/api\/v1\/outcomes\/([a-z][a-z0-9-]{0,35})\/([-a-z0-9]{1,80})$/.exec(
          path,
        );
      if (outcome) {
        const project = outcome[1]!,
          job = outcome[2]!;
        const token = req.headers["x-control"];
        if (
          token !== nonce ||
          req.headers.origin !== origin ||
          !projectNames.includes(project) ||
          (req.method !== "GET" && !control) ||
          req.headers["transfer-encoding"] !== undefined ||
          (req.headers["content-length"] ?? "0") !== "0"
        )
          return reject();
        const activeRelease = controlRelease();
        if (!activeRelease || q.readOnly) return reject(409);
        const releaseRef = reference(activeRelease);
        res.setHeader("Content-Type", "application/json");
        try {
          if (req.method === "GET") {
            res.end(
              JSON.stringify({
                ...evidence.preview(token, project, job),
                release: releaseRef,
              }),
            );
            return;
          }
          const {
            "x-outcome": code,
            "x-previous": previous,
            "x-evidence": id,
            "x-target": target,
            "x-release": pin,
          } = req.headers;
          if (
            req.headers["x-protocol"] !== "1" ||
            typeof previous !== "string" ||
            !/^[a-f0-9]{32}$/.test(previous) ||
            typeof id !== "string" ||
            !/^[a-f0-9]{64}$/.test(id) ||
            typeof target !== "string" ||
            typeof pin !== "string"
          )
            return reject(400);
          if (pin !== releaseRef) return reject(409);
          const current = () => controlRelease() === activeRelease;
          const base = { project, job, previous, id };
          if (code === "avoidable" || code === "necessary") {
            if (!/^[a-f0-9]{32}$/.test(target)) return reject(400);
            evidence.attest(token, { ...base, code, target }, current);
          } else if (
            code === "verified" ||
            code === "reopened" ||
            code === "rejected"
          ) {
            if (!/^[a-f0-9]{64}$/.test(target)) return reject(400);
            evidence.attest(
              token,
              { ...base, code, candidate: target },
              current,
            );
          } else return reject(400);
          res.end(
            JSON.stringify({
              protocol: 1,
              recorded: true,
              evidence: reference(id),
            }),
          );
        } catch {
          res.statusCode = 409;
          res.end(
            JSON.stringify({
              protocol: 1,
              error:
                "Outcome evidence unavailable or stale. Refresh the preview.",
            }),
          );
        }
        return;
      }
      if (
        path.startsWith("/api/v1/assignments/") ||
        path.startsWith("/api/v1/assignment-receipts/")
      ) {
        await assignmentApi(q, path, req, res, nonce, control, () => {
          const assignmentRelease = controlRelease();
          if (!assignmentRelease)
            throw new AssignmentRefused(
              "Supervisor changed. Refresh the assignment.",
            );
          return (
            context() ?? {
              release: assignmentRelease,
              paused: existsSync(stopFile),
              delivery: existsSync(join(data, "delivery")),
            }
          );
        });
        return;
      }
      const denials = "/api/v1/denials/";
      if (path.startsWith(denials)) {
        const result = denialResponse(
          q,
          path.slice(denials.length),
          req.method ?? "",
          req.headers,
          nonce,
          origin,
          () => {
            const release = selected();
            if (release)
              return (
                context() ?? {
                  release,
                  paused: existsSync(stopFile),
                  delivery: existsSync(join(data, "delivery")),
                }
              );
          },
        );
        res.writeHead(result.status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(result.body));
        return;
      }
      const reverify =
        /^\/api\/v1\/reverify\/([a-z][a-z0-9-]{0,35}\/issues\/[1-9]\d{0,8})$/.exec(
          path,
        );
      const request =
        /^\/api\/v1\/requests\/([a-f0-9]{64}|[a-f0-9-]{36})$/.exec(
          req.url ?? "",
        );
      if (
        requests &&
        (reverify || request) &&
        (!readOnly || (req.method === "GET" && request))
      ) {
        if (
          (req.method !== "GET" && req.headers.origin !== origin) ||
          req.headers["x-control"] !== nonce
        )
          return reject();
        res.setHeader("Content-Type", "application/json");
        if (req.method === "POST" && req.headers["x-protocol"] !== "1") {
          res.statusCode = 400;
          res.end(
            JSON.stringify({
              protocol: 1,
              error: "Use a compatible v1 client. Refresh the preview.",
            }),
          );
          return;
        }
        if (req.method === "GET") {
          const value = request
            ? requests.lookup(request[1]!)
            : await requests.preview(reverify![1]!);
          if (!value) res.statusCode = 404;
          res.end(
            JSON.stringify(value ?? { protocol: 1, error: "Unknown request" }),
          );
          return;
        }
        const {
          "x-request": key,
          "x-source": source,
          "x-selection": selection,
        } = req.headers;
        if (
          req.method !== "POST" ||
          !reverify ||
          req.headers["transfer-encoding"] ||
          (req.headers["content-length"] ?? "0") !== "0" ||
          typeof key !== "string" ||
          !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(key) ||
          (source !== "dashboard" && source !== "cli") ||
          typeof selection !== "string" ||
          !/^[a-f0-9]{64}(?:\.[a-f0-9]{40}){2}$/.test(selection)
        )
          return reject();
        const result = requests.submit(reverify[1]!, selection, key, source);
        res.statusCode = result.state === "recorded" ? 202 : 200;
        res.end(JSON.stringify(result));
        return;
      }
      const ack = /^\/api\/v1\/inbox\/(ack|ack-through)\/([1-9]\d{0,15})$/.exec(
        path,
      );
      if (ack) {
        if (
          !control ||
          req.headers["x-protocol"] !== "1" ||
          req.headers["transfer-encoding"] ||
          (req.headers["content-length"] ?? "0") !== "0" ||
          !Number.isSafeInteger(Number(ack[2]))
        )
          return reject();
        const result = markRead(
          q,
          acknowledgement(ack.slice(1)),
          controlRelease,
        );
        if (!result) return reject(409);
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify(result));
        return;
      }
      if (path === "/api/v1/inbox") {
        if (req.method !== "GET" || req.headers["x-control"] !== nonce)
          return reject();
        const simulated = context();
        const release = simulated?.release ?? selected();
        if (!release) throw Error("Supervisor release unavailable");
        const now = Date.now();
        const rows = await readInbox(
          simulated ?? {
            release,
            paused: existsSync(stopFile),
            delivery: existsSync(join(data, "delivery")),
          },
          now,
        );
        res.setHeader("Content-Type", "application/json");
        const issues = assignmentIssues(q);
        const reports = rows.flatMap((row) =>
          row.history.flatMap((h) =>
            h.job && issues.has(h.job) && reportPath(h.job) ? [h.job] : [],
          ),
        );
        res.end(
          JSON.stringify({
            now,
            repositories,
            rows,
            reports,
            release,
            reverifyProtocol: requests && !readOnly ? 1 : undefined,
          }),
        );
        return;
      }
      if (path === "/api/v1/product" || path.startsWith("/api/v1/product/")) {
        const result = await productResponse(
          req,
          path,
          nonce,
          control,
          products,
        );
        res.writeHead(result.status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(result.body));
        return;
      }
      const decisions = "/api/v1/decisions/";
      if (path.startsWith(decisions)) {
        if (req.method !== "GET" || req.headers["x-control"] !== nonce)
          return reject();
        const result = decisionResponse(
          q,
          path.slice(decisions.length),
          context(),
        );
        res.writeHead(result.status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(result.body));
        return;
      }
      const retry = /^\/retry-reconciliation\/([-a-z0-9]{1,73})\/(\d+)$/.exec(
        req.url ?? "",
      );
      if (retry) {
        if (
          !control ||
          existsSync(stopFile) ||
          !existsSync(join(data, "delivery"))
        )
          return reject();
        if (!retryReconciliation(q, retry[1]!, Number(retry[2]), selected)) {
          res.writeHead(409);
          res.end();
          return;
        }
        res.end("ok");
        return;
      }
      const preview = /^\/project-control\/([a-z][a-z0-9-]*)$/.exec(
        req.url ?? "",
      );
      const lookup = /^\/receipts\/([0-9a-f]{64})$/.exec(req.url ?? "");
      if (req.method === "GET" && (preview || lookup)) {
        const release = controlRelease();
        if (!release) {
          res.writeHead(503);
          res.end();
          return;
        }
        const value = lookup
          ? receipt(q, lookup[1]!)
          : projectControl(q, preview![1]!, release);
        if (!value) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify(value));
        return;
      }
      if (!control || !match || !Object.hasOwn(projects, match[2]!))
        return reject();
      const id = req.headers["x-request"];
      if (typeof id !== "string" || !/^[0-9a-f]{64}$/.test(id)) return reject();
      const result = applyProjectControl(
        q,
        match[2]!,
        match[1]!,
        id,
        controlRelease,
      );
      if (!result) {
        res.writeHead(409);
        res.end();
        return;
      }
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(result));
    } catch (error) {
      if (error instanceof Refused) {
        res.writeHead(409, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ protocol: 1, error: error.message }));
        return;
      }
      res.writeHead(503);
      res.end();
    }
  }
  const server = createServer((req, res) => handle(req, res));
  if (browser)
    attachBrowser(server, browser, (req, res) =>
      handle(req, res, browser.address),
    );
  registerDashboard(server);
  if (requests) server.once("listening", () => requests.resume());
  return server.listen(port, "127.0.0.1");
}
