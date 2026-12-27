import { createInterface } from "node:readline/promises";
import { createHmac } from "node:crypto";
import { Writable } from "node:stream";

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

type ProductPreview = NonNullable<
  ReturnType<typeof import("./product-actions.ts").productPreview>
>;
async function productChoice(view: ProductPreview) {
  if (!process.stdin.isTTY || !view.offers?.length) return;
  console.log(JSON.stringify(view, null, 2));
  const cli = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await cli.question(
      view.offers.map((o, i) => i + 1 + " · " + o.label).join("\n") +
        "\nAction number or Enter to leave unchanged? ",
    );
    const offer = view.offers[Number(answer) - 1];
    if (!offer) return;
    const change = ["resolve", "defer"].includes(offer.action)
      ? await cli.question("Requirement or assumption changed? ")
      : undefined;
    const followUp =
      offer.action === "defer"
        ? Number(await cli.question("Follow-up issue number? "))
        : undefined;
    const rationale = await cli.question("Private rationale? ");
    if (
      !/^y(es)?$/i.test(
        (
          await cli.question(offer.label + " on " + view.target + "? [y/N] ")
        ).trim(),
      )
    )
      return;
    return { selection: offer.selection, rationale, change, followUp };
  } finally {
    cli.close();
  }
}

// Never open a queue, follow redirects, send a user-supplied URL or fall
// back to checkout policy if the installed dashboard is unavailable.
export async function decisionCli(
  args: string[],
  confirm = choose,
  selectProduct = productChoice,
) {
  const [target = ""] = args;
  if (args[1] === "--outcome") return outcomeCli(args, confirm);
  if (args[1] === "--protected") {
    if (args.length !== 2) return 2;
    return protectedCli(target, confirm);
  }
  if (args[1] === "--denial") {
    const { denialCli } = await import("./denial-cli.ts");
    return denialCli(target, decisionLink(target)?.path, args.slice(2));
  }
  const product = args[1] === "--product";
  const reverify = args[1] === "--reverify",
    receipt = args[1] === "--receipt";
  const rest = args.slice(product || reverify || receipt ? 2 : 1);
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
      "Use decision ROOT_OR_GITHUB_URL [--product], decision all --product, decision ISSUE_URL --reverify, decision KEY --receipt or decision TARGET --denial [--port PORT]",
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
    const path = product
      ? "product/"
      : receipt
        ? "requests/"
        : reverify
          ? "reverify/"
          : "decisions/";
    const url =
      origin +
      "/api/v1/" +
      path +
      (product && target === "all" ? "" : (link?.path ?? target));
    let response = await fetch(url, { ...options, headers });
    if (![200, 404, 409].includes(response.status)) throw Error();
    let view = await response.json();
    if ((product || receipt || reverify ? view.protocol : view.version) !== 1)
      throw Error();
    if (product && response.ok && view.offers?.length) {
      if (
        !/^[-a-z0-9]{1,80}$/.test(view.target) ||
        (!link && view.target !== target)
      )
        throw Error();
      const body = await selectProduct(view);
      if (body) {
        retry = crypto.randomUUID();
        response = await fetch(origin + "/api/v1/product/" + view.target, {
          redirect: "error",
          method: "POST",
          signal: AbortSignal.timeout(5000),
          headers: {
            ...headers,
            "x-protocol": "1",
            "x-source": "cli",
            "x-request": retry,
            "content-type": "application/json",
          },
          body: JSON.stringify(body),
        });
        view = await response.json();
        if (view.protocol !== 1 || (response.ok && !view.id)) throw Error();
      }
    }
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
            (product ? " --product --port " : " --receipt --port ") +
            port
        : "Decision unavailable. No new request submitted. Check the local dashboard and upgrade to a compatible client.",
    );
    return 1;
  }
}

async function outcomeCli(args: string[], confirm: typeof choose) {
  const values = args.slice();
  const port = values.at(-2) === "--port" ? values.splice(-2)[1]! : "43127";
  const [selector = "", , code, target, proof] = values;
  const assessment = code === "avoidable" || code === "necessary";
  if (
    !/^[a-z][a-z0-9-]{0,35}\/[-a-z0-9]{1,80}$/.test(selector) ||
    !/^[1-9]\d{0,4}$/.test(port) ||
    Number(port) > 65535 ||
    !(
      values.length === 2 ||
      (values.length === 5 &&
        code &&
        target &&
        proof &&
        (assessment
          ? /^[a-f0-9]{32}$/.test(target)
          : ["verified", "reopened", "rejected"].includes(code) &&
            /^[a-f0-9]{64}$/.test(target)) &&
        /^[a-f0-9]{64}$/.test(proof))
    )
  ) {
    console.error(
      "Use decision PROJECT/JOB --outcome [verified|reopened|rejected PATCH_SHA256 EVIDENCE_SHA256 | avoidable|necessary EVENT_ID EVIDENCE_SHA256] [--port PORT]",
    );
    return 2;
  }
  const origin = "http://127.0.0.1:" + port;
  const url = origin + "/api/v1/outcomes/" + selector;
  const options = () => ({
    redirect: "error" as const,
    signal: AbortSignal.timeout(5000),
  });
  let submitted = false;
  try {
    const page = await fetch(origin, options());
    const token =
      page.ok && /nonce="([a-f0-9]{48})"/.exec(await page.text())?.[1];
    if (!token) throw Error();
    const headers = { origin, "x-control": token };
    const response = await fetch(url, { ...options(), headers });
    if (!response.ok) throw Error();
    const view = await response.json();
    if (
      view.protocol !== 1 ||
      view.project !== selector.split("/")[0] ||
      typeof view.previous !== "string" ||
      !/^[a-f0-9]{32}$/.test(view.previous) ||
      typeof view.release !== "string" ||
      !/^[a-f0-9]{16}$/.test(view.release)
    )
      throw Error();
    if (!code || !target || !proof) {
      console.log(JSON.stringify(view, null, 2));
      return 0;
    }
    if (
      !(await confirm(
        [
          selector,
          JSON.stringify(view),
          code + " " + target,
          "Evidence " + proof,
          "Record historical evidence only? [y/N] ",
        ].join("\n"),
      ))
    )
      return 0;
    submitted = true;
    const result = await fetch(url, {
      ...options(),
      method: "POST",
      headers: {
        ...headers,
        "x-protocol": "1",
        "x-release": view.release,
        "x-previous": view.previous,
        "x-outcome": code,
        "x-target": target,
        "x-evidence": proof,
      },
    });
    if (result.status === 409) {
      console.error("Evidence refused. Refresh the outcome preview.");
      return 1;
    }
    if (!result.ok) throw Error();
    const receipt = await result.json();
    if (
      receipt.protocol !== 1 ||
      receipt.recorded !== true ||
      typeof receipt.evidence !== "string" ||
      !/^[a-f0-9]{16}$/.test(receipt.evidence)
    )
      throw Error();
    console.log(JSON.stringify(receipt));
    return 0;
  } catch {
    console.error(
      submitted
        ? "Recording outcome unknown. Inspect the local outcome history before retrying."
        : "Outcome preview unavailable. Check the local dashboard.",
    );
    return 1;
  }
}

async function protectedCli(target: string, confirm: typeof choose) {
  const link = decisionLink(target);
  const receipt = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(target);
  if (
    (!receipt &&
      (link?.kind !== "pull" ||
        !link.path.startsWith("richard-berg/conductor/pull/"))) ||
    !process.stdin.isTTY ||
    !process.stdout.isTTY
  ) {
    console.error(
      "Use decision CONDUCTOR_PR_URL_OR_REQUEST_UUID --protected in an interactive terminal.",
    );
    return 2;
  }
  const origin = "http://127.0.0.1:43127";
  const path =
    "/api/v1/protected/" + (receipt ? "receipt/" + target : link!.path);
  let request: string | undefined;
  try {
    const page = await fetch(origin + "/protected", {
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
    const nonce =
      page.ok && /nonce="([a-f0-9]{48})"/.exec(await page.text())?.[1];
    if (!nonce) throw Error();
    const terminal = createInterface({
      input: process.stdin,
      terminal: true,
      output: new Writable({
        write(_chunk, _encoding, done) {
          done();
        },
      }),
    });
    process.stdout.write("Operator key (hidden) ");
    let key: string;
    try {
      key = await terminal.question("");
    } finally {
      terminal.close();
      process.stdout.write("\n");
    }
    if (!/^[a-f0-9]{64}$/.test(key)) throw Error();
    const send = async (selection = "") => {
      const method = selection ? "POST" : "GET";
      const proof = createHmac("sha256", Buffer.from(key, "hex"))
        .update([nonce, method, path, "cli", selection].join("\n"))
        .digest("hex");
      const response = await fetch(origin + path, {
        redirect: "error",
        signal: AbortSignal.timeout(135000),
        method,
        headers: {
          origin,
          "x-control": nonce,
          "x-protocol": "1",
          "x-source": "cli",
          "x-operator-proof": proof,
          ...(selection ? { "x-selection": selection } : {}),
        },
      });
      const view = await response.json();
      if (
        !response.ok ||
        view.protocol !== 1 ||
        view.releaseAuthorized !== false
      )
        throw Error();
      return view;
    };
    const view = await send();
    if (receipt) {
      if (view.receipt?.id !== target || !view.historical) throw Error();
      console.log(JSON.stringify(view, null, 2));
      return 0;
    }
    if (
      !view.offer ||
      view.offer.pr !== Number(link!.selector.split("/").at(-1)) ||
      !["ready", "confirm-ready", "operator-squash", "confirm-squash"].includes(
        view.offer.action,
      ) ||
      !view.id ||
      !view.selection ||
      !Number.isSafeInteger(view.expires)
    )
      throw Error();
    const prompt =
      view.offer.action === "ready"
        ? "Authorize manual readiness"
        : view.offer.action === "confirm-ready"
          ? "Confirm observed operator readiness"
          : view.offer.action === "operator-squash"
            ? "Authorize manual squash"
            : "Confirm observed operator squash";
    console.log(
      JSON.stringify(
        {
          target,
          release: view.release,
          installedCommit: view.commit,
          request: view.id,
          expires: new Date(view.expires).toISOString(),
          candidate: view.offer,
        },
        null,
        2,
      ),
    );
    if (
      !(await confirm(
        prompt + " for this exact revision? No GitHub write or release. [y/N] ",
      ))
    )
      return 0;
    if (Date.now() >= view.expires) throw Error();
    request = view.id;
    const result = await send(view.selection);
    if (
      result.receipt?.id !== request ||
      result.receipt?.version !== view.offer.version
    )
      throw Error();
    console.log(JSON.stringify(result, null, 2));
    if (result.historical)
      console.log(
        "Historical receipt only. Inspect current state before acting.",
      );
    else if (
      ["awaiting-readiness", "awaiting-operator"].includes(result.result)
    )
      console.log(
        "Wait until the next second. Recheck the exact PR and main, then perform only the authorized GitHub action before expiry. Use --match-head-commit for squash. Inspect again to confirm.",
      );
    return 0;
  } catch {
    console.error(
      request
        ? "Outcome unknown. Inspect with decision " +
            request +
            " --protected. Do not repeat a remote action."
        : "Protected control unavailable. Inspect the installed supervisor, qualification and GitHub evidence.",
    );
    return 1;
  }
}
