import { createInterface } from "node:readline/promises";
import { setTimeout as delay } from "node:timers/promises";

const origin = "http://127.0.0.1:43127";
const url = origin + "/api/v1/new-work";
const receipt = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
type Terminal = {
  ask: (prompt: string) => Promise<string>;
  print: (line: string) => void;
};

// This client never opens a database or resolves the repository locally.
export async function newWorkCli(
  args: string[],
  terminal?: Terminal,
  send = fetch,
) {
  const [target = "", outcome = ""] = args;
  const lookup = receipt.test(target);
  if (
    !target ||
    args.length > (lookup ? 1 : 2) ||
    (!lookup && !target.startsWith("https://github.com/"))
  ) {
    console.error(
      "Use conductor GITHUB_URL [OUTCOME] or conductor new-work RECEIPT",
    );
    return 2;
  }
  const cli =
    !terminal && process.stdin.isTTY
      ? createInterface({ input: process.stdin, output: process.stdout })
      : undefined;
  const print = terminal?.print ?? console.log;
  const ask =
    terminal?.ask ??
    (cli ? (prompt: string) => cli.question(prompt) : undefined);
  let retry: string | undefined;
  try {
    const page = await send(origin + "/new-work", {
      redirect: "error",
      signal: AbortSignal.timeout(3000),
    });
    const token =
      page.ok && /nonce="([a-f0-9]{48})"/.exec(await page.text())?.[1];
    if (!token) throw Error();
    const headers = { "x-control": token, "x-protocol": "1", origin };
    async function request(id: string, input?: object) {
      const key = input ? crypto.randomUUID() : undefined;
      retry = key;
      const res = await send(url + (id ? "/" + id : ""), {
        redirect: "error",
        signal: AbortSignal.timeout(3000),
        ...(key
          ? {
              method: "POST",
              headers: {
                ...headers,
                "x-source": "cli",
                "x-request": key,
                "content-type": "application/json",
              },
              body: JSON.stringify(input),
            }
          : { headers }),
      });
      const r = await res.json();
      if (r.protocol !== 1) throw Error();
      if (!res.ok && [400, 404, 409].includes(res.status)) {
        retry = undefined;
        print(JSON.stringify(r.error));
        return;
      }
      if (!res.ok || !receipt.test(r.id) || !receipt.test(r.version))
        throw Error();
      retry = undefined;
      return r;
    }
    let r = lookup
      ? await request(target)
      : await request("", { action: "preview", link: target, outcome });
    while (r) {
      print(origin + "/new-work#" + r.id);
      print(JSON.stringify(r, null, 2));
      if (
        !ask ||
        !["preview", "waiting", "recorded", "starting"].includes(r.state)
      )
        return 0;
      if (r.state === "recorded" || r.state === "starting") {
        const pending = r.state;
        const answer = (
          await ask(
            "Wait for " +
              (pending === "starting" ? "the Start decision" : "the preview") +
              "? [y/N] or Cancel proposal ",
          )
        )
          .trim()
          .toLowerCase();
        if (answer === "cancel" || answer === "cancel proposal") {
          r = await request("", {
            action: "cancel",
            id: r.id,
            version: r.version,
          });
          continue;
        }
        if (!/^y(es)?$/.test(answer)) return 0;
        while (r?.state === pending) {
          await delay(1500);
          r = await request(r.id);
        }
        continue;
      }
      const action = (
        await ask(
          r.state === "preview"
            ? "Start, Edit, Cancel proposal or Enter to leave open? "
            : "Edit to refresh, Cancel proposal or Enter to leave open? ",
        )
      )
        .trim()
        .toLowerCase();
      const pin = { id: r.id, version: r.version };
      if (action === "edit") {
        const text = await ask(
          "Private outcome (Enter keeps it, - clears it) ",
        );
        r = await request("", {
          action,
          ...pin,
          outcome: text === "-" ? "" : text || r.outcome,
        });
      } else if (action === "cancel" || action === "cancel proposal") {
        r = await request("", { action: "cancel", ...pin });
      } else if (action === "start" && r.state === "preview") {
        const answer = (
          await ask(
            "Stop for my review at the private candidate or authorized draft, before readiness and merge? [y/N] ",
          )
        ).trim();
        if (!/^(?:y(es)?|n(o)?)?$/i.test(answer)) return 2;
        r = await request("", { action, ...pin, stop: /^y/i.test(answer) });
      } else return 0;
    }
    return 1;
  } catch {
    print(
      retry
        ? "Outcome unknown. Look up conductor new-work " + retry
        : "Check the installed supervisor and client version. Recorded requests continue.",
    );
    return 1;
  } finally {
    cli?.close();
  }
}
