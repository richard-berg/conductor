import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync, existsSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import { publisherApp, publisherPin } from "./identity.ts";
import { env } from "./host.ts";
import { data, root, selectedRelease } from "./writer.ts";
import { conductorHome } from "./host-paths.ts";
import type { Operation, Request } from "./publication-server.ts";
import { emergencyGeneration } from "./monitoring.ts";
import { messages } from "./publication-wire.ts";

function admitted() {
  const version = selectedRelease();
  if (
    !version ||
    lstatSync(join(data, "STOP"), { throwIfNoEntry: false }) ||
    !lstatSync(join(data, "delivery"), { throwIfNoEntry: false })?.isFile()
  )
    throw Error();
  return JSON.parse(readFileSync(join(root, "release.json"), "utf8")).source
    .commit as string;
}
export function requestPublication<T>(
  project: string,
  issuesOnly: boolean,
  operation?: Operation,
): T {
  const app = publisherApp();
  if (!app) throw Error("GitHub App required for automated writes");
  try {
    if (existsSync(join(conductorHome()!, "publisher", "private-key.pem")))
      throw Error();
    const generation = emergencyGeneration();
    if (generation === "unavailable") throw Error();
    const input: Request = {
      project,
      issuesOnly,
      appId: app.appId,
      slug: app.slug,
      installation: publisherPin(project, app).id,
      commit: admitted(),
      ...(operation ? { operation } : {}),
    };
    return JSON.parse(
      execFileSync(process.execPath, [import.meta.filename], {
        env: env(),
        cwd: root,
        input: JSON.stringify({ input, generation }),
        encoding: "utf8",
        stdio: "pipe",
        timeout: 80000,
        maxBuffer: 4100000,
      }),
    ).value;
  } catch {
    throw Error(
      "Dedicated publisher unavailable. No credential fallback. Inspect remote state before retrying.",
    );
  }
}
if (import.meta.main) {
  try {
    const raw = readFileSync(0, "utf8");
    const { input: r, generation }: { input: Request; generation: string } =
      JSON.parse(raw);
    const active = () =>
      generation !== "unavailable" &&
      generation === emergencyGeneration() &&
      r.commit === admitted();
    const path = "/run/conductor-publisher.sock";
    const st = lstatSync(path);
    if (
      !st.isSocket() ||
      st.uid !== 0 ||
      st.gid !== process.getgid!() ||
      (st.mode & 0o777) !== 0o660 ||
      !active()
    )
      throw Error();
    const socket = createConnection(path);
    socket.setTimeout(75000, () => socket.destroy());
    try {
      const lines = messages(socket);
      socket.write(JSON.stringify(r) + "\n");
      if ((await lines.next()).value !== "ready" || !active()) throw Error();
      socket.write("confirm\n");
      const response = JSON.parse((await lines.next()).value!);
      if (!Object.hasOwn(response, "value")) throw Error();
      process.stdout.write(JSON.stringify(response));
    } finally {
      socket.destroy();
    }
  } catch {
    process.exitCode = 1;
  }
}
