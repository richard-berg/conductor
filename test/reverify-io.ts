// Preload only in the disposable worker. Keep real local Git, board policy,
// image fingerprints, patch checks and suite evidence parsing in the replay.
import child from "node:child_process";
import { createHash } from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import { workerData } from "node:worker_threads";
import { promisify } from "node:util";
import "./reverify-archive.ts";

const { task, fixture } = workerData;
const { issue, gate, change, image } = fixture;
const git = child.execFileSync;
const spawn = child.spawnSync;
child.spawnSync = ((cmd: string, args: string[], options: object) => {
  if (cmd === "git" && args[0] === "diff") return spawn(cmd, args, options);
  if (cmd !== "docker" || args[0] !== "run") throw Error("Unexpected command");
  const pin =
    process.platform === "linux"
      ? args[args.indexOf("--entrypoint=python") + 1]
      : args.at(-1);
  if (pin === image) Atomics.store(gate, 3, 1);
  return {
    status: change === "timeout" ? null : 0,
    stdout: "Ran 42 tests in 1s\nOK\n",
  };
}) as typeof child.spawnSync;
child.execFileSync = ((cmd: string, args: string[], options: object) => {
  if (cmd === "git" && !args.includes("fetch")) return git(cmd, args, options);
  if (cmd === "gh") {
    if (
      args.includes("--paginate") &&
      args.includes("graphql") &&
      args.includes("@json")
    ) {
      if (change === "retag") Atomics.store(gate, 2, 1);
      const nodes = [
        {
          status: { name: change === "approval" ? "Waiting" : "Ready" },
          executor: { name: "Agent" },
          content: {
            ...issue,
            repository: { nameWithOwner: "honest-onions/honest-onions" },
          },
        },
      ];
      return JSON.stringify({
        data: { user: { projectV2: { items: { nodes } } } },
      });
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
    if (args[0] === "ps") return "e".repeat(64);
    if (args[0] === "image" && args[1] === "inspect") {
      if (
        change === "tag" &&
        args.at(-1) === "conductor-" + task.project + ":" + task.base
      )
        return "";
      if (args[3] === "{{.Os}}") return "linux";
      if (args.at(-1)?.startsWith("conductor-") && Atomics.load(gate, 2))
        return "linux sha256:" + "b".repeat(64);
      return "linux " + image;
    }
    if (args[0] === "stop") {
      if (
        change === "stop" ||
        (change === "engine-stop" && args.at(-1) === "e".repeat(64))
      )
        throw Error("Lost stop confirmation");
      if (change === "engine-stop") Atomics.add(gate, 3, 4);
      return "";
    }
    if (args[0] === "exec" && args[4] === "sha256sum") {
      const hash = createHash("sha256").update("corrected\n").digest("hex");
      return args
        .slice(7)
        .map((file) => hash + " *" + file + "\n")
        .join("");
    }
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
    change === "failed" ? { code: 1 } : null,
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
  value: async (cmd: string, args: string[]) => {
    if (cmd !== "pwsh") throw Error("Unexpected worker start");
    if (change === "launch") throw Error("Lost launch confirmation");
    if (args[args.indexOf("-ImageId") + 1] === image) Atomics.store(gate, 3, 1);
    if (args[args.indexOf("-EngineId") + 1] === fixture.engine)
      Atomics.add(gate, 3, 2);
    return { stdout: "f".repeat(64) };
  },
});
child.execFile = fakeExec as unknown as typeof child.execFile;
syncBuiltinESMExports();
