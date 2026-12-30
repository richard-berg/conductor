// This file is the only Conductor code inside the agent namespace.
import { createConnection } from "node:net";
import { createServer, request } from "node:http";
import { spawn } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
if (process.argv[2] === "tool") {
  const socket = createConnection("/tool");
  process.stdin.pipe(socket).pipe(process.stdout);
  socket.on("close", () => process.exit());
} else {
  // Codex accepts a loopback HTTP provider. The namespace has no uplink.
  const relay = createServer((req, res) => {
    if (req.url !== "/v1/responses" || req.method !== "POST") {
      res.writeHead(403).end();
      return;
    }
    const forward = request(
      { method: "POST", path: "/responses", socketPath: "/provider" },
      (r) => {
        res.writeHead(r.statusCode ?? 502, {
          "Content-Type": "text/event-stream",
        });
        r.pipe(res);
      },
    );
    forward.on("error", () => res.destroy());
    res.on("close", () => forward.destroy());
    req.pipe(forward);
  });
  relay.listen(18081, "127.0.0.1", () => {
    const child = spawn("/bin/codex", process.argv.slice(2), {
      stdio: "inherit",
    });
    child.once("close", (code) => {
      relay.close();
      if (code !== 0 || statSync("/tmp/answer").size > 2000000) process.exit(1);
      const answer = readFileSync("/tmp/answer", "utf8");
      process.stdout.write(
        "\n" + JSON.stringify({ type: "conductor.answer", answer }) + "\n",
      );
    });
  });
}
