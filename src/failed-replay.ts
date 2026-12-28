import type { DatabaseSync } from "node:sqlite";
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { env } from "./host.ts";
import { preGarageBase } from "../adapters/legacy-images.ts";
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
import { managedRepair } from "./main-repair.ts";
import {
  trustedTip,
  compatibleBase,
  treeAt,
  fingerprint,
  prepare,
  checkSavedImage,
  assertBoardCurrent,
} from "./intake.ts";
import { checkGuestImages, type GuestImages } from "./linux.ts";
import { isolatedEngine, spec } from "./registry.ts";
import { recoveryRestrictions } from "./recovery-restrictions.ts";
import { checkIntent } from "./inflight.ts";
import {
  checkout,
  verify,
  verifyBuild,
  work,
  reports,
  assertCurrent,
} from "./projects.ts";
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
 AND v.base=json_extract(p.task,'$.base')
 AND p.id=json_extract(p.task,'$.id') AND j.project=?`,
    )
    .get(t.id, t.project);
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

// Only a fresh offline diagnostic can replace the install fingerprint. Keep
// compatibleBase's exact scope, policy, workflow and config comparisons.
// Legacy regression runs still require identical installation inputs.
export function replayInputs(
  q: Queue,
  t: Task,
  next: Task,
  existing: boolean,
  host = { treeAt, fingerprint, prepare, checkSavedImage },
) {
  const keys = new Map<string, string | null>();
  const guides = new Set(spec(t.project).guidance.map((g) => g.path));
  compatibleBase(t, next.base, host.treeAt, (project, base, tree) => {
    keys.set(
      base,
      base === t.base && base !== next.base && preGarageBase(project, tree)
        ? null
        : host.fingerprint(project, base, tree),
    );
    // Compare registered guidance as well. Installation inputs are checked
    // separately against their own reviewed image on the requested tip.
    return JSON.stringify(
      tree.split("\0").filter((line) => guides.has(line.split("\t")[1]!)),
    );
  });
  const previous = keys.get(t.base);
  const key = keys.get(next.base);
  if (previous === undefined || previous === "" || !key)
    throw Error("Missing installation fingerprint");
  const canChangeInstall = !t.regression && (t.manual || t.work === "issue");
  if (previous !== key && !canChangeInstall)
    throw Error(
      "Installation inputs changed. This replay requires the original inputs.",
    );
  const approval = control(q, key);
  if (!approval) throw Error("Current inputs need a reviewed validation image");
  const { id, engine } = JSON.parse(approval);
  const images: GuestImages = { id, engine };
  checkGuestImages(next, images);
  if (existing) {
    // Never repair a missing or moved tag while confirming a result.
    const current = host.checkSavedImage(next, new Map([[key, approval]]));
    if (current.id !== id || current.engine !== engine)
      throw Error("Reviewed validation identity changed");
  } else {
    const ready = host.prepare(q, next, true);
    if (ready !== "eligible") throw Error(ready);
  }
  return {
    key,
    approval,
    images:
      canChangeInstall || isolatedEngine(next.project) ? images : undefined,
  };
}

const checks = {
  read,
  preflight(
    q: Queue,
    t: Task,
    next: Task,
    prior: Task,
    bytes: string,
    existing: boolean,
  ) {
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
    checkPrivateMaterial(next, bytes);
    return replayInputs(q, t, next, existing);
  },
  async verify(t: Task, bytes: string, images?: GuestImages) {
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
    if (t.regression || (!t.manual && t.work !== "issue"))
      return verifyBuild(t, images, bytes);
    return verify(t, bytes, undefined, undefined, images);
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
  // Legacy failures predate intent and export records. Never let the
  // snapshot fallback contradict a recorded assignment or export.
  const intent = control(q, "intent:" + id);
  const exported = control(q, "export:" + id);
  if (exported !== undefined) {
    const saved = JSON.parse(exported);
    if (
      !intent ||
      saved.task !== digest(JSON.stringify(t)) ||
      saved.patch !== pin.hash
    )
      throw Error("Replay export changed. Inspect the original draft.");
  }
  const protect = () => {
    if (
      !active() ||
      id !== t.id ||
      t.project === "conductor" ||
      managedRepair(q, t.project, f.root) ||
      pin.head !== head ||
      pin.hash !== hash ||
      !/^[a-f0-9]{40}$/.test(head) ||
      !/^[a-f0-9]{64}$/.test(hash) ||
      q.paused(t.project) ||
      q.maintenanceHold(t) ||
      !discoveryAllowed(t.project, t.work) ||
      control(q, "intent:" + id) !== intent ||
      control(q, "export:" + id) !== exported ||
      control(q, "draft:" + f.root) !== "yes" ||
      recoveryRestrictions(q.db, t.project, f.root, t.id).length ||
      [f.root, t.id, pin.prior.id].some((k) =>
        ["review-hold", "superseded", "partial", "single"].some(
          (prefix) => control(q, prefix + ":" + k) !== undefined,
        ),
      ) ||
      JSON.stringify(flow(q, t)) !== JSON.stringify(f) ||
      q.db.prepare("SELECT task FROM jobs WHERE id=?").get(id)?.task !==
        original.task ||
      JSON.stringify(source(q.db, t)) !== JSON.stringify(pin)
    )
      throw Error(
        "Replay no longer eligible. Inspect authority and current PR.",
      );
    if (intent !== undefined) checkIntent(q, t);
  };
  protect();
  const marker = "diagnostic:" + key;
  const passed = control(q, marker) === "passed";
  const unattempted = () => {
    if (
      control(q, marker) !== undefined ||
      q.db.prepare("SELECT 1 FROM jobs WHERE id=?").get(key)
    )
      throw Error(
        "Diagnostic already attempted. Inspect its verification log.",
      );
  };
  if (!passed) unattempted();
  const { bytes } = replayBytes(q.db, t, live.read);
  const preflight = (existing: boolean) =>
    live.preflight(q, t, next, pin.prior, bytes, existing);
  const inputs = preflight(passed);
  const receipt = "diagnostic-inputs:" + key;
  const evidence = digest(
    JSON.stringify([pin, next, f.pr, f.branch, intent, exported, inputs]),
  );
  const current = () => {
    protect();
    if (control(q, inputs.key) !== inputs.approval)
      throw Error("Validation approval changed. Inspect the current image.");
  };
  if (passed) {
    current();
    if (control(q, marker) !== "passed" || control(q, receipt) !== evidence)
      throw Error("Diagnostic inputs changed. Inspect the previous result.");
    return key;
  }
  await q.reverify(
    key,
    async (job) => {
      current();
      if ((await live.verify(job, bytes, inputs.images)) !== bytes)
        throw Error("Verification changed the patch");
      current();
      replayBytes(q.db, t, live.read);
      if (JSON.stringify(preflight(true)) !== JSON.stringify(inputs))
        throw Error("Validation inputs changed during verification");
    },
    () => {
      current();
      if (
        control(q, marker) !== "reserved" ||
        control(q, "single:" + key) !== "yes"
      )
        throw Error(
          "Diagnostic reservation changed. Inspect its verification log.",
        );
      q.db
        .prepare(
          "UPDATE jobs SET status='held',reason='Offline diagnostic passed. Original hold preserved' WHERE id=?",
        )
        .run(key);
      save(q, marker, "passed");
      save(q, receipt, evidence);
      q.event(
        t.id,
        "Offline diagnostic passed on " + base + ". Original hold preserved.",
      );
    },
    () => {
      current();
      unattempted();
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
