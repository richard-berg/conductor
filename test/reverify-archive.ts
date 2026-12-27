import child from "node:child_process";
import { syncBuiltinESMExports } from "node:module";

// Git 2.39 in the offline worker dates tar entries from the commit.
// Only the synthetic mirror has this exact timestamp. The real fingerprint
// still hashes Git's tar payload and checks the PAX commit header.
const date = "2000-01-01T00:00:00Z";
export const fixtureArchiveTime = Date.parse(date);
const exec = child.execFileSync;
child.execFileSync = ((cmd: string, args: string[], options: object) => {
  if (
    cmd === "git" &&
    args[0]?.endsWith("honest-onions.git") &&
    args[1] === "archive" &&
    args[3] === "--mtime=" + date
  ) {
    try {
      return exec(cmd, args, options);
    } catch (error) {
      const failure = error as { status?: number; stderr?: Buffer };
      if (failure.status !== 129 || !failure.stderr?.includes("mtime=" + date))
        throw error;
    }
    const time = exec(
      cmd,
      [args[0]!, "show", "-s", "--format=%ct", args[4]!],
      options,
    );
    if (Number(time) !== fixtureArchiveTime / 1000)
      throw Error("Expected fixed-date fixture commit");
    return exec(cmd, args.toSpliced(3, 1), options);
  }
  return exec(cmd, args, options);
}) as typeof child.execFileSync;
syncBuiltinESMExports();
