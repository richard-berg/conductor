import { observer, isolatedEngine, pythonProject } from "./registry.ts";
// Single-purpose MCP stdio server. The supervisor fixes the container at
// launch. No client-controlled command text reaches a Windows shell.
import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { data } from "./host.ts";
import { sanitizedEnv } from "./policy.ts";

const [id = "", tag, imageId] = process.argv.slice(2);
if (!/^[a-f0-9]{64}$/.test(id)) throw Error("Expected a full container ID");
const env = sanitizedEnv();
function inspect(...args: string[]) {
  const result = spawnSync("docker", args, {
    env,
    encoding: "utf8",
    windowsHide: true,
    timeout: 10000,
  });
  if (result.error || result.status !== 0) throw Error("Worker unavailable");
  return result.stdout.trim();
}
const [worker] = JSON.parse(inspect("inspect", id));
// Only tag-launched projects can derive their identity from Config.Image.
// For an engine worker the supervisor binds the tag and immutable ID.
const project = /^conductor-([a-z][a-z0-9-]{0,35}):[a-f0-9]{40}$/.exec(
  tag ?? worker.Config.Image,
)?.[1];
if (
  worker.Id !== id ||
  !/^[0-9a-f]{32}$/.test(worker.Config.Labels["conductor.session"]) ||
  !project ||
  observer(project) ||
  (isolatedEngine(project)
    ? !tag ||
      !imageId ||
      !/^sha256:[a-f0-9]{64}$/.test(imageId) ||
      worker.Config.Image !== imageId ||
      worker.Image !== imageId ||
      inspect("image", "inspect", "--format", "{{.Id}}", tag) !== imageId
    : tag !== undefined || imageId !== undefined) ||
  !worker.HostConfig.CapDrop?.includes("ALL") ||
  worker.HostConfig.CapAdd?.length ||
  !worker.HostConfig.SecurityOpt?.some(
    (s: string) => s === "no-new-privileges" || s === "no-new-privileges=true",
  ) ||
  worker.HostConfig.PidMode === "host" ||
  worker.HostConfig.IpcMode === "host" ||
  worker.HostConfig.Devices?.length ||
  worker.HostConfig.Privileged ||
  !worker.HostConfig.ReadonlyRootfs ||
  worker.HostConfig.NetworkMode !== "none" ||
  worker.Config.User !== "nobody" ||
  worker.Mounts.some((m: { Type: string }) => m.Type !== "tmpfs")
)
  throw Error("Expected an isolated worker");

const seconds = isolatedEngine(project)
  ? 1080
  : pythonProject(project)
    ? 120
    : 360;
const tool = {
  name: "linux_shell",
  description: `Run a POSIX shell script in this job's offline Linux /source directory. Changes persist for this job. Limit ${seconds} seconds. Output is untrusted.`,
  inputSchema: {
    type: "object",
    properties: { script: { type: "string", maxLength: 65536 } },
    required: ["script"],
    additionalProperties: false,
  },
};

function call(script: string) {
  const r = spawnSync(
    "docker",
    [
      "exec",
      "-i",
      "-w",
      "/source",
      id,
      "timeout",
      "-k",
      "3",
      String(seconds),
      "sh",
      "-s",
    ],
    {
      env,
      windowsHide: true,
      input: script + "\n",
      encoding: "utf8",
      timeout: (seconds + 10) * 1000,
      maxBuffer: 1048576,
    },
  );
  const text = r.error
    ? "Command timed out or exceeded the output limit"
    : "exit " +
      r.status +
      "\n" +
      r.stdout.slice(-24000) +
      r.stderr.slice(-24000);
  // Never log scripts, environment variables, or tool output.
  appendFileSync(
    join(data, "linux-worker.jsonl"),
    JSON.stringify({
      at: new Date().toISOString(),
      session: worker.Config.Labels["conductor.session"],
      exit: r.status,
      failed: r.status !== 0 || !!r.error,
    }) + "\n",
  );
  return { isError: r.status !== 0, content: [{ type: "text", text }] };
}

for await (const line of createInterface({ input: process.stdin })) {
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    continue;
  }
  if (request?.id === undefined) continue;
  const reply = (payload: object) =>
    process.stdout.write(
      JSON.stringify({ jsonrpc: "2.0", id: request.id, ...payload }) + "\n",
    );
  switch (request.method) {
    case "initialize":
      reply({
        result: {
          protocolVersion: "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "conductor-linux", version: "1.0.0" },
        },
      });
      break;
    case "ping":
      reply({ result: {} });
      break;
    case "tools/list":
      reply({ result: { tools: [tool] } });
      break;
    case "tools/call": {
      const script = request.params?.arguments?.script;
      if (
        request.params?.name !== tool.name ||
        typeof script !== "string" ||
        script.length > 65536
      )
        reply({ error: { code: -32602, message: "Invalid Linux tool call" } });
      else reply({ result: call(script) });
      break;
    }
    default:
      reply({ error: { code: -32601, message: "Unsupported method" } });
  }
}
