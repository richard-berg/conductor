import { createInterface } from "node:readline/promises";

export function decisionLink(target: string) {
  const match =
    /^https:\/\/github\.com\/([a-z0-9-]{1,39})\/([a-z][a-z0-9-]{0,35})\/(issues|pull)\/([1-9]\d{0,8})\/?$/.exec(
      target,
    );
  if (!match) return;
  const [, owner, project, kind, number] = match;
  const selector = [project, kind, number].join("/");
  return { kind, selector, path: owner + "/" + selector };
}

async function choose(prompt: string) {
  if (!process.stdin.isTTY) throw Error("Use an interactive terminal.");
  const cli = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return /^y(es)?$/i.test((await cli.question(prompt)).trim());
  } finally {
    cli.close();
  }
}

// Never open a queue, follow redirects, send a user-supplied URL or fall
// back to checkout policy if the installed dashboard is unavailable.
export async function decisionCli(args: string[], confirm = choose) {
  const [target = ""] = args;
  if (args[1] === "--denial") {
    const { denialCli } = await import("./denial-cli.ts");
    return denialCli(target, decisionLink(target)?.path, args.slice(2));
  }
  const reverify = args[1] === "--reverify",
    receipt = args[1] === "--receipt";
  const rest = args.slice(reverify || receipt ? 2 : 1);
  const [flag, port = "43127"] = rest;
  const link = decisionLink(target);
  if (
    (!link && !/^[-a-z0-9]{1,80}$/.test(target)) ||
    (reverify && link?.kind !== "issues") ||
    (receipt && !/^[a-f0-9-]{36}$|^[a-f0-9]{64}$/.test(target)) ||
    !(rest.length === 0 || (rest.length === 2 && flag === "--port")) ||
    !/^[1-9]\d{0,4}$/.test(port) ||
    Number(port) > 65535
  ) {
    console.error(
      "Use decision ROOT_OR_GITHUB_URL, decision ISSUE_URL --reverify or decision KEY --receipt or decision TARGET --denial [--port PORT]",
    );
    return 2;
  }
  const origin = "http://127.0.0.1:" + port;
  const options = {
    redirect: "error" as const,
    signal: AbortSignal.timeout(5000),
  };
  let retry: string | undefined;
  try {
    const page = await fetch(origin, options);
    const token =
      page.ok && /nonce="([a-f0-9]{48})"/.exec(await page.text())?.[1];
    if (!token) throw Error();
    const headers = { origin, "x-control": token };
    const path = receipt ? "requests/" : reverify ? "reverify/" : "decisions/";
    const url = origin + "/api/v1/" + path + (link?.path ?? target);
    let response = await fetch(url, { ...options, headers });
    if (![200, 404, 409].includes(response.status)) throw Error();
    let view = await response.json();
    if ((receipt || reverify ? view.protocol : view.version) !== 1)
      throw Error();
    if (reverify && response.ok && !view.state) {
      if (
        view.action !== "reverify" ||
        view.selector !== link?.selector ||
        !view.selection
      )
        throw Error();
      if (
        !(await confirm(
          [
            target,
            view.release,
            "Commit " + view.commit,
            "Base " + view.base,
            "Tree " + view.tree,
            "Patch " + view.patch,
            ...view.scope,
            view.failure,
            "Held before review. No verification queued.",
            view.continuation,
            "Reverify saved commit? [y/N] ",
          ].join("\n"),
        ))
      )
        return 0;
      const offer = view;
      retry = crypto.randomUUID();
      response = await fetch(url, {
        ...options,
        method: "POST",
        signal: AbortSignal.timeout(3000),
        headers: {
          ...headers,
          "x-protocol": String(offer.protocol),
          "x-request": retry,
          "x-source": "cli",
          "x-selection": offer.selection,
        },
      });
      view = await response.json();
      if (
        view.protocol !== 1 ||
        (![400, 409].includes(response.status) &&
          (!response.ok || view.id !== offer.id))
      )
        throw Error();
    }
    await new Promise<void>((resolve) =>
      process.stdout.write(JSON.stringify(view, null, 2) + "\n", () =>
        resolve(),
      ),
    );
    return response.ok ? 0 : 1;
  } catch {
    console.error(
      retry
        ? "Outcome unknown. Look up with decision " +
            retry +
            " --receipt --port " +
            port
        : "Decision unavailable. No new request submitted. Check the local dashboard and upgrade to a compatible client.",
    );
    return 1;
  }
}
