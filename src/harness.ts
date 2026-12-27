import type { Queue } from "./state.ts";
import { isDeepStrictEqual } from "node:util";

export type Run = { status: number | null; log: string };
type Pin = { job: string; subject: string; base: string; patch: string };
type Result = "unresolved" | "product" | "corrected";
type Evidence = {
  pin: Pin;
  source: string;
  original: Run;
  attempts: number;
  reproduction?: Run;
  corrected?: string;
  diff?: string;
  control?: Run;
  rerun?: Run;
  result: Result;
  reason: string;
};
export function harnessRecord(q: Queue, job: string): Evidence | undefined {
  const raw = q.db
    .prepare("SELECT value FROM controls WHERE name=?")
    .get("harness:" + job);
  if (raw) return JSON.parse(String(raw.value));
}

// Only a single direct lookup in the actual argument of assertEqual.
// The expected value, assertion, setup and all other bytes are immutable.
export function correction(source: string, original: Run) {
  if (original.status !== 1 || !/FAILED \(errors=1\)\s*$/.test(original.log))
    return;
  const frames = [
    ...original.log.matchAll(
      /File "[^"\n]*test_conductor_challenge\.py", line (\d+), in test_\w+/g,
    ),
  ];
  const field = /^KeyError: '([a-z][a-zA-Z0-9_]*)'\r?$/m.exec(
    original.log,
  )?.[1];
  if (frames.length !== 1 || !field || !original.log.includes("Ran 1 test in "))
    return;
  const line = Number(frames[0]![1]);
  const rows = source.split("\n"),
    before = rows[line - 1];
  if (
    rows[line - 2]?.trim() !==
      "# SDK value lookup: use pinned serializer casing" ||
    !before ||
    !/^\s*self\.assertEqual\(\w+\[(['"])\w+\1\],\s*(?:"[^"]*"|'[^']*'|\d+|True|False|None)\)\s*$/.test(
      before,
    ) ||
    !original.log.includes(before.trim())
  )
    return;
  const after = before.replace(/\[(['"])(\w+)\1\]/, (match, quote, key) =>
    key === field
      ? "[" + quote + field[0]!.toUpperCase() + field.slice(1) + quote + "]"
      : match,
  );
  if (after === before) return;
  rows[line - 1] = after;
  return {
    corrected: rows.join("\n"),
    diff: "@@ line " + line + " @@\n-" + before + "\n+" + after,
    line,
    after,
  };
}

function assertion(run: Run, line: number, after: string) {
  return (
    run.status === 1 &&
    run.log.includes(
      'test_conductor_challenge.py", line ' + line + ", in test_",
    ) &&
    run.log.includes(after.trim()) &&
    /^AssertionError:/m.test(run.log) &&
    run.log.includes("Ran 1 test in ") &&
    /FAILED \(failures=1\)\s*$/.test(run.log)
  );
}

// The original unpatched image must reproduce the exact lookup error, then
// fail the unchanged assertion with the corrected field. A pass on both
// images is not a discriminating control. Never run challenge code on the host.
export async function checkHarness(
  q: Queue,
  pin: Pin,
  source: string,
  original: Run,
  run: (side: "base" | "candidate", code: string) => Promise<Run>,
  current: () => Pin,
): Promise<Result> {
  const key = "harness:" + pin.job;
  const saved = harnessRecord(q, pin.job);
  const valid = () => {
    if (!isDeepStrictEqual(current(), pin))
      throw Error("Challenge candidate changed");
  };
  valid();
  if (saved) {
    if (
      !isDeepStrictEqual(saved.pin, pin) ||
      saved.source !== source ||
      !isDeepStrictEqual(saved.original, original)
    )
      throw Error("Challenge evidence changed");
    return saved.result;
  }
  const record: Evidence = {
    pin,
    source,
    original,
    attempts: 0,
    result: "unresolved",
    reason: "Interrupted fixture diagnosis",
  };
  q.db
    .prepare("INSERT INTO controls VALUES(?,?)")
    .run(key, JSON.stringify(record));
  function save(reason: string, result: Result = "unresolved") {
    valid();
    record.reason = reason;
    record.result = result;
    q.db
      .prepare("UPDATE controls SET value=? WHERE name=?")
      .run(JSON.stringify(record), key);
    return result;
  }
  const fix = correction(source, original);
  if (!fix) {
    if (
      original.status === 1 &&
      /^AssertionError:/m.test(original.log) &&
      /FAILED \(failures=1\)\s*$/.test(original.log)
    )
      return save(
        "Independent assertion failed. Inspect the product behavior.",
        "product",
      );
    return save(
      "Fixture, invocation or implementation failure is ambiguous. Inspect the original challenge.",
    );
  }
  record.reproduction = await run("base", source);
  if (correction(source, record.reproduction)?.corrected !== fix.corrected)
    return save(
      "The pinned base does not reproduce this lookup. Check for a product regression.",
    );
  record.attempts = 1;
  record.corrected = fix.corrected;
  record.diff = fix.diff;
  save("Correction reserved. Inspect the interrupted control before retrying.");
  record.control = await run("base", fix.corrected);
  if (!assertion(record.control, fix.line, fix.after))
    return save(
      "The corrected lookup did not expose the expected assertion failure on the pinned base.",
    );
  save("Control failed as expected. Inspect the interrupted candidate rerun.");
  record.rerun = await run("candidate", fix.corrected);
  if (
    record.rerun.status === 0 &&
    /Ran 1 test in [^\n]+\s+OK\s*$/.test(record.rerun.log)
  )
    return save(
      "Corrected lookup failed the original assertion on the base and passed on the same candidate.",
      "corrected",
    );
  if (assertion(record.rerun, fix.line, fix.after))
    return save(
      "The product still fails the corrected independent assertion.",
      "product",
    );
  return save("Correction exhausted. Inspect the failing reviewer fixture.");
}
