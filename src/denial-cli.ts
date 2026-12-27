import { createInterface } from "node:readline/promises";
import type { DenialPreview } from "./denial-api.ts";

async function ask(prompt: string) {
  if (!process.stdin.isTTY) throw Error("Use an interactive terminal.");
  const cli = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await cli.question(prompt)).trim();
  } finally {
    cli.close();
  }
}

// This client can only choose a transition offered by the running dashboard.
export async function denialCli(
  target: string,
  path: string | undefined,
  args: string[],
  input = ask,
  send: typeof fetch = fetch,
) {
  const [flag, port = "43127"] = args;
  if (
    (!path && !/^[-a-z0-9]{1,80}$/.test(target)) ||
    !(args.length === 0 || (args.length === 2 && flag === "--port")) ||
    !/^[1-9]\d{0,4}$/.test(port) ||
    Number(port) > 65535
  ) {
    console.error("Use decision ROOT_OR_GITHUB_URL --denial [--port PORT]");
    return 2;
  }
  const origin = "http://127.0.0.1:" + port;
  const prefix = origin + "/api/v1/denials/";
  const receipt =
    /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$|^[a-f0-9]{64}$/.test(target);
  let retry: string | undefined;
  try {
    const options = {
      redirect: "error" as const,
      signal: AbortSignal.timeout(2000),
    };
    const page = await send(origin, options);
    const token =
      page.ok && /nonce="([a-f0-9]{48})"/.exec(await page.text())?.[1];
    if (!token) throw Error();
    const headers = { origin, "x-control": token };
    const response = await send(
      prefix + (path ?? (receipt ? "receipt/" : "") + target),
      { ...options, headers },
    );
    const view = await response.json();
    if (view.protocol !== 1) throw Error();
    if (!response.ok || receipt) {
      console.log(JSON.stringify(view, null, 2));
      return response.ok ? 0 : 1;
    }
    const { pin, summary, offers, issued, denials }: DenialPreview = view;
    if (!/^[-a-z0-9]{1,80}$/.test(pin.root) || (!path && pin.root !== target))
      throw Error();
    console.log(summary);
    if (denials.history.length)
      console.log(JSON.stringify(denials.history, null, 2));
    if (!offers.length) return 0;
    const choice = await input(
      offers.map((o, i) => i + 1 + ". " + o.label).join("\n") +
        "\nSelect a number or press Enter to leave unchanged. ",
    );
    if (!choice) return 0;
    const offer = /^[1-9]\d?$/.test(choice) && offers[Number(choice) - 1];
    if (!offer) return 2;
    if (
      !/^y(es)?$/i.test(
        await input(
          offer.label + " · " + pin.root + " · Record this now? [y/N] ",
        ),
      )
    )
      return 0;
    retry = crypto.randomUUID();
    const result = await send(prefix + pin.root, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(2000),
      headers: {
        ...headers,
        ...(offer.supersedes
          ? { "x-clearance": "checked-and-reconciled" }
          : {}),
        "x-protocol": "1",
        "x-request": retry,
        "x-source": "cli",
        "x-selection": offer.id,
        "x-issued": String(issued),
      },
    });
    const body = await result.json();
    if (
      body.protocol !== 1 ||
      (result.ok
        ? body.id !== offer.id
        : ![400, 403, 409].includes(result.status))
    )
      throw Error();
    console.log(JSON.stringify(body, null, 2));
    return result.ok ? 0 : 1;
  } catch {
    console.error(
      retry
        ? "Outcome unknown. Look up decision " +
            retry +
            " --denial --port " +
            port
        : "No request sent. Check the running dashboard, protocol and interactive terminal.",
    );
    return 1;
  }
}
