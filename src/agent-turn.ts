import { spawn } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer as http } from "node:http";
import { createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { once } from "node:events";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { sanitizedEnv, type Lane } from "./policy.ts";
import { emergencyGeneration } from "./monitoring.ts";
import { root } from "./writer.ts";
import { session, respond } from "./plan-bridge.ts";

const codex =
  "/usr/local/lib/node_modules/@openai/codex/node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/bin/codex";
// No directory from the host is mounted. The host tool command and its
// arguments are removed from the CLI options before crossing the boundary.
export function sandbox(args: string[], dir: string, binary = codex) {
  const bind = (src: string, dst: string) => ["--ro-bind", src, dst];
  const cli = [...args];
  const schema = cli.indexOf("--output-schema") + 1;
  const out = cli.indexOf("-o") + 1;
  if (!schema || !out || cli[0] !== "exec")
    throw Error("Missing turn configuration");
  const file = cli[schema]!;
  cli[schema] = "/schema.json";
  cli[out] = "/tmp/answer";
  const tools: string[][] = [];
  for (const [i, arg] of cli.entries()) {
    if (!arg.startsWith("mcp_servers.")) continue;
    const match =
      /^mcp_servers\.(reader|worker)=\{command=("[^"]+"),args=(\[.*?\]),required=true,/.exec(
        arg,
      );
    if (!match || JSON.parse(match[2]!) !== process.execPath || tools.length)
      throw Error("Unexpected tool");
    const command = JSON.parse(match[3]!) as string[];
    const name = match[1] === "worker" ? "linux-tool.ts" : "source-tool.ts";
    if (
      command[0] !== join(root, "src", name) ||
      !command.every((x) => typeof x === "string")
    )
      throw Error("Unexpected tool");
    tools.push(command);
    cli[i] = arg.replace(
      match[0],
      "mcp_servers." +
        match[1] +
        '={command="/bin/node",args=["/guest.ts","tool"],required=true,',
    );
  }
  const login = cli.indexOf('forced_login_method="chatgpt"');
  if (login < 1 || cli[login - 1] !== "-c") throw Error("Missing login policy");
  cli.splice(
    login - 1,
    2,
    "-c",
    'model_provider="conductor"',
    "--disable",
    "multi_agent_v2",
    "-c",
    'model_providers.conductor={name="ChatGPT plan",base_url="http://127.0.0.1:18081/v1",wire_api="responses",requires_openai_auth=false,supports_websockets=false,request_max_retries=0,stream_max_retries=0}',
  );
  return {
    tool: tools[0],
    args: [
      "--unshare-all",
      "--unshare-user",
      "--disable-userns",
      "--assert-userns-disabled",
      "--cap-drop",
      "ALL",
      "--die-with-parent",
      "--new-session",
      "--clearenv",
      "--setenv",
      "HOME",
      "/home/agent",
      "--setenv",
      "CODEX_HOME",
      "/home/agent/.codex",
      "--setenv",
      "PATH",
      "/bin",
      "--setenv",
      "LANG",
      "C.UTF-8",
      "--dev",
      "/dev",
      "--proc",
      "/proc",
      "--size",
      "268435456",
      "--tmpfs",
      "/tmp",
      "--size",
      "134217728",
      "--tmpfs",
      "/home",
      "--dir",
      "/home/agent/.codex",
      "--dir",
      "/work",
      "--chdir",
      "/work",
      ...bind(realpathSync.native(process.execPath), "/bin/node"),
      ...bind(binary, "/bin/codex"),
      ...bind(binary + "-code-mode-host", "/bin/codex-code-mode-host"),
      ...bind("/lib64/ld-linux-x86-64.so.2", "/lib64/ld-linux-x86-64.so.2"),
      ...[
        "libc.so.6",
        "libm.so.6",
        "libstdc++.so.6",
        "libgcc_s.so.1",
        "libpthread.so.0",
        "libdl.so.2",
      ].flatMap((lib) => {
        const path = "/lib/x86_64-linux-gnu/" + lib;
        return bind(path, path);
      }),
      ...bind(join(root, "src/agent-guest.ts"), "/guest.ts"),
      ...bind(file, "/schema.json"),
      ...bind(join(dir, "provider"), "/provider"),
      ...(tools.length ? bind(join(dir, "tool"), "/tool") : []),
      "--remount-ro",
      "/",
      "--",
      "/bin/node",
      "/guest.ts",
      ...cli,
    ],
  };
}

export async function isolated(
  args: string[],
  provider: (
    raw: string,
    signal: AbortSignal,
  ) => Promise<ReadableStream<Uint8Array>>,
  bwrap = "/usr/bin/bwrap",
  binary = codex,
  active: () => boolean = () => true,
) {
  const dir = mkdtempSync("/tmp/conductor-turn-");
  const servers: Server[] = [];
  const sockets = new Set<Socket>();
  const abort = new AbortController();
  const listen = async (server: Server, name: string) => {
    servers.push(server);
    server.on("connection", (s) => {
      sockets.add(s);
      s.on("close", () => sockets.delete(s));
      s.on("error", () => s.destroy());
    });
    server.listen(join(dir, name));
    await once(server, "listening");
  };
  let guard: NodeJS.Timeout | undefined;
  let helper: ReturnType<typeof spawn> | undefined;
  try {
    const box = sandbox(args, dir, binary);
    let busy = false;
    let requests = 0;
    const relay = http(async (req, res) => {
      if (
        !active() ||
        abort.signal.aborted ||
        busy ||
        ++requests > 256 ||
        req.method !== "POST" ||
        req.url !== "/responses"
      ) {
        res.writeHead(403).end();
        return;
      }
      busy = true;
      try {
        const buffers: Buffer[] = [];
        let size = 0;
        for await (const chunk of req) {
          size += chunk.length;
          if (size > 16000000) throw Error();
          buffers.push(chunk);
        }
        if (!active()) throw Error();
        const stream = await provider(
          Buffer.concat(buffers).toString(),
          AbortSignal.any([abort.signal, AbortSignal.timeout(2400000)]),
        );
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        await pipeline(Readable.from(stream), res);
      } catch {
        if (!res.headersSent) res.writeHead(502).end();
        else res.destroy();
      } finally {
        busy = false;
      }
    });
    relay.maxConnections = 4;
    await listen(relay, "provider");
    const tool = box.tool;
    if (tool)
      await listen(
        createServer((s) => {
          if (helper || !active() || abort.signal.aborted) {
            s.destroy();
            return;
          }
          const child = spawn(process.execPath, tool, {
            env: sanitizedEnv(),
            cwd: root,
            stdio: ["pipe", "pipe", "ignore"],
          });
          helper = child;
          let bytes = 0;
          const bound = new Transform({
            transform(chunk, _, cb) {
              bytes += chunk.length;
              cb(bytes > 16000000 ? Error("Tool input limit") : null, chunk);
            },
          });
          pipeline(s, bound, child.stdin).catch(() => s.destroy());
          pipeline(child.stdout, s).catch(() => s.destroy());
          child.on("error", () => s.destroy());
          s.on("close", () => child.kill());
        }),
        "tool",
      );
    if (!active()) throw Error("Cancelled");
    const agent = spawn(bwrap, box.args, {
      env: { PATH: "/usr/bin:/bin" },
      cwd: "/",
      stdio: ["inherit", "pipe", "ignore"],
    });
    let bytes = 0;
    guard = setInterval(() => {
      if (!active()) {
        abort.abort();
        agent.kill("SIGKILL");
        helper?.kill();
      }
    }, 500);
    agent.stdout.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > 64000000) agent.kill("SIGKILL");
      else if (!process.stdout.write(chunk)) {
        agent.stdout.pause();
        process.stdout.once("drain", () => agent.stdout.resume());
      }
    });
    const [code] = await once(agent, "close");
    if (!active() || bytes > 64000000 || code !== 0)
      throw Error("Isolated Codex turn failed");
  } finally {
    clearInterval(guard);
    abort.abort();
    helper?.kill();
    for (const s of sockets) s.destroy();
    for (const server of servers) server.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
if (import.meta.main) {
  try {
    const { args, profile, owner, parent, generation } = JSON.parse(
      process.argv[2]!,
    ) as {
      args: string[];
      profile: Lane;
      owner: string;
      parent: number;
      generation: string;
    };
    const model = args[args.indexOf("--model") + 1]!;
    let stopping = false;
    process.on("SIGTERM", () => {
      stopping = true;
    });
    const active = () =>
      !stopping &&
      process.ppid === parent &&
      generation !== "unavailable" &&
      emergencyGeneration() === generation;
    const credential = session(profile, owner);
    await isolated(
      args,
      (body, signal) =>
        respond(
          body,
          model,
          async () => {
            const token = await credential();
            if (!active()) throw Error();
            return token;
          },
          signal,
          args.includes("--service-tier"),
        ),
      undefined,
      undefined,
      active,
    );
  } catch {
    process.exitCode = 1;
  }
}
