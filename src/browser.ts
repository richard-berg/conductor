import { X509Certificate } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import type { RequestListener, Server } from "node:http";
import { createServer } from "node:https";
import { isIPv4, type Socket } from "node:net";
import { join } from "node:path";
import { TLSSocket } from "node:tls";
import {
  conductorHome,
  linuxCredentialDirectory,
  privateFile,
} from "./host-paths.ts";

export const statusPath = "/api/v1/status";
const fingerprint = /^[0-9a-f]{64}$/;
const hostname = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const privateAddress =
  /^(?:127\.0\.0\.1$|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/;

// Enrollment is independent of release selection. Never source key material
// or listener addresses from the release, environment overrides or a request.
export function browserConfig() {
  const home = conductorHome();
  if (!home) throw Error("Missing service home");
  const dir = join(home, "browser");
  if (!lstatSync(dir, { throwIfNoEntry: false })) return;
  linuxCredentialDirectory(dir);
  const read = (name: string) => {
    const p = join(dir, name);
    if (!privateFile(p)) throw Error("Incomplete browser enrollment");
    return readFileSync(p);
  };
  const settings = JSON.parse(read("access.json").toString("utf8"));
  const { bind, host, port, operator, observer } = settings;
  const cert = read("server.pem");
  if (
    !isIPv4(bind) ||
    !privateAddress.test(bind) ||
    bind.endsWith(".0") ||
    bind.endsWith(".255") ||
    typeof host !== "string" ||
    !hostname.test(host) ||
    host.length > 253 ||
    !Number.isSafeInteger(port) ||
    port < 1024 ||
    port > 65535 ||
    port === 43127 ||
    typeof operator !== "string" ||
    !fingerprint.test(operator) ||
    (observer !== undefined &&
      (typeof observer !== "string" ||
        !fingerprint.test(observer) ||
        observer === operator)) ||
    Object.keys(settings).some(
      (k) => !["bind", "host", "port", "operator", "observer"].includes(k),
    ) ||
    !new X509Certificate(cert).checkHost(host, {
      subject: "never",
      wildcards: false,
    })
  )
    throw Error("Invalid browser enrollment");
  return {
    bind: bind as string,
    address: host + ":" + port,
    port: port as number,
    operator: operator as string,
    observer: observer as string | undefined,
    cert,
    ca: read("clients.pem"),
    key: read("server.key"),
  };
}
export type Enrollment = NonNullable<ReturnType<typeof browserConfig>>;

export function attachBrowser(
  local: Server,
  config: Enrollment,
  dispatch: RequestListener,
) {
  const { bind, port, operator, observer, address, cert, ca, key } = config;
  const origin = "https://" + address;
  const secure = createServer(
    {
      cert,
      ca,
      key,
      requestCert: true,
      rejectUnauthorized: true,
      minVersion: "TLSv1.3",
      handshakeTimeout: 5000,
      headersTimeout: 10000,
      requestTimeout: 30000,
    },
    (req, res) => {
      const peer =
        req.socket instanceof TLSSocket && req.socket.authorized
          ? req.socket
              .getPeerCertificate()
              .fingerprint256?.replaceAll(":", "")
              .toLowerCase()
          : undefined;
      const read = req.method === "GET" && req.url === statusPath;
      if (
        !local.listening ||
        !peer ||
        (peer !== operator && (!read || peer !== observer)) ||
        req.headers.host !== address ||
        req.headersDistinct.host?.length !== 1 ||
        (req.headers.origin !== undefined &&
          (req.headersDistinct.origin?.length !== 1 ||
            req.headers.origin !== origin)) ||
        req.headers["sec-fetch-site"] === "cross-site" ||
        !req.url?.startsWith("/") ||
        req.url.startsWith("//") ||
        req.headers.upgrade ||
        (req.method !== "GET" && req.method !== "POST") ||
        (req.method === "GET" &&
          (req.headers["transfer-encoding"] !== undefined ||
            (req.headers["content-length"] ?? "0") !== "0"))
      ) {
        res.writeHead(403, {
          "Cache-Control": "no-store",
          Connection: "close",
        });
        res.end();
        return;
      }
      res.setHeader("Referrer-Policy", "no-referrer");
      res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
      dispatch(req, res);
    },
  );
  const clients = new Set<Socket>();
  secure.on("connection", (socket) => {
    clients.add(socket);
    socket.once("close", () => clients.delete(socket));
  });
  secure.on("error", () =>
    local.emit("error", Error("Authenticated dashboard listener unavailable")),
  );
  local.once("listening", () => secure.listen(port, bind));
  local.once("close", () => {
    secure.close();
    for (const socket of clients) socket.destroy();
  });
  return secure;
}
