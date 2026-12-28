// Offline evidence only. No Queue, host, adapters, Git or staging operations.
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  opendirSync,
  readSync,
  realpathSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { replay, type Entry } from "./decision-history.ts";
import { effects as operations, reasons } from "./denials.ts";

const MiB = 1024 * 1024;
const windows = process.platform === "win32";
const hex = /^[a-f0-9]{64}$/;
const oid = /^(?!0{40}$)[a-f0-9]{40}$/;
const job = /^[-a-z0-9]{1,90}$/;
const project = /^[a-z][a-z0-9-]{0,35}$/;
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

function check(ok: unknown): asserts ok {
  if (!ok) throw Error("Invalid or unsupported offline evidence");
}
function string(v: unknown, pattern?: RegExp) {
  check(typeof v === "string" && v.length && (!pattern || pattern.test(v)));
  return v;
}
function count(v: unknown) {
  check(typeof v === "number" && Number.isSafeInteger(v) && v >= 0);
  return v;
}
function list(v: unknown): unknown[] {
  check(Array.isArray(v));
  return v;
}
function partialPaths(v: unknown) {
  const paths = new Set<string>();
  for (const entry of list(v)) {
    const path = string(entry);
    check(!paths.has(path));
    paths.add(path);
  }
  check(paths.size);
  return paths;
}
function object(v: unknown, keys?: string) {
  check(v && typeof v === "object" && !Array.isArray(v));
  if (keys) {
    const fields = keys.split(" ");
    check(
      Object.keys(v).length === fields.length &&
        fields.every((k) => Object.hasOwn(v, k)),
    );
  }
  return v as Record<string, unknown>;
}

// JSON.parse alone silently accepts duplicate names, including escaped aliases.
function parse(raw: string) {
  let quoted = false,
    depth = 0,
    keys = 0,
    entries = 0;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (c === '"') quoted = !quoted;
    else if (quoted) {
      if (c === "\\") i++;
    } else if (c === "{" || c === "[")
      check(++depth <= 64 && ++entries <= 500_000);
    else if (c === "}" || c === "]") depth--;
    else if (c === ",") check(++entries <= 500_000);
    else if (c === ":") keys++;
  }
  const value: unknown = JSON.parse(raw, (_, v: unknown) => {
    if (v && typeof v === "object" && !Array.isArray(v))
      keys -= Object.keys(v).length;
    if (typeof v === "number") check(Number.isFinite(v));
    return v;
  });
  check(keys === 0);
  return value;
}

function roots(path: string) {
  check(
    isAbsolute(path) &&
      resolve(path) === path &&
      dirname(path) !== path &&
      (!windows || /^[a-zA-Z]:\\/.test(path)),
  );
  const dirs: string[] = [];
  for (let dir = path; ; dir = dirname(dir)) {
    dirs.push(dir);
    if (dirname(dir) === dir) break;
  }
  // Check parents before looking up anything below them.
  const ids: string[] = [];
  for (const dir of dirs.reverse()) {
    const s = lstatSync(dir, { bigint: true });
    check(s.isDirectory());
    if (dir === path && !windows) check(!(s.mode & 0o077n));
    ids.push(s.dev + ":" + s.ino);
  }
  check(realpathSync.native(path) === path);
  return ids.reverse();
}
function regular(path: string) {
  const s = lstatSync(path, { bigint: true });
  check(s.isFile() && s.nlink === 1n && (windows || !(s.mode & 0o077n)));
  return s;
}
function stages(state: string, companion: string) {
  const a = roots(state),
    b = roots(companion);
  check(!a.includes(b[0]!) && !b.includes(a[0]!));
  let quota = 0,
    archive = false;
  for (const dir of [state, companion]) {
    regular(join(dir, "STOP"));
    const entries = opendirSync(dir);
    try {
      let n = 0,
        stopped = false;
      for (let e; (e = entries.readSync());) {
        check(++n <= 10000);
        if (e.name === "STOP") stopped = true;
        const name = e.name.toLowerCase();
        if (name.startsWith("conductor.sqlite"))
          check(dir === state && e.name === "conductor.sqlite");
        if (dir === state) {
          check(!["repositories.json", "work", "repos"].includes(name));
          if (name.startsWith("quota-")) quota++;
          if (name === "archive") archive = true;
        }
      }
      check(stopped);
    } finally {
      entries.closeSync();
    }
  }
  return { quota, archive };
}

function pinned(path: string, pin: string, database: boolean) {
  const before = regular(path);
  const size = Number(before.size);
  check(size > 0 && size <= (database ? 2048 : 16) * MiB);
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const s = fstatSync(fd, { bigint: true });
    check(
      s.dev === before.dev && s.ino === before.ino && s.size === before.size,
    );
    const bytes = Buffer.alloc(database ? MiB : size);
    const hash = createHash("sha256");
    for (let pos = 0; pos < size;) {
      const start = database ? 0 : pos;
      const n = readSync(
        fd,
        bytes,
        start,
        Math.min(bytes.length, size - pos),
        pos,
      );
      check(n > 0);
      if (database && !pos) {
        // A WAL-mode header is not the sealed DELETE-mode backup.
        check(
          n >= 100 &&
            bytes.toString("latin1", 0, 16) === "SQLite format 3\0" &&
            bytes[18] === 1 &&
            bytes[19] === 1,
        );
      }
      hash.update(bytes.subarray(start, start + n));
      pos += n;
    }
    const after = regular(path);
    check(
      after.dev === s.dev &&
        after.ino === s.ino &&
        after.size === s.size &&
        after.ctimeNs === before.ctimeNs &&
        hash.digest("hex") === pin,
    );
    return bytes;
  } finally {
    closeSync(fd);
  }
}

type Hold = (reason: string, target?: string) => void;
type Snapshot = { base: string; commit: string; tree: string; patch: string };
function inventory(raw: Buffer, hold: Hold) {
  const report = object(
    parse(decoder.decode(raw)),
    "status sourceSha256 repositories worktrees holds",
  );
  const holds = list(report.holds);
  check(report.status === (holds.length ? "held" : "staged"));
  if (!holds.length || report.sourceSha256 !== "")
    string(report.sourceSha256, hex);
  for (const row of holds) {
    const h = object(row, "target reason");
    string(h.target);
    string(h.reason);
    hold("companion-hold");
  }
  const projects = new Set<string>();
  const refs = new Map<string, Snapshot>();
  for (const row of list(report.repositories)) {
    const r = object(row, "project head shallow filesSha256 refs snapshots");
    const name = string(r.project, project);
    check(!projects.has(name));
    projects.add(name);
    string(r.head, oid);
    string(r.filesSha256, hex);
    const shallow = list(r.shallow).map((id) => string(id, oid));
    check(new Set(shallow).size === shallow.length);
    const pending = new Map<string, string>();
    for (const [ref, value] of Object.entries(object(r.refs))) {
      check(
        /^refs\/[a-zA-Z0-9_./-]+$/.test(ref) &&
          !ref.startsWith("refs/replace/") &&
          !ref
            .split("/")
            .some(
              (p) =>
                !p ||
                p.startsWith(".") ||
                p.endsWith(".") ||
                p.endsWith(".lock") ||
                p.includes(".."),
            ),
      );
      const commit = string(value, oid);
      if (!ref.startsWith("refs/conductor/")) continue;
      check(/^refs\/conductor\/(builds|partial)\/[-a-z0-9]{1,90}$/.test(ref));
      pending.set(ref, commit);
    }
    for (const entry of list(r.snapshots)) {
      const s = object(entry, "ref base commit tree patchSha256");
      const ref = string(s.ref);
      const commit = string(s.commit, oid);
      check(pending.get(ref) === commit);
      pending.delete(ref);
      const base = string(s.base, oid),
        tree = string(s.tree, oid);
      const patch = string(s.patchSha256, hex);
      check(
        base !== commit &&
          tree !== commit &&
          tree !== base &&
          patch !== sha(""),
      );
      refs.set(name + "/" + ref, { commit, base, tree, patch });
    }
    check(!pending.size);
  }
  check(projects.size || holds.length);
  const work = new Map<string, { project: string; base: string }>();
  const ids = new Set<string>(),
    admin = new Set<string>();
  for (const row of list(report.worktrees)) {
    const w = object(row);
    const id = string(w.id, job);
    check(!ids.has(id));
    ids.add(id);
    string(w.filesSha256, hex);
    if (w.linked === undefined) {
      object(w, "id filesSha256");
      check(holds.length);
      hold("unlinked-worktree", id);
      continue;
    }
    object(w, "id filesSha256 linked");
    const link = object(
      w.linked,
      "project admin head changes indexChanged indexSha256",
    );
    const name = string(link.project, project);
    const key = name + "/" + string(link.admin, job);
    check(projects.has(name) && !admin.has(key));
    admin.add(key);
    string(link.indexSha256, hex);
    check(typeof link.indexChanged === "boolean");
    const changes = object(
      link.changes,
      "modified untracked deleted modeChanges",
    );
    const dirty = Object.values(changes).map(count).some(Boolean);
    if (dirty || link.indexChanged) hold("changed-worktree", id);
    work.set(id, { project: name, base: string(link.head, oid) });
  }
  return { projects, refs, work };
}

// Only fixed, local column names enter queries. Fetch UTF-8 as bytes so
// embedded NULs and malformed text cannot alias a valid identity.
function reader(db: DatabaseSync) {
  db.exec(
    "PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA temp_store=MEMORY",
  );
  check(db.prepare("PRAGMA encoding").get()?.encoding === "UTF-8");
  const tables = new Set<string>();
  for (const r of db.prepare("PRAGMA main.table_list").iterate()) {
    if (r.type === "view") continue;
    check(r.type === "table" && r.wr === 0 && tables.size < 512);
    tables.add(string(r.name));
  }
  for (const t of ["jobs", "controls", "deliveries"]) check(tables.has(t));
  let remaining = 200_000,
    bytes = 128 * MiB;
  return function* rows<K extends string>(table: string, ...columns: K[]) {
    if (!tables.has(table)) {
      // A view or differently cased table must not hide optional evidence.
      check(
        !db
          .prepare("SELECT 1 FROM sqlite_schema WHERE name=? COLLATE NOCASE")
          .get(table),
      );
      return;
    }
    const schema = db.prepare("PRAGMA main.table_xinfo([" + table + "])").all();
    // Reservation ancestry and denial clearances both depend on row order.
    const ordered = table === "jobs" || table === "controls";
    if (ordered)
      check(!schema.some((c) => String(c.name).toLowerCase() === "rowid"));
    const stored = new Set(
      schema.filter((c) => c.hidden === 0).map((c) => c.name),
    );
    check(columns.every((k) => stored.has(k)));
    const fields = columns.map((k) => {
      const numeric = ["pr", "attempt", "at", "actor", "sequence"].includes(k);
      return `CASE WHEN [${k}] IS NULL THEN NULL
        WHEN typeof([${k}])='${numeric ? "integer" : "text"}'
        AND octet_length([${k}])<=4194304 THEN CAST([${k}] AS BLOB)
        ELSE 0 END AS [${k}]`;
    });
    // Skip unrelated event traffic. Reject oversized or mistyped details
    // through the bounded reader before asking SQLite to match any text.
    const filter =
      table === "events"
        ? ` WHERE CASE
            WHEN typeof(detail)!='text' OR octet_length(detail)>4194304 THEN 1
            ELSE detail GLOB 'Bounded repair of *' OR detail GLOB 'Infrastructure retry *'
          END`
        : "";
    for (const row of db
      .prepare(
        "SELECT " +
          fields.join(",") +
          " FROM main.[" +
          table +
          "] NOT INDEXED" +
          filter +
          (ordered ? " ORDER BY rowid" : ""),
      )
      .iterate()) {
      check(--remaining >= 0);
      const result = {} as Record<K, string | null>;
      for (const k of columns) {
        const value = row[k];
        if (value === null) result[k] = null;
        else {
          check(value instanceof Uint8Array && (bytes -= value.length) >= 0);
          const text = decoder.decode(value);
          check(!text.includes("\0"));
          result[k] = text;
        }
      }
      yield result;
    }
  };
}

type Job = {
  project: string;
  issue: number | null;
  order: number;
  base: string;
  kind: string;
  status: string;
  assignment: string;
  revision: string | undefined;
};
type Pin = Partial<Pick<Snapshot, "patch" | "commit" | "tree">>;
type Delivery = {
  root: string;
  attempt: number;
  digest: string | null;
  heldHead: string | null;
};
const stagesKnown = new Set([
  "held",
  "merged",
  "closed",
  "local",
  "superseded",
  "review",
  "repair",
  "repairing",
  "publish",
  "publishing",
  "ci",
  "merging",
  "sync",
  "refresh",
  "replaying",
  "draft",
  "image-wait",
  "scope",
  "redraft-review",
  "redraft-repair",
]);
const blocked = new Set([
  "freeze",
  "veto",
  "rejected",
  "review-hold",
  "review-stop",
  "maintenance-hold",
  "ci-stop",
  "feedback-stop",
  "feedback-incomplete",
  "assignment-pause",
  "assignment-cancel",
  "assignment-pending",
  "inspection",
]);
// Mirror the outstanding set in retest.ts without loading the publisher.
const outstandingRetests = new Set([
  "submitted",
  "pending",
  "managed",
  "queued",
  "Inspect uncertain refresh or missing checks",
]);

// Mirror denialState using the bounded reader. No Queue or per-root SQL.
// A proposal can have an issue denial before any job or delivery exists.
function denialLedger(rows: ReturnType<typeof reader>, jobs: Map<string, Job>) {
  const target = /^[-a-z0-9]{1,80}$/;
  const roots = new Map<
    string,
    { project: string; open: Map<string, string> }
  >();
  function incidents(root: string, name: string) {
    const prior = roots.get(root);
    if (prior) {
      check(prior.project === name);
      return prior.open;
    }
    check(!jobs.has(root) || jobs.get(root)?.project === name);
    const open = new Map<string, string>();
    roots.set(root, { project: name, open });
    return open;
  }

  const streams = new Map<string, Entry[]>();
  const ids = new Set<string>();
  for (const r of rows(
    "decision_events_v1",
    "project",
    "root",
    "sequence",
    "id",
    "record",
  )) {
    const root = string(r.root, target);
    const id = string(r.id, target);
    const entry = parse(string(r.record));
    const { event, topic } = object(entry);
    const e = object(event);
    string(object(topic).key, target);
    check(
      !ids.has(id) &&
        e.id === id &&
        e.root === root &&
        e.project === string(r.project, project) &&
        e.sequence === count(Number(string(r.sequence))),
    );
    ids.add(id);
    const stream = streams.get(root) ?? [];
    stream.push(entry as Entry);
    streams.set(root, stream);
  }
  // Validate against all trusted observations before restricting to current ones.
  const retired = new Set<string>();
  for (const [root, stream] of streams) {
    const journal = replay(stream);
    const current = new Set(journal.current.map(({ event }) => event.id));
    for (const { event } of journal.history) {
      if (event.reason !== "merge-denied") continue;
      incidents(root, event.project).set(event.id, "merge");
      if (!current.has(event.id)) retired.add(root + ":" + event.id);
    }
  }

  function record(key: string, raw: string | null) {
    const e = object(parse(string(raw)));
    const root = string(e.root, target);
    const id = string(e.id, target);
    const operation = string(e.operation);
    check(
      (e.protocol === undefined || e.protocol === 1) &&
        key === "denial-event:" + root + ":" + id &&
        Object.hasOwn(operations, operation) &&
        Object.hasOwn(reasons, string(e.reason)),
    );
    const open = incidents(root, string(e.project, project));
    if (e.outcome === "reported") {
      check(e.supersedes === null && !open.has(id));
      open.set(id, operation);
    } else {
      const previous = string(e.supersedes, target);
      check(
        e.outcome === "clearance checked" && open.get(previous) === operation,
      );
      open.delete(previous);
    }
  }
  function report(hold: Hold) {
    for (const [root, { open }] of roots)
      for (const id of open.keys())
        if (!retired.has(root + ":" + id)) hold("external-denial", root);
  }
  return { record, report };
}

// Propagate uncertainty only forward. A cycle makes the recorded history
// unusable, even if none of its jobs currently has an ambiguity control.
function traceEffects(
  successors: Map<string, Set<string>>,
  effects: Set<string>,
  hold: Hold,
) {
  const incoming = new Map<string, number>();
  for (const [id, edges] of successors) {
    if (!incoming.has(id)) incoming.set(id, 0);
    for (const next of edges) incoming.set(next, (incoming.get(next) ?? 0) + 1);
  }
  const ready = [...incoming.keys()].filter((id) => !incoming.get(id));
  for (const id of ready) {
    for (const next of successors.get(id) ?? []) {
      if (effects.has(id) && !effects.has(next)) {
        effects.add(next);
        hold("unconfirmed-predecessor", next);
      }
      const left = incoming.get(next)! - 1;
      incoming.set(next, left);
      if (!left) ready.push(next);
    }
  }
  check(ready.length === incoming.size);
}

function compare(
  db: DatabaseSync,
  git: ReturnType<typeof inventory>,
  hold: Hold,
) {
  const rows = reader(db);
  const jobs = new Map<string, Job>();
  const projects = new Set<string>();
  for (const r of rows("jobs", "id", "project", "task", "status")) {
    const id = string(r.id, job),
      name = string(r.project, project);
    const t = object(parse(string(r.task)));
    check(!jobs.has(id) && t.id === id && t.project === name);
    const kind = string(t.kind, /^(build|audit|review)$/);
    const status = string(
      r.status,
      /^(queued|waiting|running|verifying|held|review|ready|complete|closed)$/,
    );
    const brief = t.brief === undefined ? undefined : object(t.brief);
    const revision = t.boardDigest ?? brief?.hash;
    const issue = t.issue ?? brief?.issue ?? null;
    check(issue === null || (typeof issue === "number" && count(issue) > 0));
    jobs.set(id, {
      project: name,
      issue,
      order: jobs.size,
      kind,
      status,
      base: string(t.base, oid),
      assignment: sha(JSON.stringify(t)),
      revision: revision === undefined ? undefined : string(revision, hex),
    });
    projects.add(name);
    if (status === "running" || status === "verifying") hold("active-job", id);
    if (status === "held") hold("held-job", id);
  }
  for (const p of projects)
    if (!git.projects.has(p)) hold("missing-repository", p);
  for (const p of git.projects)
    if (!projects.has(p)) hold("surplus-repository", p);
  for (const [id, linked] of git.work) {
    const t = jobs.get(id);
    if (!t) hold("surplus-worktree", id);
    else if (t.project !== linked.project || t.base !== linked.base)
      hold("worktree-pin", id);
    else if (t.status === "queued" || t.status === "waiting")
      hold("unexpected-worktree", id);
  }
  const staleAt = Date.now() - 90_000;
  for (const r of rows("pulses", "id", "at")) {
    const id = r.id === "@supervisor" ? r.id : string(r.id, job);
    if (count(Number(string(r.at))) > staleAt) hold("recent-pulse", id);
  }
  for (const r of rows("paused_projects", "project"))
    hold("paused-project", string(r.project, project));
  for (const r of rows("proposals", "state"))
    if (r.state === "filing") hold("unconfirmed-issue");
  // Operator updates reserve a receipt before PUT without a delivery.
  // Expiry releases capacity but cannot establish whether the write landed.
  for (const r of rows("retests", "project", "pr", "status")) {
    if (!outstandingRetests.has(string(r.status))) continue;
    const pr = count(Number(string(r.pr)));
    check(pr > 0);
    hold("outstanding-retest", string(r.project, project) + "#" + pr);
  }

  function build(id: string) {
    const t = jobs.get(id);
    check(t?.kind === "build");
    return t;
  }
  const pins = new Map<string, Pin & { id: string; kind: string }>();
  const partial = new Set<string>(),
    legacyPartial = new Set<string>(),
    legacyAudits = new Set<string>();
  function snapshotOwner(id: string, kind: string) {
    if (kind === "partial" && legacyAudits.has(id) && legacyPartial.has(id))
      return jobs.get(id)!;
    return build(id);
  }
  // Reconcile all available pins, including historical, independent sources.
  // Never let a later control silently replace a different earlier claim.
  function expect(id: string, kind: "partial" | "builds", pin: Pin) {
    const t = snapshotOwner(id, kind);
    const ref = t.project + "/refs/conductor/" + kind + "/" + id;
    const prior: Pin & { id: string; kind: string } = pins.get(ref) ?? {
      id,
      kind,
    };
    for (const field of ["patch", "commit", "tree"] as const) {
      const value = pin[field];
      if (value === undefined) continue;
      if (prior[field] && prior[field] !== value)
        hold("conflicting-" + field, id);
      prior[field] = value;
    }
    pins.set(ref, prior);
  }

  const effects = new Set<string>();
  const successors = new Map<string, Set<string>>();
  function linkEffects(previous: string, next: string) {
    if (previous === next) return;
    const edges = successors.get(previous) ?? new Set<string>();
    edges.add(next);
    successors.set(previous, edges);
  }
  function connect(previous: string, next: string) {
    check(build(previous).project === build(next).project);
    linkEffects(previous, next);
  }
  const deliveries = new Map<string, Delivery>(),
    current = new Map<string, string>();
  const published = new Map<string, { pr: number; tree: string; id: string }>();
  const historical = new Set<string>();
  // Unpublished attempts can leave no revision. As in inbox.ts, repairs
  // name the prior job on the successor, retries do the reverse.
  for (const e of rows("events", "job", "detail")) {
    const detail = string(e.detail);
    const repair = /^Bounded repair of ([-a-z0-9]+)$/.exec(detail);
    const retry =
      /^Infrastructure retry ([-a-z0-9]+) reserved without another repair$/.exec(
        detail,
      );
    if (!repair && !retry) continue;
    const previous = repair?.[1] ?? e.job ?? "";
    const next = retry?.[1] ?? e.job ?? "";
    const prior = jobs.get(previous);
    const later = jobs.get(next);
    if (
      prior?.kind !== "build" ||
      later?.kind !== "build" ||
      prior.project !== later.project ||
      prior.issue !== later.issue ||
      prior.order >= later.order
    ) {
      hold("invalid-reservation");
      continue;
    }
    connect(previous, next);
    historical.add(previous);
  }
  for (const r of rows(
    "deliveries",
    "root",
    "project",
    "job",
    "stage",
    "digest",
    "attempt",
    "head",
    "tree",
    "pr",
  )) {
    const id = string(r.job, job),
      root = string(r.root, job);
    const stage = string(r.stage);
    const owner = jobs.get(id);
    check(
      stagesKnown.has(stage) &&
        owner &&
        owner.project === r.project &&
        !current.has(root) &&
        !deliveries.has(id),
    );
    const digest = r.digest === null ? null : string(r.digest, hex);
    if (owner.kind === "audit") {
      // Only an exact legacy partial can bind this publication to a local ref.
      check(
        id === root &&
          owner.status === "held" &&
          stage === "held" &&
          digest &&
          r.pr !== null,
      );
      legacyAudits.add(id);
      hold("legacy-audit-delivery", id);
    } else connect(root, id);
    deliveries.set(id, {
      root,
      attempt: count(Number(string(r.attempt))),
      digest,
      heldHead: stage === "held" ? r.head : null,
    });
    current.set(root, id);
    if (stage === "held" || stage === "image-wait") hold("held-delivery", id);
    if (stage === "replaying") hold("active-replay", id);
    if (["publishing", "merging", "sync"].includes(stage)) {
      effects.add(id);
      hold("unconfirmed-" + stage, id);
    }
    if (["merged", "closed", "superseded"].includes(stage)) historical.add(id);
    if (
      ["merged", "closed", "superseded", "ci", "sync", "merging"].includes(
        stage,
      ) &&
      r.pr === null
    )
      hold("missing-publication", id);
    if (!digest && !["repairing", "held"].includes(stage))
      hold("missing-digest", id);
    if (r.pr !== null || r.head !== null || r.tree !== null) {
      const pr = count(Number(string(r.pr)));
      check(pr > 0);
      published.set(root + ":" + string(r.head, oid), {
        pr,
        tree: string(r.tree, oid),
        id,
      });
    }
  }

  const denials = denialLedger(rows, jobs);
  const controls = new Set<string>();
  for (const r of rows("controls", "name", "value")) {
    const name = string(r.name);
    check(!controls.has(name));
    controls.add(name);
    const colon = name.indexOf(":");
    const type = colon < 0 ? name : name.slice(0, colon);
    if (type === "denial-event") {
      denials.record(name, r.value);
      continue;
    }
    if (
      !blocked.has(type) &&
      ![
        "feedback",
        "ambiguous",
        "ambiguous-notice",
        "superseded",
        "export",
        "review-snapshot",
        "partial",
      ].includes(type)
    )
      continue;
    check(colon > 0);
    const id = string(name.slice(colon + 1), job);
    if (type === "feedback") {
      if (published.has(id + ":" + r.value)) hold("feedback", id);
      continue;
    }
    if (blocked.has(type)) {
      hold(type, id);
      continue;
    }
    if (type === "ambiguous" || type === "ambiguous-notice") {
      effects.add(id);
      hold(type, id);
      continue;
    }
    const raw = string(r.value);
    if (type === "superseded") {
      check(id !== raw);
      connect(id, string(raw, job));
      historical.add(id);
      continue;
    }
    if (type === "partial" && hex.test(raw)) {
      if (legacyAudits.has(id)) check(raw === deliveries.get(id)?.digest);
      partial.add(id);
      legacyPartial.add(id);
      expect(id, "partial", { patch: raw });
      continue;
    }
    const t = build(id);
    const v = object(parse(raw));
    if (type === "export" || type === "review-snapshot") {
      const pin: Pin = { patch: string(v.patch, hex) };
      if (type === "export") check(v.task === t.assignment);
      else check(v.base === t.base);
      if (
        type === "review-snapshot" ||
        v.commit !== undefined ||
        v.tree !== undefined
      ) {
        pin.commit = string(v.commit, oid);
        pin.tree = string(v.tree, oid);
      }
      object(
        v,
        type === "review-snapshot"
          ? "base commit tree patch"
          : pin.commit
            ? "task patch commit tree"
            : "task patch",
      );
      expect(id, "builds", pin);
      continue;
    }
    const d = deliveries.get(id);
    check(
      v.job === id &&
        v.project === t.project &&
        v.base === t.base &&
        v.assignment === t.assignment &&
        v.revision === t.revision &&
        build(string(v.root, job)).project === t.project,
    );
    const attempt = count(v.attempt);
    if (d) check(v.root === d.root && attempt === d.attempt);
    else if (v.root !== id || attempt !== 0) {
      const successor = current.get(string(v.root, job));
      if (!successor) hold("unbound-partial", id);
      else {
        connect(id, successor);
        historical.add(id);
      }
    }
    const keys =
      "project job root attempt base assignment state" +
      (v.revision === undefined ? "" : " revision");
    if (v.state === "empty") object(v, keys);
    else if (v.state === "failed") {
      object(v, keys + " reason");
      string(v.reason, /^(scope|export|storage)$/);
      hold("failed-partial", id);
    } else {
      check(v.state === "partial");
      const removal = Object.hasOwn(v, "remove");
      object(v, keys + " digest paths" + (removal ? " remove" : ""));
      const paths = partialPaths(v.paths);
      const patch = string(v.digest, hex);
      if (removal) {
        for (const path of partialPaths(v.remove)) check(paths.has(path));
        hold("partial-removal", id);
      }
      partial.add(id);
      expect(id, "partial", { patch });
    }
  }

  denials.report(hold);

  // mergeFeedback retains these outcomes across heads. Mirror the operator
  // ID in identity.ts without loading the host or reading discussion bodies.
  const operator = "23229242";
  const discussion = new Set<string>();
  for (const r of rows("discussion", "root", "kind", "actor", "outcome")) {
    if (
      r.outcome !== "feedback" ||
      (r.kind !== "review" && r.actor !== operator)
    )
      continue;
    if (r.root && current.has(r.root)) discussion.add(r.root);
  }
  for (const root of discussion) hold("discussion-feedback", root);

  // Legacy deliveries and revisions can describe a draft. Compare those
  // pins independently of the complete candidate required by job status.
  function saved(id: string, pin: Pin) {
    expect(id, legacyPartial.has(id) ? "partial" : "builds", pin);
  }
  for (const [id, d] of deliveries)
    if (d.digest && !legacyAudits.has(id)) saved(id, { patch: d.digest });
  // A PR head is a publication commit. It can still name a previous
  // attempt during repair. Only its recorded revision owns that tree.
  const revisions = new Set<string>();
  for (const r of rows(
    "revisions",
    "root",
    "job",
    "head",
    "tree",
    "base",
    "pr",
  )) {
    const root = string(r.root, job),
      id = string(r.job, job);
    const next = current.get(root);
    const head = string(r.head, oid);
    const key = root + ":" + head;
    const pr = count(Number(string(r.pr))),
      tree = string(r.tree, oid),
      base = string(r.base, oid);
    check(pr > 0 && !revisions.has(key));
    revisions.add(key);
    const live = published.get(key);
    const owner = jobs.get(id);
    if (!owner) {
      // Only a different head under a held publication can lack its job.
      // Propagate ambiguity without inventing a build or binding its tree.
      const heldHead = next && deliveries.get(next)?.heldHead;
      check(next && heldHead && head !== heldHead);
      hold("missing-revision-job", id);
      linkEffects(id, next);
      continue;
    }
    check(owner.base === base);
    if (legacyAudits.has(id)) {
      check(root === id && live?.pr === pr && live.tree === tree);
      if (legacyPartial.has(id)) expect(id, "partial", { tree });
      published.delete(key);
      continue;
    }
    check(build(root).project === build(id).project);
    if (!next) hold("orphan-revision", id);
    else if (next !== id) {
      connect(id, next);
      historical.add(id);
    }
    saved(id, { tree });
    if (live) {
      if (live.pr !== pr || live.tree !== tree)
        hold("published-revision", live.id);
      published.delete(key);
    }
  }
  for (const { id } of published.values()) {
    check(!legacyAudits.has(id));
    hold("missing-revision", id);
  }

  const links = new Set<string>();
  for (const r of rows("integrations", "job", "previous", "digest", "mode")) {
    const id = string(r.job, job),
      previous = string(r.previous, job);
    check(id !== previous && !links.has(id));
    links.add(id);
    connect(previous, id);
    const mode = string(r.mode, /^(conflict|replay|diagnostic|revised)$/);
    // Preserve legacy lineage without assuming replay or retirement authority.
    if (mode === "revised") hold("legacy-revised-integration", id);
    else if (mode !== "diagnostic") historical.add(previous);
    saved(previous, { patch: string(r.digest, hex) });
  }
  const predecessors = new Set<string>();
  for (const r of rows("superseded_predecessors", "job", "successor")) {
    const id = string(r.job, job),
      next = string(r.successor, job);
    check(id !== next && !predecessors.has(id));
    predecessors.add(id);
    connect(id, next);
    historical.add(id);
  }
  for (const r of rows("merge_entries", "job", "project", "payload")) {
    const id = string(r.job, job);
    const v = object(parse(string(r.payload)));
    check(
      v.job === id &&
        build(id).project === r.project &&
        v.project === r.project,
    );
    connect(string(v.root, job), id);
    effects.add(id);
    hold("unconfirmed-integration", id);
  }
  traceEffects(successors, effects, hold);

  let digestOnly = 0,
    historicalWithoutCheckout = 0;
  for (const [ref, pin] of pins) {
    const { id, kind } = pin;
    const snap = git.refs.get(ref);
    if (!snap)
      hold(kind === "partial" ? "missing-partial" : "missing-candidate", id);
    else {
      if (snap.base !== snapshotOwner(id, kind).base) hold("snapshot-base", id);
      for (const field of ["tree", "commit", "patch"] as const)
        if (pin[field] && pin[field] !== snap[field])
          hold("snapshot-" + field, id);
    }
    if (!pin.patch) hold("missing-patch-pin", id);
    else if (snap && !pin.commit && !pin.tree) digestOnly++;
  }
  for (const ref of git.refs.keys())
    if (!pins.has(ref)) hold("surplus-ref", ref);
  for (const [id, t] of jobs) {
    if (
      t.kind === "build" &&
      t.status === "queued" &&
      controls.has("blocked:" + id)
    )
      hold("image-wait", id);
    const candidate = pins.has(t.project + "/refs/conductor/builds/" + id);
    if (controls.has("review-snapshot:" + id) && !controls.has("export:" + id))
      hold("missing-export", id);
    if (controls.has("partial:" + id) && candidate) hold("mixed-snapshots", id);
    if (
      t.kind === "build" &&
      ["review", "ready"].includes(t.status) &&
      !candidate
    )
      hold("missing-candidate-record", id);
    if (
      (candidate || partial.has(id)) &&
      ["queued", "waiting"].includes(t.status)
    )
      hold("unexpected-snapshot", id);
    if (git.work.has(id)) continue;
    if (t.status === "closed" || historical.has(id))
      historicalWithoutCheckout++;
    else if (
      candidate ||
      partial.has(id) ||
      ["ready", "complete", "review"].includes(t.status)
    )
      hold("missing-worktree", id);
  }
  return {
    jobs: jobs.size,
    deliveries: deliveries.size,
    revisions: revisions.size,
    repositories: git.projects.size,
    worktrees: git.work.size,
    snapshots: git.refs.size,
    expectedSnapshots: pins.size,
    partials: partial.size,
    digestOnly,
    historicalWithoutCheckout,
    unconfirmedJobs: effects.size,
  };
}

export function reconcileLinux(
  state: string,
  companion: string,
  databaseSha256: string,
  repositoriesSha256: string,
) {
  string(databaseSha256, hex);
  string(repositoriesSha256, hex);
  const archives = stages(state, companion);
  const file = join(state, "conductor.sqlite");
  const report = join(companion, "repositories.json");
  const findings: { reason: string; target: string }[] = [];
  const holdsByReason = new Map<string, number>();
  let holds = 0;
  const hold: Hold = (reason, target = "") => {
    holds++;
    holdsByReason.set(reason, (holdsByReason.get(reason) ?? 0) + 1);
    if (findings.length < 100) findings.push({ reason, target });
  };
  if (archives.quota) hold("quota-archives");
  const git = inventory(pinned(report, repositoriesSha256, false), hold);
  pinned(file, databaseSha256, true);
  const db = new DatabaseSync(
    pathToFileURL(file).href + "?mode=ro&immutable=1",
    {
      readOnly: true,
      allowExtension: false,
      enableDoubleQuotedStringLiterals: false,
    },
  );
  let counts;
  try {
    counts = compare(db, git, hold);
  } finally {
    db.close();
  }
  // Drift checks supplement the requirement for immutable, offline storage.
  pinned(file, databaseSha256, true);
  pinned(report, repositoriesSha256, false);
  const after = stages(state, companion);
  check(archives.quota === after.quota && archives.archive === after.archive);
  return {
    status: holds ? "held" : "matched",
    paused: true,
    authority: "none",
    databaseSha256,
    repositoriesSha256,
    counts,
    archives,
    holds,
    holdsByReason: Object.fromEntries(holdsByReason),
    findings,
    omitted: holds - findings.length,
  };
}

if (import.meta.main) {
  const [state, companion, db, report, ...extra] = process.argv.slice(2);
  try {
    check(state && companion && db && report && !extra.length);
    const result = reconcileLinux(state, companion, db, report);
    console.log(JSON.stringify(result));
    if (result.holds) process.exitCode = 2;
  } catch {
    console.error(
      "Offline reconciliation failed. Keep both STOP files and preserve the evidence.",
    );
    process.exitCode = 1;
  }
}
