import type { Entry } from "../src/registry.ts";

export function suite(p: Entry) {
  switch (p.verification) {
    case "unittest":
    case "pytest":
      return ["python", "-m", p.verification];
    case "conductor-check":
      return [
        "sh",
        "-ec",
        "node node_modules/typescript/bin/tsc --noEmit && node --test 'test/*.test.ts'",
      ];
    case "workspace-all":
      return ["pnpm", "verify", "--all"];
    case "workspace-changed":
      return ["pnpm", "verify"];
    default: {
      const [manager, script] = p.verification.split("-");
      return [manager!, "run", script!];
    }
  }
}
// Pytest reads the project's import paths, so packages under src/ resolve.
// Merge the streams because unittest reports on stderr.
export function pythonChallenge(p: Entry, file: string) {
  const command =
    p.verification === "pytest"
      ? "python -m pytest -p no:cacheprovider"
      : "python -m unittest";
  return [
    "sh",
    "-ec",
    "timeout 120 " + command + ' "$1" 2>&1',
    "challenge",
    file,
  ];
}
export function pythonChallengePassed(p: Entry, log: string) {
  return p.verification === "pytest"
    ? /\b[1-9]\d* passed\b/.test(log) &&
        !/\b[1-9]\d* (?:failed|errors?|skipped|xfailed|xpassed)\b/.test(log)
    : /Ran [1-9]\d* tests?/.test(log) && /\bOK\s*$/.test(log);
}
export function receipt(p: Entry) {
  return "Conductor observed exit 0 from " + suite(p).join(" ");
}
export function standardEvidence(p: Entry, log: string) {
  if (p.verification === "pytest") {
    const counts = [...log.matchAll(/\b([1-9]\d*) passed\b/g)];
    if (
      counts.length === 1 &&
      Number(counts[0]![1]) >= p.minimumTests &&
      !/\b\d+ (?:failed|errors?|skipped)\b/.test(log)
    )
      return "Offline pytest completed. " + counts[0]![0];
  } else if (
    p.adapter === "typescript" &&
    !p.legacy &&
    log.trimEnd().endsWith("\n" + receipt(p))
  )
    return receipt(p);
}
