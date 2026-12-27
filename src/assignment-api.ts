import type { IncomingMessage, ServerResponse } from "node:http";
import type { Queue } from "./state.ts";
import type { Context } from "./decision.ts";
import {
  AssignmentRefused,
  assignmentPreview,
  lookupAssignment,
  submitAssignment,
} from "./assignment-control.ts";

// Called only after the dashboard's exact loopback host / origin checks.
export async function assignmentApi(
  q: Queue,
  path: string,
  req: IncomingMessage,
  res: ServerResponse,
  nonce: string,
  control: boolean,
  current: () => Context,
) {
  const send = (status: number, value: unknown, receiptMs?: number) => {
    res.writeHead(status, {
      "Content-Type": "application/json",
      ...(receiptMs === undefined
        ? {}
        : { "Server-Timing": "receipt;dur=" + receiptMs.toFixed(3) }),
    });
    res.end(JSON.stringify(value));
  };
  const error = (status: number, message: string) =>
    send(status, { protocol: 1, error: message });
  if (req.headers["x-control"] !== nonce || (req.method !== "GET" && !control))
    return error(403, "Refresh the selected supervisor page.");
  if (req.headers["x-protocol"] !== "1")
    return error(400, "Use a compatible v1 client.");
  const receipt =
    /^\/api\/v1\/assignment-receipts\/([a-f0-9-]{36}|[a-f0-9]{64})$/.exec(path);
  const match =
    /^\/api\/v1\/assignments\/([-a-z0-9]{1,80}|[a-z][a-z0-9-]{0,35}\/(?:issues|pull)\/[1-9]\d{0,8})$/.exec(
      path,
    );
  try {
    if (receipt && req.method === "GET") {
      current();
      const record = lookupAssignment(q, receipt[1]!);
      return record ? send(200, record) : error(404, "Unknown request key.");
    }
    if (!match) return error(404, "Check the assignment URL.");
    if (req.method === "GET")
      return send(200, assignmentPreview(q, match[1]!, current()));
    const key = req.headers["x-request"],
      source = req.headers["x-source"];
    const length = Number(req.headers["content-length"]);
    if (
      req.method !== "POST" ||
      req.headers["transfer-encoding"] ||
      req.headers["content-type"] !== "application/json" ||
      typeof key !== "string" ||
      typeof source !== "string" ||
      !Number.isSafeInteger(length) ||
      length <= 0 ||
      length > 16384
    )
      return error(400, "Invalid request envelope. Nothing saved.");
    const parts: Buffer[] = [];
    for await (const part of req) parts.push(part);
    let input;
    try {
      input = JSON.parse(
        new TextDecoder("utf8", { fatal: true }).decode(Buffer.concat(parts)),
      );
    } catch {
      return error(400, "Invalid request body. Nothing saved.");
    }
    const started = performance.now();
    const result = submitAssignment(q, match[1]!, input, key, source, current);
    // submitAssignment has returned through COMMIT. Receipt.at precedes it.
    send(
      result.state === "recorded" ? 202 : 200,
      result,
      performance.now() - started,
    );
  } catch (e) {
    if (e instanceof AssignmentRefused) return error(409, e.message);
    error(
      503,
      "Supervisor unavailable. Look up the retry key before resubmitting.",
    );
  }
}
