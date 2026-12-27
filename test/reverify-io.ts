// Preload only in the disposable worker. Keep real local Git, board policy,
// image fingerprints, patch checks and suite evidence parsing in the replay.
import child from "node:child_process";
import { createHash } from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import { workerData } from "node:worker_threads";
import { promisify } from "node:util";

const { task, fixture } = workerData;
const { issue, gate, change, image } = fixture;
const git = child.execFileSync;
child.execFileSync = ((cmd: string, args: string[], options: object) => {
  if (cmd === "git" && !args.includes("fetch")) return git(cmd, args, options);
  if (cmd === "gh") {
    if (args.includes("--slurp")) {
      const nodes = [
        {
          status: { name: change === "approval" ? "Waiting" : "Ready" },
          executor: { name: "Agent" },
          content: {
            ...issue,
            repository: { nameWithOwner: "richard-berg/honest-onions" },
          },
        },
      ];
      return JSON.stringify([
        { data: { user: { projectV2: { items: { nodes } } } } },
      ]);
    }
    if (args.includes("graphql"))
      return JSON.stringify({ data: { repository: { issue } } });
    if (args.includes("--paginate"))
      return JSON.stringify(
        change === "pr"
          ? [{ title: issue.title, headRefName: "other", body: "" }]
          : [],
      );
    if (args[1]?.endsWith("/commits/main"))
      return JSON.stringify({
        sha: change === "base" ? "e".repeat(40) : task.base,
        author: "richard-berg",
        verified: true,
      });
  }
  if (cmd === "docker") {
    if (args[0] === "image" && args[1] === "inspect") {
      if (args[3] === "{{.Os}}") return change === "tag" ? "" : "linux";
      return "linux " + image;
    }
    if (args[0] === "stop") return "";
    if (args[0] === "exec" && args[4] === "sha256sum")
      return createHash("sha256").update("corrected\n").digest("hex");
  }
  throw Error("Unexpected external operation");
}) as typeof child.execFileSync;

const fakeExec = (cmd: string, args: string[], _: unknown, done: Function) => {
  if (cmd !== "docker" || args[0] !== "exec") throw Error("Unexpected command");
  // A synchronous stall, including the time before a subprocess returns.
  Atomics.add(gate, 0, 1);
  Atomics.notify(gate, 0);
  if (Atomics.wait(gate, 1, 0, 30000) === "timed-out")
    throw Error("Stall timeout");
  if (change === "exit") process.exit(1);
  done(
    null,
    [
      "$ node scripts/verify.ts --all",
      "GOLDEN FILES CHANGED (vs origin/main). The brief's Files list must name each one; if it doesn't, undo the change and stop:",
      "  M " + task.paths[0],
      "",
      "PASS  typecheck",
      "PASS  lint",
      "PASS  test",
      "PASS  fixtures (hon check)",
      "PASS  build (apps)",
      "PASS  format",
      "PASS  action pins",
      "verify: all checks passed (CI's set, nothing written).",
    ].join("\n"),
    "",
  );
};
Object.defineProperty(fakeExec, promisify.custom, {
  value: async (cmd: string) => {
    if (cmd !== "pwsh") throw Error("Unexpected worker start");
    return { stdout: "f".repeat(64) };
  },
});
child.execFile = fakeExec as unknown as typeof child.execFile;
syncBuiltinESMExports();
