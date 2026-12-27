import { projects } from "./registry.ts";
// Never open a queue, follow redirects, send a user-supplied URL or fall
// back to checkout policy if the installed dashboard is unavailable.
export async function decisionCli(args: string[]) {
  const [target = "", flag, port = "43127"] = args;
  const link =
    /^https:\/\/github\.com\/([a-z0-9-]+)\/(([a-z][a-z0-9-]{0,35})\/(?:issues|pull)\/[1-9]\d{0,8})\/?$/.exec(
      target,
    );
  if (
    (link && projects[link[3]!]?.repository !== link[1] + "/" + link[3]) ||
    (!link && !/^[-a-z0-9]{1,80}$/.test(target)) ||
    !(args.length === 1 || (args.length === 3 && flag === "--port")) ||
    !/^[1-9]\d{0,4}$/.test(port) ||
    Number(port) > 65535
  ) {
    console.error("Use decision ROOT_OR_GITHUB_URL [--port PORT]");
    return 2;
  }
  const origin = "http://127.0.0.1:" + port;
  const options = {
    redirect: "error" as const,
    signal: AbortSignal.timeout(5000),
  };
  try {
    const page = await fetch(origin, options);
    const token =
      page.ok && /nonce="([a-f0-9]{48})"/.exec(await page.text())?.[1];
    if (!token) throw Error();
    const response = await fetch(
      origin + "/api/v1/decisions/" + (link?.[2] ?? target),
      {
        ...options,
        headers: { origin, "x-control": token },
      },
    );
    if (![200, 404, 409].includes(response.status)) throw Error();
    const view = await response.json();
    if (view.version !== 1) throw Error();
    await new Promise<void>((resolve) =>
      process.stdout.write(JSON.stringify(view, null, 2) + "\n", () =>
        resolve(),
      ),
    );
    return response.ok ? 0 : 1;
  } catch {
    console.error(
      "Decision unavailable. Check the local dashboard and protocol version.",
    );
    return 1;
  }
}
