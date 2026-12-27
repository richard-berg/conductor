import type { DatabaseSync } from "node:sqlite";
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { env } from "./host.ts";
import { checkTask, type Task } from "./policy.ts";
import type { Queue } from "./state.ts";
import {
  digest,
  inspect,
  conflicting,
  github,
  candidate,
} from "./publisher.ts";
import {
  control,
  save,
  flow,
  target,
  checkPrivateMaterial,
} from "./delivery.ts";
import { refreshed } from "./reconcile.ts";
import {
  trustedTip,
  compatibleBase,
  prepare,
  assertBoardCurrent,
} from "./intake.ts";
import { checkout, verify, work, reports, assertCurrent } from "./projects.ts";
import { snapshots } from "./candidates.ts";
import { discoveryAllowed } from "./scope.ts";

const read = (t: Task, tree?: string) => snapshots(t).read(tree);

// A failed refresh can be missing its own digest. Require both snapshots,
// the exact deterministic derivation and the original published revision.
function source(db: DatabaseSync, t: Task) {
  const row = db
    .prepare(
      `SELECT p.task,i.digest,v.tree,v.head,d.root FROM jobs j
 JOIN integrations i ON i.job=j.id AND i.mode='replay'
 JOIN jobs p ON p.id=i.previous AND p.project=j.project
 JOIN deliveries d ON d.job=j.id AND d.project=j.project
 JOIN revisions v ON v.root=d.root AND v.job=p.id AND v.pr=d.pr AND v.head=d.head AND v.tree=d.tree
 WHERE j.id=? AND j.status='held' AND d.stage='held' AND d.digest IS NULL
 AND j.reason IN ('Saved patch verification failed','Saved commit verification failed')
 AND v.base=json_extract(p.task,'$.base')`,
    )
    .get(t.id);
  if (!row) throw Error("Expected a failed replay of a recorded draft");
  const prior: Task = JSON.parse(String(row.task));
  if (JSON.stringify(refreshed(prior, t.base, true)) !== JSON.stringify(t))
    throw Error("Replay assignment changed");
  return {
    prior,
    head: String(row.head),
    root: String(row.root),
    tree: String(row.tree),
    hash: String(row.digest),
  };
}
export function replayBytes(db: DatabaseSync, t: Task, load = read) {
  const pin = source(db, t);
  const bytes = load(pin.prior, pin.tree);
  if (
    !bytes ||
    bytes.length > 80000 ||
    digest(bytes) !== pin.hash ||
    load(t) !== bytes
  )
    throw Error(
      "Replay bytes do not match the recorded draft. Inspect both snapshots.",
    );
  return { ...pin, bytes };
}

const checks = {
  read,
  preflight(q: Queue, t: Task, next: Task, prior: Task, bytes: string) {
    const f = flow(q, t)!;
    if (trustedTip(t.project) !== next.base)
      throw Error("Main changed. Preview again.");
    if (t.boardDigest) assertBoardCurrent(next, f);
    else assertCurrent(next);
    const p = inspect(
      target(q, next, f),
      github(t.project, () => true),
      prior.base,
    );
    if (conflicting(p) || !p.draft)
      throw Error("Inspect the conflicting or changed PR");
    compatibleBase(t, next.base);
    checkPrivateMaterial(next, bytes);
    const ready = prepare(q, next, true);
    if (ready !== "eligible") throw Error(ready);
  },
  async verify(t: Task, bytes: string) {
    checkout(t);
    candidate(t, bytes);
    mkdirSync(reports(t.id), { recursive: true });
    execFileSync("git", ["apply", "--whitespace=error", "-"], {
      cwd: work(t.id),
      input: bytes,
      env: env(),
      windowsHide: true,
      stdio: "pipe",
    });
    return await verify(t, bytes);
  },
};

// Operator-requested offline diagnosis only. A checked patch cannot enter
// review or publication through this command, even after a successful test.
export async function checkReplay(
  q: Queue,
  id: string,
  head: string,
  hash: string,
  base: string,
  active: () => boolean,
  live = checks,
) {
  const original = q.db.prepare("SELECT task FROM jobs WHERE id=?").get(id);
  if (!original || !active()) throw Error("No active replay");
  const t: Task = JSON.parse(String(original.task));
  checkTask(t);
  const pin = source(q.db, t);
  const f = flow(q, t)!;
  const key =
    "diagnostic-" + digest(JSON.stringify([id, head, hash, base])).slice(0, 32);
  const next = { ...t, id: key, base };
  checkTask(next);
  const protect = () => {
    if (
      !active() ||
      id !== t.id ||
      t.project === "conductor" ||
      pin.head !== head ||
      pin.hash !== hash ||
      !/^[a-f0-9]{40}$/.test(head) ||
      !/^[a-f0-9]{64}$/.test(hash) ||
      q.paused(t.project) ||
      q.maintenanceHold(t) ||
      !discoveryAllowed(t.project, t.work) ||
      control(q, "draft:" + f.root) !== "yes" ||
      [f.root, t.id, pin.prior.id].some((k) =>
        [
          "freeze",
          "review-hold",
          "rejected",
          "veto",
          "ambiguous",
          "superseded",
          "partial",
          "single",
        ].some((prefix) => control(q, prefix + ":" + k)),
      ) ||
      JSON.stringify(flow(q, t)) !== JSON.stringify(f) ||
      q.db.prepare("SELECT task FROM jobs WHERE id=?").get(id)?.task !==
        original.task ||
      JSON.stringify(source(q.db, t)) !== JSON.stringify(pin)
    )
      throw Error(
        "Replay no longer eligible. Inspect authority and current PR.",
      );
  };
  protect();
  const marker = "diagnostic:" + key;
  if (control(q, marker) === "passed") return key;
  const { bytes } = replayBytes(q.db, t, live.read);
  live.preflight(q, t, next, pin.prior, bytes);
  await q.reverify(
    key,
    async (job) => {
      protect();
      if ((await live.verify(job, bytes)) !== bytes)
        throw Error("Verification changed the patch");
      live.preflight(q, t, next, pin.prior, bytes);
    },
    () => {
      protect();
      q.db
        .prepare(
          "UPDATE jobs SET status='held',reason='Offline diagnostic passed. Original hold preserved' WHERE id=?",
        )
        .run(key);
      save(q, marker, "passed");
      q.event(
        t.id,
        "Offline diagnostic passed on " + base + ". Original hold preserved.",
      );
    },
    () => {
      protect();
      if (q.db.prepare("SELECT 1 FROM jobs WHERE id=?").get(key))
        throw Error(
          "Diagnostic already attempted. Inspect its verification log.",
        );
      q.add(next);
      q.db.prepare("UPDATE jobs SET status='held' WHERE id=?").run(key);
      q.db
        .prepare("INSERT INTO integrations VALUES(?,?,?,'diagnostic')")
        .run(key, id, hash);
      save(q, marker, "reserved");
      save(q, "single:" + key, "yes");
    },
  );
  return key;
}
