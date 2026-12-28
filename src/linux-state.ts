// Standalone offline utility. Never load Queue, writer, release or host state.
import { createHash } from "node:crypto";
import {
  lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { snapshot, UnverifiedWalError, verifyRecords } from "./linux-state-db.ts";
import {
  copy, createStage, database, inventory, local, report, sourcePlan,
  sync, syncDirectory, writeNew,
} from "./linux-state-files.ts";

const sha256 = (bytes: Buffer | string) =>
  createHash("sha256").update(bytes).digest("hex");
const pause = "Offline import. Operator reconciliation required.\n";

export async function importState(source: string, stage: string) {
  local(source);
  const plan = sourcePlan(source);
  createStage(source, stage);
  writeNew(join(stage, "STOP"), pause);
  syncDirectory(stage);
  syncDirectory(dirname(stage));

  const scratch = join(stage, ".snapshot");
  const target = join(stage, database);
  const wal = database + "-wal";
  for (const file of plan.files) {
    if (file.path === database || file.path === wal)
      copy(join(source, file.path), file.path === wal ? scratch + "-wal" : scratch, file.sha256);
  }
  writeNew(target, "");
  const result = await snapshot(scratch, target, plan.files.some((f) => f.path === wal));
  sync(target);
  for (const suffix of ["-shm", "-wal", ""]) {
    const path = scratch + suffix;
    if (lstatSync(path, { throwIfNoEntry: false })) unlinkSync(path);
  }
  for (const path of plan.directories)
    mkdirSync(join(stage, path), { mode: 0o700 });
  for (const file of plan.files) {
    if (file.target) copy(join(source, file.path), join(stage, file.target), file.sha256);
  }

  const output = inventory(stage);
  const digests = new Map(output.files.map((f) => [f.path, f.sha256]));
  const artifacts = plan.files.filter((f) => f.target);
  if (digests.size !== artifacts.length + 2 ||
      digests.get("STOP") !== sha256(pause) || !digests.has(database) ||
      artifacts.some((f) => digests.get(f.target!) !== f.sha256) ||
      !isDeepStrictEqual(output.directories.slice().sort(), plan.directories.slice().sort()))
    throw Error("Staged artifact mismatch");
  if (!isDeepStrictEqual(plan, sourcePlan(source)))
    throw Error("Source changed during import");

  const manifest = JSON.stringify({
    format: "conductor-linux-state-v1",
    created: new Date().toISOString(),
    paused: true,
    authority: "none",
    holds: [
      "operator-reconciliation",
      "git-objects-and-worktrees",
      "host-paths-and-credentials",
      "requests-and-delivery-effects",
      ...(plan.excluded.length ? ["review-excluded-paths"] : []),
    ],
    source: plan.files,
    excluded: plan.excluded,
    ...result,
    output,
  }, null, 2) + "\n";
  for (const path of plan.directories.slice().reverse())
    syncDirectory(join(stage, path));
  syncDirectory(stage);
  const temp = join(stage, report + ".partial");
  writeNew(temp, manifest);
  renameSync(temp, join(stage, report));
  syncDirectory(stage);
  return sha256(manifest);
}

export function validateState(stage: string, expected: string) {
  local(stage);
  const path = join(stage, report);
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.nlink !== 1 || !/^[a-f0-9]{64}$/.test(expected))
    throw Error("Expected private manifest and pinned SHA-256");
  const bytes = readFileSync(path);
  if (sha256(bytes) !== expected) throw Error("Manifest mismatch");
  const manifest = JSON.parse(bytes.toString("utf8"));
  const actual = inventory(stage);
  if (manifest.format !== "conductor-linux-state-v1" || manifest.paused !== true ||
      manifest.authority !== "none" || !isDeepStrictEqual(manifest.output, actual) ||
      !actual.files.some((f) => f.path === "STOP" && f.sha256 === sha256(pause)) ||
      !actual.files.some((f) => f.path === database))
    throw Error("Invalid or altered stage");
  verifyRecords(join(stage, database), manifest.records);
}

if (import.meta.main) {
  const [action, first, second, ...extra] = process.argv.slice(2);
  try {
    if (!action || !first || !second || extra.length || !["import", "validate"].includes(action)) {
      console.error("Usage: linux-state.ts import SOURCE NEW_STAGE | validate STAGE MANIFEST_SHA256");
      process.exitCode = 2;
    } else {
      const pin = action === "import" ? await importState(first, second) : second;
      validateState(action === "import" ? second : first, pin);
      console.log(JSON.stringify({ paused: true, authority: "none", manifestSha256: pin }));
    }
  } catch (error) {
    // File and SQLite errors may expose private names, schema or path details.
    if (error instanceof UnverifiedWalError) console.error(error.message);
    console.error("Offline state check failed. Keep STOP. Do not use this stage.");
    process.exitCode = 1;
  }
}
