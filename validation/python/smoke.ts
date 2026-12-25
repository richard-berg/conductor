// Local integration test. No model request, desktop login, or production queue.
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { codex, data, env, linuxConfig, node, root } from "../../src/host.ts";
import { inWorker, exportWorker } from "../../src/linux.ts";
import type { Task } from "../../src/policy.ts";

const task: Task = {
  id: "monday-review",
  project: "monday-to-azure",
  kind: "build",
  priority: 1,
  paths: ["monday_fns.py", "test_end_to_end.py"],
  objective: "Offline bridge smoke test",
  base: "9773e9932617daa460a4dfc7d273c44b8a7fe327",
};
const tmp = mkdtempSync(join(data, "linux-smoke-"));
const file = (dir: string, name: string) => join(dir, name);
for (const name of task.paths)
  copyFileSync(join(data, "work", task.id, name), file(tmp, name));
const original = readFileSync(join(tmp, "test_end_to_end.py"));
await inWorker(task, async (id) => {
  const config = spawnSync(
    codex,
    ["mcp", "list", "--json", "-c", linuxConfig(id)],
    {
      env: { ...env(), CODEX_HOME: tmp },
      encoding: "utf8",
      windowsHide: true,
    },
  );
  assert.equal(config.status, 0);
  const worker = JSON.parse(config.stdout).find(
    (s: { name: string }) => s.name === "worker",
  );
  assert.equal(worker.transport.command, node);
  assert.equal(worker.transport.args[0], join(root, "src/linux-tool.ts"));
  assert.equal(worker.transport.args[1], id);
  const input =
    [
      { method: "initialize", id: 1 },
      { method: "notifications/initialized" },
      { method: "tools/list", id: 2 },
      {
        method: "tools/call",
        id: 3,
        params: { name: "unknown", arguments: { script: "exit 0" } },
      },
      {
        method: "tools/call",
        id: 4,
        params: {
          name: "linux_shell",
          arguments: {
            script: [
              "set -eu",
              'test "$(id -u)" = 65534',
              'test "$PWD" = /source',
              "test ! -e .git && test ! -e /var/run/docker.sock",
              "printf '\\n# smoke test only\\n' >> monday_fns.py",
              "python -m unittest",
            ].join("\n"),
          },
        },
      },
    ]
      .map((m) => JSON.stringify({ jsonrpc: "2.0", ...m }))
      .join("\n") + "\n";
  const r = spawnSync(node, worker.transport.args, {
    env: env(),
    encoding: "utf8",
    input,
    timeout: 155000,
    windowsHide: true,
  });
  assert.equal(r.status, 0, r.stderr);
  const [, list, bad, run] = r.stdout
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  assert.equal(list.result.tools[0].name, "linux_shell");
  assert.equal(bad.error.code, -32602);
  assert.equal(
    run.result.isError,
    false,
    run.result.content[0].text.slice(-500),
  );
  assert.match(run.result.content[0].text, /Ran 33 tests[\s\S]*\nOK\s*$/);
  exportWorker(task, tmp, id);
  assert.deepEqual(readFileSync(join(tmp, "test_end_to_end.py")), original);
  assert.match(
    readFileSync(join(tmp, "monday_fns.py"), "utf8"),
    /# smoke test only\s*$/,
  );
});
console.log(
  "Linux worker smoke passed. 33 tests, two-file export and cleanup.",
);
